use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

pub const CANCELLED_ERROR: &str = "__CANCELLED__";

struct CancelInner {
    cancelled: AtomicBool,
    active_child: Mutex<Option<Child>>,
}

#[derive(Clone)]
pub struct CancelToken {
    inner: Arc<CancelInner>,
}

impl Default for CancelToken {
    fn default() -> Self {
        Self::new()
    }
}

impl CancelToken {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(CancelInner {
                cancelled: AtomicBool::new(false),
                active_child: Mutex::new(None),
            }),
        }
    }

    pub fn is_cancelled(&self) -> bool {
        self.inner.cancelled.load(Ordering::SeqCst)
    }

    pub fn check(&self) -> Result<(), String> {
        if self.is_cancelled() {
            Err(CANCELLED_ERROR.to_string())
        } else {
            Ok(())
        }
    }

    /// Marks the token cancelled and terminates any currently registered child process.
    pub fn cancel(&self) {
        self.inner.cancelled.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.inner.active_child.lock() {
            if let Some(child) = guard.as_mut() {
                let _ = child.kill();
            }
        }
    }

    /// Registers a spawned child (whose stdout/stderr should already be taken).
    /// If already cancelled, kills and reaps the child immediately.
    pub fn register_child(&self, mut child: Child) -> Result<(), String> {
        let mut guard = self
            .inner
            .active_child
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if self.is_cancelled() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(CANCELLED_ERROR.to_string());
        }
        *guard = Some(child);
        Ok(())
    }

    /// Takes back the registered child to reap its exit status.
    pub fn take_child(&self) -> Option<Child> {
        let mut guard = self
            .inner
            .active_child
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.take()
    }
}

/// Runs an external command with piped stdout/stderr and real cancellation via `Child::kill()`.
pub fn run_cancellable_command(
    cmd: &mut Command,
    token: &CancelToken,
    engine_label: &str,
) -> Result<Output, String> {
    token.check()?;

    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Impossibile avviare {}: {}", engine_label, e))?;

    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    token.register_child(child)?;

    let mut stdout_buf = Vec::new();
    let mut stderr_buf = Vec::new();

    thread::scope(|s| {
        let stderr_handle = s.spawn(|| {
            let mut buf = Vec::new();
            if let Some(mut err) = stderr_pipe.take() {
                let _ = err.read_to_end(&mut buf);
            }
            buf
        });

        if let Some(mut out) = stdout_pipe.take() {
            let _ = out.read_to_end(&mut stdout_buf);
        }

        if let Ok(err_bytes) = stderr_handle.join() {
            stderr_buf = err_bytes;
        }
    });

    let status = if let Some(mut child) = token.take_child() {
        child
            .wait()
            .map_err(|e| format!("Errore attesa processo {}: {}", engine_label, e))?
    } else {
        return Err(CANCELLED_ERROR.to_string());
    };

    if token.is_cancelled() {
        return Err(CANCELLED_ERROR.to_string());
    }

    Ok(Output {
        status,
        stdout: stdout_buf,
        stderr: stderr_buf,
    })
}

/// Tracks active conversion jobs (for real cancellation) and in-flight output paths
/// (so parallel conversions never collide on the same output filename).
#[derive(Default)]
pub struct JobRegistry {
    jobs: Mutex<HashMap<String, CancelToken>>,
    reserved_outputs: Mutex<HashSet<PathBuf>>,
}

impl JobRegistry {
    pub fn register_job(&self, job_id: String) -> CancelToken {
        let token = CancelToken::new();
        let mut guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = guard.insert(job_id, token.clone()) {
            prev.cancel();
        }
        token
    }

    pub fn unregister_job(&self, job_id: &str) {
        let mut guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(job_id);
    }

    pub fn cancel_job(&self, job_id: &str) -> bool {
        let token = {
            let guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(job_id).cloned()
        };
        if let Some(tok) = token {
            tok.cancel();
            true
        } else {
            false
        }
    }

    pub fn cancel_all(&self) -> usize {
        let tokens: Vec<CancelToken> = {
            let guard = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
            guard.values().cloned().collect()
        };
        let count = tokens.len();
        for tok in tokens {
            tok.cancel();
        }
        count
    }

    pub fn reserve_output_path<F>(&self, resolver: F) -> Result<(PathBuf, bool), String>
    where
        F: FnOnce(&HashSet<PathBuf>) -> Result<(PathBuf, bool), String>,
    {
        let mut guard = self
            .reserved_outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let (path, skipped) = resolver(&guard)?;
        if !skipped {
            guard.insert(path.clone());
        }
        Ok((path, skipped))
    }

    pub fn release_output_path(&self, path: &Path) {
        let mut guard = self
            .reserved_outputs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.remove(path);
    }
}
