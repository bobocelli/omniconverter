use super::ConvertOptions;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
use serde::Serialize;
use std::fs::{self, File};
use std::io::{BufWriter, Cursor};
use std::path::Path;

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ImageComparisonPreview {
    pub before_data_url: String,
    pub after_data_url: String,
    pub orig_width: u32,
    pub orig_height: u32,
    pub out_width: u32,
    pub out_height: u32,
    pub orig_bytes: u64,
    pub out_bytes: u64,
    pub target_format: String,
    pub preview_note: Option<String>,
}

const SUPPORTED_IMAGE_INPUTS: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp", "tiff", "tif", "ico", "gif"];
const SUPPORTED_IMAGE_OUTPUTS: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp", "tiff", "ico", "gif"];

pub fn supports_pair(src: &str, dst: &str) -> bool {
    SUPPORTED_IMAGE_INPUTS.contains(&src) && SUPPORTED_IMAGE_OUTPUTS.contains(&dst)
}

fn parse_hex_rgb(hex: &str) -> [u8; 3] {
    let clean = hex.trim().trim_start_matches('#');
    if clean.len() == 6 {
        if let (Ok(r), Ok(g), Ok(b)) = (
            u8::from_str_radix(&clean[0..2], 16),
            u8::from_str_radix(&clean[2..4], 16),
            u8::from_str_radix(&clean[4..6], 16),
        ) {
            return [r, g, b];
        }
    }
    [255, 255, 255]
}

fn flatten_alpha(img: &DynamicImage, bg_rgb: [u8; 3]) -> DynamicImage {
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut out = RgbaImage::new(w, h);
    for (x, y, px) in rgba.enumerate_pixels() {
        let alpha = px[3] as f32 / 255.0;
        let inv = 1.0 - alpha;
        let r = (px[0] as f32 * alpha + bg_rgb[0] as f32 * inv).round().clamp(0.0, 255.0) as u8;
        let g = (px[1] as f32 * alpha + bg_rgb[1] as f32 * inv).round().clamp(0.0, 255.0) as u8;
        let b = (px[2] as f32 * alpha + bg_rgb[2] as f32 * inv).round().clamp(0.0, 255.0) as u8;
        out.put_pixel(x, y, Rgba([r, g, b, 255]));
    }
    DynamicImage::ImageRgba8(out)
}

fn apply_resize(img: DynamicImage, options: &ConvertOptions) -> DynamicImage {
    let (w, h) = (img.width(), img.height());
    if w == 0 || h == 0 {
        return img;
    }

    match options.image_resize_mode.as_str() {
        "maxWidth" => {
            let max_w = options.image_max_width.clamp(16, 16384);
            if w > max_w {
                let new_h = ((h as f64) * (max_w as f64 / w as f64)).round().max(1.0) as u32;
                return img.resize_exact(max_w, new_h, FilterType::Lanczos3);
            }
            img
        }
        "scale" => {
            let pct = options.image_scale_percent.clamp(5, 400);
            if pct != 100 {
                let new_w = ((w as f64) * (pct as f64 / 100.0)).round().max(1.0) as u32;
                let new_h = ((h as f64) * (pct as f64 / 100.0)).round().max(1.0) as u32;
                return img.resize_exact(new_w, new_h, FilterType::Lanczos3);
            }
            img
        }
        _ => img,
    }
}

