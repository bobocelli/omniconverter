use crate::converter::cancel::{CancelToken, CANCELLED_ERROR};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};
use zip::ZipArchive;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const FFMPEG_WIN_ESSENTIALS_URL: &str =
    "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip";
const PANDOC_RELEASES_API_URL: &str =
    "https://api.github.com/repos/jgm/pandoc/releases/latest";

static GLOBAL_ENGINE_MANAGER: OnceLock<Arc<EngineManager>> = OnceLock::new();

#[derive(Debug, Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
struct EngineConfigFile {
    #[serde(default)]
    custom_paths: HashMap<String, String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub id: String,
    pub name: String,
    pub available: bool,
    pub version: Option<String>,
    pub role: String,
    pub source: Option<String>,
    pub resolved_path: Option<String>,
    pub supports_portable: bool,
    pub managed_installed: bool,
    pub official_url: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EngineInstallProgress {
    pub engine_id: String,
    pub stage: String,
    pub percent: Option<f64>,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct ResolvedEngine {
    pub path: String,
    pub source: &'static str,
    pub version: Option<String>,
}

struct EngineSpec {
    id: &'static str,
    name: &'static str,
    role: &'static str,
    version_arg: &'static str,
    trim_version_words: Option<usize>,
    official_url: &'static str,
    winget_id: &'static str,
    brew_pkg: &'static str,
    brew_cask: bool,
}

const EXTERNAL_SPECS: &[EngineSpec] = &[
    EngineSpec {
        id: "ffmpeg",
        name: "FFmpeg",
        role: "Video, Audio & GIF animate",
        version_arg: "-version",
        trim_version_words: Some(3),
        official_url: "https://ffmpeg.org/download.html",
        winget_id: "Gyan.FFmpeg",
        brew_pkg: "ffmpeg",
        brew_cask: false,
    },
    EngineSpec {
        id: "pandoc",
        name: "Pandoc",
        role: "Documenti, Markdown, EPUB & LaTeX",
        version_arg: "--version",
        trim_version_words: None,
        official_url: "https://pandoc.org/installing.html",
        winget_id: "JohnMacFarlane.Pandoc",
        brew_pkg: "pandoc",
        brew_cask: false,
    },
    EngineSpec {
        id: "magick",
        name: "ImageMagick",
        role: "PDF in immagini, RAW & PSD",
        version_arg: "-version",
        trim_version_words: Some(3),
        official_url: "https://imagemagick.org/script/download.php",
        winget_id: "ImageMagick.ImageMagick",
        brew_pkg: "imagemagick",
        brew_cask: false,
    },
    EngineSpec {
        id: "soffice",
        name: "LibreOffice",
        role: "Office (DOCX, XLSX, PPTX → PDF)",
        version_arg: "--version",
        trim_version_words: None,
        official_url: "https://www.libreoffice.org/download/download-libreoffice/",
        winget_id: "TheDocumentFoundation.LibreOffice",
        brew_pkg: "libreoffice",
        brew_cask: true,
    },
    EngineSpec {
        id: "7z",
        name: "7-Zip",
        role: "Archivi 7z, RAR ed estesi",
        version_arg: "-h",
        trim_version_words: None,
        official_url: "https://www.7-zip.org/download.html",
        winget_id: "7zip.7zip",
        brew_pkg: "p7zip",
        brew_cask: false,
    },
];

fn find_spec(engine_id: &str) -> Option<&'static EngineSpec> {
    EXTERNAL_SPECS.iter().find(|s| s.id == engine_id)
}

pub fn init_global_manager(manager: Arc<EngineManager>) {
    let _ = GLOBAL_ENGINE_MANAGER.set(manager);
}

pub fn global_manager() -> Option<Arc<EngineManager>> {
    GLOBAL_ENGINE_MANAGER.get().cloned()
}

pub fn resolve_binary(engine_id: &str) -> Option<String> {
    if let Some(mgr) = global_manager() {
        return mgr.resolve_binary(engine_id);
    }
    // Fallback when running outside Tauri setup (e.g., standalone unit tests)
    resolve_system_binary(engine_id).map(|r| r.path)
}

pub fn resolve_ffprobe() -> Option<String> {
    if let Some(mgr) = global_manager() {
        return mgr.resolve_ffprobe();
    }
    resolve_system_ffprobe()
}

pub fn detect_package_manager() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        if probe_command_version("winget", "--version").is_some() {
            return Some("winget".to_string());
        }
        None
    }
    #[cfg(target_os = "macos")]
    {
        for bin in ["brew", "/opt/homebrew/bin/brew", "/usr/local/bin/brew"] {
            if probe_command_version(bin, "--version").is_some() {
                return Some("brew".to_string());
            }
        }
        None
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        None
    }
}

pub fn supports_portable_download(engine_id: &str) -> bool {
    match engine_id {
        "ffmpeg" => cfg!(all(target_os = "windows", target_arch = "x86_64")),
        "pandoc" => {
            cfg!(all(target_os = "windows", target_arch = "x86_64"))
                || cfg!(all(
                    target_os = "macos",
                    any(target_arch = "aarch64", target_arch = "x86_64")
                ))
                || cfg!(all(
                    target_os = "linux",
                    any(target_arch = "x86_64", target_arch = "aarch64")
                ))
        }
        _ => false,
    }
}

pub struct EngineManager {
    base_dir: PathBuf,
    config_path: PathBuf,
    config: Mutex<EngineConfigFile>,
    active_installs: Mutex<HashMap<String, CancelToken>>,
}

