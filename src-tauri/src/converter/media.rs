use super::cancel::{CancelToken, CANCELLED_ERROR};
use super::ConvertOptions;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const VIDEO_FORMATS: &[&str] = &[
    "mp4", "mkv", "mov", "webm", "avi", "flv", "wmv", "ts", "mpeg", "mpg", "3gp", "m4v",
];
const AUDIO_FORMATS: &[&str] = &[
    "mp3", "wav", "flac", "ogg", "aac", "m4a", "opus", "wma", "aiff", "alac",
];
const EXTRA_IMAGE_FORMATS: &[&str] = &["heic", "heif", "avif", "png", "jpg", "jpeg", "webp", "bmp", "tiff", "gif"];

pub fn supports_pair(src: &str, dst: &str) -> bool {
    let src_is_video = VIDEO_FORMATS.contains(&src);
    let src_is_audio = AUDIO_FORMATS.contains(&src);
    let dst_is_video = VIDEO_FORMATS.contains(&dst);
    let dst_is_audio = AUDIO_FORMATS.contains(&dst);

    if (src_is_video || src_is_audio) && (dst_is_video || dst_is_audio || dst == "gif") {
        return true;
    }
    // Fallback for HEIC / AVIF image conversions via FFmpeg
    if (src == "heic" || src == "heif" || src == "avif" || dst == "avif")
        && EXTRA_IMAGE_FORMATS.contains(&src)
        && EXTRA_IMAGE_FORMATS.contains(&dst)
    {
        return true;
    }
    false
}

fn find_binary(candidates: &[&str]) -> Option<String> {
    for bin in candidates {
        let mut cmd = Command::new(bin);
        cmd.arg("-version")
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if let Ok(status) = cmd.status() {
            if status.success() {
                return Some((*bin).to_string());
            }
        }
    }
    None
}

pub fn find_ffmpeg() -> Option<String> {
    find_binary(&[
        "ffmpeg",
        "/opt/homebrew/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
    ])
}

pub fn find_ffprobe() -> Option<String> {
    find_binary(&[
        "ffprobe",
        "/opt/homebrew/bin/ffprobe",
        "/usr/local/bin/ffprobe",
    ])
}

fn probe_duration_secs(input_path: &Path) -> Option<f64> {
    let ffprobe = find_ffprobe()?;
    let mut cmd = Command::new(ffprobe);
    cmd.args([
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
    ])
    .arg(input_path);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let secs = s.parse::<f64>().ok()?;
    if secs.is_finite() && secs > 0.0 {
        Some(secs)
    } else {
        None
    }
}

fn parse_bitrate_kbps(br: &str) -> f64 {
    let clean = br.trim().trim_end_matches(|c: char| !c.is_ascii_digit());
    clean.parse::<f64>().unwrap_or(192.0)
}

fn scale_filter_for_resolution(res: &str) -> Option<&'static str> {
    match res {
        "2160p" => Some("scale=-2:'min(2160,ih)'"),
        "1080p" => Some("scale=-2:'min(1080,ih)'"),
        "720p" => Some("scale=-2:'min(720,ih)'"),
        "480p" => Some("scale=-2:'min(480,ih)'"),
        _ => None,
    }
}

