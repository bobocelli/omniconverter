mod converter;

use converter::cancel::JobRegistry;
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use tauri::Emitter;
use tauri_plugin_opener::OpenerExt;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const MAX_EXPANDED_FILES: usize = 200;
const MAX_INLINE_PREVIEW_BYTES: u64 = 512 * 1024;

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub path: String,
    pub name: String,
    pub stem: String,
    pub extension: String,
    pub detected_format: String,
    pub category: String,
    pub size_bytes: u64,
    pub parent_dir: String,
    pub exists: bool,
    pub preview_data_url: Option<String>,
    pub duration_secs: Option<f64>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub id: String,
    pub name: String,
    pub available: bool,
    pub version: Option<String>,
    pub role: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SystemCapabilities {
    pub os: String,
    pub arch: String,
    pub cpu_count: usize,
    pub engines: Vec<EngineStatus>,
}

fn normalize_ext(raw: &str) -> String {
    match raw.to_ascii_lowercase().as_str() {
        "jpeg" => "jpg".to_string(),
        "tif" => "tiff".to_string(),
        "yml" => "yaml".to_string(),
        "htm" => "html".to_string(),
        "markdown" => "md".to_string(),
        "m4v" => "mp4".to_string(),
        "heif" => "heic".to_string(),
        other => other.to_string(),
    }
}

fn sniff_magic_format(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let mut buf = [0u8; 32];
    let n = file.read(&mut buf).ok()?;
    if n < 4 {
        return None;
    }
    let header = &buf[..n];

    if header.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("png".into());
    }
    if header.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("jpg".into());
    }
    if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") {
        return Some("gif".into());
    }
    if n >= 12 && header.starts_with(b"RIFF") && &header[8..12] == b"WEBP" {
        return Some("webp".into());
    }
    if n >= 12 && header.starts_with(b"RIFF") && &header[8..12] == b"WAVE" {
        return Some("wav".into());
    }
    if n >= 12 && header.starts_with(b"RIFF") && &header[8..12] == b"AVI " {
        return Some("avi".into());
    }
    if header.starts_with(b"%PDF-") {
        return Some("pdf".into());
    }
    if header.starts_with(b"fLaC") {
        return Some("flac".into());
    }
    if header.starts_with(b"OggS") {
        return Some("ogg".into());
    }
    if header.starts_with(b"ID3") || (header[0] == 0xFF && (header[1] & 0xE0) == 0xE0) {
        return Some("mp3".into());
    }
    if header.starts_with(&[0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C]) {
        return Some("7z".into());
    }
    if header.starts_with(&[0x1F, 0x8B]) {
        return Some("gz".into());
    }
    if header.starts_with(b"BM") {
        return Some("bmp".into());
    }
    if header.starts_with(&[0x00, 0x00, 0x01, 0x00]) {
        return Some("ico".into());
    }
    if n >= 12 && &header[4..8] == b"ftyp" {
        let brand = &header[8..12];
        if brand == b"avif" || brand == b"avis" {
            return Some("avif".into());
        }
        if brand == b"heic" || brand == b"heix" || brand == b"mif1" || brand == b"hevc" {
            return Some("heic".into());
        }
        if brand == b"qt  " {
            return Some("mov".into());
        }
        if brand == b"M4A " {
            return Some("m4a".into());
        }
        return Some("mp4".into());
    }
    if header.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return Some("mkv".into());
    }
    if header.starts_with(b"PK\x03\x04") {
        return Some("zip".into());
    }
    None
}

fn categorize_format(fmt: &str) -> &'static str {
    match fmt {
        "png" | "jpg" | "webp" | "avif" | "heic" | "gif" | "svg" | "ico" | "bmp" | "tiff"
        | "psd" | "tga" | "raw" | "cr2" | "nef" | "arw" | "dng" => "image",
        "mp4" | "mkv" | "mov" | "webm" | "avi" | "flv" | "wmv" | "ts" | "mpeg" | "mpg"
        | "3gp" => "video",
        "mp3" | "wav" | "flac" | "ogg" | "aac" | "m4a" | "opus" | "wma" | "aiff" | "alac" => {
            "audio"
        }
        "pdf" | "docx" | "doc" | "odt" | "rtf" | "txt" | "md" | "html" | "epub" | "mobi"
        | "azw3" | "pptx" | "ppt" | "odp" | "tex" => "document",
        "json" | "yaml" | "toml" | "xml" | "csv" | "tsv" | "xlsx" | "xls" | "ods" | "ini"
        | "parquet" | "sqlite" => "data",
        "zip" | "7z" | "rar" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "iso" => "archive",
        "ttf" | "otf" | "woff" | "woff2" => "font",
        "obj" | "glb" | "gltf" | "stl" | "fbx" => "model3d",
        _ => "unknown",
    }
}