impl EngineManager {
    pub fn new(app_data_dir: PathBuf) -> Self {
        let base_dir = app_data_dir.join("engines");
        let config_path = app_data_dir.join("engines.json");
        let config = load_config_file(&config_path);
        Self {
            base_dir,
            config_path,
            config: Mutex::new(config),
            active_installs: Mutex::new(HashMap::new()),
        }
    }

    pub fn managed_engine_dir(&self, engine_id: &str) -> PathBuf {
        self.base_dir.join(engine_id)
    }

    fn managed_binary_path(&self, engine_id: &str) -> Option<PathBuf> {
        let dir = self.managed_engine_dir(engine_id);
        let exe_name = binary_filename(engine_id)?;
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            Some(candidate)
        } else {
            None
        }
    }

    fn custom_path_for(&self, engine_id: &str) -> Option<String> {
        let guard = self.config.lock().unwrap_or_else(|e| e.into_inner());
        guard.custom_paths.get(engine_id).cloned()
    }

    pub fn resolve_detailed(&self, engine_id: &str) -> Option<ResolvedEngine> {
        let spec = find_spec(engine_id)?;

        // 1. User-configured custom path
        if let Some(custom) = self.custom_path_for(engine_id) {
            let p = Path::new(&custom);
            if p.is_file() {
                if let Some(ver) = probe_spec_version(&custom, spec) {
                    return Some(ResolvedEngine {
                        path: custom,
                        source: "custom",
                        version: Some(ver),
                    });
                }
            }
        }

        // 2. OmniConverter-managed portable directory
        if let Some(managed) = self.managed_binary_path(engine_id) {
            let s = managed.to_string_lossy().to_string();
            if let Some(ver) = probe_spec_version(&s, spec) {
                return Some(ResolvedEngine {
                    path: s,
                    source: "managed",
                    version: Some(ver),
                });
            }
        }

        // 3. System PATH and well-known OS install locations
        resolve_system_binary(engine_id)
    }

    pub fn resolve_binary(&self, engine_id: &str) -> Option<String> {
        self.resolve_detailed(engine_id).map(|r| r.path)
    }

    pub fn resolve_ffprobe(&self) -> Option<String> {
        let probe_exe = if cfg!(target_os = "windows") {
            "ffprobe.exe"
        } else {
            "ffprobe"
        };

        // 1. Sibling of custom ffmpeg path
        if let Some(custom_ffmpeg) = self.custom_path_for("ffmpeg") {
            if let Some(parent) = Path::new(&custom_ffmpeg).parent() {
                let sibling = parent.join(probe_exe);
                if sibling.is_file() {
                    let s = sibling.to_string_lossy().to_string();
                    if probe_command_version(&s, "-version").is_some() {
                        return Some(s);
                    }
                }
            }
        }

        // 2. Managed portable ffmpeg directory
        let managed = self.managed_engine_dir("ffmpeg").join(probe_exe);
        if managed.is_file() {
            let s = managed.to_string_lossy().to_string();
            if probe_command_version(&s, "-version").is_some() {
                return Some(s);
            }
        }

        // 3. System
        resolve_system_ffprobe()
    }

    pub fn list_engine_statuses(&self) -> Vec<EngineStatus> {
        let mut list = Vec::with_capacity(EXTERNAL_SPECS.len() + 1);
        list.push(EngineStatus {
            id: "rust".into(),
            name: "Core Rust".into(),
            available: true,
            version: Some("Nativo".into()),
            role: "Immagini, Dati, Archivi ZIP/TAR".into(),
            source: Some("native".into()),
            resolved_path: None,
            supports_portable: false,
            managed_installed: false,
            official_url: None,
        });

        for spec in EXTERNAL_SPECS {
            let resolved = self.resolve_detailed(spec.id);
            let managed_installed = self.managed_binary_path(spec.id).is_some();
            list.push(EngineStatus {
                id: spec.id.to_string(),
                name: spec.name.to_string(),
                available: resolved.is_some(),
                version: resolved.as_ref().and_then(|r| r.version.clone()),
                role: spec.role.to_string(),
                source: resolved.as_ref().map(|r| r.source.to_string()),
                resolved_path: resolved.as_ref().map(|r| r.path.clone()),
                supports_portable: supports_portable_download(spec.id),
                managed_installed,
                official_url: Some(spec.official_url.to_string()),
            });
        }

        list
    }

    pub fn set_custom_path(
        &self,
        engine_id: &str,
        path: Option<String>,
    ) -> Result<EngineStatus, String> {
        let spec = find_spec(engine_id)
            .ok_or_else(|| format!("Motore sconosciuto: {}", engine_id))?;

        let cleaned = path.map(|p| p.trim().to_string()).filter(|p| !p.is_empty());

        if let Some(ref p_str) = cleaned {
            let p = Path::new(p_str);
            if !p.is_file() {
                return Err("Il percorso selezionato non è un file eseguibile valido.".into());
            }
            if probe_spec_version(p_str, spec).is_none() {
                return Err(format!(
                    "Il file selezionato non risponde come {} valido.",
                    spec.name
                ));
            }
        }

        {
            let mut guard = self.config.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(p_str) = cleaned {
                guard.custom_paths.insert(engine_id.to_string(), p_str);
            } else {
                guard.custom_paths.remove(engine_id);
            }
            save_config_file(&self.config_path, &guard)?;
        }

        self.list_engine_statuses()
            .into_iter()
            .find(|e| e.id == engine_id)
            .ok_or_else(|| "Stato motore non trovato.".into())
    }

    pub fn uninstall_managed(&self, engine_id: &str) -> Result<EngineStatus, String> {
        let _spec = find_spec(engine_id)
            .ok_or_else(|| format!("Motore sconosciuto: {}", engine_id))?;

        if self.is_installing(engine_id) {
            return Err("Impossibile rimuovere un motore mentre è in installazione.".into());
        }

        let dir = self.managed_engine_dir(engine_id);
        if dir.exists() {
            fs::remove_dir_all(&dir)
                .map_err(|e| format!("Impossibile rimuovere i file locali del motore: {}", e))?;
        }

        self.list_engine_statuses()
            .into_iter()
            .find(|e| e.id == engine_id)
            .ok_or_else(|| "Stato motore non trovato.".into())
    }

    fn is_installing(&self, engine_id: &str) -> bool {
        let guard = self
            .active_installs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.contains_key(engine_id)
    }

    fn register_install(&self, engine_id: &str) -> Result<CancelToken, String> {
        let mut guard = self
            .active_installs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if guard.contains_key(engine_id) {
            return Err("Installazione già in corso per questo motore.".into());
        }
        let token = CancelToken::new();
        guard.insert(engine_id.to_string(), token.clone());
        Ok(token)
    }

    fn unregister_install(&self, engine_id: &str) {
        let mut guard = self
            .active_installs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.remove(engine_id);
    }

    pub fn cancel_install(&self, engine_id: &str) -> bool {
        let token = {
            let guard = self
                .active_installs
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.get(engine_id).cloned()
        };
        if let Some(tok) = token {
            tok.cancel();
            true
        } else {
            false
        }
    }

    pub fn cancel_all(&self) {
        let tokens: Vec<CancelToken> = {
            let guard = self
                .active_installs
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.values().cloned().collect()
        };
        for tok in tokens {
            tok.cancel();
        }
    }

    pub fn install_engine<F>(
        &self,
        engine_id: &str,
        mode: &str,
        mut emit_progress: F,
    ) -> Result<EngineStatus, String>
    where
        F: FnMut(EngineInstallProgress),
    {
        let spec = find_spec(engine_id)
            .ok_or_else(|| format!("Motore sconosciuto: {}", engine_id))?;

        let token = self.register_install(engine_id)?;
        let res = match mode {
            "portable" => self.install_portable(spec, &token, &mut emit_progress),
            "package_manager" => self.install_via_package_manager(spec, &token, &mut emit_progress),
            other => Err(format!("Modalità di installazione non valida: {}", other)),
        };
        self.unregister_install(engine_id);

        match res {
            Ok(()) => {
                let status = self
                    .list_engine_statuses()
                    .into_iter()
                    .find(|e| e.id == engine_id)
                    .ok_or_else(|| "Stato motore non trovato.".to_string())?;

                if status.available {
                    emit_progress(EngineInstallProgress {
                        engine_id: engine_id.to_string(),
                        stage: "done".to_string(),
                        percent: Some(100.0),
                        message: format!(
                            "{} pronto ({})",
                            spec.name,
                            status.version.as_deref().unwrap_or("installato")
                        ),
                    });
                    Ok(status)
                } else {
                    Err(format!(
                        "Installazione di {} terminata, ma l'eseguibile non è stato rilevato automaticamente. Usa «Scegli eseguibile…» o riavvia l'app.",
                        spec.name
                    ))
                }
            }
            Err(err) => {
                if err == CANCELLED_ERROR || token.is_cancelled() {
                    emit_progress(EngineInstallProgress {
                        engine_id: engine_id.to_string(),
                        stage: "cancelled".to_string(),
                        percent: None,
                        message: "Installazione annullata.".to_string(),
                    });
                    Err(CANCELLED_ERROR.to_string())
                } else {
                    emit_progress(EngineInstallProgress {
                        engine_id: engine_id.to_string(),
                        stage: "error".to_string(),
                        percent: None,
                        message: err.clone(),
                    });
                    Err(err)
                }
            }
        }
    }

    fn install_portable<F>(
        &self,
        spec: &EngineSpec,
        token: &CancelToken,
        emit_progress: &mut F,
    ) -> Result<(), String>
    where
        F: FnMut(EngineInstallProgress),
    {
        if !supports_portable_download(spec.id) {
            return Err(format!(
                "Il download portabile automatico per {} non è disponibile su questo sistema.",
                spec.name
            ));
        }

        let curl = find_curl().ok_or_else(|| {
            "Utilità di download 'curl' non trovata sul sistema.".to_string()
        })?;

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let work_dir = std::env::temp_dir().join(format!("omniconverter-dl-{}-{}", spec.id, nanos));
        fs::create_dir_all(&work_dir)
            .map_err(|e| format!("Impossibile creare cartella temporanea: {}", e))?;

        let cleanup = || {
            let _ = fs::remove_dir_all(&work_dir);
        };

        let result = (|| -> Result<(), String> {
            token.check()?;

            let (download_url, archive_name) = match spec.id {
                "ffmpeg" => (
                    FFMPEG_WIN_ESSENTIALS_URL.to_string(),
                    "ffmpeg-essentials.zip".to_string(),
                ),
                "pandoc" => {
                    emit_progress(EngineInstallProgress {
                        engine_id: spec.id.to_string(),
                        stage: "preparing".to_string(),
                        percent: Some(2.0),
                        message: "Ricerca ultima release ufficiale di Pandoc…".to_string(),
                    });
                    resolve_pandoc_download_url(&curl, token)?
                }
                _ => {
                    return Err(format!(
                        "Download portabile non configurato per {}.",
                        spec.name
                    ));
                }
            };

            let archive_path = work_dir.join(&archive_name);
            emit_progress(EngineInstallProgress {
                engine_id: spec.id.to_string(),
                stage: "downloading".to_string(),
                percent: Some(5.0),
                message: format!("Download {} in corso…", spec.name),
            });

            download_with_curl(&curl, &download_url, &archive_path, token, |pct| {
                let scaled = 5.0 + (pct * 0.78);
                emit_progress(EngineInstallProgress {
                    engine_id: spec.id.to_string(),
                    stage: "downloading".to_string(),
                    percent: Some(scaled.min(83.0)),
                    message: format!("Download {}… {:.0}%", spec.name, pct),
                });
            })?;

            token.check()?;

            emit_progress(EngineInstallProgress {
                engine_id: spec.id.to_string(),
                stage: "extracting".to_string(),
                percent: Some(86.0),
                message: format!("Estrazione binari {}…", spec.name),
            });

            let target_dir = self.managed_engine_dir(spec.id);
            let staging_dir = work_dir.join("staging");
            fs::create_dir_all(&staging_dir)
                .map_err(|e| format!("Impossibile creare cartella di staging: {}", e))?;

            match spec.id {
                "ffmpeg" => {
                    extract_binaries_from_zip(
                        &archive_path,
                        &staging_dir,
                        &["ffmpeg.exe", "ffprobe.exe"],
                        token,
                    )?;
                }
                "pandoc" => {
                    if archive_name.ends_with(".zip") {
                        let exe = if cfg!(target_os = "windows") {
                            "pandoc.exe"
                        } else {
                            "pandoc"
                        };
                        extract_binaries_from_zip(&archive_path, &staging_dir, &[exe], token)?;
                    } else if archive_name.ends_with(".tar.gz") {
                        extract_binary_from_targz(&archive_path, &staging_dir, "pandoc", token)?;
                    } else {
                        return Err(format!("Formato archivio non supportato: {}", archive_name));
                    }
                }
                _ => {}
            }

            token.check()?;

            emit_progress(EngineInstallProgress {
                engine_id: spec.id.to_string(),
                stage: "verifying".to_string(),
                percent: Some(95.0),
                message: format!("Verifica {}…", spec.name),
            });

            // Move extracted binaries into <app_data_dir>/engines/<id>/
            fs::create_dir_all(&target_dir)
                .map_err(|e| format!("Impossibile creare cartella motori: {}", e))?;

            let entries = fs::read_dir(&staging_dir)
                .map_err(|e| format!("Impossibile leggere file estratti: {}", e))?;
            let mut installed_any = false;
            for entry in entries.flatten() {
                let src = entry.path();
                if !src.is_file() {
                    continue;
                }
                if let Some(fname) = src.file_name() {
                    let dst = target_dir.join(fname);
                    let _ = fs::remove_file(&dst);
                    if fs::rename(&src, &dst).is_err() {
                        fs::copy(&src, &dst).map_err(|e| {
                            format!("Impossibile copiare {}: {}", fname.to_string_lossy(), e)
                        })?;
                    }
                    set_executable_permissions(&dst);
                    installed_any = true;
                }
            }

            if !installed_any {
                return Err(format!(
                    "Nessun eseguibile trovato nell'archivio di {}.",
                    spec.name
                ));
            }

            // Verify managed binary runs
            let managed_bin = self.managed_binary_path(spec.id).ok_or_else(|| {
                format!("Eseguibile {} non trovato dopo l'estrazione.", spec.name)
            })?;
            let bin_str = managed_bin.to_string_lossy().to_string();
            if probe_spec_version(&bin_str, spec).is_none() {
                return Err(format!(
                    "Il binario scaricato di {} non si avvia correttamente.",
                    spec.name
                ));
            }

            Ok(())
        })();

        cleanup();
        result
    }

    fn install_via_package_manager<F>(
        &self,
        spec: &EngineSpec,
        token: &CancelToken,
        emit_progress: &mut F,
    ) -> Result<(), String>
    where
        F: FnMut(EngineInstallProgress),
    {
        token.check()?;

        let pm = detect_package_manager().ok_or_else(|| {
            "Nessun package manager supportato (winget / Homebrew) rilevato sul sistema."
                .to_string()
        })?;

        let mut cmd = if pm == "winget" {
            let mut c = Command::new("winget");
            c.args([
                "install",
                "--id",
                spec.winget_id,
                "--exact",
                "--accept-package-agreements",
                "--accept-source-agreements",
                "--disable-interactivity",
            ]);
            c
        } else {
            let brew_bin = find_brew().unwrap_or_else(|| "brew".to_string());
            let mut c = Command::new(brew_bin);
            c.arg("install");
            if spec.brew_cask {
                c.arg("--cask");
            }
            c.arg(spec.brew_pkg);
            c
        };

        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        emit_progress(EngineInstallProgress {
            engine_id: spec.id.to_string(),
            stage: "installing".to_string(),
            percent: None,
            message: format!("Avvio installazione di {} tramite {}…", spec.name, pm),
        });

        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Impossibile avviare {}: {}", pm, e))?;

        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        token.register_child(child)?;

        let (tx, rx) = std::sync::mpsc::channel::<String>();

        let mut last_lines: Vec<String> = Vec::new();
        thread::scope(|s| {
            if let Some(out) = stdout_pipe {
                let tx_out = tx.clone();
                s.spawn(move || read_stream_chunks(out, tx_out));
            }
            if let Some(err) = stderr_pipe {
                let tx_err = tx.clone();
                s.spawn(move || read_stream_chunks(err, tx_err));
            }
            drop(tx);

            for line in rx {
                let cleaned = clean_terminal_line(&line);
                if cleaned.is_empty() {
                    continue;
                }
                if last_lines.len() >= 12 {
                    last_lines.remove(0);
                }
                last_lines.push(cleaned.clone());

                let pct = parse_percent_from_line(&cleaned);
                emit_progress(EngineInstallProgress {
                    engine_id: spec.id.to_string(),
                    stage: "installing".to_string(),
                    percent: pct,
                    message: truncate_str(&cleaned, 110),
                });
            }
        });

        let status = if let Some(mut child) = token.take_child() {
            child
                .wait()
                .map_err(|e| format!("Errore attesa {}: {}", pm, e))?
        } else {
            return Err(CANCELLED_ERROR.to_string());
        };

        if token.is_cancelled() {
            return Err(CANCELLED_ERROR.to_string());
        }

        // WinGet returns 0 on success, and sometimes -1978335189 (0x8A15002B) when already installed
        let code = status.code().unwrap_or(-1);
        let already_installed = pm == "winget" && code == -1978335189;
        if !status.success() && !already_installed {
            let tail = last_lines
                .into_iter()
                .rev()
                .take(3)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join(" | ");
            return Err(if tail.is_empty() {
                format!("{} ha terminato con codice {}.", pm, code)
            } else {
                format!("{} ha fallito ({}): {}", pm, code, tail)
            });
        }

        Ok(())
    }
}

