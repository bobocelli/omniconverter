pub mod archives;
pub mod cancel;
pub mod data;
pub mod documents;
pub mod images;
pub mod media;

use cancel::{CancelToken, JobRegistry, CANCELLED_ERROR};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

fn default_video_preset() -> String {
    "balanced".to_string()
}

fn default_video_resolution() -> String {
    "original".to_string()
}

fn default_audio_bitrate() -> String {
    "192k".to_string()
}

fn default_pdf_compression() -> String {
    "balanced".to_string()
}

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
    pub strip_metadata: bool,
    pub jpg_background: String,
    #[serde(default = "default_video_preset")]
    pub video_preset: String,
    #[serde(default = "default_video_resolution")]
    pub video_resolution: String,
    #[serde(default)]
    pub video_target_mb: Option<f64>,
    #[serde(default)]
    pub stream_copy: bool,
    #[serde(default = "default_audio_bitrate")]
    pub audio_bitrate: String,
    #[serde(default)]
    pub media_trim_start: Option<f64>,
    #[serde(default)]
    pub media_trim_end: Option<f64>,
    pub data_pretty_print: bool,
    pub csv_delimiter: String,
    #[serde(default = "default_pdf_compression")]
    pub pdf_compression: String,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConvertRequest {
    #[serde(default)]
    pub item_id: Option<String>,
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
    resolve_output_path_with_reserved(input_path, target_ext, options, None)
}

pub fn resolve_output_path_with_reserved(
    input_path: &Path,
    target_ext: &str,
    options: &ConvertOptions,
    reserved: Option<&HashSet<PathBuf>>,
) -> Result<(PathBuf, bool), String> {
    let raw_stem = input_path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "Nome file di input non valido.".to_string())?;
    let stem = raw_stem
        .strip_suffix(".tar")
        .unwrap_or(raw_stem);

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

    let raw_clean_ext = target_ext.trim().trim_start_matches('.').to_ascii_lowercase();
    let clean_ext = if raw_clean_ext == "gz" || raw_clean_ext == "tgz" {
        "tar.gz".to_string()
    } else {
        raw_clean_ext
    };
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

    let is_taken = |p: &Path| p.exists() || reserved.is_some_and(|set| set.contains(p));

    if is_taken(&candidate) {
        match options.overwrite_policy.as_str() {
            "skip" => return Ok((candidate, true)),
            "overwrite" => return Ok((candidate, false)),
            _ => {
                let suffix = if options.filename_suffix.is_empty() {
                    "_converted"
                } else {
                    options.filename_suffix.as_str()
                };
                for idx in 2..=999 {
                    let numbered = target_dir.join(format!("{}{}_{}.{}", stem, suffix, idx, clean_ext));
                    if !is_taken(&numbered) {
                        candidate = numbered;
                        break;
                    }
                }
            }
        }
    }

    Ok((candidate, false))
}

struct OutputReservationGuard<'a> {
    registry: Option<&'a JobRegistry>,
    path: PathBuf,
}

impl Drop for OutputReservationGuard<'_> {
    fn drop(&mut self) {
        if let Some(reg) = self.registry {
            reg.release_output_path(&self.path);
        }
    }
}

#[allow(dead_code)]
pub fn execute_conversion_with_progress<F>(
    req: &ConvertRequest,
    on_progress: F,
) -> Result<ConvertResult, String>
where
    F: FnMut(u8),
{
    let token = CancelToken::new();
    execute_conversion_with_progress_and_cancel(req, &token, None, on_progress)
}

