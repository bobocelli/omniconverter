use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tauri::Emitter;

use crate::{inspect_single_file, is_ignored_entry, FileInfo};

const MAX_WATCH_SCAN_FILES: usize = 2000;
const MAX_KNOWN_OUTPUTS: usize = 2000;
const POLL_INTERVAL_ACTIVE_MS: u64 = 650;
const POLL_INTERVAL_IDLE_MS: u64 = 1500;
const REQUIRED_STABLE_TICKS: u8 = 1;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WatchRuleConfig {
    pub id: String,
    pub folder_path: String,
    pub enabled: bool,
    pub recursive: bool,
    pub output_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchFolderFileEvent {
    pub rule_id: String,
    pub file: FileInfo,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct FileSignature {
    size: u64,
    modified: Option<SystemTime>,
    stable_ticks: u8,
}

#[derive(Debug, Default)]
struct RuleTrackState {
    folder_path: PathBuf,
    recursive: bool,
    output_dir: Option<PathBuf>,
    seen: HashSet<PathBuf>,
    pending: HashMap<PathBuf, FileSignature>,
}

#[derive(Default)]
struct WatchManagerInner {
    rules: HashMap<String, WatchRuleConfig>,
    tracks: HashMap<String, RuleTrackState>,
    known_outputs: HashSet<PathBuf>,
    worker_started: bool,
}

pub struct WatchManager {
    inner: Arc<Mutex<WatchManagerInner>>,
    stop_flag: Arc<AtomicBool>,
}

impl Default for WatchManager {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(WatchManagerInner::default())),
            stop_flag: Arc::new(AtomicBool::new(false)),
        }
    }
}

pub(crate) fn normalize_path_key(path: &Path) -> PathBuf {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| {
        let mut suffix: Vec<std::ffi::OsString> = Vec::new();
        let mut cur = Some(path);
        while let Some(p) = cur {
            if let Ok(canon) = fs::canonicalize(p) {
                let mut out = canon;
                for part in suffix.into_iter().rev() {
                    out.push(part);
                }
                return out;
            }
            if let Some(name) = p.file_name() {
                suffix.push(name.to_os_string());
            } else {
                break;
            }
            cur = p.parent();
        }
        path.to_path_buf()
    });
    #[cfg(target_os = "windows")]
    {
        let s = resolved.to_string_lossy();
        let trimmed = s.strip_prefix(r"\\?\").unwrap_or(&s);
        PathBuf::from(trimmed.to_ascii_lowercase())
    }
    #[cfg(not(target_os = "windows"))]
    {
        resolved
    }
}

fn is_temporary_or_partial_file(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return true;
    };
    let lower = name.to_ascii_lowercase();
    if lower.starts_with("~$") || lower.starts_with(".~") || lower.ends_with('~') {
        return true;
    }
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some(
            "crdownload"
                | "part"
                | "partial"
                | "tmp"
                | "temp"
                | "download"
                | "filepart"
                | "opdownload"
                | "lock"
        )
    )
}

fn is_inside_dir(path: &Path, dir: &Path) -> bool {
    let p_key = normalize_path_key(path);
    let d_key = normalize_path_key(dir);
    p_key == d_key || p_key.starts_with(&d_key)
}

fn collect_watch_files(
    dir: &Path,
    recursive: bool,
    excluded_dir: Option<&Path>,
    out: &mut Vec<PathBuf>,
) {
    if out.len() >= MAX_WATCH_SCAN_FILES {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_WATCH_SCAN_FILES {
            break;
        }
        let ep = entry.path();
        if is_ignored_entry(&ep) {
            continue;
        }
        if let Some(ex) = excluded_dir {
            if is_inside_dir(&ep, ex) {
                continue;
            }
        }
        if ep.is_file() {
            if !is_temporary_or_partial_file(&ep) {
                out.push(ep);
            }
        } else if recursive && ep.is_dir() {
            collect_watch_files(&ep, true, excluded_dir, out);
        }
    }
}

