import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  CATEGORY_META,
  DEFAULT_ADVANCED_OPTIONS,
  FORMAT_CATALOG,
  QUICK_PRESETS,
  describePipeline,
  formatBytes,
  getDefaultTargetFormat,
  getTargetFormatsFor,
} from "./catalog";
import { ICONS, getCategoryIcon } from "./icons";
import type {
  AdvancedOptions,
  FileCategory,
  FileInfo,
  FormatOption,
  PresetDefinition,
  QueueItem,
  SystemCapabilities,
  ThemeMode,
} from "./types";

type DrawerTab = "general" | "image" | "media" | "data";

type PickerContext =
  | { kind: "item"; itemId: string; anchorRect: DOMRect }
  | { kind: "batch"; anchorRect: DOMRect }
  | null;

interface AppState {
  theme: ThemeMode;
  queue: QueueItem[];
  selectedItemId: string | null;
  activePresetId: string | null;
  advancedOpen: boolean;
  drawerTab: DrawerTab;
  options: AdvancedOptions;
  capabilities: SystemCapabilities | null;
  enginesOpen: boolean;
  picker: PickerContext;
  pickerQuery: string;
  pickerHighlightIndex: number;
  planModalOpen: boolean;
  isDragging: boolean;
}

const THEME_STORAGE_KEY = "omniconverter.theme";

function loadInitialTheme(): ThemeMode {
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "light" || attr === "dark") return attr;
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // ignore
  }
  return "dark";
}

const state: AppState = {
  theme: loadInitialTheme(),
  queue: [],
  selectedItemId: null,
  activePresetId: null,
  advancedOpen: false,
  drawerTab: "general",
  options: { ...DEFAULT_ADVANCED_OPTIONS },
  capabilities: null,
  enginesOpen: false,
  picker: null,
  pickerQuery: "",
  pickerHighlightIndex: 0,
  planModalOpen: false,
  isDragging: false,
};

const isTauriRuntime = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function uid(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function countModifiedOptions(): number {
  let count = 0;
  const o = state.options;
  const d = DEFAULT_ADVANCED_OPTIONS;
  if (o.outputMode !== d.outputMode) count++;
  if (o.overwritePolicy !== d.overwritePolicy) count++;
  if (o.filenameSuffix !== d.filenameSuffix) count++;
  if (o.imageQuality !== d.imageQuality) count++;
  if (o.imageResizeMode !== d.imageResizeMode) count++;
  if (o.stripMetadata !== d.stripMetadata) count++;
  if (o.videoPreset !== d.videoPreset) count++;
  if (o.videoResolution !== d.videoResolution) count++;
  if (o.videoTargetMb !== d.videoTargetMb) count++;
  if (o.streamCopy !== d.streamCopy) count++;
  if (o.audioBitrate !== d.audioBitrate) count++;
  if (o.dataPrettyPrint !== d.dataPrettyPrint) count++;
  if (o.csvDelimiter !== d.csvDelimiter) count++;
  if (o.pdfCompression !== d.pdfCompression) count++;
  return count;
}

function drawerTabForCategory(cat: FileCategory): DrawerTab {
  if (cat === "image") return "image";
  if (cat === "video" || cat === "audio") return "media";
  if (cat === "data" || cat === "document") return "data";
  return "general";
}

function getSelectedOrFirstItem(): QueueItem | null {
  if (state.selectedItemId) {
    const found = state.queue.find((q) => q.id === state.selectedItemId);
    if (found) return found;
  }
  return state.queue[0] ?? null;
}

function showToast(message: string): void {
  const stack = document.getElementById("toast-stack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.innerHTML = `${ICONS.sparkles}<span>${escapeHtml(message)}</span>`;
  stack.appendChild(el);
  window.setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(6px)";
    el.style.transition = "opacity 0.18s ease, transform 0.18s ease";
    window.setTimeout(() => el.remove(), 200);
  }, 2800);
}

function toggleTheme(): void {
  state.theme = state.theme === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", state.theme);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, state.theme);
  } catch {
    // ignore
  }
  renderApp();
}

async function addFilePaths(
  paths: string[],
  presetOverride?: PresetDefinition | null
): Promise<void> {
  if (!paths.length) return;

  let inspected: FileInfo[] = [];
  if (isTauriRuntime()) {
    try {
      inspected = await invoke<FileInfo[]>("inspect_files", { paths });
    } catch (err) {
      showToast(`Errore lettura file: ${String(err)}`);
      return;
    }
  } else {
    // Graceful browser fallback
    inspected = paths.map((p) => {
      const name = p.split(/[\\/]/).pop() ?? p;
      const dot = name.lastIndexOf(".");
      const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
      const stem = dot > 0 ? name.slice(0, dot) : name;
      return {
        path: p,
        name,
        stem,
        extension: ext,
        detectedFormat: ext || "unknown",
        category: guessCategoryFallback(ext),
        sizeBytes: 0,
        parentDir: "",
        exists: true,
        previewDataUrl: null,
      };
    });
  }

  const existingPaths = new Set(state.queue.map((item) => item.file.path));
  const activePreset =
    presetOverride ??
    QUICK_PRESETS.find((p) => p.id === state.activePresetId) ??
    null;

  let added = 0;
  let skipped = 0;

  for (const info of inspected) {
    if (existingPaths.has(info.path)) {
      skipped++;
      continue;
    }
    existingPaths.add(info.path);

    let targetFormat = getDefaultTargetFormat(info.category, info.detectedFormat);
    let itemPresetId: string | null = null;

    if (activePreset && activePreset.acceptCategories.includes(info.category)) {
      targetFormat = activePreset.targetFormat;
      itemPresetId = activePreset.id;
    }

    const newItem: QueueItem = {
      id: uid(),
      file: info,
      targetFormat,
      status: "ready",
      progress: 0,
      activePresetId: itemPresetId,
    };
    state.queue.push(newItem);
    added++;
  }

  if (added > 0 && !state.selectedItemId) {
    state.selectedItemId = state.queue[0]?.id ?? null;
  }

  renderApp();

  if (added > 0 && skipped > 0) {
    showToast(
      `Aggiunti ${added} file (${skipped} già presenti in coda)`
    );
  } else if (added > 0) {
    showToast(
      added === 1
        ? `Aggiunto "${inspected[0].name}"`
        : `Aggiunti ${added} file alla coda`
    );
  } else if (skipped > 0) {
    showToast("I file selezionati sono già presenti in coda");
  }
}