pub fn execute_conversion_with_progress_and_cancel<F>(
    req: &ConvertRequest,
    token: &CancelToken,
    registry: Option<&JobRegistry>,
    mut on_progress: F,
) -> Result<ConvertResult, String>
where
    F: FnMut(u8),
{
    token.check()?;

    let start = Instant::now();
    let input_path = Path::new(&req.input_path);
    if !input_path.exists() {
        return Err("Il file di origine non esiste più su disco.".to_string());
    }

    let input_bytes = fs::metadata(input_path).map(|m| m.len()).unwrap_or(0);
    let src = req.source_format.to_ascii_lowercase();
    let dst = req.target_format.to_ascii_lowercase();

    let (output_path, should_skip) = if let Some(reg) = registry {
        reg.reserve_output_path(|reserved| {
            resolve_output_path_with_reserved(input_path, &dst, &req.options, Some(reserved))
        })?
    } else {
        resolve_output_path(input_path, &dst, &req.options)?
    };

    let _reservation_guard = if !should_skip {
        Some(OutputReservationGuard {
            registry,
            path: output_path.clone(),
        })
    } else {
        None
    };

    if should_skip {
        on_progress(100);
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

    let engine_res: Result<&'static str, String> = if images::supports_pair(&src, &dst) {
        token.check()?;
        on_progress(25);
        images::convert_image(input_path, &output_path, &dst, &req.options)?;
        token.check()?;
        on_progress(100);
        Ok("Core Rust (Image)")
    } else if data::supports_pair(&src, &dst) {
        token.check()?;
        on_progress(25);
        data::convert_data(input_path, &output_path, &src, &dst, &req.options)?;
        token.check()?;
        on_progress(100);
        Ok("Core Rust (Data)")
    } else if media::supports_pair(&src, &dst) {
        media::convert_media(
            input_path,
            &output_path,
            &src,
            &dst,
            &req.options,
            token,
            on_progress,
        )?;
        Ok("FFmpeg")
    } else if archives::supports_pair(&src, &dst) {
        archives::convert_archive(input_path, &output_path, &src, &dst, token, on_progress)
    } else if documents::supports_pair(&src, &dst) {
        documents::convert_document(
            input_path,
            &output_path,
            &src,
            &dst,
            &req.options,
            token,
            on_progress,
        )
    } else {
        Err(format!(
            "Conversione {} → {} non supportata.",
            src.to_uppercase(),
            dst.to_uppercase()
        ))
    };

    let engine_used = match engine_res {
        Ok(eng) => eng,
        Err(err) => {
            if token.is_cancelled() || err == CANCELLED_ERROR {
                let _ = fs::remove_file(&output_path);
                return Err(CANCELLED_ERROR.to_string());
            }
            return Err(err);
        }
    };

    if token.is_cancelled() {
        let _ = fs::remove_file(&output_path);
        return Err(CANCELLED_ERROR.to_string());
    }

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

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};
    use std::process::Command;

    fn base_options(out_dir: &Path) -> ConvertOptions {
        ConvertOptions {
            output_mode: "custom".into(),
            custom_output_dir: out_dir.to_string_lossy().to_string(),
            overwrite_policy: "overwrite".into(),
            filename_suffix: "_converted".into(),
            image_quality: 82,
            image_resize_mode: "original".into(),
            image_max_width: 150,
            image_scale_percent: 50,
            strip_metadata: true,
            jpg_background: "#ffffff".into(),
            video_preset: "fast".into(),
            video_resolution: "original".into(),
            video_target_mb: None,
            stream_copy: false,
            audio_bitrate: "128k".into(),
            media_trim_start: None,
            media_trim_end: None,
            data_pretty_print: true,
            csv_delimiter: ";".into(),
            pdf_compression: "balanced".into(),
        }
    }

    #[test]
    fn test_image_conversions_end_to_end() {
        let dir = std::env::temp_dir().join("omniconverter_test_images");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Create a real 320x200 RGBA PNG with semi-transparent pixels
        let mut img = RgbaImage::new(320, 200);
        for (x, y, px) in img.enumerate_pixels_mut() {
            *px = Rgba([(x % 255) as u8, (y % 255) as u8, 180, if x < 160 { 255 } else { 128 }]);
        }
        let png_path = dir.join("sample.png");
        img.save(&png_path).unwrap();

        // 1. PNG -> JPG with maxWidth 150
        let mut opts = base_options(&dir);
        opts.image_resize_mode = "maxWidth".into();
        let res_jpg = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: Some("img1".into()),
                input_path: png_path.to_string_lossy().to_string(),
                source_format: "png".into(),
                target_format: "jpg".into(),
                category: "image".into(),
                options: opts,
            },
            |_| {},
        )
        .expect("PNG -> JPG failed");
        assert!(res_jpg.output_bytes > 0);
        let decoded_jpg = image::open(&res_jpg.output_path).expect("Invalid JPG output");
        assert_eq!(decoded_jpg.width(), 150);

        // 2. PNG -> WebP, ICO (auto <=256), BMP, TIFF, GIF
        for fmt in ["webp", "ico", "bmp", "tiff", "gif"] {
            let res = execute_conversion_with_progress(
                &ConvertRequest {
                    item_id: None,
                    input_path: png_path.to_string_lossy().to_string(),
                    source_format: "png".into(),
                    target_format: fmt.into(),
                    category: "image".into(),
                    options: base_options(&dir),
                },
                |_| {},
            )
            .unwrap_or_else(|e| panic!("PNG -> {} failed: {}", fmt, e));
            assert!(res.output_bytes > 0);
            let decoded = image::open(&res.output_path)
                .unwrap_or_else(|e| panic!("Invalid {} output: {}", fmt, e));
            if fmt == "ico" {
                assert!(decoded.width() <= 256 && decoded.height() <= 256);
            }
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_data_conversions_roundtrip() {
        let dir = std::env::temp_dir().join("omniconverter_test_data");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let json_path = dir.join("sample.json");
        fs::write(
            &json_path,
            r#"[{"name":"Alice","age":30,"active":true},{"name":"Bob","age":25,"active":false}]"#,
        )
        .unwrap();

        // JSON -> YAML -> TOML -> JSON
        let yaml_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: None,
                input_path: json_path.to_string_lossy().to_string(),
                source_format: "json".into(),
                target_format: "yaml".into(),
                category: "data".into(),
                options: base_options(&dir),
            },
            |_| {},
        )
        .expect("JSON -> YAML failed");
        assert!(yaml_res.output_bytes > 0);

        let toml_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: None,
                input_path: yaml_res.output_path.clone(),
                source_format: "yaml".into(),
                target_format: "toml".into(),
                category: "data".into(),
                options: base_options(&dir),
            },
            |_| {},
        )
        .expect("YAML -> TOML failed");
        assert!(toml_res.output_bytes > 0);

        // JSON -> CSV (with ';' delimiter) -> XML -> JSON
        let csv_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: None,
                input_path: json_path.to_string_lossy().to_string(),
                source_format: "json".into(),
                target_format: "csv".into(),
                category: "data".into(),
                options: base_options(&dir),
            },
            |_| {},
        )
        .expect("JSON -> CSV failed");
        let csv_text = fs::read_to_string(&csv_res.output_path).unwrap();
        assert!(csv_text.contains("Alice") && csv_text.contains(';'));

        let xml_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: None,
                input_path: csv_res.output_path.clone(),
                source_format: "csv".into(),
                target_format: "xml".into(),
                category: "data".into(),
                options: base_options(&dir),
            },
            |_| {},
        )
        .expect("CSV -> XML failed");
        let xml_text = fs::read_to_string(&xml_res.output_path).unwrap();
        assert!(xml_text.contains("<name>Alice</name>"));

        let back_json = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: None,
                input_path: xml_res.output_path.clone(),
                source_format: "xml".into(),
                target_format: "json".into(),
                category: "data".into(),
                options: base_options(&dir),
            },
            |_| {},
        )
        .expect("XML -> JSON failed");
        let parsed: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&back_json.output_path).unwrap()).unwrap();
        assert!(parsed.to_string().contains("Alice"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_ffmpeg_media_conversions() {
        let Some(ffmpeg) = media::find_ffmpeg() else {
            eprintln!("Skipping FFmpeg test: ffmpeg binary not found");
            return;
        };

        let dir = std::env::temp_dir().join("omniconverter_test_media");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Generate a real 1.5s synthetic MP4 with video + audio
        let mp4_path = dir.join("clip.mp4");
        let synth = Command::new(&ffmpeg)
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=1.5:size=320x240:rate=24",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=1.5",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(&mp4_path)
            .output()
            .expect("Failed to generate synthetic test MP4");
        assert!(synth.status.success(), "FFmpeg synthetic clip failed");

        // 1. MP4 -> MP3 audio extraction with real progress
        let mut progress_steps = Vec::new();
        let mp3_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: Some("vid1".into()),
                input_path: mp4_path.to_string_lossy().to_string(),
                source_format: "mp4".into(),
                target_format: "mp3".into(),
                category: "video".into(),
                options: base_options(&dir),
            },
            |p| progress_steps.push(p),
        )
        .expect("MP4 -> MP3 failed");
        assert!(mp3_res.output_bytes > 1000);
        assert!(progress_steps.contains(&100));

        // 2. MP4 -> MKV Stream Copy
        let mut copy_opts = base_options(&dir);
        copy_opts.stream_copy = true;
        let mkv_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: None,
                input_path: mp4_path.to_string_lossy().to_string(),
                source_format: "mp4".into(),
                target_format: "mkv".into(),
                category: "video".into(),
                options: copy_opts,
            },
            |_| {},
        )
        .expect("MP4 -> MKV stream copy failed");
        assert!(mkv_res.output_bytes > 1000);

        // 3. MP4 -> GIF (palette-based)
        let gif_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: None,
                input_path: mp4_path.to_string_lossy().to_string(),
                source_format: "mp4".into(),
                target_format: "gif".into(),
                category: "video".into(),
                options: base_options(&dir),
            },
            |_| {},
        )
        .expect("MP4 -> GIF failed");
        assert!(gif_res.output_bytes > 1000);

        // 4. MP4 -> MP4 target MB (Discord style)
        let mut discord_opts = base_options(&dir);
        discord_opts.video_target_mb = Some(1.0);
        discord_opts.video_resolution = "480p".into();
        discord_opts.overwrite_policy = "suffix".into();
        discord_opts.filename_suffix = "_discord".into();
        let disc_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: None,
                input_path: mp4_path.to_string_lossy().to_string(),
                source_format: "mp4".into(),
                target_format: "mp4".into(),
                category: "video".into(),
                options: discord_opts,
            },
            |_| {},
        )
        .expect("MP4 -> MP4 target MB failed");
        assert!(disc_res.output_bytes > 1000 && disc_res.output_bytes < 1_048_576);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_archive_conversions_roundtrip() {
        use std::io::{Read, Write};
        use zip::write::SimpleFileOptions;
        use zip::{CompressionMethod, ZipArchive, ZipWriter};

        let dir = std::env::temp_dir().join("omniconverter_test_archives");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Create a real ZIP with nested files
        let zip_path = dir.join("bundle.zip");
        {
            let f = fs::File::create(&zip_path).unwrap();
            let mut zw = ZipWriter::new(f);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            zw.start_file("hello.txt", opts).unwrap();
            zw.write_all(b"Ciao da OmniConverter!").unwrap();
            zw.start_file("sub/info.json", opts).unwrap();
            zw.write_all(br#"{"ok":true}"#).unwrap();
            zw.finish().unwrap();
        }

        // 1. ZIP -> TAR.GZ (id = "gz")
        let tgz_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: Some("arc1".into()),
                input_path: zip_path.to_string_lossy().to_string(),
                source_format: "zip".into(),
                target_format: "gz".into(),
                category: "archive".into(),
                options: base_options(&dir),
            },
            |_| {},
        )
        .expect("ZIP -> TAR.GZ failed");
        assert!(tgz_res.output_path.ends_with(".tar.gz"));
        assert!(tgz_res.output_bytes > 0);

        // 2. TAR.GZ -> TAR
        let tar_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: None,
                input_path: tgz_res.output_path.clone(),
                source_format: "gz".into(),
                target_format: "tar".into(),
                category: "archive".into(),
                options: base_options(&dir),
            },
            |_| {},
        )
        .expect("TAR.GZ -> TAR failed");
        assert!(tar_res.output_path.ends_with(".tar"));
        assert!(tar_res.output_bytes > 0);

        // 3. TAR -> ZIP (suffix so we don't overwrite original)
        let mut back_opts = base_options(&dir);
        back_opts.overwrite_policy = "suffix".into();
        back_opts.filename_suffix = "_roundtrip".into();
        let back_zip = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: None,
                input_path: tar_res.output_path.clone(),
                source_format: "tar".into(),
                target_format: "zip".into(),
                category: "archive".into(),
                options: back_opts,
            },
            |_| {},
        )
        .expect("TAR -> ZIP failed");

        // Verify contents survived the full ZIP -> TAR.GZ -> TAR -> ZIP roundtrip
        let f = fs::File::open(&back_zip.output_path).unwrap();
        let mut archive = ZipArchive::new(f).unwrap();
        let mut hello = String::new();
        archive.by_name("hello.txt").unwrap().read_to_string(&mut hello).unwrap();
        assert_eq!(hello, "Ciao da OmniConverter!");
        let mut info = String::new();
        archive.by_name("sub/info.json").unwrap().read_to_string(&mut info).unwrap();
        assert_eq!(info, r#"{"ok":true}"#);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_documents_and_image_to_pdf() {
        let dir = std::env::temp_dir().join("omniconverter_test_docs");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // 1. PNG -> PDF (native Rust)
        let mut img = RgbaImage::new(400, 300);
        for (x, y, px) in img.enumerate_pixels_mut() {
            *px = Rgba([(x % 255) as u8, (y % 255) as u8, 200, 255]);
        }
        let png_path = dir.join("slide.png");
        img.save(&png_path).unwrap();

        let pdf_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: Some("doc1".into()),
                input_path: png_path.to_string_lossy().to_string(),
                source_format: "png".into(),
                target_format: "pdf".into(),
                category: "image".into(),
                options: base_options(&dir),
            },
            |_| {},
        )
        .expect("PNG -> PDF failed");
        let pdf_bytes = fs::read(&pdf_res.output_path).unwrap();
        assert!(pdf_bytes.starts_with(b"%PDF-1.4"));
        assert!(pdf_bytes.ends_with(b"%%EOF\n"));
        assert!(pdf_res.output_bytes > 500);

        // 2. MD -> HTML -> TXT (native Rust)
        let md_path = dir.join("readme.md");
        fs::write(&md_path, "# Titolo Test\n\nCiao **mondo** da OmniConverter.\n").unwrap();

        let html_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: None,
                input_path: md_path.to_string_lossy().to_string(),
                source_format: "md".into(),
                target_format: "html".into(),
                category: "document".into(),
                options: base_options(&dir),
            },
            |_| {},
        )
        .expect("MD -> HTML failed");
        let html = fs::read_to_string(&html_res.output_path).unwrap();
        assert!(html.contains("<h1>Titolo Test</h1>"));
        assert!(html.contains("<strong>mondo</strong>"));

        let txt_res = execute_conversion_with_progress(
            &ConvertRequest {
                item_id: None,
                input_path: html_res.output_path.clone(),
                source_format: "html".into(),
                target_format: "txt".into(),
                category: "document".into(),
                options: base_options(&dir),
            },
            |_| {},
        )
        .expect("HTML -> TXT failed");
        let txt = fs::read_to_string(&txt_res.output_path).unwrap();
        assert!(txt.contains("Titolo Test"));
        assert!(txt.contains("Ciao mondo da OmniConverter."));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_cancel_token_kills_running_process() {
        use std::time::Duration;

        let token = CancelToken::new();
        let killer = token.clone();
        let start = Instant::now();

        let killer_thread = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(120));
            killer.cancel();
        });

        #[cfg(target_os = "windows")]
        let mut cmd = {
            let mut c = Command::new("ping");
            c.args(["-n", "10", "127.0.0.1"]);
            c
        };
        #[cfg(not(target_os = "windows"))]
        let mut cmd = {
            let mut c = Command::new("sleep");
            c.arg("10");
            c
        };

        let res = cancel::run_cancellable_command(&mut cmd, &token, "TestSleep");
        let _ = killer_thread.join();

        assert_eq!(res.unwrap_err(), CANCELLED_ERROR);
        assert!(
            start.elapsed() < Duration::from_secs(3),
            "Process should have been killed immediately"
        );
    }

    #[test]
    fn test_parallel_output_path_reservation() {
        let dir = std::env::temp_dir().join("omniconverter_test_reserve");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let input = dir.join("photo.png");
        fs::write(&input, b"fake").unwrap();

        let mut opts = base_options(&dir);
        opts.overwrite_policy = "suffix".into();
        opts.filename_suffix = "_converted".into();

        let reg = JobRegistry::default();
        let (p1, skip1) = reg
            .reserve_output_path(|res| {
                resolve_output_path_with_reserved(&input, "jpg", &opts, Some(res))
            })
            .unwrap();
        let (p2, skip2) = reg
            .reserve_output_path(|res| {
                resolve_output_path_with_reserved(&input, "jpg", &opts, Some(res))
            })
            .unwrap();

        assert!(!skip1 && !skip2);
        assert_ne!(p1, p2);
        assert!(p1.ends_with("photo_converted.jpg"));
        assert!(p2.ends_with("photo_converted_2.jpg"));

        reg.release_output_path(&p1);
        reg.release_output_path(&p2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_image_comparison_preview() {
        let dir = std::env::temp_dir().join("omniconverter_test_preview");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let mut img = RgbaImage::new(320, 200);
        for (x, y, px) in img.enumerate_pixels_mut() {
            *px = Rgba([(x % 255) as u8, (y % 255) as u8, 160, if x < 160 { 255 } else { 128 }]);
        }
        let png_path = dir.join("preview_sample.png");
        img.save(&png_path).unwrap();

        let mut opts = base_options(&dir);
        opts.image_quality = 75;
        opts.image_resize_mode = "maxWidth".into();
        opts.image_max_width = 160;
        opts.jpg_background = "#ffffff".into();

        let res = images::generate_comparison_preview(&png_path, "jpg", &opts, crate::encode_base64)
            .expect("Comparison preview JPG failed");
        assert_eq!(res.orig_width, 320);
        assert_eq!(res.orig_height, 200);
        assert_eq!(res.out_width, 160);
        assert_eq!(res.out_height, 100);
        assert!(res.orig_bytes > 0);
        assert!(res.out_bytes > 0);
        assert!(res.before_data_url.starts_with("data:image/png;base64,"));
        assert!(res.after_data_url.starts_with("data:image/jpeg;base64,"));

        // WebP preview
        opts.image_resize_mode = "original".into();
        let webp_res = images::generate_comparison_preview(&png_path, "webp", &opts, crate::encode_base64)
            .expect("Comparison preview WebP failed");
        assert_eq!(webp_res.out_width, 320);
        assert!(webp_res.after_data_url.starts_with("data:image/webp;base64,"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_media_trim_range_normalization() {
        // No trim
        assert!(media::resolve_trim_range(None, None, Some(60.0)).unwrap().is_none());
        assert!(media::resolve_trim_range(Some(0.0), None, Some(60.0)).unwrap().is_none());

        // Start + End
        let tr = media::resolve_trim_range(Some(10.0), Some(30.0), Some(60.0))
            .unwrap()
            .expect("Expected trim range");
        assert!((tr.start - 10.0).abs() < 1e-6);
        assert!((tr.duration.unwrap() - 20.0).abs() < 1e-6);
        assert!((media::effective_duration_secs(Some(&tr), Some(60.0)).unwrap() - 20.0).abs() < 1e-6);

        // Start only
        let tr2 = media::resolve_trim_range(Some(15.0), None, Some(60.0))
            .unwrap()
            .expect("Expected start-only trim");
        assert!((tr2.start - 15.0).abs() < 1e-6);
        assert!(tr2.duration.is_none());
        assert!((media::effective_duration_secs(Some(&tr2), Some(60.0)).unwrap() - 45.0).abs() < 1e-6);

        // Invalid: end <= start
        assert!(media::resolve_trim_range(Some(30.0), Some(20.0), Some(60.0)).is_err());
        assert!(media::resolve_trim_range(Some(10.0), Some(10.0), Some(60.0)).is_err());

        // Invalid: start >= total duration
        assert!(media::resolve_trim_range(Some(65.0), None, Some(60.0)).is_err());
    }
}