pub fn convert_image(
    input_path: &Path,
    output_path: &Path,
    target_ext: &str,
    options: &ConvertOptions,
) -> Result<(), String> {
    let reader = image::ImageReader::open(input_path)
        .map_err(|e| format!("Impossibile aprire l'immagine: {}", e))?
        .with_guessed_format()
        .map_err(|e| format!("Impossibile riconoscere il formato immagine: {}", e))?;

    let mut img = reader
        .decode()
        .map_err(|e| format!("Errore decodifica immagine: {}", e))?;

    img = apply_resize(img, options);

    match target_ext {
        "jpg" | "jpeg" => {
            let bg = parse_hex_rgb(&options.jpg_background);
            let rgb = flatten_alpha(&img, bg).to_rgb8();
            let file = File::create(output_path)
                .map_err(|e| format!("Impossibile creare il file di output: {}", e))?;
            let mut writer = BufWriter::new(file);
            let quality = options.image_quality.clamp(10, 100);
            let mut encoder = JpegEncoder::new_with_quality(&mut writer, quality);
            encoder
                .encode_image(&rgb)
                .map_err(|e| format!("Errore salvataggio JPG: {}", e))?;
        }
        "png" => {
            img.save_with_format(output_path, ImageFormat::Png)
                .map_err(|e| format!("Errore salvataggio PNG: {}", e))?;
        }
        "webp" => {
            img.save_with_format(output_path, ImageFormat::WebP)
                .map_err(|e| format!("Errore salvataggio WebP: {}", e))?;
        }
        "bmp" => {
            let bg = parse_hex_rgb(&options.jpg_background);
            let rgb = flatten_alpha(&img, bg).to_rgb8();
            rgb.save_with_format(output_path, ImageFormat::Bmp)
                .map_err(|e| format!("Errore salvataggio BMP: {}", e))?;
        }
        "tiff" | "tif" => {
            img.save_with_format(output_path, ImageFormat::Tiff)
                .map_err(|e| format!("Errore salvataggio TIFF: {}", e))?;
        }
        "ico" => {
            let resized = if img.width() > 256 || img.height() > 256 {
                img.resize(256, 256, FilterType::Lanczos3)
            } else {
                img
            };
            resized
                .save_with_format(output_path, ImageFormat::Ico)
                .map_err(|e| format!("Errore salvataggio ICO: {}", e))?;
        }
        "gif" => {
            img.save_with_format(output_path, ImageFormat::Gif)
                .map_err(|e| format!("Errore salvataggio GIF: {}", e))?;
        }
        other => {
            return Err(format!("Formato immagine di destinazione non supportato: {}", other));
        }
    }

    Ok(())
}

/// Fast resized JPEG thumbnail (128px) for any Rust-supported image up to 40 MB.
pub fn generate_thumbnail_bytes(path: &Path, fmt: &str, size_bytes: u64) -> Option<Vec<u8>> {
    if size_bytes == 0 || size_bytes > 40 * 1024 * 1024 || !SUPPORTED_IMAGE_INPUTS.contains(&fmt) {
        return None;
    }
    let reader = image::ImageReader::open(path).ok()?.with_guessed_format().ok()?;
    let img = reader.decode().ok()?;
    let thumb = img.thumbnail(144, 144);
    let rgb = flatten_alpha(&thumb, [255, 255, 255]).to_rgb8();
    let mut buf = Cursor::new(Vec::new());
    let mut encoder = JpegEncoder::new_with_quality(&mut buf, 78);
    encoder.encode_image(&rgb).ok()?;
    Some(buf.into_inner())
}

fn encode_display_png(img: &DynamicImage, max_dim: u32) -> Result<Vec<u8>, String> {
    let display = if img.width() > max_dim || img.height() > max_dim {
        img.resize(max_dim, max_dim, FilterType::Lanczos3)
    } else {
        img.clone()
    };
    let mut buf = Cursor::new(Vec::new());
    display
        .write_to(&mut buf, ImageFormat::Png)
        .map_err(|e| format!("Errore codifica anteprima PNG: {}", e))?;
    Ok(buf.into_inner())
}