function guessCategoryFallback(ext: string): FileCategory {
  if (["png", "jpg", "jpeg", "webp", "avif", "heic", "gif", "svg", "ico", "bmp"].includes(ext)) return "image";
  if (["mp4", "mkv", "mov", "webm", "avi"].includes(ext)) return "video";
  if (["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus"].includes(ext)) return "audio";
  if (["pdf", "docx", "doc", "md", "txt", "html", "epub", "pptx"].includes(ext)) return "document";
  if (["json", "yaml", "yml", "toml", "csv", "xml", "xlsx"].includes(ext)) return "data";
  if (["zip", "7z", "rar", "tar", "gz"].includes(ext)) return "archive";
  return "unknown";
}

async function browseFiles(presetOverride?: PresetDefinition | null): Promise<void> {
  if (!isTauriRuntime()) {
    showToast("Selettore file nativo disponibile nell'app desktop Tauri");
    return;
  }
  try {
    const selected = await openDialog({
      multiple: true,
      directory: false,
      title: presetOverride
        ? `Seleziona file per: ${presetOverride.title}`
        : "Seleziona file da convertire",
    });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];
    await addFilePaths(paths, presetOverride);
  } catch (err) {
    showToast(`Impossibile aprire il selettore file: ${String(err)}`);
  }
}

async function browseFolderToImport(): Promise<void> {
  if (!isTauriRuntime()) {
    showToast("Importazione cartella disponibile nell'app desktop Tauri");
    return;
  }
  try {
    const selected = await openDialog({
      multiple: true,
      directory: true,
      title: "Seleziona una cartella da importare",
    });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];
    await addFilePaths(paths);
  } catch (err) {
    showToast(`Impossibile importare la cartella: ${String(err)}`);
  }
}

async function pickOutputFolder(): Promise<void> {
  if (!isTauriRuntime()) {
    showToast("Selettore cartella disponibile nell'app desktop Tauri");
    return;
  }
  try {
    const selected = await openDialog({
      multiple: false,
      directory: true,
      title: "Scegli la cartella di output",
    });
    if (typeof selected === "string" && selected.length > 0) {
      state.options.outputMode = "custom";
      state.options.customOutputDir = selected;
      renderApp();
      showToast("Cartella di output aggiornata");
    }
  } catch (err) {
    showToast(`Errore selezione cartella: ${String(err)}`);
  }
}

async function revealFileInOs(path: string): Promise<void> {
  if (!isTauriRuntime() || !path) return;
  try {
    await invoke("reveal_in_folder", { path });
  } catch (err) {
    showToast(`Impossibile aprire la cartella: ${String(err)}`);
  }
}

async function applyPreset(presetId: string): Promise<void> {
  const preset = QUICK_PRESETS.find((p) => p.id === presetId);
  if (!preset) return;

  state.activePresetId = preset.id;
  state.options = {
    ...state.options,
    ...preset.optionsPatch,
  };

  const compatibleItems = state.queue.filter((item) =>
    preset.acceptCategories.includes(item.file.category)
  );

  if (compatibleItems.length > 0) {
    for (const item of compatibleItems) {
      item.targetFormat = preset.targetFormat;
      item.activePresetId = preset.id;
    }
    renderApp();
    showToast(
      `Preset "${preset.title}" applicato a ${compatibleItems.length} file`
    );
  } else {
    renderApp();
    await browseFiles(preset);
  }
}

function getPickerFormats(): FormatOption[] {
  if (!state.picker) return [];
  let base: FormatOption[];
  if (state.picker.kind === "item") {
    const pickerItemId = state.picker.itemId;
    const item = state.queue.find((q) => q.id === pickerItemId);
    base = item
      ? getTargetFormatsFor(item.file.category, item.file.detectedFormat)
      : FORMAT_CATALOG;
  } else {
    // Batch picker: union of valid targets across queue items, prioritizing common ones
    const cats = new Set(state.queue.map((q) => q.file.category));
    if (cats.size === 1) {
      const only = state.queue[0];
      base = getTargetFormatsFor(only.file.category, only.file.detectedFormat);
    } else {
      const seen = new Set<string>();
      base = [];
      for (const item of state.queue) {
        for (const fmt of getTargetFormatsFor(
          item.file.category,
          item.file.detectedFormat
        )) {
          if (!seen.has(fmt.id)) {
            seen.add(fmt.id);
            base.push(fmt);
          }
        }
      }
    }
  }

  const q = state.pickerQuery.trim().toLowerCase();
  if (!q) return base;

  return base.filter((f) => {
    const catLabel = CATEGORY_META[f.category].label.toLowerCase();
    return (
      f.id.includes(q) ||
      f.label.toLowerCase().includes(q) ||
      f.description.toLowerCase().includes(q) ||
      catLabel.includes(q)
    );
  });
}

function selectPickerFormat(formatId: string): void {
  if (!state.picker) return;
  if (state.picker.kind === "item") {
    const pickerItemId = state.picker.itemId;
    const item = state.queue.find((q) => q.id === pickerItemId);
    if (item) {
      item.targetFormat = formatId;
      item.activePresetId = null;
    }
  } else {
    let updated = 0;
    for (const item of state.queue) {
      const valid = getTargetFormatsFor(
        item.file.category,
        item.file.detectedFormat
      );
      if (valid.some((f) => f.id === formatId)) {
        item.targetFormat = formatId;
        item.activePresetId = null;
        updated++;
      }
    }
    showToast(
      `Formato ${formatId.toUpperCase()} applicato a ${updated} file compatibili`
    );
  }
  state.picker = null;
  state.pickerQuery = "";
  renderApp();
}

function buildOutputPreviewPath(item: QueueItem): string {
  const dir =
    state.options.outputMode === "custom" && state.options.customOutputDir
      ? state.options.customOutputDir
      : item.file.parentDir || ".";
  const sep = dir.includes("\\") ? "\\" : "/";
  const suffix =
    state.options.overwritePolicy === "suffix"
      ? state.options.filenameSuffix
      : "";
  const cleanDir = dir.endsWith(sep) ? dir.slice(0, -1) : dir;
  return `${cleanDir}${sep}${item.file.stem}${suffix}.${item.targetFormat}`;
}

/* ==========================================================================
   Rendering
   ========================================================================== */

