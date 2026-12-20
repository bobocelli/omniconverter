use super::cancel::{run_cancellable_command, CancelToken};
use super::ConvertOptions;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, Rgb, RgbImage};
use pulldown_cmark::{html as cmark_html, Event, Options as CmarkOptions, Parser, TagEnd};
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const RASTER_FOR_PDF: &[&str] = &["png", "jpg", "webp", "bmp", "tiff", "gif", "ico"];
const TEXT_NATIVE: &[&str] = &["md", "html", "txt"];
const PANDOC_FORMATS: &[&str] = &["docx", "odt", "rtf", "epub", "tex", "md", "html", "txt"];
const OFFICE_TO_PDF: &[&str] = &[
    "docx", "doc", "odt", "rtf", "pptx", "ppt", "odp", "xlsx", "xls", "ods", "html", "txt", "md",
];
const PDF_IMAGE_TARGETS: &[&str] = &["png", "jpg", "webp"];

pub fn supports_pair(src: &str, dst: &str) -> bool {
    // 1. Native Image -> PDF
    if RASTER_FOR_PDF.contains(&src) && dst == "pdf" {
        return true;
    }
    // 2. Native Markdown / HTML / TXT
    if TEXT_NATIVE.contains(&src) && TEXT_NATIVE.contains(&dst) {
        return true;
    }
    // 3. Office / Document -> PDF (LibreOffice)
    if OFFICE_TO_PDF.contains(&src) && dst == "pdf" {
        return true;
    }
    // 4. Pandoc document pairs
    if PANDOC_FORMATS.contains(&src) && PANDOC_FORMATS.contains(&dst) {
        return true;
    }
    // 5. PDF -> Image (ImageMagick)
    if src == "pdf" && PDF_IMAGE_TARGETS.contains(&dst) {
        return true;
    }
    false
}

fn find_cli(candidates: &[&str], check_arg: &str) -> Option<String> {
    for bin in candidates {
        let mut cmd = Command::new(bin);
        cmd.arg(check_arg);
        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                return Some(bin.to_string());
            }
        }
    }
    None
}

fn find_pandoc() -> Option<String> {
    find_cli(
        &[
            "pandoc",
            "/opt/homebrew/bin/pandoc",
            "/usr/local/bin/pandoc",
        ],
        "--version",
    )
}

fn find_soffice() -> Option<String> {
    find_cli(
        &[
            "soffice",
            "/Applications/LibreOffice.app/Contents/MacOS/soffice",
            "/opt/homebrew/bin/soffice",
            "/usr/local/bin/soffice",
            "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
            "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
        ],
        "--version",
    )
}

fn find_magick() -> Option<String> {
    find_cli(
        &[
            "magick",
            "/opt/homebrew/bin/magick",
            "/usr/local/bin/magick",
        ],
        "-version",
    )
}

fn parse_hex_rgb(hex: &str) -> [u8; 3] {
    let cleaned = hex.trim().trim_start_matches('#');
    if cleaned.len() == 6 {
        if let (Ok(r), Ok(g), Ok(b)) = (
            u8::from_str_radix(&cleaned[0..2], 16),
            u8::from_str_radix(&cleaned[2..4], 16),
            u8::from_str_radix(&cleaned[4..6], 16),
        ) {
            return [r, g, b];
        }
    }
    [255, 255, 255]
}

fn flatten_to_rgb(img: &DynamicImage, bg: [u8; 3]) -> RgbImage {
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut rgb = RgbImage::new(w, h);
    for (x, y, px) in rgba.enumerate_pixels() {
        let a = px[3] as f32 / 255.0;
        let inv = 1.0 - a;
        let r = (px[0] as f32 * a + bg[0] as f32 * inv).round() as u8;
        let g = (px[1] as f32 * a + bg[1] as f32 * inv).round() as u8;
        let b = (px[2] as f32 * a + bg[2] as f32 * inv).round() as u8;
        rgb.put_pixel(x, y, Rgb([r, g, b]));
    }
    rgb
}

