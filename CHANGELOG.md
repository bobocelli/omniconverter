# Changelog

Tutte le modifiche rilevanti a **OmniConverter** sono documentate in questo file.

---

## [0.2.0] - 2026-12-20

### Aggiunto
- **Installazione guidata motori esterni (`engines.rs`):** gestione centralizzata per FFmpeg, Pandoc, ImageMagick, LibreOffice e 7-Zip con download portabile automatico, installazione tramite `winget` / `brew`, configurazione percorso personalizzato e cancellazione reale dei download in corso.
- **Cronologia conversioni persistente (`history.rs`):** nuova vista dedicata (tab **Coda** / **Cronologia**, scorciatoia `Ctrl+H`) con persistenza su disco in Rust, statistiche sullo spazio risparmiato, filtri di ricerca/stato e ri-accodamento rapido dei file.
- **Incolla dagli appunti (`Ctrl+V`) e Watch Folder (`watcher.rs`):** aggiunta istantanea di immagini/screenshot dalla clipboard e monitoraggio automatico di cartelle locali con debounce e protezione anti-loop.
- **Anteprima Prima/Dopo immagini & Trim multimediale:** confronto visivo in memoria tra immagine originale e convertita (con stima dimensione output), ritaglio video/audio con selettore `mm:ss` a doppia maniglia, generazione miniature e rilevamento durata video.
- **Opzioni avanzate per singolo file:** supporto a `optionsOverride` con selettore rapido *Globali* / *Solo file* nel pannello Opzioni avanzate.
- **Preset personalizzati dell'utente:** editor modale `<dialog>` per creare, modificare ed eliminare preset custom salvati in `localStorage` e accessibili dalla sidebar.
- **Conversione parallela e cancellazione reale:** worker pool configurabile (`Auto / 1 / 2 / 4 / 6`) e terminazione immediata dei processi figli attivi (`Child::kill()`).
- **Miglioramenti UX coda e produttività:** filtri di stato, conversione/riprova singolo file e riprova falliti, apertura rapida file/cartella, duplica riga, calcolo spazio risparmiato, importazione ricorsiva di cartelle, avvisi mirati per motori mancanti e scorciatoie da tastiera complete.
- **Auto-updater Tauri v2:** controllo e installazione aggiornamenti da GitHub Releases direttamente dalla sidebar dell'app.
- **Nuovo branding e installer Windows NSIS personalizzato:** nuova icona app bicolore Fluent Blue & Teal su grafite scuro (rigenerata in `.ico`, `.icns`, PNG e allineata nel logo sidebar), grafica setup NSIS personalizzata (`sidebar.bmp` 164×314, `header.bmp` 150×57, icona setup dedicata) e localizzazione italiana dell'installer (`Italian`, `English`).

### Modificato
- Riscrittura completa di `README.md` con link diretto al download, panoramica funzionalità, tabella formati/motori, scorciatoie da tastiera e guida build/dev.
- Persistenza automatica delle preferenze utente in `localStorage`.

---

## [0.1.0] - Prima release

- Prima versione desktop di OmniConverter (Tauri v2 + Rust + TypeScript) con conversione locale di immagini, video, audio, documenti, dati strutturati e archivi, tema Light & Dark e workflow GitHub Actions per Windows e macOS.
