# OmniConverter

**Convertitore universale di file 100% locale e offline** costruito con **Tauri v2**, **Rust** e **TypeScript**.  
Converti immagini, video, audio, documenti, dati strutturati e archivi direttamente sul tuo PC, senza caricare file nel cloud e senza limiti di dimensione.

[![Scarica l'ultima release](https://img.shields.io/github/v/release/bobocelli/omniconverter?label=Scarica%20ultima%20release&style=for-the-badge&color=0067c0)](https://github.com/bobocelli/omniconverter/releases/latest)

---

## Download

Scarica l'installatore per il tuo sistema operativo dalla pagina delle release:

👉 **[Scarica OmniConverter (ultima versione)](https://github.com/bobocelli/omniconverter/releases/latest)**

- **Windows:** `OmniConverter_*_x64-setup.exe` (installer NSIS in italiano, consigliato) oppure `.msi`
- **macOS (Apple Silicon & Intel):** `OmniConverter_*_universal.dmg`

OmniConverter include l'**auto-updater integrato**: una volta installato, potrai verificare e installare gli aggiornamenti direttamente dalla sidebar dell'app.

---

## Funzionalità principali

- **100% locale e privacy-first:** tutte le conversioni vengono eseguite in locale tramite motore Rust nativo e strumenti open-source dedicati.
- **Conversione parallela e cancellazione reale:** worker pool configurabile (`Auto / 1 / 2 / 4 / 6` processi simultanei) con interruzione immediata dei processi figli (`Child::kill()`).
- **Coda intelligente:** filtri per stato, ricerca rapida del formato di destinazione, conversione singola o batch, riprova singolo/falliti, duplica riga, apertura rapida file/cartella, importazione ricorsiva di cartelle e calcolo dello spazio risparmiato.
- **Opzioni avanzate globali e per singolo file:** personalizza qualità, ridimensionamento, rimozione metadati, bitrate audio, preset video, dimensione target in MB e molto altro a livello globale o come override per un singolo file.
- **Preset rapidi e preset personalizzati:** salva le tue combinazioni preferite di formato e parametri tramite editor modale e richiamale con un clic dalla sidebar.
- **Anteprima Prima/Dopo & Trim multimediale:** confronta in memoria l'immagine originale e quella compressa (con stima del peso) prima di convertire; ritaglia video e audio con selettore `mm:ss` a doppia maniglia, anteprima miniature e durata rilevata automaticamente.
- **Incolla dagli appunti (`Ctrl+V`) & Watch Folder:** incolla direttamente screenshot/immagini nella coda oppure monitora una o più cartelle locali per convertire automaticamente i nuovi file con debounce e protezione anti-loop.
- **Cronologia persistente (`Ctrl+H`):** consulta tutte le conversioni eseguite, filtra per stato/ricerca, visualizza le statistiche di spazio risparmiato e ri-accoda con un clic.
- **Installazione guidata motori esterni:** rileva automaticamente gli strumenti installati e consente il download portabile integrato, l'installazione con `winget` / `brew` o la selezione di un eseguibile personalizzato.
- **Interfaccia curata Light & Dark:** tema chiaro (Liquid Glass / Fluent 2) e tema scuro (One Dark Graphite) con persistenza delle preferenze.

---

## Formati e motori supportati

| Categoria | Formati supportati | Motore utilizzato |
| :--- | :--- | :--- |
| **Immagini** | `WEBP`, `JPG`, `PNG`, `AVIF`, `ICO`, `BMP`, `TIFF`, `GIF` *(e formati RAW/HEIC con ImageMagick)* | Rust nativo *(built-in)* · FFmpeg / ImageMagick |
| **Video** | `MP4`, `WEBM`, `MKV`, `MOV`, `AVI`, `GIF` | FFmpeg |
| **Audio** | `MP3`, `WAV`, `FLAC`, `M4A`, `OGG`, `OPUS` | FFmpeg |
| **Documenti** | `PDF`, `DOCX`, `MD`, `HTML`, `TXT`, `EPUB` | Pandoc · LibreOffice (`soffice`) · Rust nativo (MD→HTML) |
| **Dati strutturati** | `JSON`, `YAML`, `TOML`, `CSV`, `XML`, `XLSX` | Rust nativo *(built-in)* |
| **Archivi** | `ZIP`, `TAR`, `TAR.GZ`, `7Z` | Rust nativo *(built-in)* · 7-Zip (`7z`) |

### Gestione motori esterni
I motori nativi Rust funzionano subito senza alcuna dipendenza esterna.  
Per i formati che richiedono **FFmpeg**, **Pandoc**, **ImageMagick**, **LibreOffice** o **7-Zip**, apri il pannello **Motori** direttamente in OmniConverter:
- **Download portabile automatico** (FFmpeg su Windows x64, Pandoc) gestito nella cartella locale dell'app senza toccare il `PATH` di sistema.
- **Installazione rapida** via `winget` (Windows) o `brew` (macOS).
- **Percorso personalizzato** per puntare a un eseguibile già presente sul computer.

---

## Scorciatoie da tastiera

| Scorciatoia | Azione |
| :--- | :--- |
| `Ctrl` + `O` *(⌘O)* | Aggiungi file alla coda |
| `Ctrl` + `V` *(⌘V)* | Incolla immagine dagli appunti nella coda |
| `Ctrl` + `Enter` *(⌘↵)* | Avvia la conversione della coda |
| `Ctrl` + `,` *(⌘,)* | Apri / chiudi il pannello **Opzioni avanzate** |
| `Ctrl` + `H` *(⌘H)* | Passa tra la scheda **Coda** e **Cronologia** |
| `Delete` / `Backspace` | Rimuovi il file selezionato dalla coda |
| `Ctrl` + `Shift` + `Backspace` | Svuota l'intera coda |
| `Esc` | Chiudi popover, pannello Motori o Opzioni avanzate |

---

## Sviluppo e Build locale

### Prerequisiti
- [Node.js](https://nodejs.org/) 22+ e [pnpm](https://pnpm.io/) 10+
- [Rust](https://rustup.rs/) (toolchain stabile)
- Dipendenze di sistema di [Tauri v2](https://v2.tauri.app/start/prerequisites/)

### Comandi principali

```bash
# Installa le dipendenze frontend
pnpm install

# Avvia in modalità sviluppo (Vite + Tauri)
pnpm tauri dev

# Verifica build frontend TypeScript + Vite
pnpm build

# Verifica e test del backend Rust
cargo check --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml

# Genera i bundle di produzione (.exe / .msi / .dmg)
pnpm tauri build
```

---

## Cronologia delle versioni

Consulta [CHANGELOG.md](CHANGELOG.md) per l'elenco dettagliato delle novità di ogni versione.