pub fn convert_media<F>(
    input_path: &Path,
    output_path: &Path,
    src_ext: &str,
    dst_ext: &str,
    options: &ConvertOptions,
    token: &CancelToken,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u8),
{
    token.check()?;

    let ffmpeg = find_ffmpeg().ok_or_else(|| {
        "FFmpeg non trovato sul sistema. Installalo con `winget install Gyan.FFmpeg` (Windows) o `brew install ffmpeg` (macOS).".to_string()
    })?;

    let duration_secs = probe_duration_secs(input_path);
    token.check()?;
    let mut args: Vec<String> = vec![
        "-y".into(),
        "-i".into(),
        input_path.to_string_lossy().to_string(),
    ];

    if options.strip_metadata {
        args.push("-map_metadata".into());
        args.push("-1".into());
    }

    let dst_is_audio = AUDIO_FORMATS.contains(&dst_ext);
    let dst_is_video = VIDEO_FORMATS.contains(&dst_ext);
    let src_is_video = VIDEO_FORMATS.contains(&src_ext);

    if dst_ext == "gif" && src_is_video {
        let width = match options.video_resolution.as_str() {
            "480p" => 480,
            "720p" => 640,
            "1080p" => 800,
            _ => 540,
        };
        let vf = format!(
            "fps=12,scale={}:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse",
            width
        );
        args.extend(["-vf".into(), vf, "-loop".into(), "0".into()]);
    } else if dst_is_audio {
        args.push("-vn".into());
        let br = if options.audio_bitrate.is_empty() {
            "192k"
        } else {
            options.audio_bitrate.as_str()
        };
        match dst_ext {
            "mp3" => args.extend(["-c:a".into(), "libmp3lame".into(), "-b:a".into(), br.into()]),
            "wav" => args.extend(["-c:a".into(), "pcm_s16le".into()]),
            "flac" => args.extend(["-c:a".into(), "flac".into()]),
            "m4a" | "aac" => args.extend(["-c:a".into(), "aac".into(), "-b:a".into(), br.into()]),
            "ogg" => args.extend(["-c:a".into(), "libvorbis".into(), "-b:a".into(), br.into()]),
            "opus" => args.extend(["-c:a".into(), "libopus".into(), "-b:a".into(), br.into()]),
            _ => args.extend(["-b:a".into(), br.into()]),
        }
    } else if dst_is_video {
        let can_stream_copy = options.stream_copy
            && options.video_resolution == "original"
            && options.video_target_mb.is_none()
            && matches!(dst_ext, "mp4" | "mkv" | "mov");

        if can_stream_copy {
            args.extend(["-c".into(), "copy".into()]);
            if dst_ext == "mp4" || dst_ext == "mov" {
                args.extend(["-movflags".into(), "+faststart".into()]);
            }
        } else {
            if let Some(vf) = scale_filter_for_resolution(&options.video_resolution) {
                args.extend(["-vf".into(), vf.into()]);
            }

            let audio_br = if options.audio_bitrate.is_empty() {
                "192k"
            } else {
                options.audio_bitrate.as_str()
            };

            let (preset, crf) = match options.video_preset.as_str() {
                "fast" => ("veryfast", "26"),
                "quality" => ("slow", "18"),
                _ => ("medium", "23"),
            };

            match dst_ext {
                "webm" => {
                    args.extend([
                        "-c:v".into(),
                        "libvpx-vp9".into(),
                        "-crf".into(),
                        if options.video_preset == "quality" { "24" } else { "32" }.into(),
                        "-b:v".into(),
                        "0".into(),
                        "-c:a".into(),
                        "libopus".into(),
                        "-b:a".into(),
                        audio_br.into(),
                    ]);
                }
                "avi" => {
                    args.extend([
                        "-c:v".into(),
                        "mpeg4".into(),
                        "-q:v".into(),
                        "4".into(),
                        "-c:a".into(),
                        "libmp3lame".into(),
                        "-b:a".into(),
                        audio_br.into(),
                    ]);
                }
                _ => {
                    args.extend([
                        "-c:v".into(),
                        "libx264".into(),
                        "-preset".into(),
                        preset.into(),
                        "-pix_fmt".into(),
                        "yuv420p".into(),
                    ]);

                    if let (Some(target_mb), Some(dur)) = (options.video_target_mb, duration_secs) {
                        if target_mb > 0.1 && dur > 0.2 {
                            let audio_kbps = parse_bitrate_kbps(audio_br).min(128.0);
                            let total_kbps = (target_mb * 8192.0 * 0.94) / dur;
                            let video_kbps = (total_kbps - audio_kbps).max(120.0).round() as u32;
                            args.extend([
                                "-b:v".into(),
                                format!("{}k", video_kbps),
                                "-maxrate".into(),
                                format!("{}k", (video_kbps as f64 * 1.25).round() as u32),
                                "-bufsize".into(),
                                format!("{}k", video_kbps * 2),
                                "-c:a".into(),
                                "aac".into(),
                                "-b:a".into(),
                                format!("{}k", audio_kbps.round() as u32),
                            ]);
                        } else {
                            args.extend([
                                "-crf".into(),
                                crf.into(),
                                "-c:a".into(),
                                "aac".into(),
                                "-b:a".into(),
                                audio_br.into(),
                            ]);
                        }
                    } else {
                        args.extend([
                            "-crf".into(),
                            crf.into(),
                            "-c:a".into(),
                            "aac".into(),
                            "-b:a".into(),
                            audio_br.into(),
                        ]);
                    }

                    if dst_ext == "mp4" || dst_ext == "mov" {
                        args.extend(["-movflags".into(), "+faststart".into()]);
                    }
                }
            }
        }
    } else {
        // Image fallback (HEIC / AVIF via FFmpeg)
        if dst_ext == "jpg" || dst_ext == "jpeg" {
            let qscale = ((100u8.saturating_sub(options.image_quality.clamp(10, 100))) / 4 + 2).min(31);
            args.extend(["-frames:v".into(), "1".into(), "-q:v".into(), qscale.to_string()]);
        } else {
            args.extend(["-frames:v".into(), "1".into()]);
        }
    }

    args.extend([
        "-progress".into(),
        "pipe:1".into(),
        "-nostats".into(),
        "-v".into(),
        "error".into(),
        output_path.to_string_lossy().to_string(),
    ]);

    let mut cmd = Command::new(&ffmpeg);
    cmd.args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    token.check()?;

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Impossibile avviare FFmpeg: {}", e))?;

    let stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    token.register_child(child)?;

    let mut last_pct: u8 = 5;
    on_progress(last_pct);

    let mut stderr_buf = Vec::new();

    thread::scope(|s| {
        let stderr_handle = s.spawn(|| {
            let mut buf = Vec::new();
            if let Some(mut err) = stderr_pipe.take() {
                let _ = err.read_to_end(&mut buf);
            }
            buf
        });

        if let Some(stdout) = stdout_pipe {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                if token.is_cancelled() {
                    break;
                }
                if let Some(val) = line.strip_prefix("out_time_us=") {
                    if let (Ok(us), Some(dur)) = (val.trim().parse::<f64>(), duration_secs) {
                        if dur > 0.0 && us >= 0.0 {
                            let pct = ((us / 1_000_000.0 / dur) * 100.0)
                                .round()
                                .clamp(5.0, 99.0) as u8;
                            if pct > last_pct {
                                last_pct = pct;
                                on_progress(pct);
                            }
                        }
                    }
                } else if line.trim() == "progress=end" {
                    on_progress(99);
                }
            }
        }

        if let Ok(err_bytes) = stderr_handle.join() {
            stderr_buf = err_bytes;
        }
    });

    let status = if let Some(mut child) = token.take_child() {
        child
            .wait()
            .map_err(|e| format!("Errore attesa processo FFmpeg: {}", e))?
    } else {
        return Err(CANCELLED_ERROR.to_string());
    };

    if token.is_cancelled() {
        return Err(CANCELLED_ERROR.to_string());
    }

    if !status.success() {
        let stderr = String::from_utf8_lossy(&stderr_buf).trim().to_string();
        let brief = stderr
            .lines()
            .last()
            .unwrap_or("Errore durante la codifica FFmpeg")
            .to_string();
        return Err(format!("FFmpeg: {}", brief));
    }

    on_progress(100);
    Ok(())
}
