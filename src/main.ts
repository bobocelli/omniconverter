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

type InspectorTab = "general" | "image" | "media" | "data";

type PickerContext =
  | { kind: "item"; itemId: string; anchorRect: DOMRect }
  | { kind: "batch"; anchorRect: DOMRect }
  | null;

interface AppState {
  theme: ThemeMode;
  queue: QueueItem[];
  selectedItemId: string | null;
  activePresetId: string | null;
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  options: AdvancedOptions;
  capabilities: SystemCapabilities | null;
  enginesOpen: boolean;
  picker: PickerContext;
  pickerQuery: string;
  pickerHighlightIndex: number;
  planOpen: boolean;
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
  inspectorOpen: false,
  inspectorTab: "general",
  options: { ...DEFAULT_ADVANCED_OPTIONS },
  capabilities: null,
  enginesOpen: false,
  picker: null,
  pickerQuery: "",
  pickerHighlightIndex: 0,
  planOpen: false,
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

function inspectorTabForCategory(cat: FileCategory): InspectorTab {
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
  el.textContent = message;
  stack.appendChild(el);
  window.setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 140ms ease";
    window.setTimeout(() => el.remove(), 160);
  }, 2400);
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

function guessCategoryFallback(ext: string): FileCategory {
  if (["png", "jpg", "jpeg", "webp", "avif", "heic", "gif", "svg", "ico", "bmp"].includes(ext)) return "image";
  if (["mp4", "mkv", "mov", "webm", "avi"].includes(ext)) return "video";
  if (["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus"].includes(ext)) return "audio";
  if (["pdf", "docx", "doc", "md", "txt", "html", "epub", "pptx"].includes(ext)) return "document";
  if (["json", "yaml", "yml", "toml", "csv", "xml", "xlsx"].includes(ext)) return "data";
  if (["zip", "7z", "rar", "tar", "gz"].includes(ext)) return "archive";
  return "unknown";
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

    state.queue.push({
      id: uid(),
      file: info,
      targetFormat,
      status: "ready",
      progress: 0,
      activePresetId: itemPresetId,
    });
    added++;
  }

  if (added > 0 && !state.selectedItemId) {
    state.selectedItemId = state.queue[0]?.id ?? null;
  }

  state.planOpen = false;
  renderApp();

  if (added > 0 && skipped > 0) {
    showToast(`Aggiunti ${added} file (${skipped} già in coda)`);
  } else if (added > 0) {
    showToast(
      added === 1 ? `Aggiunto ${inspected[0].name}` : `Aggiunti ${added} file`
    );
  } else if (skipped > 0) {
    showToast("File già presenti in coda");
  }
}