pub(crate) fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn build_inline_preview(path: &Path, fmt: &str, size_bytes: u64) -> Option<String> {
    if size_bytes == 0 {
        return None;
    }
    if fmt == "svg" && size_bytes <= MAX_INLINE_PREVIEW_BYTES {
        let bytes = fs::read(path).ok()?;
        return Some(format!("data:image/svg+xml;base64,{}", encode_base64(&bytes)));
    }
    if let Some(thumb_jpg) = converter::images::generate_thumbnail_bytes(path, fmt, size_bytes) {
        return Some(format!("data:image/jpeg;base64,{}", encode_base64(&thumb_jpg)));
    }
    if size_bytes <= MAX_INLINE_PREVIEW_BYTES && fmt == "avif" {
        let bytes = fs::read(path).ok()?;
        return Some(format!("data:image/avif;base64,{}", encode_base64(&bytes)));
    }
    None
}

fn inspect_single_file(path: &Path) -> FileInfo {
    let exists = path.exists();
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string_lossy().to_string());
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| name.clone());
    let raw_ext = path
        .extension()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let normalized_ext = normalize_ext(&raw_ext);

    let detected_format = if !normalized_ext.is_empty() && categorize_format(&normalized_ext) != "unknown" {
        normalized_ext.clone()
    } else if exists {
        sniff_magic_format(path).unwrap_or_else(|| normalized_ext.clone())
    } else {
        normalized_ext.clone()
    };

    let category = categorize_format(&detected_format).to_string();
    let size_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let parent_dir = path
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let duration_secs = if exists && (category == "video" || category == "audio") {
        converter::media::probe_duration_secs(path)
    } else {
        None
    };

    let preview_data_url = if exists && category == "image" {
        build_inline_preview(path, &detected_format, size_bytes)
    } else if exists && category == "video" {
        converter::media::generate_video_thumbnail_bytes(path, duration_secs)
            .map(|jpg| format!("data:image/jpeg;base64,{}", encode_base64(&jpg)))
    } else {
        None
    };

    FileInfo {
        path: path.to_string_lossy().to_string(),
        name,
        stem,
        extension: if raw_ext.is_empty() {
            detected_format.clone()
        } else {
            raw_ext
        },
        detected_format,
        category,
        size_bytes,
        parent_dir,
        exists,
        preview_data_url,
        duration_secs,
    }
}

fn is_ignored_entry(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    name.starts_with('.') || name.eq_ignore_ascii_case("Thumbs.db") || name.eq_ignore_ascii_case("desktop.ini")
}

fn collect_dir_files(dir: &Path, recursive: bool, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if out.len() >= MAX_EXPANDED_FILES {
            break;
        }
        let ep = entry.path();
        if is_ignored_entry(&ep) {
            continue;
        }
        if ep.is_file() {
            out.push(ep);
        } else if recursive && ep.is_dir() {
            collect_dir_files(&ep, true, out);
        }
    }
}

#[tauri::command]
fn inspect_files(paths: Vec<String>, recursive: Option<bool>) -> Vec<FileInfo> {
    let recurse = recursive.unwrap_or(false);
    let mut expanded: Vec<PathBuf> = Vec::new();
    for raw in paths {
        let p = PathBuf::from(&raw);
        if p.is_dir() {
            collect_dir_files(&p, recurse, &mut expanded);
        } else {
            expanded.push(p);
        }
        if expanded.len() >= MAX_EXPANDED_FILES {
            break;
        }
    }

    expanded.iter().map(|p| inspect_single_file(p)).collect()
}

fn probe_cli_version(candidates: &[&str], version_arg: &str) -> Option<String> {
    for bin in candidates {
        let mut cmd = Command::new(bin);
        cmd.arg(version_arg);
        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if let Ok(output) = cmd.output() {
            if output.status.success() {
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
                return Some(first_line.unwrap_or_else(|| "Disponibile".to_string()));
            }
        }
    }
    None
}

#[tauri::command]
fn get_system_capabilities() -> SystemCapabilities {
    let ffmpeg_ver = probe_cli_version(
        &[
            "ffmpeg",
            "/opt/homebrew/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
        ],
        "-version",
    )
    .map(|line| {
        line.split_whitespace()
            .take(3)
            .collect::<Vec<_>>()
            .join(" ")
    });

    let pandoc_ver = probe_cli_version(
        &[
            "pandoc",
            "/opt/homebrew/bin/pandoc",
            "/usr/local/bin/pandoc",
        ],
        "--version",
    );

    let magick_ver = probe_cli_version(
        &[
            "magick",
            "/opt/homebrew/bin/magick",
            "/usr/local/bin/magick",
        ],
        "-version",
    )
    .map(|line| {
        line.split_whitespace()
            .take(3)
            .collect::<Vec<_>>()
            .join(" ")
    });

    let soffice_ver = probe_cli_version(
        &[
            "soffice",
            "/Applications/LibreOffice.app/Contents/MacOS/soffice",
            "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
        ],
        "--version",
    );

    let sevenzip_ver = probe_cli_version(
        &[
            "7z",
            "/opt/homebrew/bin/7z",
            "/usr/local/bin/7z",
            "C:\\Program Files\\7-Zip\\7z.exe",
        ],
        "-h",
    )
    .map(|_| "7-Zip".to_string());

    let engines = vec![
        EngineStatus {
            id: "rust".into(),
            name: "Core Rust".into(),
            available: true,
            version: Some("Nativo".into()),
            role: "Immagini, Dati, Archivi".into(),
        },
        EngineStatus {
            id: "ffmpeg".into(),
            name: "FFmpeg".into(),
            available: ffmpeg_ver.is_some(),
            version: ffmpeg_ver,
            role: "Video & Audio".into(),
        },
        EngineStatus {
            id: "pandoc".into(),
            name: "Pandoc".into(),
            available: pandoc_ver.is_some(),
            version: pandoc_ver,
            role: "Documenti & Markdown".into(),
        },
        EngineStatus {
            id: "magick".into(),
            name: "ImageMagick".into(),
            available: magick_ver.is_some(),
            version: magick_ver,
            role: "RAW, PSD & Immagini Pro".into(),
        },
        EngineStatus {
            id: "soffice".into(),
            name: "LibreOffice".into(),
            available: soffice_ver.is_some(),
            version: soffice_ver,
            role: "Office (DOCX, XLSX, PPTX)".into(),
        },
        EngineStatus {
            id: "7z".into(),
            name: "7-Zip".into(),
            available: sevenzip_ver.is_some(),
            version: sevenzip_ver,
            role: "Archivi estesi".into(),
        },
    ];

    let cpu_count = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);

    SystemCapabilities {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        cpu_count,
        engines,
    }
}