function renderTopbar(): string {
  const engines = state.capabilities?.engines ?? [];
  const activeCount = engines.filter((e) => e.available).length;
  const hasFfmpeg = engines.some((e) => e.id === "ffmpeg" && e.available);
  const enginesLabel = state.capabilities
    ? `Motori (${activeCount}/${engines.length})`
    : "Motori locali";

  return `
    <header class="topbar">
      <div class="brand">
        <div class="brand-logo">${ICONS.logo}</div>
        <div class="brand-text">
          <span class="brand-title">OmniConverter</span>
          <span class="brand-tag">100% Locale</span>
        </div>
      </div>

      <div class="topbar-actions">
        <button
          type="button"
          class="pill-btn ${state.enginesOpen ? "active" : ""}"
          data-action="toggle-engines"
          title="Stato motori di conversione sul sistema"
        >
          <span class="status-dot ${hasFfmpeg || !state.capabilities ? "" : "warn"}"></span>
          ${ICONS.cpu}
          <span>${enginesLabel}</span>
        </button>

        <button
          type="button"
          class="icon-btn"
          data-action="toggle-theme"
          title="${state.theme === "dark" ? "Passa al tema chiaro" : "Passa al tema scuro"}"
          aria-label="Cambia tema"
        >
          ${state.theme === "dark" ? ICONS.sun : ICONS.moon}
        </button>
      </div>
    </header>
  `;
}

function renderPresets(compact: boolean): string {
  return `
    <section>
      <div class="section-header">
        <h2 class="section-title">${ICONS.bolt}<span>Azioni rapide</span></h2>
        ${
          !compact
            ? `<span class="field-hint">Clicca un preset per partire in 1 click</span>`
            : ""
        }
      </div>
      <div class="presets-grid ${compact ? "compact" : ""}">
        ${QUICK_PRESETS.map((preset) => {
          const isActive = state.activePresetId === preset.id;
          return `
            <button
              type="button"
              class="preset-card cat-${preset.category} ${isActive ? "active" : ""}"
              data-action="apply-preset"
              data-preset-id="${preset.id}"
            >
              <div class="preset-icon cat-tint">${getCategoryIcon(preset.category)}</div>
              <div class="preset-body">
                <div class="preset-top">
                  <span class="preset-title">${escapeHtml(preset.title)}</span>
                  <span class="preset-badge">${escapeHtml(preset.badge)}</span>
                </div>
                <div class="preset-sub">${escapeHtml(preset.subtitle)}</div>
              </div>
            </button>
          `;
        }).join("")}
      </div>
    </section>
  `;
}

function renderEmptyWorkspace(): string {
  const chips: Array<{ cat: FileCategory; label: string }> = [
    { cat: "image", label: "Immagini & RAW" },
    { cat: "video", label: "Video" },
    { cat: "audio", label: "Audio" },
    { cat: "document", label: "PDF & Documenti" },
    { cat: "data", label: "JSON / CSV / YAML" },
    { cat: "archive", label: "Archivi ZIP / 7z" },
  ];

  return `
    <section
      class="dropzone-hero"
      data-action="browse-files"
      role="button"
      tabindex="0"
      aria-label="Trascina qui i file o clicca per sfogliare"
    >
      <div class="dropzone-icon-wrap">${ICONS.upload}</div>
      <h1 class="dropzone-title">Trascina qui qualsiasi file o cartella</h1>
      <p class="dropzone-subtitle">
        Conversioni 100% offline sul tuo PC — nessuna pubblicità, nessun limite di peso, massima privacy.
      </p>
      <div class="dropzone-actions">
        <button type="button" class="btn-primary" data-action="browse-files" data-stop-prop="true">
          ${ICONS.plus}
          <span>Scegli file</span>
        </button>
        <button type="button" class="btn-secondary" data-action="browse-folder" data-stop-prop="true">
          ${ICONS.folderPlus}
          <span>Importa cartella</span>
        </button>
      </div>
      <div class="category-strip">
        ${chips
          .map(
            (c) => `
          <span class="cat-chip cat-${c.cat}">
            <span class="cat-chip-dot" style="background: var(--cat-${c.cat});"></span>
            <span>${c.label}</span>
          </span>
        `
          )
          .join("")}
      </div>
    </section>

    ${renderPresets(false)}
  `;
}

function renderQueueWorkspace(): string {
  const totalBytes = state.queue.reduce((acc, q) => acc + q.file.sizeBytes, 0);

  return `
    <div class="dropzone-compact" data-action="browse-files" role="button" tabindex="0">
      <div class="dropzone-compact-left">
        <div class="dropzone-compact-icon">${ICONS.plus}</div>
        <div>
          <strong>Aggiungi altri file</strong> o trascinali ovunque nella finestra
        </div>
      </div>
      <div class="dropzone-actions" style="margin-top: 0;">
        <button type="button" class="btn-secondary" style="height: 32px; font-size: 12px;" data-action="browse-files" data-stop-prop="true">
          ${ICONS.upload}
          <span>File</span>
        </button>
        <button type="button" class="btn-secondary" style="height: 32px; font-size: 12px;" data-action="browse-folder" data-stop-prop="true">
          ${ICONS.folderPlus}
          <span>Cartella</span>
        </button>
      </div>
    </div>

    ${renderPresets(true)}

    <section class="queue-section">
      <div class="queue-toolbar">
        <div class="queue-summary">
          <span class="queue-count">${state.queue.length} ${state.queue.length === 1 ? "file in coda" : "file in coda"}</span>
          <span>·</span>
          <span>${formatBytes(totalBytes)} totali</span>
        </div>

        <div class="queue-toolbar-actions">
          <button
            type="button"
            class="batch-target-btn"
            data-action="open-batch-picker"
          >
            <span>Converti tutti in...</span>
            ${ICONS.chevronDown}
          </button>
          <button
            type="button"
            class="text-danger-btn"
            data-action="clear-queue"
          >
            ${ICONS.trash}
            <span>Svuota</span>
          </button>
        </div>
      </div>

      <div class="queue-list">
        ${state.queue.map((item) => renderQueueCard(item)).join("")}
      </div>
    </section>
  `;
}