fn binary_filename(engine_id: &str) -> Option<&'static str> {
    if cfg!(target_os = "windows") {
        match engine_id {
            "ffmpeg" => Some("ffmpeg.exe"),
            "pandoc" => Some("pandoc.exe"),
            "magick" => Some("magick.exe"),
            "soffice" => Some("soffice.exe"),
            "7z" => Some("7z.exe"),
            _ => None,
        }
    } else {
        match engine_id {
            "ffmpeg" => Some("ffmpeg"),
            "pandoc" => Some("pandoc"),
            "magick" => Some("magick"),
            "soffice" => Some("soffice"),
            "7z" => Some("7z"),
            _ => None,
        }
    }
}

fn load_config_file(path: &Path) -> EngineConfigFile {
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        Err(_) => EngineConfigFile::default(),
    }
}

fn save_config_file(path: &Path, cfg: &EngineConfigFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Impossibile creare cartella configurazione: {}", e))?;
    }
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("Errore serializzazione configurazione motori: {}", e))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json)
        .map_err(|e| format!("Impossibile scrivere configurazione motori: {}", e))?;
    if fs::rename(&tmp, path).is_err() {
        fs::copy(&tmp, path)
            .map_err(|e| format!("Impossibile salvare configurazione motori: {}", e))?;
        let _ = fs::remove_file(&tmp);
    }
    Ok(())
}