/// Generate a live Before/After comparison preview in memory for Rust-supported images.
pub fn generate_comparison_preview(
    input_path: &Path,
    target_ext: &str,
    options: &ConvertOptions,
    encode_b64: fn(&[u8]) -> String,
) -> Result<ImageComparisonPreview, String> {
    let clean_target = target_ext.trim().trim_start_matches('.').to_ascii_lowercase();
    let orig_bytes = fs::metadata(input_path)
        .map(|m| m.len())
        .map_err(|e| format!("Impossibile leggere il file immagine: {}", e))?;

    if orig_bytes > 60 * 1024 * 1024 {
        return Err("Immagine troppo grande per l'anteprima istantanea (max 60 MB).".into());
    }

    let reader = image::ImageReader::open(input_path)
        .map_err(|e| format!("Impossibile aprire l'immagine: {}", e))?
        .with_guessed_format()
        .map_err(|e| format!("Formato immagine non riconosciuto per l'anteprima: {}", e))?;

    let orig_img = reader
        .decode()
        .map_err(|e| format!("Errore decodifica immagine: {}", e))?;

    let (orig_width, orig_height) = (orig_img.width(), orig_img.height());

    // Build "Before" preview (lossless PNG, capped at 1280px for smooth UI rendering)
    let before_png = encode_display_png(&orig_img, 1280)?;
    let before_data_url = format!("data:image/png;base64,{}", encode_b64(&before_png));

    // Apply resize exactly like convert_image
    let mut converted = apply_resize(orig_img, options);
    let mut preview_note: Option<String> = None;

    // Encode target format into memory to measure exact output size and artifacts
    let (out_buf, native_mime): (Vec<u8>, Option<&str>) = match clean_target.as_str() {
        "jpg" | "jpeg" => {
            let bg = parse_hex_rgb(&options.jpg_background);
            let rgb = flatten_alpha(&converted, bg).to_rgb8();
            let quality = options.image_quality.clamp(10, 100);
            let mut buf = Cursor::new(Vec::new());
            let mut encoder = JpegEncoder::new_with_quality(&mut buf, quality);
            encoder
                .encode_image(&rgb)
                .map_err(|e| format!("Errore anteprima JPG: {}", e))?;
            (buf.into_inner(), Some("image/jpeg"))
        }
        "png" => {
            let mut buf = Cursor::new(Vec::new());
            converted
                .write_to(&mut buf, ImageFormat::Png)
                .map_err(|e| format!("Errore anteprima PNG: {}", e))?;
            (buf.into_inner(), Some("image/png"))
        }
        "webp" => {
            let mut buf = Cursor::new(Vec::new());
            converted
                .write_to(&mut buf, ImageFormat::WebP)
                .map_err(|e| format!("Errore anteprima WebP: {}", e))?;
            (buf.into_inner(), Some("image/webp"))
        }
        "gif" => {
            let mut buf = Cursor::new(Vec::new());
            converted
                .write_to(&mut buf, ImageFormat::Gif)
                .map_err(|e| format!("Errore anteprima GIF: {}", e))?;
            (buf.into_inner(), Some("image/gif"))
        }
        "bmp" => {
            let bg = parse_hex_rgb(&options.jpg_background);
            let rgb = flatten_alpha(&converted, bg).to_rgb8();
            let mut buf = Cursor::new(Vec::new());
            rgb.write_to(&mut buf, ImageFormat::Bmp)
                .map_err(|e| format!("Errore anteprima BMP: {}", e))?;
            (buf.into_inner(), None)
        }
        "tiff" | "tif" => {
            let mut buf = Cursor::new(Vec::new());
            converted
                .write_to(&mut buf, ImageFormat::Tiff)
                .map_err(|e| format!("Errore anteprima TIFF: {}", e))?;
            (buf.into_inner(), None)
        }
        "ico" => {
            if converted.width() > 256 || converted.height() > 256 {
                converted = converted.resize(256, 256, FilterType::Lanczos3);
            }
            let mut buf = Cursor::new(Vec::new());
            converted
                .write_to(&mut buf, ImageFormat::Ico)
                .map_err(|e| format!("Errore anteprima ICO: {}", e))?;
            (buf.into_inner(), None)
        }
        "pdf" => {
            let bg = parse_hex_rgb(&options.jpg_background);
            let rgb = flatten_alpha(&converted, bg).to_rgb8();
            let quality = match options.pdf_compression.as_str() {
                "none" => 96,
                "strong" => 65,
                _ => 84,
            };
            let mut buf = Cursor::new(Vec::new());
            let mut encoder = JpegEncoder::new_with_quality(&mut buf, quality);
            encoder
                .encode_image(&rgb)
                .map_err(|e| format!("Errore anteprima PDF: {}", e))?;
            preview_note = Some("Anteprima della pagina immagine inclusa nel PDF".into());
            (buf.into_inner(), Some("image/jpeg"))
        }
        other => {
            return Err(format!(
                "Anteprima Prima/Dopo non disponibile per il formato {}.",
                other.to_uppercase()
            ));
        }
    };

    let (out_width, out_height) = (converted.width(), converted.height());
    let out_bytes = out_buf.len() as u64;

    // For web-native formats under 2.5 MB, serve the exact encoded bytes so compression artifacts are 100% real.
    // Otherwise decode the encoded buffer (preserving artifacts) and downscale to 1280px PNG for display.
    let after_data_url = if let Some(mime) = native_mime {
        if out_buf.len() <= 2_500_000 {
            format!("data:{};base64,{}", mime, encode_b64(&out_buf))
        } else {
            let decoded = image::load_from_memory(&out_buf).unwrap_or(converted);
            let png = encode_display_png(&decoded, 1280)?;
            format!("data:image/png;base64,{}", encode_b64(&png))
        }
    } else {
        let decoded = image::load_from_memory(&out_buf).unwrap_or(converted);
        let png = encode_display_png(&decoded, 1280)?;
        format!("data:image/png;base64,{}", encode_b64(&png))
    };

    Ok(ImageComparisonPreview {
        before_data_url,
        after_data_url,
        orig_width,
        orig_height,
        out_width,
        out_height,
        orig_bytes,
        out_bytes,
        target_format: clean_target,
        preview_note,
    })
}