function renderQueueCard(item: QueueItem): string {
  const cat = item.file.category;
  const catMeta = CATEGORY_META[cat];
  const isSelected = state.selectedItemId === item.id;
  const srcLabel = (item.file.detectedFormat || item.file.extension || "?").toUpperCase();
  const pipelineSummary = describePipeline(
    item.file.detectedFormat,
    item.targetFormat,
    cat,
    state.options
  );

  return `
    <div
      class="queue-card cat-${cat} ${isSelected ? "selected" : ""}"
      data-action="select-item"
      data-item-id="${item.id}"
    >
      <div class="file-thumb cat-tint">
        ${
          item.file.previewDataUrl
            ? `<img src="${item.file.previewDataUrl}" alt="" loading="lazy" />`
            : getCategoryIcon(cat)
        }
      </div>

      <div class="file-meta">
        <div class="file-name-row">
          <span class="file-name" title="${escapeHtml(item.file.path)}">${escapeHtml(item.file.name)}</span>
        </div>
        <div class="file-sub-row">
          <span class="file-cat-pill cat-tint">${escapeHtml(catMeta.shortLabel)}</span>
          <span>${formatBytes(item.file.sizeBytes)}</span>
          <span>·</span>
          <span class="file-pipeline-hint" title="${escapeHtml(pipelineSummary)}">${escapeHtml(pipelineSummary)}</span>
        </div>
      </div>

      <div class="conversion-flow" data-stop-prop="true">
        <span class="fmt-source-badge">${escapeHtml(srcLabel)}</span>
        <span class="flow-arrow">${ICONS.arrowRight}</span>
        <button
          type="button"
          class="fmt-picker-trigger"
          data-action="open-item-picker"
          data-item-id="${item.id}"
          title="Scegli formato di destinazione"
        >
          <span>${escapeHtml(item.targetFormat.toUpperCase())}</span>
          ${ICONS.chevronDown}
        </button>
      </div>

      <div class="card-actions" data-stop-prop="true">
        <button
          type="button"
          class="card-icon-btn"
          data-action="focus-item-options"
          data-item-id="${item.id}"
          title="Opzioni avanzate per questa categoria"
        >
          ${ICONS.sliders}
        </button>
        ${
          item.file.parentDir
            ? `<button
                type="button"
                class="card-icon-btn"
                data-action="reveal-file"
                data-path="${escapeHtml(item.file.path)}"
                title="Mostra nella cartella"
              >
                ${ICONS.external}
              </button>`
            : ""
        }
        <button
          type="button"
          class="card-icon-btn danger"
          data-action="remove-item"
          data-item-id="${item.id}"
          title="Rimuovi dalla coda"
        >
          ${ICONS.x}
        </button>
      </div>
    </div>
  `;
}