fn probe_command_version(bin: &str, version_arg: &str) -> Option<String> {
    let mut cmd = Command::new(bin);
    cmd.arg(version_arg);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let first_line = text
        .lines()
        .find(|l| !l.trim().is_empty())
        .map(|l| l.trim().to_string())
        .or_else(|| {
            let err = String::from_utf8_lossy(&output.stderr);
            err.lines()
                .find(|l| !l.trim().is_empty())
                .map(|l| l.trim().to_string())
        });
    Some(first_line.unwrap_or_else(|| "Disponibile".to_string()))
}

fn probe_spec_version(bin: &str, spec: &EngineSpec) -> Option<String> {
    let raw = probe_command_version(bin, spec.version_arg)?;
    if spec.id == "7z" {
        return Some("7-Zip".to_string());
    }
    if let Some(n) = spec.trim_version_words {
        return Some(raw.split_whitespace().take(n).collect::<Vec<_>>().join(" "));
    }
    Some(raw)
}

fn system_candidates_for(engine_id: &str) -> Vec<String> {
    let mut out = Vec::new();
    match engine_id {
        "ffmpeg" => {
            out.push("ffmpeg".into());
            #[cfg(target_os = "macos")]
            {
                out.push("/opt/homebrew/bin/ffmpeg".into());
                out.push("/usr/local/bin/ffmpeg".into());
            }
            #[cfg(target_os = "windows")]
            {
                append_windows_winget_candidates(&mut out, "ffmpeg.exe", &["Gyan.FFmpeg", "FFmpeg"]);
            }
        }
        "pandoc" => {
            out.push("pandoc".into());
            #[cfg(target_os = "macos")]
            {
                out.push("/opt/homebrew/bin/pandoc".into());
                out.push("/usr/local/bin/pandoc".into());
            }
            #[cfg(target_os = "windows")]
            {
                if let Ok(local) = std::env::var("LOCALAPPDATA") {
                    out.push(format!("{}\\Pandoc\\pandoc.exe", local));
                }
                out.push("C:\\Program Files\\Pandoc\\pandoc.exe".into());
                append_windows_winget_candidates(
                    &mut out,
                    "pandoc.exe",
                    &["JohnMacFarlane.Pandoc"],
                );
            }
        }
        "magick" => {
            out.push("magick".into());
            #[cfg(target_os = "macos")]
            {
                out.push("/opt/homebrew/bin/magick".into());
                out.push("/usr/local/bin/magick".into());
            }
            #[cfg(target_os = "windows")]
            {
                append_windows_program_files_prefix(&mut out, "ImageMagick", "magick.exe");
                append_windows_winget_candidates(
                    &mut out,
                    "magick.exe",
                    &["ImageMagick.ImageMagick"],
                );
            }
        }
        "soffice" => {
            out.push("soffice".into());
            #[cfg(target_os = "macos")]
            {
                out.push("/Applications/LibreOffice.app/Contents/MacOS/soffice".into());
                out.push("/opt/homebrew/bin/soffice".into());
                out.push("/usr/local/bin/soffice".into());
            }
            #[cfg(target_os = "windows")]
            {
                out.push("C:\\Program Files\\LibreOffice\\program\\soffice.exe".into());
                out.push("C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe".into());
            }
        }
        "7z" => {
            out.push("7z".into());
            #[cfg(target_os = "macos")]
            {
                out.push("/opt/homebrew/bin/7z".into());
                out.push("/usr/local/bin/7z".into());
            }
            #[cfg(target_os = "windows")]
            {
                out.push("C:\\Program Files\\7-Zip\\7z.exe".into());
                out.push("C:\\Program Files (x86)\\7-Zip\\7z.exe".into());
                append_windows_winget_candidates(&mut out, "7z.exe", &["7zip.7zip"]);
            }
        }
        _ => {}
    }
    out
}