async function browseFiles(presetOverride?: PresetDefinition | null): Promise<void> {
  if (!isTauriRuntime()) {
    showToast("Selettore nativo disponibile nell'app desktop");
    return;
  }
  try {
    const selected = await openDialog({
      multiple: true,
      directory: false,
      title: presetOverride
        ? `Seleziona file — ${presetOverride.title}`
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
    showToast("Importazione cartella disponibile nell'app desktop");
    return;
  }
  try {
    const selected = await openDialog({
      multiple: true,
      directory: true,
      title: "Importa cartella",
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
    showToast("Selettore cartella disponibile nell'app desktop");
    return;
  }
  try {
    const selected = await openDialog({
      multiple: false,
      directory: true,
      title: "Scegli cartella di output",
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

  const compatible = state.queue.filter((item) =>
    preset.acceptCategories.includes(item.file.category)
  );

  if (compatible.length > 0) {
    for (const item of compatible) {
      item.targetFormat = preset.targetFormat;
      item.activePresetId = preset.id;
    }
    state.planOpen = false;
    renderApp();
    showToast(`Applicato "${preset.title}" a ${compatible.length} file`);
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
    showToast(`Impostato ${formatId.toUpperCase()} per ${updated} file`);
  }
  state.picker = null;
  state.pickerQuery = "";
  state.planOpen = false;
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

  return `
    <header class="topbar">
      <div class="topbar-left">
        <div class="brand">
          <div class="brand-mark">${ICONS.logo}</div>
          <span class="brand-name">OmniConverter</span>
        </div>

        <span class="topbar-divider" aria-hidden="true"></span>

        <div class="topbar-tools">
          <button type="button" class="btn-tool bordered" data-action="browse-files" title="Aggiungi file (Ctrl+O)">
            ${ICONS.plus}
            <span>Aggiungi file</span>
          </button>
          <button type="button" class="btn-tool" data-action="browse-folder" title="Importa intera cartella">
            ${ICONS.folderPlus}
            <span>Cartella</span>
          </button>
        </div>
      </div>

      <div class="topbar-right">
        <button
          type="button"
          class="btn-tool ${state.enginesOpen ? "active" : ""}"
          data-action="toggle-engines"
          title="Motori locali rilevati"
        >
          <span class="dot ${hasFfmpeg || !state.capabilities ? "" : "warn"}"></span>
          <span class="tabular">${state.capabilities ? `${activeCount}/${engines.length} motori` : "Motori"}</span>
        </button>

        <button
          type="button"
          class="btn-icon ${state.inspectorOpen ? "active" : ""}"
          data-action="toggle-inspector"
          title="Pannello opzioni avanzate (Ctrl+,)"
          aria-label="Apri o chiudi opzioni avanzate"
        >
          ${ICONS.panelRight}
        </button>

        <button
          type="button"
          class="btn-icon"
          data-action="toggle-theme"
          title="${state.theme === "dark" ? "Tema chiaro" : "Tema scuro"}"
          aria-label="Cambia tema"
        >
          ${state.theme === "dark" ? ICONS.sun : ICONS.moon}
        </button>
      </div>
    </header>
  `;
}

function renderLeftRail(): string {
  const o = state.options;
  const engines = state.capabilities?.engines ?? [];
  const coreEngines = engines.slice(0, 2);

  return `
    <aside class="left-rail" aria-label="Flussi rapidi e destinazione">
      <div class="rail-section">
        <h2 class="rail-heading">Flussi rapidi</h2>
        ${QUICK_PRESETS.map((preset) => {
          const isActive = state.activePresetId === preset.id;
          return `
            <button
              type="button"
              class="rail-item ${isActive ? "active" : ""}"
              data-action="apply-preset"
              data-preset-id="${preset.id}"
              title="${escapeHtml(preset.subtitle)}"
            >
              <span class="rail-item-main">
                ${getCategoryIcon(preset.category)}
                <span class="rail-item-label">${escapeHtml(preset.title)}</span>
              </span>
              <span class="rail-item-tag">${escapeHtml(preset.badge)}</span>
            </button>
          `;
        }).join("")}
      </div>

      <div class="rail-section">
        <h2 class="rail-heading">Destinazione</h2>
        <div class="rail-output-box">
          <div
            class="rail-output-path ${o.outputMode === "custom" ? "mono" : ""}"
            title="${escapeHtml(o.outputMode === "custom" ? o.customOutputDir : "Stessa cartella del file originale")}"
          >
            ${
              o.outputMode === "custom" && o.customOutputDir
                ? escapeHtml(o.customOutputDir)
                : "Stessa del file"
            }
          </div>
          <div class="rail-output-actions">
            <button type="button" class="rail-link-btn" data-action="pick-output-dir">
              Scegli cartella
            </button>
            ${
              o.outputMode === "custom"
                ? `<button type="button" class="rail-link-btn muted" data-action="set-opt" data-key="outputMode" data-value="same">Ripristina</button>`
                : ""
            }
          </div>
        </div>
      </div>

      <div class="rail-engines">
        <h2 class="rail-heading">Motori locali</h2>
        ${
          coreEngines.length > 0
            ? coreEngines
                .map(
                  (eng) => `
              <div class="rail-engine-row">
                <span class="rail-engine-left">
                  <span class="dot ${eng.available ? "" : "off"}"></span>
                  <span>${escapeHtml(eng.name)}</span>
                </span>
                <span class="rail-engine-ver">${eng.available ? "OK" : "—"}</span>
              </div>
            `
                )
                .join("")
            : `<div class="rail-engine-row"><span class="rail-engine-ver">Rilevamento...</span></div>`
        }
        <button
          type="button"
          class="rail-link-btn muted"
          style="text-align: left; padding: 4px 8px;"
          data-action="toggle-engines"
        >
          Tutti i motori (${engines.filter((e) => e.available).length}/${engines.length || 6})
        </button>
      </div>
    </aside>
  `;
}

function renderEmptyWorkbench(): string {
  return `
    <div class="empty-workbench">
      <div
        class="drop-frame"
        data-action="browse-files"
        role="button"
        tabindex="0"
        aria-label="Trascina file o cartelle oppure clicca per sfogliare"
      >
        <div class="drop-frame-icon">${ICONS.upload}</div>
        <h1 class="drop-frame-title">Trascina file o cartelle qui</h1>
        <p class="drop-frame-desc">
          Conversioni eseguite localmente sul tuo computer. Scegli i file dal disco oppure usa uno dei flussi rapidi nella barra a sinistra.
        </p>
        <div class="drop-frame-actions">
          <button type="button" class="btn-primary" data-action="browse-files" data-stop-prop="true">
            ${ICONS.plus}
            <span>Scegli file</span>
          </button>
          <button type="button" class="btn-secondary" data-action="browse-folder" data-stop-prop="true">
            ${ICONS.folderPlus}
            <span>Importa cartella</span>
          </button>
        </div>
        <div class="drop-frame-formats">
          <span>Immagini · Video · Audio · Documenti · Dati · Archivi</span>
          <span class="kbd">Ctrl+O</span>
        </div>
      </div>
    </div>
  `;
}

function renderQueueWorkbench(): string {
  const totalBytes = state.queue.reduce((acc, q) => acc + q.file.sizeBytes, 0);

  return `
    <div class="queue-header-bar">
      <div class="queue-header-left tabular">
        <span class="queue-header-count">${state.queue.length} ${state.queue.length === 1 ? "file" : "file"}</span>
        <span class="row-meta-sep">·</span>
        <span>${formatBytes(totalBytes)}</span>
      </div>

      <div class="queue-header-right">
        <button type="button" class="btn-tool bordered" data-action="open-batch-picker" style="height: 26px; font-size: 12px;">
          <span>Tutti in...</span>
          ${ICONS.chevronDown}
        </button>
        <button type="button" class="btn-tool" data-action="clear-queue" style="height: 26px; font-size: 12px;">
          ${ICONS.trash}
          <span>Svuota</span>
        </button>
      </div>
    </div>

    <div class="queue-scroll">
      <div class="queue-table">
        ${state.queue.map((item) => renderQueueRow(item)).join("")}
      </div>

      <div class="queue-drop-hint" data-action="browse-files" role="button" tabindex="0">
        <span>Trascina altri file o cartelle nella finestra per aggiungerli alla coda</span>
        <span class="kbd">Ctrl+O</span>
      </div>
    </div>

    ${state.planOpen ? renderInlinePlanStrip() : ""}
  `;
}

function renderQueueRow(item: QueueItem): string {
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
      class="queue-row ${isSelected ? "selected" : ""}"
      data-action="select-item"
      data-item-id="${item.id}"
    >
      <div class="row-thumb">
        ${
          item.file.previewDataUrl
            ? `<img src="${item.file.previewDataUrl}" alt="" loading="lazy" />`
            : getCategoryIcon(cat)
        }
      </div>

      <div class="row-info">
        <div class="row-name" title="${escapeHtml(item.file.path)}">${escapeHtml(item.file.name)}</div>
        <div class="row-meta tabular">
          <span>${escapeHtml(catMeta.shortLabel)}</span>
          <span class="row-meta-sep">·</span>
          <span>${formatBytes(item.file.sizeBytes)}</span>
          <span class="row-meta-sep">·</span>
          <span class="row-pipeline" title="${escapeHtml(pipelineSummary)}">${escapeHtml(pipelineSummary)}</span>
        </div>
      </div>

      <div class="row-conversion" data-stop-prop="true">
        <span class="ext-src">${escapeHtml(srcLabel)}</span>
        <span class="ext-arrow">${ICONS.arrowRight}</span>
        <button
          type="button"
          class="ext-target-btn"
          data-action="open-item-picker"
          data-item-id="${item.id}"
          title="Scegli formato di output"
        >
          <span>${escapeHtml(item.targetFormat.toUpperCase())}</span>
          ${ICONS.chevronDown}
        </button>
      </div>

      <div class="row-actions" data-stop-prop="true">
        <button
          type="button"
          class="btn-icon"
          data-action="focus-item-options"
          data-item-id="${item.id}"
          title="Apri opzioni avanzate"
        >
          ${ICONS.sliders}
        </button>
        ${
          item.file.parentDir
            ? `<button
                type="button"
                class="btn-icon"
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
          class="btn-icon danger"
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

function renderInlinePlanStrip(): string {
  return `
    <div class="plan-strip" role="region" aria-label="Riepilogo piano di conversione">
      <div class="plan-strip-head">
        <span class="plan-strip-title">Piano pronto (${state.queue.length} ${state.queue.length === 1 ? "file" : "file"})</span>
        <button type="button" class="btn-icon" data-action="close-plan" title="Chiudi anteprima">${ICONS.x}</button>
      </div>
      <p class="plan-strip-note">
        Coda, rilevamento formati e parametri sono verificati. Nello <strong>Step 3</strong> colleghiamo il motore Rust (Immagini + Dati) e nello <strong>Step 4</strong> FFmpeg (Video + Audio) per scrivere i file su disco.
      </p>
      <div class="plan-rows">
        ${state.queue
          .map(
            (item) => `
          <div class="plan-item">
            <span class="plan-item-path" title="${escapeHtml(buildOutputPreviewPath(item))}">${escapeHtml(buildOutputPreviewPath(item))}</span>
            <span class="plan-item-route">${escapeHtml(item.file.detectedFormat.toUpperCase())} → ${escapeHtml(item.targetFormat.toUpperCase())}</span>
          </div>
        `
          )
          .join("")}
      </div>
    </div>
  `;
}

function renderInspectorFields(): string {
  const o = state.options;

  if (state.inspectorTab === "general") {
    return `
      <div class="field">
        <span class="field-label">Cartella di output</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${o.outputMode === "same" ? "active" : ""}" data-action="set-opt" data-key="outputMode" data-value="same">Stessa del file</button>
          <button type="button" class="seg-btn ${o.outputMode === "custom" ? "active" : ""}" data-action="set-opt" data-key="outputMode" data-value="custom">Personalizzata</button>
        </div>
        ${
          o.outputMode === "custom"
            ? `<div class="folder-inline">
                <div class="folder-display" title="${escapeHtml(o.customOutputDir)}">${escapeHtml(o.customOutputDir || "Nessuna cartella")}</div>
                <button type="button" class="btn-tool bordered" data-action="pick-output-dir" title="Sfoglia">${ICONS.folder}</button>
              </div>`
            : `<span class="field-help">I file convertiti vengono creati nella cartella di origine.</span>`
        }
      </div>

      <div class="field">
        <span class="field-label">Conflitto nome file</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${o.overwritePolicy === "suffix" ? "active" : ""}" data-action="set-opt" data-key="overwritePolicy" data-value="suffix">Suffisso</button>
          <button type="button" class="seg-btn ${o.overwritePolicy === "overwrite" ? "active" : ""}" data-action="set-opt" data-key="overwritePolicy" data-value="overwrite">Sovrascrivi</button>
          <button type="button" class="seg-btn ${o.overwritePolicy === "skip" ? "active" : ""}" data-action="set-opt" data-key="overwritePolicy" data-value="skip">Salta</button>
        </div>
      </div>

      ${
        o.overwritePolicy === "suffix"
          ? `<div class="field">
              <label class="field-label" for="opt-suffix">Suffisso</label>
              <input
                id="opt-suffix"
                class="input-box"
                type="text"
                value="${escapeHtml(o.filenameSuffix)}"
                data-live-opt="filenameSuffix"
                placeholder="_converted"
              />
              <span class="field-help">Esempio: immagine${escapeHtml(o.filenameSuffix)}.webp</span>
            </div>`
          : ""
      }
    `;
  }

  if (state.inspectorTab === "image") {
    return `
      <div class="field">
        <div class="field-head">
          <label class="field-label" for="opt-img-quality">Qualità</label>
          <span class="field-val tabular" id="val-imageQuality">${o.imageQuality}%</span>
        </div>
        <input
          id="opt-img-quality"
          class="range-input"
          type="range"
          min="10"
          max="100"
          step="1"
          value="${o.imageQuality}"
          data-live-range="imageQuality"
        />
      </div>

      <div class="field">
        <span class="field-label">Ridimensionamento</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${o.imageResizeMode === "original" ? "active" : ""}" data-action="set-opt" data-key="imageResizeMode" data-value="original">Originale</button>
          <button type="button" class="seg-btn ${o.imageResizeMode === "maxWidth" ? "active" : ""}" data-action="set-opt" data-key="imageResizeMode" data-value="maxWidth">Largh. max</button>
          <button type="button" class="seg-btn ${o.imageResizeMode === "scale" ? "active" : ""}" data-action="set-opt" data-key="imageResizeMode" data-value="scale">Scala %</button>
        </div>
      </div>

      ${
        o.imageResizeMode === "maxWidth"
          ? `<div class="field">
              <div class="field-head">
                <label class="field-label" for="opt-max-width">Larghezza massima</label>
                <span class="field-val tabular" id="val-imageMaxWidth">${o.imageMaxWidth} px</span>
              </div>
              <input
                id="opt-max-width"
                class="input-box"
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
          ? `<div class="field">
              <div class="field-head">
                <label class="field-label" for="opt-scale">Fattore scala</label>
                <span class="field-val tabular" id="val-imageScalePercent">${o.imageScalePercent}%</span>
              </div>
              <input
                id="opt-scale"
                class="range-input"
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

      <button type="button" class="switch-row" data-action="toggle-opt" data-key="stripMetadata">
        <div class="switch-copy">
          <span class="switch-title">Rimuovi metadati EXIF</span>
          <span class="switch-desc">Elimina posizione GPS, fotocamera e data</span>
        </div>
        <span class="switch-track ${o.stripMetadata ? "on" : ""}"></span>
      </button>
    `;
  }

  if (state.inspectorTab === "media") {
    return `
      <div class="field">
        <span class="field-label">Profilo codifica video</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${o.videoPreset === "fast" ? "active" : ""}" data-action="set-opt" data-key="videoPreset" data-value="fast">Veloce</button>
          <button type="button" class="seg-btn ${o.videoPreset === "balanced" ? "active" : ""}" data-action="set-opt" data-key="videoPreset" data-value="balanced">Bilanciato</button>
          <button type="button" class="seg-btn ${o.videoPreset === "quality" ? "active" : ""}" data-action="set-opt" data-key="videoPreset" data-value="quality">Qualità</button>
        </div>
      </div>

      <div class="field">
        <label class="field-label" for="opt-video-res">Risoluzione</label>
        <select id="opt-video-res" class="select-box" data-select-opt="videoResolution">
          <option value="original" ${o.videoResolution === "original" ? "selected" : ""}>Originale</option>
          <option value="2160p" ${o.videoResolution === "2160p" ? "selected" : ""}>2160p (4K)</option>
          <option value="1080p" ${o.videoResolution === "1080p" ? "selected" : ""}>1080p (Full HD)</option>
          <option value="720p" ${o.videoResolution === "720p" ? "selected" : ""}>720p (HD)</option>
          <option value="480p" ${o.videoResolution === "480p" ? "selected" : ""}>480p</option>
        </select>
      </div>

      <div class="field">
        <div class="field-head">
          <label class="field-label" for="opt-target-mb">Limite peso (MB)</label>
          <span class="field-val tabular">${o.videoTargetMb ? `${o.videoTargetMb} MB` : "Nessuno"}</span>
        </div>
        <input
          id="opt-target-mb"
          class="input-box"
          type="number"
          min="1"
          max="4096"
          step="0.5"
          placeholder="Es. 9.5 per Discord"
          value="${o.videoTargetMb ?? ""}"
          data-live-nullable-number="videoTargetMb"
        />
      </div>

      <div class="field">
        <span class="field-label">Bitrate audio</span>
        <div class="segmented">
          ${(["128k", "192k", "256k", "320k"] as const)
            .map(
              (br) => `<button type="button" class="seg-btn ${o.audioBitrate === br ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="${br}">${br}</button>`
            )
            .join("")}
        </div>
      </div>

      <button type="button" class="switch-row" data-action="toggle-opt" data-key="streamCopy">
        <div class="switch-copy">
          <span class="switch-title">Stream copy (Remux)</span>
          <span class="switch-desc">Cambia contenitore senza ricodificare</span>
        </div>
        <span class="switch-track ${o.streamCopy ? "on" : ""}"></span>
      </button>
    `;
  }

  return `
    <button type="button" class="switch-row" data-action="toggle-opt" data-key="dataPrettyPrint">
      <div class="switch-copy">
        <span class="switch-title">Output formattato</span>
        <span class="switch-desc">Indenta JSON, YAML e XML</span>
      </div>
      <span class="switch-track ${o.dataPrettyPrint ? "on" : ""}"></span>
    </button>

    <div class="field">
      <span class="field-label">Delimitatore CSV</span>
      <div class="segmented">
        <button type="button" class="seg-btn ${o.csvDelimiter === "," ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value=",">Virgola (,)</button>
        <button type="button" class="seg-btn ${o.csvDelimiter === ";" ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value=";">Punto e v. (;)</button>
        <button type="button" class="seg-btn ${o.csvDelimiter === "\t" ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value="\t">Tab</button>
      </div>
    </div>

    <div class="field">
      <span class="field-label">Compressione PDF</span>
      <div class="segmented">
        <button type="button" class="seg-btn ${o.pdfCompression === "none" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="none">Nessuna</button>
        <button type="button" class="seg-btn ${o.pdfCompression === "balanced" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="balanced">Media</button>
        <button type="button" class="seg-btn ${o.pdfCompression === "strong" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="strong">Forte</button>
      </div>
    </div>
  `;
}

function renderInspector(): string {
  const focusItem = getSelectedOrFirstItem();
  const previewText = focusItem
    ? describePipeline(
        focusItem.file.detectedFormat,
        focusItem.targetFormat,
        focusItem.file.category,
        state.options
      )
    : "Seleziona o aggiungi un file per vedere la pipeline.";

  return `
    <aside class="inspector-pane ${state.inspectorOpen ? "open" : ""}" aria-label="Opzioni avanzate">
      <div class="inspector-inner">
        <div class="inspector-header">
          <h3 class="inspector-title">Opzioni avanzate</h3>
          <button type="button" class="btn-icon" data-action="toggle-inspector" title="Chiudi">${ICONS.x}</button>
        </div>

        <div class="inspector-tabs">
          <button type="button" class="inspector-tab ${state.inspectorTab === "general" ? "active" : ""}" data-action="set-inspector-tab" data-tab="general">Output</button>
          <button type="button" class="inspector-tab ${state.inspectorTab === "image" ? "active" : ""}" data-action="set-inspector-tab" data-tab="image">Immagini</button>
          <button type="button" class="inspector-tab ${state.inspectorTab === "media" ? "active" : ""}" data-action="set-inspector-tab" data-tab="media">Media</button>
          <button type="button" class="inspector-tab ${state.inspectorTab === "data" ? "active" : ""}" data-action="set-inspector-tab" data-tab="data">Dati</button>
        </div>

        <div class="inspector-body">
          ${renderInspectorFields()}

          <div class="pipeline-box">
            <span class="pipeline-label">Pipeline${focusItem ? ` · ${escapeHtml(focusItem.file.name)}` : ""}</span>
            <div class="pipeline-code" id="pipeline-preview-live">${escapeHtml(previewText)}</div>
          </div>
        </div>

        <div class="inspector-footer">
          <button type="button" class="rail-link-btn muted" data-action="reset-options">Ripristina predefiniti</button>
          <span class="kbd">Ctrl+,</span>
        </div>
      </div>
    </aside>
  `;
}

function renderBottomBar(): string {
  const modified = countModifiedOptions();
  const count = state.queue.length;
  const totalBytes = state.queue.reduce((acc, q) => acc + q.file.sizeBytes, 0);
  const activePreset = QUICK_PRESETS.find((p) => p.id === state.activePresetId);

  return `
    <footer class="bottom-bar">
      <div class="bottom-status tabular">
        <span>${
          count === 0
            ? "Pronto — nessun file in coda"
            : `Pronto · ${count} ${count === 1 ? "file" : "file"} · ${formatBytes(totalBytes)}`
        }</span>
        ${
          activePreset
            ? `<span class="active-preset-tag">
                <span>${escapeHtml(activePreset.title)}</span>
                <button type="button" data-action="clear-preset" title="Rimuovi preset">${ICONS.x}</button>
              </span>`
            : ""
        }
      </div>

      <div class="bottom-actions">
        <button
          type="button"
          class="btn-tool bordered ${state.inspectorOpen ? "active" : ""}"
          data-action="toggle-inspector"
          style="height: 34px;"
        >
          ${ICONS.sliders}
          <span>Avanzate</span>
          ${modified > 0 ? `<span class="opt-count">${modified}</span>` : ""}
        </button>

        <button
          type="button"
          class="btn-primary"
          data-action="start-conversion"
          ${count === 0 ? "disabled" : ""}
        >
          ${ICONS.play}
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
    <div class="engines-popover" role="dialog" aria-label="Motori di conversione locali">
      <div class="engines-head">
        <span class="engines-title">Motori di conversione</span>
        <span class="engines-os">${caps ? `${caps.os}/${caps.arch}` : "—"}</span>
      </div>
      ${engines
        .map(
          (eng) => `
        <div class="engine-row">
          <div style="min-width: 0;">
            <div class="engine-name">${escapeHtml(eng.name)}</div>
            <div class="engine-sub">${escapeHtml(eng.version ?? eng.role)}</div>
          </div>
          <span class="engine-status ${eng.available ? "ok" : ""}">
            <span class="dot ${eng.available ? "" : "off"}"></span>
            <span>${eng.available ? "Pronto" : "Opzionale"}</span>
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
  const popW = 272;
  const popMaxH = 340;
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
      aria-label="Seleziona formato di destinazione"
    >
      <div class="popover-search-row">
        ${ICONS.search}
        <input
          id="format-picker-search"
          class="popover-search-input"
          type="text"
          placeholder="Cerca formato (webp, mp3, pdf...)"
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
    return `<div class="popover-empty">Nessun formato per "${escapeHtml(state.pickerQuery)}"</div>`;
  }

  const pickerItemId =
    state.picker?.kind === "item" ? state.picker.itemId : null;
  const currentItem = pickerItemId
    ? state.queue.find((q) => q.id === pickerItemId)
    : null;

  const groups = new Map<FileCategory, FormatOption[]>();
  for (const fmt of formats) {
    const arr = groups.get(fmt.category) ?? [];
    arr.push(fmt);
    groups.set(fmt.category, arr);
  }

  let flatIdx = 0;
  let html = "";
  for (const [cat, list] of groups.entries()) {
    html += `<div class="popover-group">${escapeHtml(CATEGORY_META[cat].label)}</div>`;
    for (const fmt of list) {
      const isSelected = currentItem?.targetFormat === fmt.id;
      const isHighlighted = flatIdx === state.pickerHighlightIndex;
      html += `
        <button
          type="button"
          class="popover-option ${isSelected ? "active" : ""} ${isHighlighted ? "highlighted" : ""}"
          data-action="choose-format"
          data-format-id="${fmt.id}"
          data-flat-idx="${flatIdx}"
        >
          <div class="popover-option-copy">
            <div class="popover-option-top">
              <span class="popover-code">${escapeHtml(fmt.label)}</span>
              ${
                fmt.multiHopVia
                  ? `<span class="popover-hop">via ${escapeHtml(fmt.multiHopVia)}</span>`
                  : ""
              }
            </div>
            <span class="popover-desc">${escapeHtml(fmt.description)}</span>
          </div>
          ${isSelected ? `<span style="color: var(--accent-text); width: 14px;">${ICONS.check}</span>` : ""}
        </button>
      `;
      flatIdx++;
    }
  }
  return html;
}

function renderApp(): void {
  const root = document.getElementById("app");
  if (!root) return;

  root.innerHTML = `
    ${renderTopbar()}

    <div class="workbench-body">
      ${renderLeftRail()}
      <main class="workbench-main">
        ${state.queue.length === 0 ? renderEmptyWorkbench() : renderQueueWorkbench()}
      </main>
      ${renderInspector()}
    </div>

    ${renderBottomBar()}

    <div class="drag-overlay ${state.isDragging ? "visible" : ""}" id="drag-overlay" aria-hidden="true">
      <div class="drag-box">
        ${ICONS.upload}
        <h2 class="drag-title">Rilascia per aggiungere alla coda</h2>
        <p class="drag-sub">Supporta file singoli, selezioni multiple e cartelle</p>
      </div>
    </div>

    ${renderEnginesPopover()}
    ${renderFormatPickerPopover()}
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
   Events & Native Tauri Bindings
   ========================================================================== */

function setupEventListeners(): void {
  const root = document.getElementById("app");
  if (!root) return;

  root.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;

    const actionEl = target.closest<HTMLElement>("[data-action]");
    if (!actionEl) return;

    if (
      actionEl.dataset.stopProp === "true" ||
      target.closest("[data-stop-prop='true']")
    ) {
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
      case "clear-preset":
        state.activePresetId = null;
        renderApp();
        break;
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
          if (state.queue.length === 0) state.planOpen = false;
          renderApp();
        }
        break;
      }
      case "clear-queue":
        state.queue = [];
        state.selectedItemId = null;
        state.activePresetId = null;
        state.planOpen = false;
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
          state.inspectorTab = inspectorTabForCategory(item.file.category);
          state.inspectorOpen = true;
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
      case "open-batch-picker":
        state.enginesOpen = false;
        state.pickerQuery = "";
        state.pickerHighlightIndex = 0;
        state.picker = {
          kind: "batch",
          anchorRect: actionEl.getBoundingClientRect(),
        };
        renderApp();
        break;
      case "choose-format": {
        const fmtId = actionEl.dataset.formatId;
        if (fmtId) selectPickerFormat(fmtId);
        break;
      }
      case "toggle-inspector":
        state.inspectorOpen = !state.inspectorOpen;
        renderApp();
        break;
      case "set-inspector-tab": {
        const tab = actionEl.dataset.tab as InspectorTab | undefined;
        if (tab) {
          state.inspectorTab = tab;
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
        showToast("Opzioni ripristinate");
        break;
      case "start-conversion":
        if (state.queue.length > 0) {
          state.planOpen = !state.planOpen;
          renderApp();
        }
        break;
      case "close-plan":
        state.planOpen = false;
        renderApp();
        break;
    }
  });

  root.addEventListener("input", (ev) => {
    const target = ev.target as HTMLInputElement | null;
    if (!target) return;

    if (target.id === "format-picker-search") {
      state.pickerQuery = target.value;
      state.pickerHighlightIndex = 0;
      const listEl = document.getElementById("format-popover-list");
      if (listEl) listEl.innerHTML = renderFormatPickerListItems();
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
      if (state.planOpen) {
        state.planOpen = false;
        renderApp();
      } else if (state.enginesOpen) {
        state.enginesOpen = false;
        renderApp();
      } else if (state.inspectorOpen) {
        state.inspectorOpen = false;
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
      state.inspectorOpen = !state.inspectorOpen;
      renderApp();
    }
  });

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
  if (overlay) overlay.classList.toggle("visible", visible);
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
