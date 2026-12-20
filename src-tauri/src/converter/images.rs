use super::ConvertOptions;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
use std::fs::File;
use std::io::{BufWriter, Cursor};
use std::path::Path;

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