#[cfg(target_os = "windows")]
fn append_windows_program_files_prefix(out: &mut Vec<String>, prefix: &str, exe_name: &str) {
    for root in ["C:\\Program Files", "C:\\Program Files (x86)"] {
        if let Ok(entries) = fs::read_dir(root) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with(prefix) {
                    let candidate = entry.path().join(exe_name);
                    if candidate.is_file() {
                        out.push(candidate.to_string_lossy().to_string());
                    }
                }
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn append_windows_winget_candidates(out: &mut Vec<String>, exe_name: &str, pkg_prefixes: &[&str]) {
    let Ok(local) = std::env::var("LOCALAPPDATA") else {
        return;
    };
    let link_path = PathBuf::from(&local)
        .join("Microsoft")
        .join("WinGet")
        .join("Links")
        .join(exe_name);
    if link_path.is_file() {
        out.push(link_path.to_string_lossy().to_string());
    }

    let pkgs_dir = PathBuf::from(&local)
        .join("Microsoft")
        .join("WinGet")
        .join("Packages");
    let Ok(entries) = fs::read_dir(&pkgs_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if pkg_prefixes.iter().any(|p| name.starts_with(p)) {
            if let Some(found) = find_file_bounded(&entry.path(), exe_name, 3) {
                out.push(found.to_string_lossy().to_string());
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn find_file_bounded(dir: &Path, target_name: &str, max_depth: usize) -> Option<PathBuf> {
    let direct = dir.join(target_name);
    if direct.is_file() {
        return Some(direct);
    }
    if max_depth == 0 {
        return None;
    }
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Some(found) = find_file_bounded(&path, target_name, max_depth - 1) {
                return Some(found);
            }
        }
    }
    None
}

fn resolve_system_binary(engine_id: &str) -> Option<ResolvedEngine> {
    let spec = find_spec(engine_id)?;
    for candidate in system_candidates_for(engine_id) {
        if let Some(ver) = probe_spec_version(&candidate, spec) {
            return Some(ResolvedEngine {
                path: candidate,
                source: "system",
                version: Some(ver),
            });
        }
    }
    None
}

fn resolve_system_ffprobe() -> Option<String> {
    let mut candidates = vec!["ffprobe".to_string()];
    #[cfg(target_os = "macos")]
    {
        candidates.push("/opt/homebrew/bin/ffprobe".into());
        candidates.push("/usr/local/bin/ffprobe".into());
    }
    #[cfg(target_os = "windows")]
    {
        append_windows_winget_candidates(
            &mut candidates,
            "ffprobe.exe",
            &["Gyan.FFmpeg", "FFmpeg"],
        );
    }
    for bin in candidates {
        if probe_command_version(&bin, "-version").is_some() {
            return Some(bin);
        }
    }
    None
}

fn find_curl() -> Option<String> {
    #[cfg(target_os = "windows")]
    let candidates = ["C:\\Windows\\System32\\curl.exe", "curl.exe", "curl"];
    #[cfg(not(target_os = "windows"))]
    let candidates = ["/usr/bin/curl", "curl"];

    for bin in candidates {
        if probe_command_version(bin, "--version").is_some() {
            return Some(bin.to_string());
        }
    }
    None
}

fn find_brew() -> Option<String> {
    for bin in ["brew", "/opt/homebrew/bin/brew", "/usr/local/bin/brew"] {
        if probe_command_version(bin, "--version").is_some() {
            return Some(bin.to_string());
        }
    }
    None
}

fn resolve_pandoc_download_url(
    curl: &str,
    token: &CancelToken,
) -> Result<(String, String), String> {
    let mut cmd = Command::new(curl);
    cmd.args([
        "-fsSL",
        "-H",
        "User-Agent: OmniConverter",
        "-H",
        "Accept: application/vnd.github+json",
        PANDOC_RELEASES_API_URL,
    ]);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = crate::converter::cancel::run_cancellable_command(&mut cmd, token, "curl")?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "Impossibile interrogare le release di Pandoc: {}",
            err.trim()
        ));
    }

    let json: serde_json::Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("Risposta GitHub Pandoc non valida: {}", e))?;

    let suffix = pandoc_asset_suffix()?;
    let assets = json
        .get("assets")
        .and_then(|a| a.as_array())
        .ok_or_else(|| "Nessun asset trovato nella release di Pandoc.".to_string())?;

    for asset in assets {
        let name = asset.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let url = asset
            .get("browser_download_url")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if name.ends_with(suffix) && !url.is_empty() {
            return Ok((url.to_string(), name.to_string()));
        }
    }

    Err(format!(
        "Nessun pacchetto Pandoc compatibile ({}) trovato nell'ultima release.",
        suffix
    ))
}

