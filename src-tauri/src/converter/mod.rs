pub mod data;
pub mod images;

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConvertOptions {
    pub output_mode: String,
    pub custom_output_dir: String,
    pub overwrite_policy: String,
    pub filename_suffix: String,
    pub image_quality: u8,
    pub image_resize_mode: String,
    pub image_max_width: u32,
    pub image_scale_percent: u32,
    #[allow(dead_code)]
    pub strip_metadata: bool,
    pub jpg_background: String,
    pub data_pretty_print: bool,
    pub csv_delimiter: String,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConvertRequest {
    pub input_path: String,
    pub source_format: String,
    pub target_format: String,
    #[allow(dead_code)]
    pub category: String,
    pub options: ConvertOptions,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConvertResult {
    pub output_path: String,
    pub input_bytes: u64,
    pub output_bytes: u64,
    pub elapsed_ms: u64,
    pub skipped: bool,
    pub engine_used: String,
}

pub fn resolve_output_path(
    input_path: &Path,
    target_ext: &str,
    options: &ConvertOptions,
) -> Result<(PathBuf, bool), String> {
    let stem = input_path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "Nome file di input non valido.".to_string())?;

    let target_dir = if options.output_mode == "custom" && !options.custom_output_dir.trim().is_empty() {
        let custom = PathBuf::from(&options.custom_output_dir);
        fs::create_dir_all(&custom)
            .map_err(|e| format!("Impossibile creare la cartella di output: {}", e))?;
        custom
    } else {
        input_path
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| PathBuf::from("."))
    };

    let clean_ext = target_ext.trim().trim_start_matches('.').to_ascii_lowercase();
    let base_name = if options.overwrite_policy == "suffix" {
        let suffix = if options.filename_suffix.is_empty() {
            "_converted"
        } else {
            options.filename_suffix.as_str()
        };
        format!("{}{}.{}", stem, suffix, clean_ext)
    } else {
        format!("{}.{}", stem, clean_ext)
    };

    let mut candidate = target_dir.join(&base_name);

    if candidate == input_path {
        candidate = target_dir.join(format!("{}_converted.{}", stem, clean_ext));
    }

    if candidate.exists() {
        match options.overwrite_policy.as_str() {
            "skip" => return Ok((candidate, true)),
            "overwrite" => return Ok((candidate, false)),
            _ => {
                // Find a non-colliding numbered path
                let suffix = if options.filename_suffix.is_empty() {
                    "_converted"
                } else {
                    options.filename_suffix.as_str()
                };
                for idx in 2..=999 {
                    let numbered = target_dir.join(format!("{}{}_{}.{}", stem, suffix, idx, clean_ext));
                    if !numbered.exists() {
                        candidate = numbered;
                        break;
                    }
                }
            }
        }
    }

    Ok((candidate, false))
}

pub fn execute_conversion(req: &ConvertRequest) -> Result<ConvertResult, String> {
    let start = Instant::now();
    let input_path = Path::new(&req.input_path);
    if !input_path.exists() {
        return Err("Il file di origine non esiste più su disco.".to_string());
    }

    let input_bytes = fs::metadata(input_path).map(|m| m.len()).unwrap_or(0);
    let src = req.source_format.to_ascii_lowercase();
    let dst = req.target_format.to_ascii_lowercase();

    let (output_path, should_skip) = resolve_output_path(input_path, &dst, &req.options)?;
    if should_skip {
        let existing_bytes = fs::metadata(&output_path).map(|m| m.len()).unwrap_or(0);
        return Ok(ConvertResult {
            output_path: output_path.to_string_lossy().to_string(),
            input_bytes,
            output_bytes: existing_bytes,
            elapsed_ms: start.elapsed().as_millis() as u64,
            skipped: true,
            engine_used: "Core Rust".to_string(),
        });
    }

    let engine_used = if images::supports_pair(&src, &dst) {
        images::convert_image(input_path, &output_path, &dst, &req.options)?;
        "Core Rust (Image)"
    } else if data::supports_pair(&src, &dst) {
        data::convert_data(input_path, &output_path, &src, &dst, &req.options)?;
        "Core Rust (Data)"
    } else {
        return Err(format!(
            "Conversione {} → {} non ancora collegata in Step 3 (Video/Audio/HEIC arrivano nello Step 4 con FFmpeg, PDF/Office nello Step 5).",
            src.to_uppercase(),
            dst.to_uppercase()
        ));
    };

    let output_bytes = fs::metadata(&output_path).map(|m| m.len()).unwrap_or(0);

    Ok(ConvertResult {
        output_path: output_path.to_string_lossy().to_string(),
        input_bytes,
        output_bytes,
        elapsed_ms: start.elapsed().as_millis() as u64,
        skipped: false,
        engine_used: engine_used.to_string(),
    })
}