/// Pure-Rust JPEG-in-PDF 1.4 writer: zero external dependencies, accurate xref table,
/// crisp aspect-ratio-preserving page MediaBox.
fn write_jpeg_pdf(jpeg_bytes: &[u8], img_w: u32, img_h: u32, output: &Path) -> Result<(), String> {
    // Scale page points cleanly to A4 width (595.28 pt) when wider, or preserve exact 72dpi size
    let w_f = img_w.max(1) as f64;
    let h_f = img_h.max(1) as f64;
    let scale = if w_f > 595.28 { 595.28 / w_f } else { 1.0 };
    let page_w = (w_f * scale).clamp(36.0, 14400.0);
    let page_h = (h_f * scale).clamp(36.0, 14400.0);

    let mut pdf: Vec<u8> = Vec::with_capacity(jpeg_bytes.len() + 2048);
    let mut offsets: Vec<usize> = Vec::with_capacity(6);

    pdf.extend_from_slice(b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

    // 1: Catalog
    offsets.push(pdf.len());
    pdf.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");

    // 2: Pages
    offsets.push(pdf.len());
    pdf.extend_from_slice(b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");

    // 3: Page
    offsets.push(pdf.len());
    let page_obj = format!(
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {:.2} {:.2}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
        page_w, page_h
    );
    pdf.extend_from_slice(page_obj.as_bytes());

    // 4: Image XObject (DCTDecode / JPEG)
    offsets.push(pdf.len());
    let img_header = format!(
        "4 0 obj\n<< /Type /XObject /Subtype /Image /Width {} /Height {} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n",
        img_w,
        img_h,
        jpeg_bytes.len()
    );
    pdf.extend_from_slice(img_header.as_bytes());
    pdf.extend_from_slice(jpeg_bytes);
    pdf.extend_from_slice(b"\nendstream\nendobj\n");

    // 5: Content stream
    offsets.push(pdf.len());
    let content = format!("q\n{:.2} 0 0 {:.2} 0 0 cm\n/Im0 Do\nQ\n", page_w, page_h);
    let content_obj = format!(
        "5 0 obj\n<< /Length {} >>\nstream\n{}endstream\nendobj\n",
        content.len(),
        content
    );
    pdf.extend_from_slice(content_obj.as_bytes());

    // Cross-reference table
    let xref_offset = pdf.len();
    pdf.extend_from_slice(format!("xref\n0 {}\n", offsets.len() + 1).as_bytes());
    pdf.extend_from_slice(b"0000000000 65535 f \n");
    for off in &offsets {
        pdf.extend_from_slice(format!("{:010} 00000 n \n", off).as_bytes());
    }

    let trailer = format!(
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
        offsets.len() + 1,
        xref_offset
    );
    pdf.extend_from_slice(trailer.as_bytes());

    fs::write(output, &pdf).map_err(|e| format!("Impossibile salvare il PDF: {}", e))
}

fn convert_image_to_pdf(input: &Path, output: &Path, options: &ConvertOptions) -> Result<(), String> {
    let mut img =
        image::open(input).map_err(|e| format!("Impossibile leggere l'immagine: {}", e))?;

    let (quality, max_dim_override): (u8, Option<u32>) = match options.pdf_compression.as_str() {
        "none" => (95, None),
        "strong" => (55, Some(1600)),
        _ => (options.image_quality.clamp(40, 95), None),
    };

    if let Some(max_w) = max_dim_override {
        let (w, h) = img.dimensions();
        if w > max_w {
            let new_h = ((h as f64) * (max_w as f64 / w as f64)).round().max(1.0) as u32;
            img = img.resize_exact(max_w, new_h, FilterType::Lanczos3);
        }
    }

    let bg = parse_hex_rgb(&options.jpg_background);
    let rgb = flatten_to_rgb(&img, bg);
    let (w, h) = rgb.dimensions();

    let mut jpeg_buf = Cursor::new(Vec::new());
    let mut encoder = JpegEncoder::new_with_quality(&mut jpeg_buf, quality);
    encoder
        .encode_image(&DynamicImage::ImageRgb8(rgb))
        .map_err(|e| format!("Errore codifica JPEG per PDF: {}", e))?;

    write_jpeg_pdf(&jpeg_buf.into_inner(), w, h, output)
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn wrap_html_document(title: &str, body: &str) -> String {
    format!(
        r#"<!doctype html>
<html lang="it">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>{}</title>
  <style>
    body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.65; max-width: 780px; margin: 40px auto; padding: 0 24px; color: #1e293b; }}
    pre, code {{ font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: #f1f5f9; border-radius: 6px; }}
    code {{ padding: 2px 5px; }}
    pre {{ padding: 14px 16px; overflow-x: auto; }}
    pre code {{ padding: 0; background: transparent; }}
    table {{ border-collapse: collapse; width: 100%; margin: 16px 0; }}
    th, td {{ border: 1px solid #cbd5e1; padding: 8px 12px; text-align: left; }}
    blockquote {{ border-left: 3px solid #94a3b8; margin: 16px 0; padding: 4px 16px; color: #475569; }}
  </style>
</head>
<body>
{}
</body>
</html>
"#,
        escape_html(title),
        body
    )
}

fn markdown_to_html(md: &str, title: &str) -> String {
    let mut opts = CmarkOptions::empty();
    opts.insert(CmarkOptions::ENABLE_TABLES);
    opts.insert(CmarkOptions::ENABLE_STRIKETHROUGH);
    opts.insert(CmarkOptions::ENABLE_TASKLISTS);
    let parser = Parser::new_ext(md, opts);
    let mut body = String::new();
    cmark_html::push_html(&mut body, parser);
    wrap_html_document(title, &body)
}

fn markdown_to_txt(md: &str) -> String {
    let parser = Parser::new(md);
    let mut out = String::new();
    for event in parser {
        match event {
            Event::Text(t) | Event::Code(t) => out.push_str(&t),
            Event::SoftBreak | Event::HardBreak => out.push('\n'),
            Event::End(
                TagEnd::Paragraph | TagEnd::Heading(_) | TagEnd::Item | TagEnd::CodeBlock,
            ) => out.push_str("\n\n"),
            _ => {}
        }
    }
    out.trim().to_string()
}

fn html_to_txt(html: &str) -> String {
    // Strip <script> and <style> blocks first (case-insensitive)
    let mut cleaned = String::with_capacity(html.len());
    let lower = html.to_ascii_lowercase();
    let mut idx = 0;
    while idx < html.len() {
        if lower[idx..].starts_with("<script") {
            if let Some(end) = lower[idx..].find("</script>") {
                idx += end + 9;
                continue;
            }
        }
        if lower[idx..].starts_with("<style") {
            if let Some(end) = lower[idx..].find("</style>") {
                idx += end + 8;
                continue;
            }
        }
        if let Some(ch) = html[idx..].chars().next() {
            cleaned.push(ch);
            idx += ch.len_utf8();
        } else {
            break;
        }
    }

    let mut out = String::with_capacity(cleaned.len());
    let mut in_tag = false;
    let mut tag_buf = String::new();
    for ch in cleaned.chars() {
        match ch {
            '<' => {
                in_tag = true;
                tag_buf.clear();
            }
            '>' if in_tag => {
                in_tag = false;
                let tag = tag_buf.trim().to_ascii_lowercase();
                if tag.starts_with("br")
                    || tag.starts_with("/p")
                    || tag.starts_with("/div")
                    || tag.starts_with("/h")
                    || tag.starts_with("/li")
                    || tag.starts_with("/tr")
                {
                    out.push('\n');
                }
            }
            _ if in_tag => tag_buf.push(ch),
            _ => out.push(ch),
        }
    }

    let decoded = out
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");

    decoded
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn txt_to_html(txt: &str, title: &str) -> String {
    let mut body = String::new();
    for para in txt.split("\n\n") {
        let trimmed = para.trim();
        if !trimmed.is_empty() {
            body.push_str("<p>");
            body.push_str(&escape_html(trimmed).replace('\n', "<br/>\n"));
            body.push_str("</p>\n");
        }
    }
    wrap_html_document(title, &body)
}

fn convert_text_native(input: &Path, output: &Path, src: &str, dst: &str) -> Result<(), String> {
    let raw = fs::read_to_string(input)
        .map_err(|e| format!("Impossibile leggere il file di testo UTF-8: {}", e))?;
    let title = input
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Documento");

    let rendered = match (src, dst) {
        ("md", "html") => markdown_to_html(&raw, title),
        ("md", "txt") => markdown_to_txt(&raw),
        ("html", "txt") => html_to_txt(&raw),
        ("html", "md") => html_to_txt(&raw),
        ("txt", "html") => txt_to_html(&raw, title),
        ("txt", "md") => raw,
        (a, b) if a == b => raw,
        _ => {
            return Err(format!(
                "Conversione testo {} → {} non supportata nativamente.",
                src.to_uppercase(),
                dst.to_uppercase()
            ))
        }
    };

    fs::write(output, rendered).map_err(|e| format!("Impossibile salvare il documento: {}", e))
}

fn convert_with_pandoc(
    input: &Path,
    output: &Path,
    src: &str,
    dst: &str,
    token: &CancelToken,
) -> Result<(), String> {
    token.check()?;
    let bin = find_pandoc().ok_or_else(|| {
        format!(
            "Per convertire {} → {} è necessario Pandoc (installabile da pandoc.org oppure con 'winget install JohnMacFarlane.Pandoc' / 'brew install pandoc').",
            src.to_uppercase(),
            dst.to_uppercase()
        )
    })?;

    let mut cmd = Command::new(bin);
    cmd.arg(input).arg("-o").arg(output);
    if dst == "html" {
        cmd.arg("--standalone");
    }
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let res = run_cancellable_command(&mut cmd, token, "Pandoc")?;
    if !res.status.success() {
        let stderr = String::from_utf8_lossy(&res.stderr);
        return Err(format!("Errore Pandoc: {}", stderr.trim()));
    }
    Ok(())
}

fn convert_with_soffice_to_pdf(
    input: &Path,
    output: &Path,
    src: &str,
    token: &CancelToken,
) -> Result<(), String> {
    token.check()?;
    let bin = find_soffice().ok_or_else(|| {
        format!(
            "Per convertire {} in PDF è necessario LibreOffice (installabile da libreoffice.org).",
            src.to_uppercase()
        )
    })?;

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let temp_dir = std::env::temp_dir().join(format!(
        "omniconverter_lo_{}_{}",
        std::process::id(),
        nanos
    ));
    fs::create_dir_all(&temp_dir)
        .map_err(|e| format!("Impossibile creare cartella temporanea LibreOffice: {}", e))?;

    // If source is Markdown, render to temporary HTML first so LibreOffice produces clean PDF
    let actual_input: PathBuf = if src == "md" {
        let md = fs::read_to_string(input)
            .map_err(|e| format!("Impossibile leggere Markdown: {}", e))?;
        let title = input.file_stem().and_then(|s| s.to_str()).unwrap_or("doc");
        let html_path = temp_dir.join(format!("{}.html", title));
        fs::write(&html_path, markdown_to_html(&md, title))
            .map_err(|e| format!("Impossibile creare HTML intermedio: {}", e))?;
        html_path
    } else {
        input.to_path_buf()
    };

    let mut cmd = Command::new(bin);
    cmd.arg("--headless")
        .arg("--convert-to")
        .arg("pdf")
        .arg("--outdir")
        .arg(&temp_dir)
        .arg(&actual_input);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let res = match run_cancellable_command(&mut cmd, token, "LibreOffice") {
        Ok(r) => r,
        Err(e) => {
            let _ = fs::remove_dir_all(&temp_dir);
            return Err(e);
        }
    };
    if !res.status.success() {
        let _ = fs::remove_dir_all(&temp_dir);
        let stderr = String::from_utf8_lossy(&res.stderr);
        return Err(format!("Errore LibreOffice: {}", stderr.trim()));
    }

    let expected_stem = actual_input
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("output");
    let generated_pdf = temp_dir.join(format!("{}.pdf", expected_stem));
    if !generated_pdf.exists() {
        let _ = fs::remove_dir_all(&temp_dir);
        return Err("LibreOffice non ha generato il file PDF atteso.".to_string());
    }

    if output.exists() {
        let _ = fs::remove_file(output);
    }
    if fs::rename(&generated_pdf, output).is_err() {
        fs::copy(&generated_pdf, output)
            .map_err(|e| format!("Impossibile copiare PDF generato: {}", e))?;
    }
    let _ = fs::remove_dir_all(&temp_dir);
    Ok(())
}

fn convert_pdf_to_image(
    input: &Path,
    output: &Path,
    dst: &str,
    options: &ConvertOptions,
    token: &CancelToken,
) -> Result<(), String> {
    token.check()?;
    let bin = find_magick().ok_or_else(|| {
        format!(
            "Per convertire PDF in {} è necessario ImageMagick (installabile da imagemagick.org o 'winget install ImageMagick.ImageMagick' / 'brew install imagemagick').",
            dst.to_uppercase()
        )
    })?;

    let first_page = format!("{}[0]", input.to_string_lossy());
    let mut cmd = Command::new(bin);
    cmd.arg("-density")
        .arg("150")
        .arg(&first_page)
        .arg("-background")
        .arg(&options.jpg_background)
        .arg("-alpha")
        .arg("remove")
        .arg("-quality")
        .arg(options.image_quality.clamp(10, 100).to_string())
        .arg(output);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let res = run_cancellable_command(&mut cmd, token, "ImageMagick")?;
    if !res.status.success() {
        let stderr = String::from_utf8_lossy(&res.stderr);
        return Err(format!("Errore ImageMagick: {}", stderr.trim()));
    }
    Ok(())
}

pub fn convert_document<F>(
    input: &Path,
    output: &Path,
    src: &str,
    dst: &str,
    options: &ConvertOptions,
    token: &CancelToken,
    mut on_progress: F,
) -> Result<&'static str, String>
where
    F: FnMut(u8),
{
    token.check()?;
    on_progress(15);

    if RASTER_FOR_PDF.contains(&src) && dst == "pdf" {
        convert_image_to_pdf(input, output, options)?;
        token.check()?;
        on_progress(100);
        return Ok("Core Rust (PDF)");
    }

    if TEXT_NATIVE.contains(&src) && TEXT_NATIVE.contains(&dst) {
        // Prefer Pandoc for HTML -> MD if installed, otherwise use native Rust
        if src == "html" && dst == "md" && find_pandoc().is_some() {
            convert_with_pandoc(input, output, src, dst, token)?;
            on_progress(100);
            return Ok("Pandoc");
        }
        convert_text_native(input, output, src, dst)?;
        token.check()?;
        on_progress(100);
        return Ok("Core Rust (Document)");
    }

    if OFFICE_TO_PDF.contains(&src) && dst == "pdf" {
        convert_with_soffice_to_pdf(input, output, src, token)?;
        on_progress(100);
        return Ok("LibreOffice");
    }

    if PANDOC_FORMATS.contains(&src) && PANDOC_FORMATS.contains(&dst) {
        convert_with_pandoc(input, output, src, dst, token)?;
        on_progress(100);
        return Ok("Pandoc");
    }

    if src == "pdf" && PDF_IMAGE_TARGETS.contains(&dst) {
        convert_pdf_to_image(input, output, dst, options, token)?;
        on_progress(100);
        return Ok("ImageMagick");
    }

    Err(format!(
        "Conversione documento {} → {} non supportata.",
        src.to_uppercase(),
        dst.to_uppercase()
    ))
}