#[tauri::command]
fn open_file_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.exists() {
        return Err("Il file selezionato non esiste più.".into());
    }
    app.opener()
        .open_path(&path, None::<&str>)
        .map_err(|e| format!("Impossibile aprire il file: {}", e))
}

#[tauri::command]
fn reveal_in_folder(path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.exists() {
        return Err("Il percorso selezionato non esiste più.".into());
    }

    #[cfg(target_os = "windows")]
    {
        let arg = if target.is_dir() {
            path
        } else {
            format!("/select,{}", path)
        };
        Command::new("explorer")
            .arg(arg)
            .spawn()
            .map_err(|e| format!("Impossibile aprire Esplora File: {}", e))?;
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        if target.is_file() {
            cmd.arg("-R");
        }
        cmd.arg(&path)
            .spawn()
            .map_err(|e| format!("Impossibile aprire Finder: {}", e))?;
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let dir = if target.is_dir() {
            target
        } else {
            target.parent().unwrap_or(&target).to_path_buf()
        };
        Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("Impossibile aprire la cartella: {}", e))?;
    }

    Ok(())
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ConversionProgressEvent {
    item_id: String,
    progress: u8,
}

struct JobUnregisterGuard {
    registry: Arc<JobRegistry>,
    job_id: String,
}

impl Drop for JobUnregisterGuard {
    fn drop(&mut self) {
        self.registry.unregister_job(&self.job_id);
    }
}

#[tauri::command]
async fn convert_file(
    app: tauri::AppHandle,
    registry: tauri::State<'_, Arc<JobRegistry>>,
    req: converter::ConvertRequest,
) -> Result<converter::ConvertResult, String> {
    let reg = Arc::clone(registry.inner());
    let job_id = req
        .item_id
        .clone()
        .unwrap_or_else(|| format!("anon-{}", req.input_path));
    let token = reg.register_job(job_id.clone());

    tauri::async_runtime::spawn_blocking(move || {
        let _guard = JobUnregisterGuard {
            registry: Arc::clone(&reg),
            job_id,
        };
        let item_id = req.item_id.clone();
        converter::execute_conversion_with_progress_and_cancel(
            &req,
            &token,
            Some(reg.as_ref()),
            |pct| {
                if let Some(ref id) = item_id {
                    let _ = app.emit(
                        "conversion-progress",
                        ConversionProgressEvent {
                            item_id: id.clone(),
                            progress: pct,
                        },
                    );
                }
            },
        )
    })
    .await
    .map_err(|e| format!("Errore thread di conversione: {}", e))?
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImagePreviewRequest {
    input_path: String,
    target_format: String,
    options: converter::ConvertOptions,
}

#[tauri::command]
async fn preview_image_comparison(
    req: ImagePreviewRequest,
) -> Result<converter::images::ImageComparisonPreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(&req.input_path);
        converter::images::generate_comparison_preview(
            &path,
            &req.target_format,
            &req.options,
            encode_base64,
        )
    })
    .await
    .map_err(|e| format!("Errore thread anteprima: {}", e))?
}

#[tauri::command]
fn cancel_conversion(
    registry: tauri::State<'_, Arc<JobRegistry>>,
    item_id: String,
) -> bool {
    registry.cancel_job(&item_id)
}

#[tauri::command]
fn cancel_all_conversions(registry: tauri::State<'_, Arc<JobRegistry>>) -> usize {
    registry.cancel_all()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let job_registry = Arc::new(JobRegistry::default());
    let exit_registry = Arc::clone(&job_registry);

    tauri::Builder::default()
        .manage(job_registry)
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            inspect_files,
            get_system_capabilities,
            open_file_path,
            reveal_in_folder,
            convert_file,
            preview_image_comparison,
            cancel_conversion,
            cancel_all_conversions
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(move |_app, event| {
            if let tauri::RunEvent::Exit = event {
                exit_registry.cancel_all();
            }
        });
}
