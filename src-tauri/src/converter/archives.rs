use super::cancel::{run_cancellable_command, CancelToken};
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const ARCHIVE_FORMATS: &[&str] = &["zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz"];

pub fn supports_pair(src: &str, dst: &str) -> bool {
    ARCHIVE_FORMATS.contains(&src) && ARCHIVE_FORMATS.contains(&dst) && dst != "rar"
}

pub fn find_sevenzip() -> Option<String> {
    let candidates = [
        "7z",
        "/opt/homebrew/bin/7z",
        "/usr/local/bin/7z",
        "C:\\Program Files\\7-Zip\\7z.exe",
        "C:\\Program Files (x86)\\7-Zip\\7z.exe",
    ];
    for bin in candidates {
        let mut cmd = Command::new(bin);
        cmd.arg("-h");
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

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self, String> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("{}_{}_{}", prefix, std::process::id(), nanos));
        fs::create_dir_all(&dir)
            .map_err(|e| format!("Impossibile creare directory temporanea: {}", e))?;
        Ok(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Sanitizes an archive entry path to prevent zip-slip / directory traversal attacks.
fn sanitize_rel_path(raw: &Path) -> Option<PathBuf> {
    let mut clean = PathBuf::new();
    for comp in raw.components() {
        match comp {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if clean.as_os_str().is_empty() {
        None
    } else {
        Some(clean)
    }
}

fn extract_zip(input: &Path, dest: &Path) -> Result<(), String> {
    let file = File::open(input).map_err(|e| format!("Impossibile aprire ZIP: {}", e))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("Archivio ZIP non valido o corrotto: {}", e))?;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("Errore lettura voce ZIP: {}", e))?;
        let Some(enclosed) = entry.enclosed_name() else {
            continue;
        };
        let Some(rel) = sanitize_rel_path(&enclosed) else {
            continue;
        };
        let out_path = dest.join(rel);

        if entry.is_dir() {
            fs::create_dir_all(&out_path)
                .map_err(|e| format!("Impossibile creare cartella durante estrazione: {}", e))?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Impossibile creare cartella padre: {}", e))?;
            }
            let mut out_file = File::create(&out_path)
                .map_err(|e| format!("Impossibile scrivere file estratto: {}", e))?;
            io::copy(&mut entry, &mut out_file)
                .map_err(|e| format!("Errore copia file da ZIP: {}", e))?;
        }
    }
    Ok(())
}

fn extract_tar_stream<R: Read>(reader: R, dest: &Path) -> Result<(), String> {
    let mut archive = tar::Archive::new(reader);
    let entries = archive
        .entries()
        .map_err(|e| format!("Archivio TAR non valido: {}", e))?;

    for entry_res in entries {
        let mut entry = entry_res.map_err(|e| format!("Errore lettura voce TAR: {}", e))?;
        let raw_path = entry
            .path()
            .map_err(|e| format!("Percorso TAR non valido: {}", e))?
            .into_owned();
        let Some(rel) = sanitize_rel_path(&raw_path) else {
            continue;
        };
        let out_path = dest.join(rel);

        if entry.header().entry_type().is_dir() {
            fs::create_dir_all(&out_path)
                .map_err(|e| format!("Impossibile creare cartella TAR: {}", e))?;
        } else if entry.header().entry_type().is_file() {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Impossibile creare cartella padre TAR: {}", e))?;
            }
            let mut out_file = File::create(&out_path)
                .map_err(|e| format!("Impossibile creare file TAR estratto: {}", e))?;
            io::copy(&mut entry, &mut out_file)
                .map_err(|e| format!("Errore copia file da TAR: {}", e))?;
        }
    }
    Ok(())
}

fn extract_gz(input: &Path, dest: &Path) -> Result<(), String> {
    // First attempt: treat as .tar.gz / .tgz
    let file = File::open(input).map_err(|e| format!("Impossibile aprire GZ: {}", e))?;
    let decoder = GzDecoder::new(file);
    if extract_tar_stream(decoder, dest).is_ok() && has_any_entries(dest) {
        return Ok(());
    }

    // Fallback: single-file gzip stream (not a tar archive)
    let file = File::open(input).map_err(|e| format!("Impossibile aprire GZ: {}", e))?;
    let mut decoder = GzDecoder::new(file);
    let stem = input
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("extracted_file");
    let out_path = dest.join(stem);
    let mut out_file =
        File::create(&out_path).map_err(|e| format!("Impossibile scrivere file GZ: {}", e))?;
    io::copy(&mut decoder, &mut out_file)
        .map_err(|e| format!("Errore decompressione GZ: {}", e))?;
    Ok(())
}

fn has_any_entries(dir: &Path) -> bool {
    fs::read_dir(dir)
        .map(|mut it| it.next().is_some())
        .unwrap_or(false)
}

fn extract_with_7z(
    input: &Path,
    dest: &Path,
    src: &str,
    token: &CancelToken,
) -> Result<(), String> {
    token.check()?;
    let bin = find_sevenzip().ok_or_else(|| {
        format!(
            "Per estrarre archivi {} è necessario 7-Zip installato sul sistema.",
            src.to_uppercase()
        )
    })?;
    let mut cmd = Command::new(bin);
    cmd.arg("x")
        .arg("-y")
        .arg(format!("-o{}", dest.to_string_lossy()))
        .arg(input);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = run_cancellable_command(&mut cmd, token, "7-Zip")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("Errore estrazione 7-Zip: {}", stderr.trim()));
    }
    Ok(())
}