fn build_baseline_track(rule: &WatchRuleConfig) -> RuleTrackState {
    let folder_path = PathBuf::from(&rule.folder_path);
    let output_dir = rule
        .output_dir
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let mut existing = Vec::new();
    if folder_path.is_dir() {
        collect_watch_files(&folder_path, rule.recursive, output_dir.as_deref(), &mut existing);
    }
    let seen = existing
        .into_iter()
        .map(|p| normalize_path_key(&p))
        .collect();
    RuleTrackState {
        folder_path,
        recursive: rule.recursive,
        output_dir,
        seen,
        pending: HashMap::new(),
    }
}

fn poll_single_track(
    track: &mut RuleTrackState,
    known_outputs: &HashSet<PathBuf>,
) -> Vec<PathBuf> {
    let mut ready = Vec::new();
    if !track.folder_path.is_dir() {
        return ready;
    }

    let mut current_files = Vec::new();
    collect_watch_files(
        &track.folder_path,
        track.recursive,
        track.output_dir.as_deref(),
        &mut current_files,
    );

    let mut current_keys = HashSet::with_capacity(current_files.len());
    for file_path in current_files {
        let key = normalize_path_key(&file_path);
        current_keys.insert(key.clone());

        if track.seen.contains(&key) {
            continue;
        }
        if known_outputs.contains(&key) {
            track.seen.insert(key);
            continue;
        }

        let Ok(meta) = fs::metadata(&file_path) else {
            continue;
        };
        let size = meta.len();
        if size == 0 {
            continue;
        }
        let modified = meta.modified().ok();

        match track.pending.get_mut(&key) {
            Some(prev) if prev.size == size && prev.modified == modified => {
                prev.stable_ticks = prev.stable_ticks.saturating_add(1);
                if prev.stable_ticks >= REQUIRED_STABLE_TICKS {
                    track.pending.remove(&key);
                    track.seen.insert(key);
                    ready.push(file_path);
                }
            }
            Some(prev) => {
                prev.size = size;
                prev.modified = modified;
                prev.stable_ticks = 0;
            }
            None => {
                track.pending.insert(
                    key,
                    FileSignature {
                        size,
                        modified,
                        stable_ticks: 0,
                    },
                );
            }
        }
    }

    track.pending.retain(|k, _| current_keys.contains(k));
    ready
}

impl WatchManager {
    pub fn register_output_path(&self, path: &Path) {
        if let Ok(mut guard) = self.inner.lock() {
            if guard.known_outputs.len() >= MAX_KNOWN_OUTPUTS {
                guard.known_outputs.clear();
            }
            guard.known_outputs.insert(normalize_path_key(path));
        }
    }

    pub fn stop(&self) {
        self.stop_flag.store(true, Ordering::SeqCst);
    }

    pub fn sync_rules(&self, app: tauri::AppHandle, rules: Vec<WatchRuleConfig>) -> Result<(), String> {
        let should_spawn = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| "Impossibile acquisire il lock del WatchManager".to_string())?;

            let incoming_ids: HashSet<String> = rules.iter().map(|r| r.id.clone()).collect();
            guard.rules.retain(|id, _| incoming_ids.contains(id));
            guard.tracks.retain(|id, _| incoming_ids.contains(id));

            for rule in rules {
                let prev = guard.rules.get(&rule.id).cloned();
                let needs_rebuild = match prev {
                    None => true,
                    Some(old) => {
                        old.folder_path != rule.folder_path
                            || old.recursive != rule.recursive
                            || old.output_dir != rule.output_dir
                            || (!old.enabled && rule.enabled)
                    }
                };

                if !rule.enabled {
                    guard.tracks.remove(&rule.id);
                } else if needs_rebuild || !guard.tracks.contains_key(&rule.id) {
                    let track = build_baseline_track(&rule);
                    guard.tracks.insert(rule.id.clone(), track);
                }
                guard.rules.insert(rule.id.clone(), rule);
            }

