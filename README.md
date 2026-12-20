# OmniConverter

**A 100% local, offline universal file converter** built with **Tauri v2**, **Rust**, and **TypeScript**.  
Convert images, video, audio, documents, structured data, and archives directly on your machine—no cloud uploads, no file size limits, and full privacy.

[![Download Latest Release](https://img.shields.io/github/v/release/bobocelli/omniconverter?label=Download%20Latest%20Release&style=for-the-badge&color=0067c0)](https://github.com/bobocelli/omniconverter/releases/latest)

---

## Download

Download the installer for your operating system from the Releases page:

👉 **[Download OmniConverter (Latest Release)](https://github.com/bobocelli/omniconverter/releases/latest)**

- **Windows:** `OmniConverter_*_x64-setup.exe` (custom NSIS installer, recommended) or `.msi`
- **macOS (Apple Silicon & Intel):** `OmniConverter_*_universal.dmg`

OmniConverter includes a built-in **auto-updater**: once installed, you can check for and install new updates directly from the app sidebar.

---

## Key Features

- **100% Local & Privacy-First:** all conversions run locally using native Rust crates and open-source CLI engines.
- **Parallel Conversions & Real Process Cancellation:** configurable worker pool (`Auto / 1 / 2 / 4 / 6` concurrent jobs) with immediate child process termination (`Child::kill()`).
- **Smart Conversion Queue:** status filters, fast target-format picker, single-file or batch conversion, retry single/failed jobs, duplicate row, quick open file/folder, recursive folder import, and saved-space calculation.
- **Global & Per-File Advanced Options:** customize quality, resizing, metadata stripping, audio bitrate, video presets, target file size (MB), and more either globally or as a per-file override.
- **Quick Presets & Custom User Presets:** save your favorite format and option combinations via the built-in modal editor and trigger them in one click from the sidebar.
- **Before/After Image Preview & Media Trim:** compare original vs. converted images in memory (with estimated output size) before running; trim video/audio with dual-handle `mm:ss` controls, video thumbnails, and automatic duration detection.
- **Clipboard Paste (`Ctrl+V`) & Watch Folders:** paste screenshots/images straight into the queue, or monitor local folders for automatic conversion with debounce and anti-loop protection.
- **Persistent Conversion History (`Ctrl+H`):** browse past conversions stored on disk, view total saved space, filter/search entries, and re-queue files in one click.
- **Guided External Engine Installer:** automatically detects installed tools and supports built-in portable downloads, one-click `winget` / `brew` installation, or custom binary paths.
- **Polished Light & Dark UI:** Liquid Glass / Fluent 2 light theme and One Dark Graphite dark theme with persistent preferences.

---

## Supported Formats & Engines

| Category | Supported Formats | Engine |
| :--- | :--- | :--- |
| **Images** | `WEBP`, `JPG`, `PNG`, `AVIF`, `ICO`, `BMP`, `TIFF`, `GIF` *(plus RAW/HEIC via ImageMagick)* | Native Rust *(built-in)* · FFmpeg / ImageMagick |
| **Video** | `MP4`, `WEBM`, `MKV`, `MOV`, `AVI`, `GIF` | FFmpeg |
| **Audio** | `MP3`, `WAV`, `FLAC`, `M4A`, `OGG`, `OPUS` | FFmpeg |
| **Documents** | `PDF`, `DOCX`, `MD`, `HTML`, `TXT`, `EPUB` | Pandoc · LibreOffice (`soffice`) · Native Rust (MD→HTML) |
| **Structured Data** | `JSON`, `YAML`, `TOML`, `CSV`, `XML`, `XLSX` | Native Rust *(built-in)* |
| **Archives** | `ZIP`, `TAR`, `TAR.GZ`, `7Z` | Native Rust *(built-in)* · 7-Zip (`7z`) |

### External Engine Management
Built-in Rust engines work out of the box with zero external dependencies.  
For formats powered by **FFmpeg**, **Pandoc**, **ImageMagick**, **LibreOffice**, or **7-Zip**, open the **Engines** panel inside OmniConverter:
- **Automatic Portable Download** (FFmpeg on Windows x64, Pandoc) managed inside the app's local data folder without modifying your system `PATH`.
- **Package Manager Install** via `winget` (Windows) or `brew` (macOS).
- **Custom Path** to point directly to an existing binary on your machine.

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl` + `O` *(⌘O)* | Add files to the queue |
| `Ctrl` + `V` *(⌘V)* | Paste image from clipboard into the queue |
| `Ctrl` + `Enter` *(⌘↵)* | Start converting the queue |
| `Ctrl` + `,` *(⌘,)* | Toggle **Advanced Options** panel |
| `Ctrl` + `H` *(⌘H)* | Switch between **Queue** and **History** tabs |
| `Delete` / `Backspace` | Remove the selected file from the queue |
| `Ctrl` + `Shift` + `Backspace` | Clear the entire queue |
| `Esc` | Close format picker, Engines panel, or Advanced Options |

---

## Development & Local Build

### Prerequisites
- [Node.js](https://nodejs.org/) 22+ and [pnpm](https://pnpm.io/) 10+
- [Rust](https://rustup.rs/) (stable toolchain)
- [Tauri v2 system prerequisites](https://v2.tauri.app/start/prerequisites/)

### Commands

```bash
# Install frontend dependencies
pnpm install

# Run in development mode (Vite + Tauri)
pnpm tauri dev

# Type-check and build the frontend
pnpm build

# Check and test the Rust backend
cargo check --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml

# Build production installers (.exe / .msi / .dmg)
pnpm tauri build
```

---

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for a detailed history of changes in each release.