fn collect_files_recursive(base: &Path, current: &Path, out: &mut Vec<(PathBuf, PathBuf)>) -> Result<(), String> {
    let entries = fs::read_dir(current)
        .map_err(|e| format!("Impossibile leggere cartella temporanea: {}", e))?;
    for entry_res in entries {
        let entry = entry_res.map_err(|e| format!("Errore lettura voce: {}", e))?;
        let path = entry.path();
        let rel = path
            .strip_prefix(base)
            .map_err(|e| format!("Errore percorso relativo: {}", e))?
            .to_path_buf();
        if path.is_dir() {
            collect_files_recursive(base, &path, out)?;
        } else if path.is_file() {
            out.push((path, rel));
        }
    }
    Ok(())
}

fn pack_zip(src_dir: &Path, output: &Path) -> Result<(), String> {
    let out_file = File::create(output).map_err(|e| format!("Impossibile creare ZIP: {}", e))?;
    let mut writer = ZipWriter::new(out_file);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    let mut files = Vec::new();
    collect_files_recursive(src_dir, src_dir, &mut files)?;

    let mut buf = Vec::new();
    for (abs_path, rel_path) in files {
        let zip_name = rel_path.to_string_lossy().replace('\\', "/");
        writer
            .start_file(zip_name, options)
            .map_err(|e| format!("Errore scrittura voce ZIP: {}", e))?;
        buf.clear();
        File::open(&abs_path)
            .and_then(|mut f| f.read_to_end(&mut buf))
            .map_err(|e| format!("Errore lettura file per ZIP: {}", e))?;
        writer
            .write_all(&buf)
            .map_err(|e| format!("Errore scrittura dati ZIP: {}", e))?;
    }

    writer
        .finish()
        .map_err(|e| format!("Errore chiusura archivio ZIP: {}", e))?;
    Ok(())
}

fn pack_tar_into<W: Write>(src_dir: &Path, sink: W) -> Result<W, String> {
    let mut builder = tar::Builder::new(sink);
    let mut files = Vec::new();
    collect_files_recursive(src_dir, src_dir, &mut files)?;

    for (abs_path, rel_path) in files {
        let tar_name = rel_path.to_string_lossy().replace('\\', "/");
        builder
            .append_path_with_name(&abs_path, &tar_name)
            .map_err(|e| format!("Errore aggiunta file a TAR: {}", e))?;
    }

    builder
        .into_inner()
        .map_err(|e| format!("Errore finalizzazione TAR: {}", e))
}

fn pack_tar(src_dir: &Path, output: &Path) -> Result<(), String> {
    let out_file = File::create(output).map_err(|e| format!("Impossibile creare TAR: {}", e))?;
    let _ = pack_tar_into(src_dir, out_file)?;
    Ok(())
}

fn pack_tar_gz(src_dir: &Path, output: &Path) -> Result<(), String> {
    let out_file =
        File::create(output).map_err(|e| format!("Impossibile creare TAR.GZ: {}", e))?;
    let encoder = GzEncoder::new(out_file, Compression::default());
    let encoder = pack_tar_into(src_dir, encoder)?;
    encoder
        .finish()
        .map_err(|e| format!("Errore finalizzazione GZip: {}", e))?;
    Ok(())
}

fn pack_with_7z(
    src_dir: &Path,
    output: &Path,
    dst: &str,
    token: &CancelToken,
) -> Result<(), String> {
    token.check()?;
    let bin = find_sevenzip().ok_or_else(|| {
        format!(
            "Per creare archivi {} è necessario 7-Zip installato sul sistema.",
            dst.to_uppercase()
        )
    })?;
    if output.exists() {
        let _ = fs::remove_file(output);
    }
    let mut cmd = Command::new(bin);
    cmd.current_dir(src_dir)
        .arg("a")
        .arg(format!("-t{}", dst))
        .arg("-y")
        .arg(output)
        .arg(".");
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output_res = run_cancellable_command(&mut cmd, token, "7-Zip")?;
    if !output_res.status.success() {
        let stderr = String::from_utf8_lossy(&output_res.stderr);
        return Err(format!("Errore creazione archivio 7-Zip: {}", stderr.trim()));
    }
    Ok(())
}

pub fn convert_archive<F>(
    input: &Path,
    output: &Path,
    src: &str,
    dst: &str,
    token: &CancelToken,
    mut on_progress: F,
) -> Result<&'static str, String>
where
    F: FnMut(u8),
{
    token.check()?;
    on_progress(10);
    let staging = TempDirGuard::new("omniconverter_arc")?;

    let mut used_7z = false;
    match src {
        "zip" => extract_zip(input, staging.path())?,
        "tar" => {
            let file = File::open(input).map_err(|e| format!("Impossibile aprire TAR: {}", e))?;
            extract_tar_stream(file, staging.path())?;
        }
        "gz" | "tgz" => extract_gz(input, staging.path())?,
        "7z" | "rar" | "bz2" | "xz" => {
            extract_with_7z(input, staging.path(), src, token)?;
            used_7z = true;
        }
        _ => {
            return Err(format!(
                "Formato archivio di origine {} non supportato.",
                src.to_uppercase()
            ))
        }
    }

    token.check()?;
    on_progress(55);

    match dst {
        "zip" => pack_zip(staging.path(), output)?,
        "tar" => pack_tar(staging.path(), output)?,
        "gz" | "tgz" => pack_tar_gz(staging.path(), output)?,
        "7z" | "bz2" | "xz" => {
            pack_with_7z(staging.path(), output, dst, token)?;
            used_7z = true;
        }
        _ => {
            return Err(format!(
                "Formato archivio di destinazione {} non supportato.",
                dst.to_uppercase()
            ))
        }
    }

    token.check()?;
    on_progress(100);
    Ok(if used_7z {
        "7-Zip"
    } else {
        "Core Rust (Archive)"
    })
}