function renderDrawerBody(): string {
  const o = state.options;

  if (state.drawerTab === "general") {
    return `
      <div class="field-group">
        <span class="field-label">Cartella di destinazione</span>
        <div class="segmented">
          <button
            type="button"
            class="seg-btn ${o.outputMode === "same" ? "active" : ""}"
            data-action="set-opt"
            data-key="outputMode"
            data-value="same"
          >Stessa del file</button>
          <button
            type="button"
            class="seg-btn ${o.outputMode === "custom" ? "active" : ""}"
            data-action="set-opt"
            data-key="outputMode"
            data-value="custom"
          >Personalizzata</button>
        </div>
        ${
          o.outputMode === "custom"
            ? `<div class="folder-row">
                <div class="folder-path-box" title="${escapeHtml(o.customOutputDir)}">
                  ${escapeHtml(o.customOutputDir || "Nessuna cartella selezionata")}
                </div>
                <button type="button" class="btn-secondary" style="height: 34px; padding: 0 11px;" data-action="pick-output-dir">
                  ${ICONS.folder}
                </button>
              </div>`
            : `<span class="field-hint">I file convertiti verranno salvati accanto agli originali.</span>`
        }
      </div>

      <div class="field-group">
        <span class="field-label">Se il file esiste già</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${o.overwritePolicy === "suffix" ? "active" : ""}" data-action="set-opt" data-key="overwritePolicy" data-value="suffix">Suffisso</button>
          <button type="button" class="seg-btn ${o.overwritePolicy === "overwrite" ? "active" : ""}" data-action="set-opt" data-key="overwritePolicy" data-value="overwrite">Sovrascrivi</button>
          <button type="button" class="seg-btn ${o.overwritePolicy === "skip" ? "active" : ""}" data-action="set-opt" data-key="overwritePolicy" data-value="skip">Salta</button>
        </div>
      </div>

      ${
        o.overwritePolicy === "suffix"
          ? `<div class="field-group">
              <label class="field-label" for="opt-suffix">Suffisso nome file</label>
              <input
                id="opt-suffix"
                class="input-control"
                type="text"
                value="${escapeHtml(o.filenameSuffix)}"
                data-live-opt="filenameSuffix"
                placeholder="_converted"
              />
              <span class="field-hint">Es. foto${escapeHtml(o.filenameSuffix)}.webp</span>
            </div>`
          : ""
      }
    `;
  }

  if (state.drawerTab === "image") {
    return `
      <div class="field-group">
        <div class="field-label-row">
          <label class="field-label" for="opt-img-quality">Qualità compressione</label>
          <span class="field-value" id="val-imageQuality">${o.imageQuality}%</span>
        </div>
        <input
          id="opt-img-quality"
          class="range-control"
          type="range"
          min="10"
          max="100"
          step="1"
          value="${o.imageQuality}"
          data-live-range="imageQuality"
        />
        <span class="field-hint">80–90% è il miglior equilibrio tra peso e nitidezza.</span>
      </div>

      <div class="field-group">
        <span class="field-label">Ridimensionamento</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${o.imageResizeMode === "original" ? "active" : ""}" data-action="set-opt" data-key="imageResizeMode" data-value="original">Originale</button>
          <button type="button" class="seg-btn ${o.imageResizeMode === "maxWidth" ? "active" : ""}" data-action="set-opt" data-key="imageResizeMode" data-value="maxWidth">Largh. max</button>
          <button type="button" class="seg-btn ${o.imageResizeMode === "scale" ? "active" : ""}" data-action="set-opt" data-key="imageResizeMode" data-value="scale">Scala %</button>
        </div>
      </div>

      ${
        o.imageResizeMode === "maxWidth"
          ? `<div class="field-group">
              <div class="field-label-row">
                <label class="field-label" for="opt-max-width">Larghezza massima (px)</label>
                <span class="field-value" id="val-imageMaxWidth">${o.imageMaxWidth} px</span>
              </div>
              <input
                id="opt-max-width"
                class="input-control"
                type="number"
                min="64"
                max="8192"
                step="10"
                value="${o.imageMaxWidth}"
                data-live-number="imageMaxWidth"
              />
            </div>`
          : ""
      }

      ${
        o.imageResizeMode === "scale"
          ? `<div class="field-group">
              <div class="field-label-row">
                <label class="field-label" for="opt-scale">Percentuale scala</label>
                <span class="field-value" id="val-imageScalePercent">${o.imageScalePercent}%</span>
              </div>
              <input
                id="opt-scale"
                class="range-control"
                type="range"
                min="10"
                max="200"
                step="5"
                value="${o.imageScalePercent}"
                data-live-range="imageScalePercent"
              />
            </div>`
          : ""
      }

      <button type="button" class="toggle-row" data-action="toggle-opt" data-key="stripMetadata">
        <div class="toggle-text">
          <span class="toggle-title">Rimuovi metadati EXIF</span>
          <span class="toggle-desc">Elimina GPS, fotocamera e data per privacy</span>
        </div>
        <span class="switch ${o.stripMetadata ? "on" : ""}"></span>
      </button>
    `;
  }

  if (state.drawerTab === "media") {
    return `
      <div class="field-group">
        <span class="field-label">Velocità / Qualità Video (FFmpeg)</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${o.videoPreset === "fast" ? "active" : ""}" data-action="set-opt" data-key="videoPreset" data-value="fast">Veloce</button>
          <button type="button" class="seg-btn ${o.videoPreset === "balanced" ? "active" : ""}" data-action="set-opt" data-key="videoPreset" data-value="balanced">Bilanciato</button>
          <button type="button" class="seg-btn ${o.videoPreset === "quality" ? "active" : ""}" data-action="set-opt" data-key="videoPreset" data-value="quality">Massima</button>
        </div>
      </div>

      <div class="field-group">
        <label class="field-label" for="opt-video-res">Risoluzione Video</label>
        <select id="opt-video-res" class="select-control" data-select-opt="videoResolution">
          <option value="original" ${o.videoResolution === "original" ? "selected" : ""}>Mantieni originale</option>
          <option value="2160p" ${o.videoResolution === "2160p" ? "selected" : ""}>4K (2160p)</option>
          <option value="1080p" ${o.videoResolution === "1080p" ? "selected" : ""}>Full HD (1080p)</option>
          <option value="720p" ${o.videoResolution === "720p" ? "selected" : ""}>HD (720p)</option>
          <option value="480p" ${o.videoResolution === "480p" ? "selected" : ""}>Compatto (480p)</option>
        </select>
      </div>

      <div class="field-group">
        <div class="field-label-row">
          <label class="field-label" for="opt-target-mb">Limite peso target (MB)</label>
          <span class="field-value">${o.videoTargetMb ? `${o.videoTargetMb} MB` : "Nessuno"}</span>
        </div>
        <input
          id="opt-target-mb"
          class="input-control"
          type="number"
          min="1"
          max="4096"
          step="0.5"
          placeholder="Es. 9.5 per Discord"
          value="${o.videoTargetMb ?? ""}"
          data-live-nullable-number="videoTargetMb"
        />
      </div>

      <div class="field-group">
        <span class="field-label">Bitrate Audio</span>
        <div class="segmented">
          ${(["128k", "192k", "256k", "320k"] as const)
            .map(
              (br) => `<button type="button" class="seg-btn ${o.audioBitrate === br ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="${br}">${br}</button>`
            )
            .join("")}
        </div>
      </div>

      <button type="button" class="toggle-row" data-action="toggle-opt" data-key="streamCopy">
        <div class="toggle-text">
          <span class="toggle-title">Stream Copy (Remux istantaneo)</span>
          <span class="toggle-desc">Cambia contenitore senza ricodificare (es. MKV → MP4)</span>
        </div>
        <span class="switch ${o.streamCopy ? "on" : ""}"></span>
      </button>
    `;
  }

  return `
    <button type="button" class="toggle-row" data-action="toggle-opt" data-key="dataPrettyPrint">
      <div class="toggle-text">
        <span class="toggle-title">Pretty-Print JSON / YAML / XML</span>
        <span class="toggle-desc">Output indentato e leggibile (oppure minificato)</span>
      </div>
      <span class="switch ${o.dataPrettyPrint ? "on" : ""}"></span>
    </button>

    <div class="field-group">
      <span class="field-label">Separatore CSV</span>
      <div class="segmented">
        <button type="button" class="seg-btn ${o.csvDelimiter === "," ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value=",">Virgola (,)</button>
        <button type="button" class="seg-btn ${o.csvDelimiter === ";" ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value=";">Punto e v. (;)</button>
        <button type="button" class="seg-btn ${o.csvDelimiter === "\t" ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value="\t">Tab</button>
      </div>
    </div>

    <div class="field-group">
      <span class="field-label">Compressione PDF</span>
      <div class="segmented">
        <button type="button" class="seg-btn ${o.pdfCompression === "none" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="none">Nessuna</button>
        <button type="button" class="seg-btn ${o.pdfCompression === "balanced" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="balanced">Bilanciata</button>
        <button type="button" class="seg-btn ${o.pdfCompression === "strong" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="strong">Forte</button>
      </div>
    </div>
  `;
}

function renderAdvancedDrawer(): string {
  const focusItem = getSelectedOrFirstItem();
  const previewText = focusItem
    ? describePipeline(
        focusItem.file.detectedFormat,
        focusItem.targetFormat,
        focusItem.file.category,
        state.options
      )
    : "Aggiungi un file per vedere in tempo reale la pipeline di conversione.";

  return `
    <aside class="advanced-drawer ${state.advancedOpen ? "open" : ""}" aria-label="Opzioni avanzate">
      <div class="drawer-inner">
        <div class="drawer-header">
          <h3 class="drawer-title">${ICONS.sliders}<span>Opzioni avanzate</span></h3>
          <button type="button" class="card-icon-btn" data-action="toggle-advanced" title="Chiudi pannello">
            ${ICONS.x}
          </button>
        </div>

        <div class="drawer-tabs">
          <button type="button" class="drawer-tab ${state.drawerTab === "general" ? "active" : ""}" data-action="set-drawer-tab" data-tab="general">Generali</button>
          <button type="button" class="drawer-tab ${state.drawerTab === "image" ? "active" : ""}" data-action="set-drawer-tab" data-tab="image">Immagini</button>
          <button type="button" class="drawer-tab ${state.drawerTab === "media" ? "active" : ""}" data-action="set-drawer-tab" data-tab="media">Media</button>
          <button type="button" class="drawer-tab ${state.drawerTab === "data" ? "active" : ""}" data-action="set-drawer-tab" data-tab="data">Dati/Doc</button>
        </div>

        <div class="drawer-content">
          ${renderDrawerBody()}

          <div class="pipeline-preview-box">
            <span class="pipeline-preview-label">Anteprima pipeline${focusItem ? ` · ${escapeHtml(focusItem.file.name)}` : ""}</span>
            <div class="pipeline-preview-code" id="pipeline-preview-live">${escapeHtml(previewText)}</div>
          </div>
        </div>

        <div class="drawer-footer">
          <button type="button" class="reset-link" data-action="reset-options">Ripristina predefiniti</button>
          <span class="field-hint">Ctrl + ,</span>
        </div>
      </div>
    </aside>
  `;
}

function renderBottomBar(): string {
  const modified = countModifiedOptions();
  const outputLabel =
    state.options.outputMode === "custom" && state.options.customOutputDir
      ? state.options.customOutputDir
      : "Salva nella stessa cartella";
  const count = state.queue.length;

  return `
    <footer class="bottom-bar">
      <div class="bottom-left">
        <button
          type="button"
          class="output-pill"
          data-action="pick-output-dir"
          title="Scegli cartella di destinazione (${escapeHtml(outputLabel)})"
        >
          ${ICONS.folder}
          <span class="output-pill-text">${escapeHtml(outputLabel)}</span>
        </button>
      </div>

      <div class="bottom-right">
        <button
          type="button"
          class="pill-btn ${state.advancedOpen ? "active" : ""}"
          data-action="toggle-advanced"
          style="height: 40px;"
        >
          ${ICONS.sliders}
          <span>Avanzate</span>
          ${modified > 0 ? `<span class="badge-counter">${modified}</span>` : ""}
        </button>

        <button
          type="button"
          class="convert-cta"
          data-action="start-conversion"
          ${count === 0 ? "disabled" : ""}
        >
          ${ICONS.sparkles}
          <span>${count === 0 ? "Converti" : count === 1 ? "Converti 1 file" : `Converti ${count} file`}</span>
        </button>
      </div>
    </footer>
  `;
}

function renderEnginesPopover(): string {
  if (!state.enginesOpen) return "";
  const caps = state.capabilities;
  const engines = caps?.engines ?? [];

  return `
    <div class="popover-backdrop" data-action="close-popovers"></div>
    <div class="engines-popover" role="dialog" aria-label="Motori di conversione">
      <div class="engines-popover-head">
        <span class="engines-popover-title">Motori locali rilevati</span>
        <span class="engines-os-tag">${caps ? `${caps.os} · ${caps.arch}` : "rilevamento..."}</span>
      </div>
      ${engines
        .map(
          (eng) => `
        <div class="engine-row">
          <div class="engine-info">
            <div class="engine-name">${escapeHtml(eng.name)}</div>
            <div class="engine-role">${escapeHtml(eng.version ?? eng.role)}</div>
          </div>
          <span class="engine-state ${eng.available ? "ok" : "off"}">
            ${eng.available ? "Pronto" : "Opzionale"}
          </span>
        </div>
      `
        )
        .join("")}
    </div>
  `;
}

function renderFormatPickerPopover(): string {
  if (!state.picker) return "";
  const { anchorRect } = state.picker;
  const popW = 280;
  const popMaxH = 350;
  const spaceBelow = window.innerHeight - anchorRect.bottom;
  const top =
    spaceBelow > 240
      ? Math.min(anchorRect.bottom + 6, window.innerHeight - 180)
      : Math.max(12, anchorRect.top - popMaxH - 6);
  const left = Math.max(
    12,
    Math.min(anchorRect.right - popW, window.innerWidth - popW - 12)
  );

  return `
    <div class="popover-backdrop" data-action="close-popovers"></div>
    <div
      class="format-popover"
      id="format-popover"
      style="top: ${Math.round(top)}px; left: ${Math.round(left)}px;"
      role="dialog"
      aria-label="Scegli formato"
    >
      <div class="popover-search-wrap">
        ${ICONS.search}
        <input
          id="format-picker-search"
          class="popover-search"
          type="text"
          placeholder="Cerca formato (es. webp, mp3, pdf...)"
          value="${escapeHtml(state.pickerQuery)}"
          autocomplete="off"
        />
      </div>
      <div class="popover-list" id="format-popover-list">
        ${renderFormatPickerListItems()}
      </div>
    </div>
  `;
}

function renderFormatPickerListItems(): string {
  const formats = getPickerFormats();
  if (formats.length === 0) {
    return `<div class="popover-empty">Nessun formato trovato per "${escapeHtml(state.pickerQuery)}"</div>`;
  }

  const pickerItemId =
    state.picker?.kind === "item" ? state.picker.itemId : null;
  const currentItem = pickerItemId
    ? state.queue.find((q) => q.id === pickerItemId)
    : null;

  // Group by category
  const groups = new Map<FileCategory, FormatOption[]>();
  for (const fmt of formats) {
    const arr = groups.get(fmt.category) ?? [];
    arr.push(fmt);
    groups.set(fmt.category, arr);
  }

  let flatIdx = 0;
  let html = "";
  for (const [cat, list] of groups.entries()) {
    html += `<div class="popover-group-title">${escapeHtml(CATEGORY_META[cat].label)}</div>`;
    for (const fmt of list) {
      const isSelected = currentItem?.targetFormat === fmt.id;
      const isHighlighted = flatIdx === state.pickerHighlightIndex;
      html += `
        <button
          type="button"
          class="popover-item ${isSelected ? "active" : ""} ${isHighlighted ? "highlighted" : ""}"
          data-action="choose-format"
          data-format-id="${fmt.id}"
          data-flat-idx="${flatIdx}"
        >
          <div class="popover-item-left">
            <div class="popover-item-top">
              <span class="popover-fmt-code">${escapeHtml(fmt.label)}</span>
              ${
                fmt.multiHopVia
                  ? `<span class="popover-hop-tag">via ${escapeHtml(fmt.multiHopVia)}</span>`
                  : ""
              }
            </div>
            <span class="popover-fmt-desc">${escapeHtml(fmt.description)}</span>
          </div>
          ${isSelected ? `<span style="color: var(--accent); width: 15px;">${ICONS.check}</span>` : ""}
        </button>
      `;
      flatIdx++;
    }
  }
  return html;
}

function renderPlanModal(): string {
  if (!state.planModalOpen) return "";
  return `
    <div class="modal-backdrop" data-action="close-plan-modal">
      <div class="modal-card" data-stop-prop="true" role="dialog" aria-modal="true">
        <div class="modal-header">
          <h3 class="modal-title">${ICONS.sparkles}<span>Piano di conversione pronto</span></h3>
          <button type="button" class="card-icon-btn" data-action="close-plan-modal">${ICONS.x}</button>
        </div>
        <div class="modal-body">
          <div class="modal-note">
            L'interfaccia, il rilevamento file e la coda dello <strong>Step 2</strong> funzionano correttamente.
            Nel prossimo <strong>Step 3</strong> colleghiamo il motore Rust nativo (Immagini + Dati) e nello <strong>Step 4</strong> FFmpeg (Video + Audio) per eseguire queste conversioni reali su disco!
          </div>
          <div class="plan-list">
            ${state.queue
              .map(
                (item) => `
              <div class="plan-row">
                <div style="min-width: 0;">
                  <div class="plan-row-name">${escapeHtml(item.file.name)}</div>
                  <div class="field-hint" style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis;" title="${escapeHtml(buildOutputPreviewPath(item))}">
                    → ${escapeHtml(buildOutputPreviewPath(item))}
                  </div>
                </div>
                <span class="plan-row-route">${escapeHtml(item.file.detectedFormat.toUpperCase())} → ${escapeHtml(item.targetFormat.toUpperCase())}</span>
              </div>
            `
              )
              .join("")}
          </div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn-primary" data-action="close-plan-modal">Perfetto, capito</button>
        </div>
      </div>
    </div>
  `;
}

function renderApp(): void {
  const root = document.getElementById("app");
  if (!root) return;

  root.innerHTML = `
    ${renderTopbar()}

    <div class="workspace-body">
      <main class="main-scroll">
        <div class="main-container">
          ${state.queue.length === 0 ? renderEmptyWorkspace() : renderQueueWorkspace()}
        </div>
      </main>
      ${renderAdvancedDrawer()}
    </div>

    ${renderBottomBar()}

    <div class="drag-overlay ${state.isDragging ? "visible" : ""}" id="drag-overlay" aria-hidden="true">
      <div class="drag-overlay-box">
        ${ICONS.upload}
        <h2 class="drag-overlay-title">Rilascia qui i tuoi file</h2>
        <p class="drag-overlay-sub">Supporta file singoli, selezioni multiple e intere cartelle</p>
      </div>
    </div>

    ${renderEnginesPopover()}
    ${renderFormatPickerPopover()}
    ${renderPlanModal()}
    <div class="toast-stack" id="toast-stack"></div>
  `;

  if (state.picker) {
    const searchInput = document.getElementById(
      "format-picker-search"
    ) as HTMLInputElement | null;
    if (searchInput) {
      searchInput.focus();
      searchInput.setSelectionRange(
        searchInput.value.length,
        searchInput.value.length
      );
    }
  }
}

function updateLivePipelinePreview(): void {
  const el = document.getElementById("pipeline-preview-live");
  const focusItem = getSelectedOrFirstItem();
  if (el && focusItem) {
    el.textContent = describePipeline(
      focusItem.file.detectedFormat,
      focusItem.targetFormat,
      focusItem.file.category,
      state.options
    );
  }
}

/* ==========================================================================
   Event Delegation & Native Tauri Hooks
   ========================================================================== */

function setupEventListeners(): void {
  const root = document.getElementById("app");
  if (!root) return;

  root.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;

    const actionEl = target.closest<HTMLElement>("[data-action]");
    if (!actionEl) return;

    if (actionEl.dataset.stopProp === "true" || target.closest("[data-stop-prop='true']")) {
      ev.stopPropagation();
    }

    const action = actionEl.dataset.action;

    switch (action) {
      case "toggle-theme":
        toggleTheme();
        break;
      case "toggle-engines":
        state.enginesOpen = !state.enginesOpen;
        state.picker = null;
        renderApp();
        break;
      case "close-popovers":
        state.enginesOpen = false;
        state.picker = null;
        state.pickerQuery = "";
        renderApp();
        break;
      case "browse-files":
        void browseFiles();
        break;
      case "browse-folder":
        void browseFolderToImport();
        break;
      case "pick-output-dir":
        void pickOutputFolder();
        break;
      case "apply-preset": {
        const presetId = actionEl.dataset.presetId;
        if (presetId) void applyPreset(presetId);
        break;
      }
      case "select-item": {
        const itemId = actionEl.dataset.itemId;
        if (itemId && state.selectedItemId !== itemId) {
          state.selectedItemId = itemId;
          renderApp();
        }
        break;
      }
      case "remove-item": {
        const itemId = actionEl.dataset.itemId;
        if (itemId) {
          state.queue = state.queue.filter((q) => q.id !== itemId);
          if (state.selectedItemId === itemId) {
            state.selectedItemId = state.queue[0]?.id ?? null;
          }
          renderApp();
        }
        break;
      }
      case "clear-queue":
        state.queue = [];
        state.selectedItemId = null;
        state.activePresetId = null;
        renderApp();
        showToast("Coda svuotata");
        break;
      case "reveal-file": {
        const path = actionEl.dataset.path;
        if (path) void revealFileInOs(path);
        break;
      }
      case "focus-item-options": {
        const itemId = actionEl.dataset.itemId;
        const item = state.queue.find((q) => q.id === itemId);
        if (item) {
          state.selectedItemId = item.id;
          state.drawerTab = drawerTabForCategory(item.file.category);
          state.advancedOpen = true;
          renderApp();
        }
        break;
      }
      case "open-item-picker": {
        const itemId = actionEl.dataset.itemId;
        if (itemId) {
          state.enginesOpen = false;
          state.pickerQuery = "";
          state.pickerHighlightIndex = 0;
          state.picker = {
            kind: "item",
            itemId,
            anchorRect: actionEl.getBoundingClientRect(),
          };
          renderApp();
        }
        break;
      }
      case "open-batch-picker": {
        state.enginesOpen = false;
        state.pickerQuery = "";
        state.pickerHighlightIndex = 0;
        state.picker = {
          kind: "batch",
          anchorRect: actionEl.getBoundingClientRect(),
        };
        renderApp();
        break;
      }
      case "choose-format": {
        const fmtId = actionEl.dataset.formatId;
        if (fmtId) selectPickerFormat(fmtId);
        break;
      }
      case "toggle-advanced":
        state.advancedOpen = !state.advancedOpen;
        renderApp();
        break;
      case "set-drawer-tab": {
        const tab = actionEl.dataset.tab as DrawerTab | undefined;
        if (tab) {
          state.drawerTab = tab;
          renderApp();
        }
        break;
      }
      case "set-opt": {
        const key = actionEl.dataset.key as keyof AdvancedOptions | undefined;
        const val = actionEl.dataset.value;
        if (key && val !== undefined) {
          (state.options as unknown as Record<string, unknown>)[key] = val;
          renderApp();
        }
        break;
      }
      case "toggle-opt": {
        const key = actionEl.dataset.key as keyof AdvancedOptions | undefined;
        if (key) {
          const cur = Boolean(state.options[key]);
          (state.options as unknown as Record<string, unknown>)[key] = !cur;
          renderApp();
        }
        break;
      }
      case "reset-options":
        state.options = { ...DEFAULT_ADVANCED_OPTIONS };
        state.activePresetId = null;
        renderApp();
        showToast("Opzioni ripristinate ai valori predefiniti");
        break;
      case "start-conversion":
        if (state.queue.length > 0) {
          state.planModalOpen = true;
          renderApp();
        }
        break;
      case "close-plan-modal":
        state.planModalOpen = false;
        renderApp();
        break;
    }
  });

  // Live input handlers (search popover, range sliders, number/text inputs)
  root.addEventListener("input", (ev) => {
    const target = ev.target as HTMLInputElement | null;
    if (!target) return;

    if (target.id === "format-picker-search") {
      state.pickerQuery = target.value;
      state.pickerHighlightIndex = 0;
      const listEl = document.getElementById("format-popover-list");
      if (listEl) {
        listEl.innerHTML = renderFormatPickerListItems();
      }
      return;
    }

    const rangeKey = target.dataset.liveRange as keyof AdvancedOptions | undefined;
    if (rangeKey) {
      const num = Number(target.value);
      (state.options as unknown as Record<string, unknown>)[rangeKey] = num;
      const valEl = document.getElementById(`val-${rangeKey}`);
      if (valEl) valEl.textContent = `${num}%`;
      updateLivePipelinePreview();
      return;
    }

    const numKey = target.dataset.liveNumber as keyof AdvancedOptions | undefined;
    if (numKey) {
      const num = Math.max(64, Number(target.value) || 64);
      (state.options as unknown as Record<string, unknown>)[numKey] = num;
      const valEl = document.getElementById(`val-${numKey}`);
      if (valEl) valEl.textContent = `${num} px`;
      updateLivePipelinePreview();
      return;
    }

    const nullableNumKey = target.dataset.liveNullableNumber as
      | keyof AdvancedOptions
      | undefined;
    if (nullableNumKey) {
      const parsed = target.value.trim() === "" ? null : Number(target.value);
      (state.options as unknown as Record<string, unknown>)[nullableNumKey] =
        parsed && parsed > 0 ? parsed : null;
      updateLivePipelinePreview();
      return;
    }

    const textKey = target.dataset.liveOpt as keyof AdvancedOptions | undefined;
    if (textKey) {
      (state.options as unknown as Record<string, unknown>)[textKey] =
        target.value;
      updateLivePipelinePreview();
    }
  });

  root.addEventListener("change", (ev) => {
    const target = ev.target as HTMLSelectElement | HTMLInputElement | null;
    if (!target) return;

    const selectKey = target.dataset.selectOpt as keyof AdvancedOptions | undefined;
    if (selectKey) {
      (state.options as unknown as Record<string, unknown>)[selectKey] =
        target.value;
      renderApp();
      return;
    }

    if (
      target.dataset.liveRange ||
      target.dataset.liveNumber ||
      target.dataset.liveNullableNumber ||
      target.dataset.liveOpt
    ) {
      renderApp();
    }
  });

  // Global keyboard shortcuts & format picker keyboard navigation
  window.addEventListener("keydown", (ev) => {
    if (state.picker) {
      const formats = getPickerFormats();
      if (ev.key === "Escape") {
        ev.preventDefault();
        state.picker = null;
        state.pickerQuery = "";
        renderApp();
        return;
      }
      if (ev.key === "ArrowDown" && formats.length > 0) {
        ev.preventDefault();
        state.pickerHighlightIndex =
          (state.pickerHighlightIndex + 1) % formats.length;
        const listEl = document.getElementById("format-popover-list");
        if (listEl) listEl.innerHTML = renderFormatPickerListItems();
        return;
      }
      if (ev.key === "ArrowUp" && formats.length > 0) {
        ev.preventDefault();
        state.pickerHighlightIndex =
          (state.pickerHighlightIndex - 1 + formats.length) % formats.length;
        const listEl = document.getElementById("format-popover-list");
        if (listEl) listEl.innerHTML = renderFormatPickerListItems();
        return;
      }
      if (ev.key === "Enter" && formats.length > 0) {
        ev.preventDefault();
        const chosen = formats[state.pickerHighlightIndex] ?? formats[0];
        if (chosen) selectPickerFormat(chosen.id);
        return;
      }
    }

    if (ev.key === "Escape") {
      if (state.planModalOpen) {
        state.planModalOpen = false;
        renderApp();
      } else if (state.enginesOpen) {
        state.enginesOpen = false;
        renderApp();
      } else if (state.advancedOpen) {
        state.advancedOpen = false;
        renderApp();
      }
      return;
    }

    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "o") {
      ev.preventDefault();
      void browseFiles();
      return;
    }

    if ((ev.ctrlKey || ev.metaKey) && ev.key === ",") {
      ev.preventDefault();
      state.advancedOpen = !state.advancedOpen;
      renderApp();
    }
  });

  // Prevent browser default navigation on file drop
  window.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (!isTauriRuntime() && !state.isDragging) {
      setDragOverlay(true);
    }
  });
  window.addEventListener("dragleave", (e) => {
    if (!isTauriRuntime() && e.relatedTarget === null) {
      setDragOverlay(false);
    }
  });
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    if (!isTauriRuntime()) {
      setDragOverlay(false);
      const files = Array.from(e.dataTransfer?.files ?? []).map((f) => f.name);
      if (files.length > 0) void addFilePaths(files);
    }
  });
}

function setDragOverlay(visible: boolean): void {
  if (state.isDragging === visible) return;
  state.isDragging = visible;
  const overlay = document.getElementById("drag-overlay");
  if (overlay) {
    overlay.classList.toggle("visible", visible);
  }
}

async function setupTauriNativeHooks(): Promise<void> {
  if (!isTauriRuntime()) return;

  try {
    await getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === "enter" || payload.type === "over") {
        setDragOverlay(true);
      } else if (payload.type === "leave") {
        setDragOverlay(false);
      } else if (payload.type === "drop") {
        setDragOverlay(false);
        if (payload.paths.length > 0) {
          void addFilePaths(payload.paths);
        }
      }
    });
  } catch (err) {
    console.warn("DragDrop hook unavailable:", err);
  }

  try {
    state.capabilities = await invoke<SystemCapabilities>(
      "get_system_capabilities"
    );
    renderApp();
  } catch (err) {
    console.warn("Capabilities probe failed:", err);
  }
}

window.addEventListener("DOMContentLoaded", () => {
  renderApp();
  setupEventListeners();
  void setupTauriNativeHooks();
});