fn pandoc_asset_suffix() -> Result<&'static str, String> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    return Ok("-windows-x86_64.zip");
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    return Ok("-arm64-macOS.zip");
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    return Ok("-x86_64-macOS.zip");
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    return Ok("-linux-amd64.tar.gz");
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    return Ok("-linux-arm64.tar.gz");
    #[allow(unreachable_code)]
    Err("Architettura non supportata per il download portabile di Pandoc.".to_string())
}

fn download_with_curl<F>(
    curl: &str,
    url: &str,
    dest: &Path,
    token: &CancelToken,
    mut on_percent: F,
) -> Result<(), String>
where
    F: FnMut(f64),
{
    token.check()?;

    let mut cmd = Command::new(curl);
    cmd.args(["-fSL", "--progress-bar", "-o"])
        .arg(dest)
        .arg(url)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Impossibile avviare curl: {}", e))?;
    let stderr_pipe = child.stderr.take();
    token.register_child(child)?;

    let mut last_err = String::new();
    let mut last_pct: f64 = -1.0;

    if let Some(err) = stderr_pipe {
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        thread::scope(|s| {
            s.spawn(move || read_stream_chunks(err, tx));
            for chunk in rx {
                let cleaned = clean_terminal_line(&chunk);
                if cleaned.is_empty() {
                    continue;
                }
                if let Some(pct) = parse_percent_from_line(&cleaned) {
                    if (pct - last_pct).abs() >= 1.0 || pct >= 100.0 {
                        last_pct = pct;
                        on_percent(pct);
                    }
                } else {
                    last_err = cleaned;
                }
            }
        });
    }

    let status = if let Some(mut child) = token.take_child() {
        child
            .wait()
            .map_err(|e| format!("Errore attesa download: {}", e))?
    } else {
        return Err(CANCELLED_ERROR.to_string());
    };

    if token.is_cancelled() {
        return Err(CANCELLED_ERROR.to_string());
    }

    if !status.success() {
        return Err(if last_err.is_empty() {
            format!("Download fallito (codice {}).", status.code().unwrap_or(-1))
        } else {
            format!("Download fallito: {}", last_err)
        });
    }

    if !dest.is_file() {
        return Err("File scaricato non trovato su disco.".to_string());
    }

    Ok(())
}