            let has_active = guard.rules.values().any(|r| r.enabled);
            if has_active && !guard.worker_started {
                guard.worker_started = true;
                true
            } else {
                false
            }
        };

        if should_spawn {
            let inner = Arc::clone(&self.inner);
            let stop_flag = Arc::clone(&self.stop_flag);
            std::thread::Builder::new()
                .name("omniconverter-watcher".into())
                .spawn(move || {
                    while !stop_flag.load(Ordering::SeqCst) {
                        let (emitted, has_active) = {
                            let Ok(mut guard) = inner.lock() else {
                                break;
                            };
                            let known = guard.known_outputs.clone();
                            let active_ids: Vec<String> = guard
                                .rules
                                .values()
                                .filter(|r| r.enabled)
                                .map(|r| r.id.clone())
                                .collect();
                            let mut batch: Vec<(String, PathBuf)> = Vec::new();
                            for id in &active_ids {
                                if let Some(track) = guard.tracks.get_mut(id) {
                                    for path in poll_single_track(track, &known) {
                                        batch.push((id.clone(), path));
                                    }
                                }
                            }
                            (batch, !active_ids.is_empty())
                        };

                        for (rule_id, path) in emitted {
                            if stop_flag.load(Ordering::SeqCst) {
                                break;
                            }
                            let info = inspect_single_file(&path);
                            let _ = app.emit(
                                "watch-folder-file",
                                WatchFolderFileEvent {
                                    rule_id,
                                    file: info,
                                },
                            );
                        }

                        let sleep_ms = if has_active {
                            POLL_INTERVAL_ACTIVE_MS
                        } else {
                            POLL_INTERVAL_IDLE_MS
                        };
                        std::thread::sleep(Duration::from_millis(sleep_ms));
                    }
                })
                .map_err(|e| format!("Impossibile avviare thread Watch Folder: {}", e))?;
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::UNIX_EPOCH;

    fn make_temp_watch_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("omniconverter-watch-test-{}-{}", tag, nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_watcher_ignores_baseline_and_emits_stable_new_file() {
        let root = make_temp_watch_dir("stable");
        let output_dir = root.join("converted");
        fs::create_dir_all(&output_dir).unwrap();

        // Pre-existing file should be ignored by baseline
        let existing = root.join("existing.txt");
        fs::write(&existing, b"already there").unwrap();

        let rule = WatchRuleConfig {
            id: "r1".into(),
            folder_path: root.to_string_lossy().to_string(),
            enabled: true,
            recursive: false,
            output_dir: Some(output_dir.to_string_lossy().to_string()),
        };

        let mut track = build_baseline_track(&rule);
        let mut known_outputs = HashSet::new();

        // First poll: nothing new
        assert!(poll_single_track(&mut track, &known_outputs).is_empty());

        // Create a temporary/partial file -> must be ignored
        let partial = root.join("download.png.crdownload");
        fs::write(&partial, b"partial").unwrap();

        // Create a file inside excluded output_dir -> must be ignored (anti-loop)
        let out_file = output_dir.join("result.webp");
        fs::write(&out_file, b"converted bytes").unwrap();

        // Create a file registered as known output in root -> must be ignored
        let same_dir_output = root.join("already_converted.webp");
        known_outputs.insert(normalize_path_key(&same_dir_output));
        fs::write(&same_dir_output, b"same dir output").unwrap();

        // Create a genuine new file
        let fresh = root.join("photo.png");
        fs::write(&fresh, b"fake png payload").unwrap();

        // Tick 1: records pending signature, does not emit yet
        let tick1 = poll_single_track(&mut track, &known_outputs);
        assert!(tick1.is_empty(), "file should wait for stability tick");

        // Tick 2: signature unchanged -> emits exactly `fresh`
        let tick2 = poll_single_track(&mut track, &known_outputs);
        assert_eq!(tick2.len(), 1);
        assert_eq!(normalize_path_key(&tick2[0]), normalize_path_key(&fresh));

        // Tick 3: already seen -> not emitted again
        let tick3 = poll_single_track(&mut track, &known_outputs);
        assert!(tick3.is_empty());

        let _ = fs::remove_dir_all(&root);
    }
}
