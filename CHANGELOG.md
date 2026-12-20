# Changelog

All notable changes to **OmniConverter** are documented in this file.

---

## [0.2.0] - 2026-12-20

### Added
- **Guided External Engine Installer (`engines.rs`):** centralized manager for FFmpeg, Pandoc, ImageMagick, LibreOffice, and 7-Zip featuring automatic portable downloads, `winget` / `brew` installation, custom executable paths, and real download cancellation.
- **Persistent Conversion History (`history.rs`):** dedicated **History** view (`Queue` / `History` tabs, `Ctrl+H` shortcut) backed by disk persistence in Rust, with saved-space stats, search/status filters, and one-click re-queuing.
- **Clipboard Image Paste (`Ctrl+V`) & Watch Folders (`watcher.rs`):** instant paste of screenshots/images from the clipboard and automated local folder monitoring with debounce and anti-loop protection.
- **Before/After Image Preview & Media Trim:** in-memory visual comparison between original and converted images (with estimated output size), dual-handle `mm:ss` video/audio trimming, video thumbnail generation, and automatic duration detection.
- **Per-File Advanced Option Overrides:** `optionsOverride` support with a quick *Global* / *File Only* scope switch inside the Advanced Options panel.
- **Custom User Presets:** `<dialog>` modal editor to create, edit, and delete custom presets persisted in `localStorage` and accessible from the sidebar.
- **Parallel Conversions & Real Process Cancellation:** configurable worker pool (`Auto / 1 / 2 / 4 / 6` concurrent jobs) with immediate child process termination (`Child::kill()`).
- **Queue UX & Productivity Improvements:** status filters, single-file conversion and retry, retry failed jobs, duplicate row, quick open file/folder, recursive folder import, saved-space summary, targeted missing-engine hints, and full keyboard shortcuts.
- **Tauri v2 Auto-Updater:** check for and install updates from GitHub Releases directly inside the sidebar.
- **Refreshed App Icon & Custom Windows NSIS Installer:** new dual-tone Fluent Blue & Teal app icon on dark graphite (regenerated in `.ico`, `.icns`, PNG, and matched in the sidebar logo), custom NSIS setup graphics (`sidebar.bmp` 164×314, `header.bmp` 150×57, custom installer icon), and localized installer (`Italian`, `English`).

### Changed
- Rewrote `README.md` with direct download links, feature overview, supported formats/engines table, keyboard shortcuts, and build instructions.
- Persisted user theme and app preferences automatically in `localStorage`.

---

## [0.1.0] - Initial Release

- First desktop release of OmniConverter (Tauri v2 + Rust + TypeScript) with local conversion for images, video, audio, documents, structured data, and archives, Light & Dark themes, and GitHub Actions release workflow for Windows and macOS.