fn extract_binaries_from_zip(
    zip_path: &Path,
    dest_dir: &Path,
    targets: &[&str],
    token: &CancelToken,
) -> Result<(), String> {
    let file = File::open(zip_path)
        .map_err(|e| format!("Impossibile aprire archivio scaricato: {}", e))?;
    let mut archive = ZipArchive::new(BufReader::new(file))
        .map_err(|e| format!("Archivio ZIP non valido: {}", e))?;

    let mut found_count = 0usize;
    for i in 0..archive.len() {
        token.check()?;
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("Errore lettura voce ZIP: {}", e))?;
        if entry.is_dir() {
            continue;
        }
        let raw_name = entry.name().replace('\\', "/");
        let file_name = raw_name.rsplit('/').next().unwrap_or("");
        if let Some(matched) = targets
            .iter()
            .find(|t| file_name.eq_ignore_ascii_case(t))
        {
            let out_path = dest_dir.join(matched);
            let mut out_file = File::create(&out_path)
                .map_err(|e| format!("Impossibile creare {}: {}", matched, e))?;
            io::copy(&mut entry, &mut out_file)
                .map_err(|e| format!("Errore estrazione {}: {}", matched, e))?;
            out_file
                .flush()
                .map_err(|e| format!("Errore salvataggio {}: {}", matched, e))?;
            found_count += 1;
            if found_count == targets.len() {
                break;
            }
        }
    }

    if found_count == 0 {
        return Err("Nessun eseguibile atteso trovato nell'archivio ZIP.".to_string());
    }
    Ok(())
}

fn extract_binary_from_targz(
    archive_path: &Path,
    dest_dir: &Path,
    target_name: &str,
    token: &CancelToken,
) -> Result<(), String> {
    let file = File::open(archive_path)
        .map_err(|e| format!("Impossibile aprire archivio tar.gz: {}", e))?;
    let gz = flate2::read::GzDecoder::new(BufReader::new(file));
    let mut tar_archive = tar::Archive::new(gz);
    let entries = tar_archive
        .entries()
        .map_err(|e| format!("Archivio tar.gz non valido: {}", e))?;

    for entry in entries {
        token.check()?;
        let mut entry = entry.map_err(|e| format!("Errore voce tar.gz: {}", e))?;
        let path = entry
            .path()
            .map_err(|e| format!("Percorso tar.gz non valido: {}", e))?;
        if path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n == target_name)
        {
            let out_path = dest_dir.join(target_name);
            let mut out_file = File::create(&out_path)
                .map_err(|e| format!("Impossibile creare {}: {}", target_name, e))?;
            io::copy(&mut entry, &mut out_file)
                .map_err(|e| format!("Errore estrazione {}: {}", target_name, e))?;
            return Ok(());
        }
    }

    Err(format!(
        "Eseguibile '{}' non trovato nell'archivio tar.gz.",
        target_name
    ))
}

#[cfg(unix)]
fn set_executable_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(meta) = fs::metadata(path) {
        let mut perms = meta.permissions();
        perms.set_mode(0o755);
        let _ = fs::set_permissions(path, perms);
    }
}

#[cfg(not(unix))]
fn set_executable_permissions(_path: &Path) {}

fn read_stream_chunks<R: Read>(mut reader: R, tx: std::sync::mpsc::Sender<String>) {
    let mut buf = [0u8; 512];
    let mut pending = Vec::new();
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                for &b in &buf[..n] {
                    if b == b'\r' || b == b'\n' {
                        if !pending.is_empty() {
                            let s = String::from_utf8_lossy(&pending).to_string();
                            pending.clear();
                            if tx.send(s).is_err() {
                                return;
                            }
                        }
                    } else if pending.len() < 2048 {
                        pending.push(b);
                    }
                }
            }
            Err(_) => break,
        }
    }
    if !pending.is_empty() {
        let s = String::from_utf8_lossy(&pending).to_string();
        let _ = tx.send(s);
    }
}

fn clean_terminal_line(raw: &str) -> String {
    // Strip ANSI escape sequences and control chars
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                while let Some(nc) = chars.next() {
                    if ('@'..='~').contains(&nc) {
                        break;
                    }
                }
            }
        } else if !c.is_control() {
            out.push(c);
        }
    }
    out.trim().to_string()
}

pub fn parse_percent_from_line(line: &str) -> Option<f64> {
    let pct_idx = line.find('%')?;
    let prefix = &line[..pct_idx];
    let num_str: String = prefix
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_digit() || *c == '.' || *c == ',')
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    if num_str.is_empty() {
        return None;
    }
    let normalized = num_str.replace(',', ".");
    let val: f64 = normalized.parse().ok()?;
    if (0.0..=100.0).contains(&val) {
        Some(val)
    } else {
        None
    }
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max_chars.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    #[test]
    fn test_parse_percent_from_line() {
        assert_eq!(parse_percent_from_line("##### 42.5%"), Some(42.5));
        assert_eq!(parse_percent_from_line("100,0%"), Some(100.0));
        assert_eq!(parse_percent_from_line("Downloading 0%"), Some(0.0));
        assert_eq!(parse_percent_from_line("No percent here"), None);
        assert_eq!(parse_percent_from_line("150%"), None);
    }

    #[test]
    fn test_clean_terminal_line_strips_ansi() {
        let cleaned = clean_terminal_line("\x1b[32mInstalling\x1b[0m FFmpeg\r\n");
        assert_eq!(cleaned, "Installing FFmpeg");
    }

    #[test]
    fn test_extract_binaries_from_zip() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("omniconverter-eng-zip-{}", nanos));
        fs::create_dir_all(&dir).unwrap();

        let zip_path = dir.join("sample.zip");
        {
            let file = File::create(&zip_path).unwrap();
            let mut zip = ZipWriter::new(file);
            let opts = SimpleFileOptions::default();
            zip.start_file("ffmpeg-7.1-essentials/bin/ffmpeg.exe", opts)
                .unwrap();
            zip.write_all(b"fake-ffmpeg").unwrap();
            zip.start_file("ffmpeg-7.1-essentials/bin/ffprobe.exe", opts)
                .unwrap();
            zip.write_all(b"fake-ffprobe").unwrap();
            zip.start_file("ffmpeg-7.1-essentials/README.txt", opts)
                .unwrap();
            zip.write_all(b"readme").unwrap();
            zip.finish().unwrap();
        }

        let staging = dir.join("out");
        fs::create_dir_all(&staging).unwrap();
        let token = CancelToken::new();
        extract_binaries_from_zip(
            &zip_path,
            &staging,
            &["ffmpeg.exe", "ffprobe.exe"],
            &token,
        )
        .unwrap();

        assert_eq!(fs::read(staging.join("ffmpeg.exe")).unwrap(), b"fake-ffmpeg");
        assert_eq!(
            fs::read(staging.join("ffprobe.exe")).unwrap(),
            b"fake-ffprobe"
        );
        assert!(!staging.join("README.txt").exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_config_roundtrip_and_invalid_custom_path_rejected() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("omniconverter-eng-cfg-{}", nanos));
        let mgr = EngineManager::new(dir.clone());

        // Reject unknown engine
        assert!(mgr.set_custom_path("unknown_engine", None).is_err());

        // Reject nonexistent file
        assert!(mgr
            .set_custom_path("ffmpeg", Some(dir.join("missing.exe").to_string_lossy().into()))
            .is_err());

        // Clearing custom path succeeds
        assert!(mgr.set_custom_path("ffmpeg", None).is_ok());

        // List statuses always returns 6 engines with Core Rust first
        let statuses = mgr.list_engine_statuses();
        assert_eq!(statuses.len(), 6);
        assert_eq!(statuses[0].id, "rust");
        assert!(statuses[0].available);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    #[ignore = "Requires internet access; run manually with --ignored"]
    fn test_live_portable_pandoc_download_and_uninstall() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("omniconverter-live-pandoc-{}", nanos));
        let mgr = EngineManager::new(dir.clone());

        let mut stages = Vec::new();
        let mut saw_percent = false;
        let status = mgr
            .install_engine("pandoc", "portable", |p| {
                if p.percent.is_some() {
                    saw_percent = true;
                }
                if stages.last().map(String::as_str) != Some(p.stage.as_str()) {
                    stages.push(p.stage.clone());
                }
            })
            .expect("live portable pandoc install should succeed");

        assert!(status.available, "pandoc should be available");
        assert!(status.managed_installed, "pandoc should be managed");
        assert_eq!(status.source.as_deref(), Some("managed"));
        assert!(status.version.as_deref().unwrap_or("").to_lowercase().contains("pandoc"));
        assert!(saw_percent, "expected curl progress percentages");
        assert!(stages.contains(&"downloading".to_string()));
        assert!(stages.contains(&"extracting".to_string()));
        assert!(stages.contains(&"done".to_string()));

        // Now uninstall managed copy and confirm directory is removed
        let after = mgr.uninstall_managed("pandoc").unwrap();
        assert!(!after.managed_installed);
        assert!(!mgr.managed_engine_dir("pandoc").exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
