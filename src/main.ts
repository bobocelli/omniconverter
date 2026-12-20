import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import {
  CATEGORY_META,
  DEFAULT_ADVANCED_OPTIONS,
  FORMAT_CATALOG,
  QUICK_PRESETS,
  describePipeline,
  formatBytes,
  getDefaultTargetFormat,
  getFormatById,
  getTargetFormatsFor,
} from "./catalog";
import { ICONS, getCategoryIcon } from "./icons";
import type {
  AdvancedOptions,
  ConvertResult,
  EngineStatus,
  FileCategory,
  FileInfo,
  FormatOption,
  PresetDefinition,
  QueueItem,
  SystemCapabilities,
  ThemeMode,
} from "./types";

type AdvancedTab = "general" | "image" | "media" | "data";
type QueueViewMode = "list" | "tiles";
type QueueFilter = "all" | "ready" | "done" | "error";
type UpdaterStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "error";

interface UpdaterState {
  status: UpdaterStatus;
  version: string | null;
  notes: string | null;
  progress: number;
  dismissed: boolean;
  error: string | null;
}

type PickerContext =
  | { kind: "item"; itemId: string; anchorRect: DOMRect }
  | { kind: "batch"; anchorRect: DOMRect }
  | null;

interface AppState {
  theme: ThemeMode;
  viewMode: QueueViewMode;
  queue: QueueItem[];
  queueFilter: QueueFilter;
  selectedItemId: string | null;
  activePresetId: string | null;
  advancedOpen: boolean;
  advancedTab: AdvancedTab;
  options: AdvancedOptions;
  capabilities: SystemCapabilities | null;
  enginesOpen: boolean;
  picker: PickerContext;
  pickerQuery: string;
  pickerHighlightIndex: number;
  isConverting: boolean;
  stopRequested: boolean;
  batchProgress: { completed: number; active: number; total: number } | null;
  isDragging: boolean;
  appVersion: string;
  updater: UpdaterState;
}

const THEME_STORAGE_KEY = "omniconverter.theme";
const PREFS_STORAGE_KEY = "omniconverter.prefs.v1";

interface SavedPrefs {
  viewMode: "list" | "tiles";
  advancedOpen: boolean;
  options: AdvancedOptions;
}

function loadSavedPrefs(): SavedPrefs {
  const fallback: SavedPrefs = {
    viewMode: "list",
    advancedOpen: false,
    options: { ...DEFAULT_ADVANCED_OPTIONS },
  };
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<SavedPrefs>;
    const viewMode: "list" | "tiles" = parsed.viewMode === "tiles" ? "tiles" : "list";
    const advancedOpen = Boolean(parsed.advancedOpen);
    const mergedOptions: AdvancedOptions = {
      ...DEFAULT_ADVANCED_OPTIONS,
      ...(parsed.options && typeof parsed.options === "object" ? parsed.options : {}),
    };
    return { viewMode, advancedOpen, options: mergedOptions };
  } catch {
    return fallback;
  }
}

let lastSavedPrefsJson = "";

function persistPrefsIfChanged(): void {
  try {
    const payload: SavedPrefs = {
      viewMode: state.viewMode,
      advancedOpen: state.advancedOpen,
      options: state.options,
    };
    const serialized = JSON.stringify(payload);
    if (serialized !== lastSavedPrefsJson) {
      localStorage.setItem(PREFS_STORAGE_KEY, serialized);
      lastSavedPrefsJson = serialized;
    }
  } catch {
    // ignore storage quota errors
  }
}

function loadInitialTheme(): ThemeMode {
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "light" || attr === "dark") return attr;
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // ignore
  }
  return "light";
}

const initialPrefs = loadSavedPrefs();

const state: AppState = {
  theme: loadInitialTheme(),
  viewMode: initialPrefs.viewMode,
  queue: [],
  queueFilter: "all",
  selectedItemId: null,
  activePresetId: null,
  advancedOpen: initialPrefs.advancedOpen,
  advancedTab: "image",
  options: initialPrefs.options,
  capabilities: null,
  enginesOpen: false,
  picker: null,
  pickerQuery: "",
  pickerHighlightIndex: 0,
  isConverting: false,
  stopRequested: false,
  batchProgress: null,
  isDragging: false,
  appVersion: "",
  updater: {
    status: "idle",
    version: null,
    notes: null,
    progress: 0,
    dismissed: false,
    error: null,
  },
};

let pendingUpdateHandle: Update | null = null;
const cancelledItemIds = new Set<string>();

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
  if (o.recursiveFolderImport !== d.recursiveFolderImport) count++;
  if (o.maxConcurrency !== d.maxConcurrency) count++;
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

function tabForCategory(cat: FileCategory): AdvancedTab {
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

function getEngineInstallCommand(engineId: string): string | null {
  const os = state.capabilities?.os ?? "windows";
  const win: Record<string, string> = {
    ffmpeg: "winget install Gyan.FFmpeg",
    pandoc: "winget install JohnMacFarlane.Pandoc",
    magick: "winget install ImageMagick.ImageMagick",
    soffice: "winget install TheDocumentFoundation.LibreOffice",
    "7z": "winget install 7zip.7zip",
  };
  const mac: Record<string, string> = {
    ffmpeg: "brew install ffmpeg",
    pandoc: "brew install pandoc",
    magick: "brew install imagemagick",
    soffice: "brew install --cask libreoffice",
    "7z": "brew install p7zip",
  };
  const linux: Record<string, string> = {
    ffmpeg: "sudo apt install ffmpeg",
    pandoc: "sudo apt install pandoc",
    magick: "sudo apt install imagemagick",
    soffice: "sudo apt install libreoffice",
    "7z": "sudo apt install p7zip-full",
  };
  const table = os === "macos" ? mac : os === "linux" ? linux : win;
  return table[engineId] ?? null;
}

function getRequiredEngineId(
  sourceFormat: string,
  targetFormat: string,
  category: FileCategory
): string | null {
  const src = sourceFormat.toLowerCase();
  const dst = targetFormat.toLowerCase();

  if (category === "video" || category === "audio") return "ffmpeg";
  if (category === "image") {
    if (dst === "gif" && src !== "gif") return "ffmpeg";
    if (dst === "pdf") return "rust";
    return "rust";
  }
  if (category === "data") return "rust";
  if (category === "archive") {
    if (src === "7z" || src === "rar" || dst === "7z") return "7z";
    return "rust";
  }
  if (category === "document") {
    const nativeText = new Set(["md", "html", "txt"]);
    if (nativeText.has(src) && nativeText.has(dst)) return "rust";
    if (src === "pdf" && (dst === "png" || dst === "jpg")) return "magick";
    if (dst === "pdf") return "soffice";
    return "pandoc";
  }
  const fmt = getFormatById(dst);
  return fmt?.engine ?? null;
}

function getMissingEngineFor(
  sourceFormat: string,
  targetFormat: string,
  category: FileCategory
): EngineStatus | null {
  const engines = state.capabilities?.engines;
  if (!engines || engines.length === 0) return null;
  const reqId = getRequiredEngineId(sourceFormat, targetFormat, category);
  if (!reqId || reqId === "rust") return null;
  const found = engines.find((e) => e.id === reqId);
  if (found && !found.available) return found;
  return null;
}

function getVisibleQueueItems(): QueueItem[] {
  if (state.queueFilter === "all") return state.queue;
  return state.queue.filter((item) => {
    if (state.queueFilter === "ready") {
      return item.status === "ready" || item.status === "queued" || item.status === "converting";
    }
    return item.status === state.queueFilter;
  });
}

async function copyInstallCommand(engineId: string): Promise<void> {
  const cmd = getEngineInstallCommand(engineId);
  if (!cmd) return;
  try {
    await navigator.clipboard.writeText(cmd);
    showToast(`Copiato: ${cmd}`);
  } catch {
    showToast(cmd);
  }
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
    el.style.transition = "opacity 150ms ease";
    window.setTimeout(() => el.remove(), 170);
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
      inspected = await invoke<FileInfo[]>("inspect_files", {
        paths,
        recursive: state.options.recursiveFolderImport,
      });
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

async function openFileInOs(path: string): Promise<void> {
  if (!isTauriRuntime() || !path) return;
  try {
    await invoke("open_file_path", { path });
  } catch (err) {
    showToast(`Impossibile aprire il file: ${String(err)}`);
  }
}

function duplicateItem(itemId: string): void {
  if (state.isConverting) return;
  const idx = state.queue.findIndex((q) => q.id === itemId);
  if (idx === -1) return;
  const orig = state.queue[idx];
  const validFormats = getTargetFormatsFor(
    orig.file.category,
    orig.file.detectedFormat
  );
  const altFormat =
    validFormats.find((f) => f.id !== orig.targetFormat)?.id ??
    orig.targetFormat;

  const clone: QueueItem = {
    id: uid(),
    file: orig.file,
    targetFormat: altFormat,
    status: "ready",
    progress: 0,
    activePresetId: null,
  };
  state.queue.splice(idx + 1, 0, clone);
  state.selectedItemId = clone.id;
  renderApp();
  showToast(`Duplicato → ${altFormat.toUpperCase()}`);
}

function clearCompletedItems(): void {
  if (state.isConverting) return;
  const before = state.queue.length;
  state.queue = state.queue.filter((item) => item.status !== "done");
  const removed = before - state.queue.length;
  if (removed === 0) return;
  if (
    state.selectedItemId &&
    !state.queue.some((q) => q.id === state.selectedItemId)
  ) {
    state.selectedItemId = state.queue[0]?.id ?? null;
  }
  if (state.queueFilter === "done") {
    state.queueFilter = "all";
  }
  renderApp();
  showToast(
    removed === 1
      ? "Rimosso 1 file completato"
      : `Rimossi ${removed} file completati`
  );
}

async function checkForAppUpdates(manual = false): Promise<void> {
  if (!isTauriRuntime()) {
    if (manual) showToast("Aggiornamenti disponibili solo nell'app desktop");
    return;
  }
  if (
    state.updater.status === "checking" ||
    state.updater.status === "downloading"
  ) {
    return;
  }

  state.updater.status = "checking";
  state.updater.error = null;
  if (manual) renderApp();

  try {
    const update = await check();
    if (update) {
      pendingUpdateHandle = update;
      state.updater = {
        status: "available",
        version: update.version,
        notes: update.body ?? null,
        progress: 0,
        dismissed: false,
        error: null,
      };
      renderApp();
      if (manual) {
        showToast(`Aggiornamento v${update.version} disponibile`);
      }
    } else {
      pendingUpdateHandle = null;
      state.updater = {
        status: "idle",
        version: null,
        notes: null,
        progress: 0,
        dismissed: false,
        error: null,
      };
      renderApp();
      if (manual) {
        showToast("OmniConverter è già aggiornato");
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (manual) {
      state.updater.status = "error";
      state.updater.error = msg;
      renderApp();
      showToast("Impossibile verificare aggiornamenti");
    } else {
      state.updater.status = "idle";
      console.warn("Silent update check skipped:", msg);
    }
  }
}

async function installPendingUpdate(): Promise<void> {
  if (!pendingUpdateHandle || state.updater.status === "downloading") return;

  state.updater.status = "downloading";
  state.updater.progress = 0;
  state.updater.error = null;
  renderApp();

  let downloaded = 0;
  let contentLength = 0;

  try {
    await pendingUpdateHandle.downloadAndInstall((event) => {
      switch (event.event) {
        case "Started":
          contentLength = event.data.contentLength ?? 0;
          break;
        case "Progress": {
          downloaded += event.data.chunkLength;
          const pct =
            contentLength > 0
              ? Math.min(100, Math.round((downloaded / contentLength) * 100))
              : 0;
          state.updater.progress = pct;
          const bar = document.querySelector<HTMLElement>("[data-updater-bar]");
          const label = document.querySelector<HTMLElement>(
            "[data-updater-pct]"
          );
          if (bar) bar.style.width = `${pct}%`;
          if (label) label.textContent = contentLength > 0 ? `${pct}%` : "…";
          break;
        }
        case "Finished":
          state.updater.progress = 100;
          break;
      }
    });

    state.updater.status = "ready";
    renderApp();
    showToast("Aggiornamento pronto, riavvio in corso...");
    await relaunch();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.updater.status = "error";
    state.updater.error = msg;
    renderApp();
    showToast("Errore durante l'aggiornamento");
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
      item.status = "ready";
      item.progress = 0;
      item.errorMessage = undefined;
    }
    renderApp();
    showToast(`Preset "${preset.title}" applicato a ${compatible.length} file`);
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
      item.status = "ready";
      item.progress = 0;
      item.errorMessage = undefined;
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
        item.status = "ready";
        item.progress = 0;
        item.errorMessage = undefined;
        updated++;
      }
    }
    showToast(`Impostato ${formatId.toUpperCase()} per ${updated} file`);
  }
  state.picker = null;
  state.pickerQuery = "";
  renderApp();
}

function resolveEffectiveConcurrency(): number {
  const configured = Number(state.options.maxConcurrency) || 0;
  if (configured > 0) {
    return Math.max(1, Math.min(8, Math.round(configured)));
  }
  const cores = state.capabilities?.cpuCount ?? 4;
  return Math.max(2, Math.min(4, Math.floor(cores / 2)));
}

async function convertItems(targets: QueueItem[]): Promise<void> {
  if (state.isConverting || targets.length === 0) return;

  if (!isTauriRuntime()) {
    showToast("La conversione locale richiede l'app desktop Tauri");
    return;
  }

  state.isConverting = true;
  state.stopRequested = false;
  cancelledItemIds.clear();
  state.batchProgress = { completed: 0, active: 0, total: targets.length };

  for (const item of targets) {
    item.status = "queued";
    item.progress = 0;
    item.errorMessage = undefined;
    item.skipped = false;
  }
  renderApp();

  const workerCount = Math.min(targets.length, resolveEffectiveConcurrency());
  let nextIndex = 0;
  let completedCount = 0;
  let activeCount = 0;
  let okCount = 0;
  let errCount = 0;
  let cancelledCount = 0;

  const updateBatchProgress = () => {
    state.batchProgress = {
      completed: completedCount,
      active: activeCount,
      total: targets.length,
    };
  };

  const runWorker = async () => {
    while (true) {
      if (state.stopRequested) break;
      const idx = nextIndex++;
      if (idx >= targets.length) break;

      const item = targets[idx];
      if (cancelledItemIds.has(item.id)) {
        item.status = "ready";
        item.progress = 0;
        item.errorMessage = undefined;
        cancelledCount++;
        completedCount++;
        updateBatchProgress();
        renderApp();
        continue;
      }

      activeCount++;
      item.status = "converting";
      item.progress = 5;
      updateBatchProgress();
      renderApp();

      try {
        const result = await invoke<ConvertResult>("convert_file", {
          req: {
            itemId: item.id,
            inputPath: item.file.path,
            sourceFormat: item.file.detectedFormat || item.file.extension,
            targetFormat: item.targetFormat,
            category: item.file.category,
            options: {
              outputMode: state.options.outputMode,
              customOutputDir: state.options.customOutputDir,
              overwritePolicy: state.options.overwritePolicy,
              filenameSuffix: state.options.filenameSuffix,
              imageQuality: state.options.imageQuality,
              imageResizeMode: state.options.imageResizeMode,
              imageMaxWidth: state.options.imageMaxWidth,
              imageScalePercent: state.options.imageScalePercent,
              stripMetadata: state.options.stripMetadata,
              jpgBackground: state.options.jpgBackground,
              videoPreset: state.options.videoPreset,
              videoResolution: state.options.videoResolution,
              videoTargetMb: state.options.videoTargetMb,
              streamCopy: state.options.streamCopy,
              audioBitrate: state.options.audioBitrate,
              dataPrettyPrint: state.options.dataPrettyPrint,
              csvDelimiter: state.options.csvDelimiter,
              pdfCompression: state.options.pdfCompression,
            },
          },
        });

        item.status = "done";
        item.progress = 100;
        item.outputPath = result.outputPath;
        item.outputBytes = result.outputBytes;
        item.elapsedMs = result.elapsedMs;
        item.skipped = result.skipped;
        okCount++;
      } catch (err) {
        const msg = String(err);
        if (msg.includes("__CANCELLED__") || cancelledItemIds.has(item.id)) {
          item.status = "ready";
          item.progress = 0;
          item.errorMessage = undefined;
          cancelledCount++;
        } else {
          item.status = "error";
          item.progress = 100;
          item.errorMessage = msg;
          errCount++;
        }
      } finally {
        activeCount--;
        completedCount++;
        updateBatchProgress();
        renderApp();
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  for (const item of targets) {
    if (item.status === "queued") {
      item.status = "ready";
      item.progress = 0;
    }
  }

  const wasStopped = state.stopRequested;
  state.isConverting = false;
  state.stopRequested = false;
  state.batchProgress = null;
  cancelledItemIds.clear();
  renderApp();

  if (wasStopped) {
    showToast(
      okCount > 0
        ? `Conversione interrotta (${okCount} completati)`
        : "Conversione interrotta"
    );
  } else if (cancelledCount > 0 && errCount === 0) {
    showToast(
      okCount > 0
        ? `Completati ${okCount} file · ${cancelledCount} annullati`
        : "Conversione annullata"
    );
  } else if (errCount === 0) {
    showToast(
      okCount === 1
        ? "File convertito con successo"
        : `Convertiti ${okCount} file con successo`
    );
  } else if (okCount > 0) {
    showToast(`Completati ${okCount} file · ${errCount} non supportati o in errore`);
  } else {
    showToast("Nessun file convertito — controlla i dettagli nella coda");
  }
}

async function runQueueConversion(): Promise<void> {
  if (state.isConverting || state.queue.length === 0) return;
  let targets = state.queue.filter((item) => item.status !== "done");
  if (targets.length === 0) {
    targets = [...state.queue];
  }
  await convertItems(targets);
}

async function convertSingleItem(itemId: string): Promise<void> {
  const item = state.queue.find((q) => q.id === itemId);
  if (!item) return;
  await convertItems([item]);
}

async function retryFailedItems(): Promise<void> {
  const failed = state.queue.filter((item) => item.status === "error");
  if (failed.length === 0) return;
  await convertItems(failed);
}

function requestStopConversion(): void {
  if (!state.isConverting || state.stopRequested) return;
  state.stopRequested = true;
  for (const item of state.queue) {
    if (item.status === "queued") {
      item.status = "ready";
      item.progress = 0;
    }
  }
  renderApp();
  showToast("Arresto immediato delle conversioni in corso…");
  if (isTauriRuntime()) {
    void invoke<number>("cancel_all_conversions").catch(() => {});
  }
}

function cancelSingleItem(itemId: string): void {
  if (!state.isConverting) return;
  const item = state.queue.find((q) => q.id === itemId);
  if (!item) return;

  cancelledItemIds.add(itemId);
  if (item.status === "queued") {
    item.status = "ready";
    item.progress = 0;
    renderApp();
    showToast("File annullato dalla coda");
  } else if (item.status === "converting") {
    showToast("Annullamento file in corso…");
    if (isTauriRuntime()) {
      void invoke<boolean>("cancel_conversion", { itemId }).catch(() => {});
    }
  }
}

function formatSizeDelta(inputBytes: number, outputBytes: number): string {
  if (inputBytes <= 0 || outputBytes <= 0) return formatBytes(outputBytes);
  const diffPct = Math.round(((outputBytes - inputBytes) / inputBytes) * 100);
  const sign = diffPct > 0 ? "+" : "";
  return `${formatBytes(outputBytes)} (${sign}${diffPct}%)`;
}

function renderStatusMeta(item: QueueItem): {
  label: string;
  cls: string;
  barCls: string;
  barWidth: number;
} {
  switch (item.status) {
    case "queued":
      return { label: "In coda", cls: "muted", barCls: "", barWidth: 10 };
    case "converting":
      return {
        label: item.progress > 0 ? `${item.progress}%` : "Conversione…",
        cls: "",
        barCls: "",
        barWidth: Math.max(5, item.progress),
      };
    case "done":
      return {
        label: item.skipped
          ? "Saltato"
          : item.elapsedMs !== undefined
            ? `Completato · ${item.elapsedMs} ms`
            : "Completato",
        cls: "ok",
        barCls: "ok",
        barWidth: 100,
      };
    case "error":
      return { label: "Errore", cls: "err", barCls: "err", barWidth: 100 };
    default:
      return { label: "Pronto", cls: "muted", barCls: "", barWidth: 0 };
  }
}

/* ==========================================================================
   Rendering — Arc Translucent Sidebar + Crisp Fluent 2 Pane + Permute Tiles
   ========================================================================== */

function renderSidebar(): string {
  const o = state.options;
  const engines = state.capabilities?.engines ?? [];
  const rustEngine = engines.find((e) => e.id === "rust");
  const ffmpegEngine = engines.find((e) => e.id === "ffmpeg");
  const outLabel =
    o.outputMode === "custom" && o.customOutputDir
      ? o.customOutputDir.split(/[\\/]/).filter(Boolean).pop() ?? o.customOutputDir
      : "Stessa cartella";

  return `
    <aside class="arc-sidebar" aria-label="Menu laterale OmniConverter">
      <div class="sidebar-top">
        <div class="sidebar-brand-row">
          <div class="brand-lockup">
            <div class="brand-tile">${ICONS.logo}</div>
            <div style="min-width: 0;">
              <h1 class="brand-title">OmniConverter</h1>
              <p class="brand-sub">100% Locale · Offline</p>
            </div>
          </div>

          <button
            type="button"
            class="glass-icon-btn"
            data-action="toggle-theme"
            title="${state.theme === "dark" ? "Passa al tema chiaro" : "Passa al tema scuro"}"
            aria-label="Cambia tema"
          >
            ${state.theme === "dark" ? ICONS.sun : ICONS.moon}
          </button>
        </div>

        <div class="sidebar-add-grid">
          <button type="button" class="glass-action-btn" data-action="browse-files" title="Aggiungi file (Ctrl+O)">
            ${ICONS.plus}
            <span>Aggiungi</span>
          </button>
          <button type="button" class="glass-action-btn muted-icon" data-action="browse-folder" title="Importa intera cartella">
            ${ICONS.folder}
            <span>Cartella</span>
          </button>
        </div>

        <div class="sidebar-section">
          <p class="sidebar-label">Preset rapidi</p>
          ${QUICK_PRESETS.map((preset) => {
            const isActive = state.activePresetId === preset.id;
            return `
              <button
                type="button"
                class="preset-nav-item ${isActive ? "active" : ""}"
                data-action="apply-preset"
                data-preset-id="${preset.id}"
                title="${escapeHtml(preset.subtitle)}"
              >
                <span>${escapeHtml(preset.title)}</span>
                ${isActive ? ICONS.check : ICONS.arrowRight}
              </button>
            `;
          }).join("")}
        </div>
      </div>

      <div class="sidebar-bottom">
        ${renderUpdaterCard()}

        <button
          type="button"
          class="output-glass-card"
          data-action="pick-output-dir"
          title="${escapeHtml(o.outputMode === "custom" ? o.customOutputDir : "Salva nella stessa cartella del file originale")}"
        >
          <span class="output-glass-left">
            ${ICONS.folder}
            <span class="output-glass-path">${escapeHtml(outLabel)}</span>
          </span>
          <span class="output-glass-cta">Cambia</span>
        </button>

        <div class="engine-chips-row">
          <button type="button" class="engine-chip" data-action="toggle-engines" title="Dettaglio motori locali">
            <span class="dot ${rustEngine?.available === false ? "off" : ""}"></span>
            <span>Core Rust</span>
          </button>
          <button type="button" class="engine-chip" data-action="toggle-engines" title="Dettaglio motori locali">
            <span class="dot ${ffmpegEngine?.available ? "" : "off"}"></span>
            <span>FFmpeg</span>
          </button>
        </div>

        <div class="sidebar-version-row">
          <span class="version-label">${state.appVersion ? `v${escapeHtml(state.appVersion)}` : "v0.1.0"}</span>
          ${
            state.updater.status === "available" && state.updater.dismissed
              ? `<button type="button" class="update-link-btn has-update" data-action="show-update" title="Mostra aggiornamento disponibile">
                  ${ICONS.download}
                  <span>v${escapeHtml(state.updater.version ?? "")}</span>
                </button>`
              : `<button
                  type="button"
                  class="update-link-btn ${state.updater.status === "checking" ? "spinning" : ""}"
                  data-action="check-updates"
                  ${state.updater.status === "checking" || state.updater.status === "downloading" ? "disabled" : ""}
                  title="Controlla se è disponibile una nuova versione"
                >
                  ${ICONS.refresh}
                  <span>${state.updater.status === "checking" ? "Controllo…" : "Aggiornamenti"}</span>
                </button>`
          }
        </div>
      </div>
    </aside>
  `;
}

function renderUpdaterCard(): string {
  const u = state.updater;
  if (
    u.dismissed ||
    (u.status !== "available" &&
      u.status !== "downloading" &&
      u.status !== "ready")
  ) {
    return "";
  }

  return `
    <div class="updater-card" role="status" aria-live="polite">
      <div class="updater-card-head">
        <span class="updater-card-title">
          ${ICONS.download}
          <span>Aggiornamento v${escapeHtml(u.version ?? "")}</span>
        </span>
        ${
          u.status === "available"
            ? `<button type="button" class="updater-dismiss-btn" data-action="dismiss-update" title="Nascondi" aria-label="Nascondi aggiornamento">${ICONS.x}</button>`
            : ""
        }
      </div>
      ${
        u.status === "available"
          ? `<button type="button" class="updater-install-btn" data-action="install-update">
              Installa e riavvia
            </button>`
          : u.status === "downloading"
          ? `<div class="updater-progress-wrap">
              <div class="updater-progress-meta">
                <span>Download in corso…</span>
                <span data-updater-pct>${u.progress}%</span>
              </div>
              <div class="updater-progress-track">
                <div class="updater-progress-fill" data-updater-bar style="width: ${u.progress}%"></div>
              </div>
            </div>`
          : `<button type="button" class="updater-install-btn" data-action="relaunch-app">
              Riavvia ora
            </button>`
      }
    </div>
  `;
}

function renderAdvancedPanel(): string {
  if (!state.advancedOpen) return "";
  const o = state.options;
  const focusItem = getSelectedOrFirstItem();
  const previewText = focusItem
    ? describePipeline(
        focusItem.file.detectedFormat,
        focusItem.targetFormat,
        focusItem.file.category,
        o
      )
    : "Nessun file selezionato";

  const targetFmt = focusItem?.targetFormat?.toLowerCase() ?? "";
  const focusCat = focusItem?.file.category ?? null;
  const isAudioLossy = ["mp3", "m4a", "aac", "ogg", "opus"].includes(targetFmt);
  const isAudioLossless = ["wav", "flac"].includes(targetFmt);
  const isGifTarget = targetFmt === "gif" && focusCat === "video";
  const isImgLossless = ["png", "bmp", "ico", "tiff", "gif"].includes(targetFmt);

  let fieldsHtml = "";

  if (state.advancedTab === "general") {
    const folderDisplay = o.customOutputDir
      ? o.customOutputDir.split(/[\\/]/).filter(Boolean).pop() ?? o.customOutputDir
      : "Scegli cartella…";
    fieldsHtml = `
      <div class="adv-field">
        <span class="adv-label" data-tip="Salva il file convertito nella stessa cartella dell'originale oppure in una cartella scelta da te.">Destinazione</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${o.outputMode === "same" ? "active" : ""}" data-action="set-opt" data-key="outputMode" data-value="same">Stessa</button>
          <button type="button" class="seg-btn ${o.outputMode === "custom" ? "active" : ""}" data-action="set-opt" data-key="outputMode" data-value="custom">Scelta</button>
        </div>
        ${
          o.outputMode === "custom"
            ? `<button type="button" class="adv-folder-btn" data-action="pick-output-dir" title="${escapeHtml(o.customOutputDir || "Scegli cartella")}">${ICONS.folder} <span>${escapeHtml(folderDisplay)}</span></button>`
            : ""
        }
      </div>
      <div class="adv-field">
        <span class="adv-label" data-tip="Sceglie cosa fare se esiste già un file con lo stesso nome: aggiungi suffisso, sovrascrivi o salta.">Se esiste già</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${o.overwritePolicy === "suffix" ? "active" : ""}" data-action="set-opt" data-key="overwritePolicy" data-value="suffix">Suffisso</button>
          <button type="button" class="seg-btn ${o.overwritePolicy === "overwrite" ? "active" : ""}" data-action="set-opt" data-key="overwritePolicy" data-value="overwrite">Sovrascr.</button>
          <button type="button" class="seg-btn ${o.overwritePolicy === "skip" ? "active" : ""}" data-action="set-opt" data-key="overwritePolicy" data-value="skip">Salta</button>
        </div>
      </div>
      <div class="adv-field ${o.overwritePolicy !== "suffix" ? "is-dimmed" : ""}">
        <label class="adv-label" for="opt-suffix" data-tip="Testo aggiunto alla fine del nome file per non sovrascrivere l'originale (es. foto_converted.jpg).">Suffisso nome</label>
        <input id="opt-suffix" class="input-box" type="text" value="${escapeHtml(o.filenameSuffix)}" data-live-opt="filenameSuffix" placeholder="_converted" ${o.overwritePolicy !== "suffix" ? "disabled" : ""} />
      </div>
      <div class="adv-field">
        <span class="adv-label" data-tip="Numero di file convertiti contemporaneamente. Auto usa metà dei core CPU (tra 2 e 4 worker).">Conversioni parallele</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${o.maxConcurrency === 0 ? "active" : ""}" data-action="set-opt-num" data-key="maxConcurrency" data-value="0">Auto (${Math.max(2, Math.min(4, Math.floor((state.capabilities?.cpuCount ?? 4) / 2)))})</button>
          <button type="button" class="seg-btn ${o.maxConcurrency === 1 ? "active" : ""}" data-action="set-opt-num" data-key="maxConcurrency" data-value="1">1</button>
          <button type="button" class="seg-btn ${o.maxConcurrency === 2 ? "active" : ""}" data-action="set-opt-num" data-key="maxConcurrency" data-value="2">2</button>
          <button type="button" class="seg-btn ${o.maxConcurrency === 4 ? "active" : ""}" data-action="set-opt-num" data-key="maxConcurrency" data-value="4">4</button>
          <button type="button" class="seg-btn ${o.maxConcurrency === 6 ? "active" : ""}" data-action="set-opt-num" data-key="maxConcurrency" data-value="6">6</button>
        </div>
      </div>
      <div class="adv-field" style="justify-content: center;">
        <button type="button" class="switch-inline" data-action="toggle-opt" data-key="recursiveFolderImport">
          <span class="adv-label" style="color: var(--text-primary);" data-tip="Quando importi o trascini una cartella, include anche tutti i file nelle sottocartelle (max 200 file).">Includi sottocartelle</span>
          <span class="switch-track ${o.recursiveFolderImport ? "on" : ""}"></span>
        </button>
      </div>
    `;
  } else if (state.advancedTab === "image") {
    if (focusCat === "image" && targetFmt === "pdf") {
      fieldsHtml = `
        <div class="adv-field">
          <span class="adv-label" data-tip="No = qualità massima; Media = buon equilibrio; Forte = riduce molto il peso comprimendo l'immagine.">Compressione PDF</span>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.pdfCompression === "none" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="none">No</button>
            <button type="button" class="seg-btn ${o.pdfCompression === "balanced" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="balanced">Media</button>
            <button type="button" class="seg-btn ${o.pdfCompression === "strong" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="strong">Forte</button>
          </div>
        </div>
        <div class="adv-field">
          <span class="adv-label" data-tip="Colore usato per riempire le aree trasparenti (es. PNG) quando esporti in PDF.">Sfondo trasparenze</span>
          <div class="color-pick-row">
            <input type="color" class="color-swatch" value="${escapeHtml(o.jpgBackground)}" data-live-opt="jpgBackground" />
            <span class="adv-val tabular">${escapeHtml(o.jpgBackground.toUpperCase())}</span>
          </div>
        </div>
        <div class="adv-field adv-field-hint">
          <span class="adv-label">Immagine → PDF</span>
          <span class="adv-hint">Pagina dimensionata automaticamente sulle proporzioni dell'immagine.</span>
        </div>
      `;
    } else {
      const qualityField = isImgLossless
        ? `
          <div class="adv-field adv-field-hint">
            <span class="adv-label">Qualità (${targetFmt.toUpperCase()})</span>
            <span class="adv-hint">Formato lossless: nessuna perdita di qualità da regolare.</span>
          </div>
        `
        : `
          <div class="adv-field">
            <div class="adv-field-head">
              <label class="adv-label" for="opt-img-quality" data-tip="Più è alta, più l'immagine è nitida ma pesa di più. 80–85% è il miglior compromesso.">Qualità</label>
              <span class="adv-val tabular" id="val-imageQuality">${o.imageQuality}%</span>
            </div>
            <input id="opt-img-quality" class="range-input" type="range" min="10" max="100" step="1" value="${o.imageQuality}" data-live-range="imageQuality" />
          </div>
        `;

      const resizeValueField =
        o.imageResizeMode === "maxWidth"
          ? `
            <div class="adv-field">
              <label class="adv-label" for="opt-img-maxw" data-tip="Ridimensiona l'immagine solo se supera questa larghezza, mantenendo le proporzioni.">Larghezza max (px)</label>
              <input id="opt-img-maxw" class="input-box" type="number" min="32" max="16000" step="10" value="${o.imageMaxWidth}" data-live-number="imageMaxWidth" />
            </div>
          `
          : o.imageResizeMode === "scale"
          ? `
            <div class="adv-field">
              <div class="adv-field-head">
                <label class="adv-label" for="opt-img-scale" data-tip="Riduce o ingrandisce l'immagine in percentuale rispetto alle dimensioni originali.">Scala</label>
                <span class="adv-val tabular" id="val-imageScalePercent">${o.imageScalePercent}%</span>
              </div>
              <input id="opt-img-scale" class="range-input" type="range" min="10" max="200" step="5" value="${o.imageScalePercent}" data-live-range="imageScalePercent" />
            </div>
          `
          : "";

      const jpgBgField =
        targetFmt === "jpg"
          ? `
            <div class="adv-field">
              <span class="adv-label" data-tip="Colore usato per riempire le aree trasparenti (es. PNG o WebP) salvando in JPG.">Sfondo trasparenze</span>
              <div class="color-pick-row">
                <input type="color" class="color-swatch" value="${escapeHtml(o.jpgBackground)}" data-live-opt="jpgBackground" />
                <span class="adv-val tabular">${escapeHtml(o.jpgBackground.toUpperCase())}</span>
              </div>
            </div>
          `
          : "";

      fieldsHtml = `
        ${qualityField}
        <div class="adv-field">
          <span class="adv-label" data-tip="Orig. non modifica la misura; Max px limita la larghezza; Scala % ridimensiona in percentuale.">Ridimensiona</span>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.imageResizeMode === "original" ? "active" : ""}" data-action="set-opt" data-key="imageResizeMode" data-value="original">Orig.</button>
            <button type="button" class="seg-btn ${o.imageResizeMode === "maxWidth" ? "active" : ""}" data-action="set-opt" data-key="imageResizeMode" data-value="maxWidth">Max px</button>
            <button type="button" class="seg-btn ${o.imageResizeMode === "scale" ? "active" : ""}" data-action="set-opt" data-key="imageResizeMode" data-value="scale">Scala %</button>
          </div>
        </div>
        ${resizeValueField}
        <div class="adv-field" style="justify-content: center;">
          <button type="button" class="switch-inline" data-action="toggle-opt" data-key="stripMetadata">
            <span class="adv-label" style="color: var(--text-primary);" data-tip="Elimina dati nascosti come posizione GPS, modello fotocamera e data di scatto.">Rimuovi EXIF (Privacy)</span>
            <span class="switch-track ${o.stripMetadata ? "on" : ""}"></span>
          </button>
        </div>
        ${jpgBgField}
      `;
    }
  } else if (state.advancedTab === "media") {
    if (isAudioLossy) {
      fieldsHtml = `
        <div class="adv-field">
          <div class="adv-field-head">
            <span class="adv-label" data-tip="Definisce la qualità audio: 128k leggero, 192k bilanciato, 256k alto, 320k qualità massima.">Qualità Audio (Bitrate)</span>
            <span class="adv-val tabular">${o.audioBitrate}</span>
          </div>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.audioBitrate === "128k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="128k">128k</button>
            <button type="button" class="seg-btn ${o.audioBitrate === "192k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="192k">192k</button>
            <button type="button" class="seg-btn ${o.audioBitrate === "256k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="256k">256k</button>
            <button type="button" class="seg-btn ${o.audioBitrate === "320k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="320k">320k</button>
          </div>
        </div>
        <div class="adv-field" style="justify-content: center;">
          <button type="button" class="switch-inline" data-action="toggle-opt" data-key="stripMetadata">
            <span class="adv-label" style="color: var(--text-primary);" data-tip="Rimuove tag interni come autore, titolo, commenti e info del dispositivo.">Rimuovi metadati / Tag</span>
            <span class="switch-track ${o.stripMetadata ? "on" : ""}"></span>
          </button>
        </div>
        <div class="adv-field adv-field-hint">
          <span class="adv-label">Output solo audio (${targetFmt.toUpperCase()})</span>
          <span class="adv-hint">320k = massima qualità · 192k = bilanciato · 128k = leggero.</span>
        </div>
      `;
    } else if (isAudioLossless) {
      fieldsHtml = `
        <div class="adv-field adv-field-hint">
          <span class="adv-label">Audio Lossless (${targetFmt.toUpperCase()})</span>
          <span class="adv-hint">Qualità originale senza perdita: nessun bitrate da comprimere.</span>
        </div>
        <div class="adv-field" style="justify-content: center;">
          <button type="button" class="switch-inline" data-action="toggle-opt" data-key="stripMetadata">
            <span class="adv-label" style="color: var(--text-primary);" data-tip="Rimuove tag interni come autore, titolo, commenti e info del dispositivo.">Rimuovi metadati / Tag</span>
            <span class="switch-track ${o.stripMetadata ? "on" : ""}"></span>
          </button>
        </div>
      `;
    } else if (isGifTarget) {
      fieldsHtml = `
        <div class="adv-field">
          <label class="adv-label" for="opt-video-res" data-tip="Riduce le dimensioni della GIF per ottenere un file molto più leggero.">Risoluzione GIF</label>
          <select id="opt-video-res" class="select-box" data-select-opt="videoResolution">
            <option value="original" ${o.videoResolution === "original" ? "selected" : ""}>Originale (max 720px)</option>
            <option value="1080p" ${o.videoResolution === "1080p" ? "selected" : ""}>1080p</option>
            <option value="720p" ${o.videoResolution === "720p" ? "selected" : ""}>720p</option>
            <option value="480p" ${o.videoResolution === "480p" ? "selected" : ""}>480p (consigliata)</option>
          </select>
        </div>
        <div class="adv-field adv-field-hint">
          <span class="adv-label">Ottimizzazione GIF</span>
          <span class="adv-hint">Genera una palette adattiva a 256 colori a 15 fps con FFmpeg.</span>
        </div>
      `;
    } else {
      const dim = o.streamCopy ? "is-dimmed" : "";
      const dis = o.streamCopy ? "disabled" : "";
      fieldsHtml = `
        <div class="adv-field ${dim}">
          <span class="adv-label" data-tip="Veloce = conversione rapida; Bilanc. = compromesso ideale; Qualità = compressione più precisa.">Profilo FFmpeg</span>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.videoPreset === "fast" ? "active" : ""}" data-action="set-opt" data-key="videoPreset" data-value="fast" ${dis}>Veloce</button>
            <button type="button" class="seg-btn ${o.videoPreset === "balanced" ? "active" : ""}" data-action="set-opt" data-key="videoPreset" data-value="balanced" ${dis}>Bilanc.</button>
            <button type="button" class="seg-btn ${o.videoPreset === "quality" ? "active" : ""}" data-action="set-opt" data-key="videoPreset" data-value="quality" ${dis}>Qualità</button>
          </div>
        </div>
        <div class="adv-field ${dim}">
          <label class="adv-label" for="opt-video-res" data-tip="Scala il video alla risoluzione scelta mantenendo le proporzioni. Originale non ridimensiona.">Risoluzione</label>
          <select id="opt-video-res" class="select-box" data-select-opt="videoResolution" ${dis}>
            <option value="original" ${o.videoResolution === "original" ? "selected" : ""}>Originale</option>
            <option value="2160p" ${o.videoResolution === "2160p" ? "selected" : ""}>4K (2160p)</option>
            <option value="1080p" ${o.videoResolution === "1080p" ? "selected" : ""}>1080p</option>
            <option value="720p" ${o.videoResolution === "720p" ? "selected" : ""}>720p</option>
            <option value="480p" ${o.videoResolution === "480p" ? "selected" : ""}>480p</option>
          </select>
        </div>
        <div class="adv-field ${dim}">
          <div class="adv-field-head">
            <span class="adv-label" data-tip="Qualità della traccia audio del video: 128k leggero, 192k bilanciato, 320k massimo.">Bitrate Audio</span>
            <span class="adv-val tabular">${o.audioBitrate}</span>
          </div>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.audioBitrate === "128k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="128k" ${dis}>128k</button>
            <button type="button" class="seg-btn ${o.audioBitrate === "192k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="192k" ${dis}>192k</button>
            <button type="button" class="seg-btn ${o.audioBitrate === "256k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="256k" ${dis}>256k</button>
            <button type="button" class="seg-btn ${o.audioBitrate === "320k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="320k" ${dis}>320k</button>
          </div>
        </div>
        <div class="adv-field ${dim}">
          <label class="adv-label" for="opt-target-mb" data-tip="Calcola automaticamente il bitrate per restare sotto questo peso (es. 9.5 MB per Discord).">Limite dimensione (MB)</label>
          <input id="opt-target-mb" class="input-box" type="number" min="1" max="4096" step="0.5" placeholder="Max MB (es. 9.5)" value="${o.videoTargetMb ?? ""}" data-live-nullable-number="videoTargetMb" ${dis} />
        </div>
        <div class="adv-field" style="justify-content: center;">
          <button type="button" class="switch-inline" data-action="toggle-opt" data-key="streamCopy">
            <span class="adv-label" style="color: var(--text-primary);" data-tip="Cambia solo il contenitore (es. MKV → MP4) senza ricodificare: istantaneo e senza perdita di qualità.">Copia diretta (Remux)</span>
            <span class="switch-track ${o.streamCopy ? "on" : ""}"></span>
          </button>
        </div>
        <div class="adv-field" style="justify-content: center;">
          <button type="button" class="switch-inline" data-action="toggle-opt" data-key="stripMetadata">
            <span class="adv-label" style="color: var(--text-primary);" data-tip="Rimuove tag interni, commenti e dati del dispositivo dal file video.">Rimuovi metadati</span>
            <span class="switch-track ${o.stripMetadata ? "on" : ""}"></span>
          </button>
        </div>
      `;
    }
  } else {
    if (focusCat === "data") {
      fieldsHtml = `
        <div class="adv-field" style="justify-content: center;">
          <button type="button" class="switch-inline" data-action="toggle-opt" data-key="dataPrettyPrint">
            <span class="adv-label" style="color: var(--text-primary);" data-tip="Formatta il file con rientri leggibili. Disattivalo per un output compatto.">Pretty-Print JSON/YAML</span>
            <span class="switch-track ${o.dataPrettyPrint ? "on" : ""}"></span>
          </button>
        </div>
        <div class="adv-field">
          <span class="adv-label" data-tip="Carattere che separa le colonne: virgola (standard), punto e virgola (Excel italiano) o Tab.">Separatore CSV</span>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.csvDelimiter === "," ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value=",">,</button>
            <button type="button" class="seg-btn ${o.csvDelimiter === ";" ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value=";">;</button>
            <button type="button" class="seg-btn ${o.csvDelimiter === "\t" ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value="\t">Tab</button>
          </div>
        </div>
      `;
    } else if (focusCat === "archive") {
      fieldsHtml = `
        <div class="adv-field adv-field-hint">
          <span class="adv-label">Archivio (${targetFmt.toUpperCase()})</span>
          <span class="adv-hint">Estrazione e ricompressione sicura in locale con protezione percorsi.</span>
        </div>
      `;
    } else if (focusCat === "document" && targetFmt !== "pdf") {
      fieldsHtml = `
        <div class="adv-field adv-field-hint">
          <span class="adv-label">Documento (${targetFmt.toUpperCase()})</span>
          <span class="adv-hint">Conversione pulita UTF-8 senza opzioni aggiuntive richieste.</span>
        </div>
      `;
    } else {
      fieldsHtml = `
        <div class="adv-field" style="justify-content: center;">
          <button type="button" class="switch-inline" data-action="toggle-opt" data-key="dataPrettyPrint">
            <span class="adv-label" style="color: var(--text-primary);" data-tip="Formatta il file con rientri leggibili. Disattivalo per un output compatto.">Pretty-Print JSON/YAML</span>
            <span class="switch-track ${o.dataPrettyPrint ? "on" : ""}"></span>
          </button>
        </div>
        <div class="adv-field">
          <span class="adv-label" data-tip="Carattere che separa le colonne: virgola (standard), punto e virgola (Excel italiano) o Tab.">Separatore CSV</span>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.csvDelimiter === "," ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value=",">,</button>
            <button type="button" class="seg-btn ${o.csvDelimiter === ";" ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value=";">;</button>
            <button type="button" class="seg-btn ${o.csvDelimiter === "\t" ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value="\t">Tab</button>
          </div>
        </div>
        <div class="adv-field">
          <span class="adv-label" data-tip="No = qualità massima; Media = buon equilibrio; Forte = riduce molto il peso del PDF.">Compressione PDF</span>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.pdfCompression === "none" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="none">No</button>
            <button type="button" class="seg-btn ${o.pdfCompression === "balanced" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="balanced">Media</button>
            <button type="button" class="seg-btn ${o.pdfCompression === "strong" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="strong">Forte</button>
          </div>
        </div>
      `;
    }
  }

  return `
    <div class="adv-panel-wrap">
      <section class="adv-panel" aria-label="Opzioni avanzate">
        <div class="adv-top-bar">
          <div class="adv-tabs">
            <button type="button" class="adv-tab ${state.advancedTab === "image" ? "active" : ""}" data-action="set-adv-tab" data-tab="image">Immagini</button>
            <button type="button" class="adv-tab ${state.advancedTab === "media" ? "active" : ""}" data-action="set-adv-tab" data-tab="media">Video / Audio</button>
            <button type="button" class="adv-tab ${state.advancedTab === "data" ? "active" : ""}" data-action="set-adv-tab" data-tab="data">Dati / PDF</button>
            <button type="button" class="adv-tab ${state.advancedTab === "general" ? "active" : ""}" data-action="set-adv-tab" data-tab="general">Output</button>
          </div>
          <button type="button" class="link-btn" data-action="reset-options">Ripristina</button>
        </div>

        <div class="adv-grid">${fieldsHtml}</div>

        <div class="adv-footer-row">
          <span class="pipeline-inline" id="pipeline-preview-live">${escapeHtml(previewText)}</span>
          <button type="button" class="mini-icon-btn" data-action="toggle-advanced" title="Chiudi avanzate">${ICONS.x}</button>
        </div>
      </section>
    </div>
  `;
}

function renderFileThumb(item: QueueItem, large: boolean): string {
  const cat = item.file.category;
  const srcLabel = (item.file.detectedFormat || item.file.extension || "?").toUpperCase();
  const cls = large ? "permute-thumb" : "file-thumb-box";

  return `
    <div class="${cls} cat-${cat}">
      ${
        item.file.previewDataUrl
          ? `<img src="${item.file.previewDataUrl}" alt="" loading="lazy" />`
          : getCategoryIcon(cat)
      }
      <span class="thumb-ext-tag">${escapeHtml(srcLabel)}</span>
    </div>
  `;
}

function renderListItem(item: QueueItem): string {
  const isSelected = state.selectedItemId === item.id;
  const srcLabel = (item.file.detectedFormat || item.file.extension || "?").toUpperCase();
  const pipelineSummary = describePipeline(
    item.file.detectedFormat,
    item.targetFormat,
    item.file.category,
    state.options
  );
  const st = renderStatusMeta(item);
  const openTargetPath = item.status === "done" && item.outputPath ? item.outputPath : item.file.path;
  const missingEng =
    item.status === "ready"
      ? getMissingEngineFor(
          item.file.detectedFormat || item.file.extension,
          item.targetFormat,
          item.file.category
        )
      : null;

  return `
    <article
      class="file-row-card ${isSelected ? "selected" : ""}"
      data-action="select-item"
      data-item-id="${item.id}"
    >
      ${renderFileThumb(item, false)}

      <div class="file-row-body">
        <div class="file-row-top">
          <span class="file-row-name" title="${escapeHtml(item.file.path)}">${escapeHtml(item.file.name)}</span>
          ${
            missingEng
              ? `<button type="button" class="engine-warn-pill" data-action="toggle-engines" data-stop-prop="true" title="Motore ${escapeHtml(missingEng.name)} non rilevato — clicca per istruzioni">${ICONS.alert}<span>Richiede ${escapeHtml(missingEng.name)}</span></button>`
              : `<span class="file-status-text ${st.cls} tabular" data-progress-label="${item.id}">${escapeHtml(st.label)}</span>`
          }
        </div>
        <div class="file-progress-track">
          <div class="file-progress-fill ${st.barCls}" data-progress-bar="${item.id}" style="width: ${st.barWidth}%"></div>
        </div>
        ${
          item.status === "error" && item.errorMessage
            ? `<div class="file-error-line" title="${escapeHtml(item.errorMessage)}">${escapeHtml(item.errorMessage)}</div>`
            : `<div class="file-row-bottom tabular">
                <span>${
                  item.status === "done" && item.outputBytes !== undefined
                    ? `${formatBytes(item.file.sizeBytes)} → <span class="file-saved-pill">${formatSizeDelta(item.file.sizeBytes, item.outputBytes)}</span>`
                    : formatBytes(item.file.sizeBytes)
                }</span>
                <span class="file-row-pipeline" title="${escapeHtml(item.outputPath ?? pipelineSummary)}">${escapeHtml(pipelineSummary)}</span>
              </div>`
        }
      </div>

      <div class="file-row-right" data-stop-prop="true">
        <span class="src-ext-label">${escapeHtml(srcLabel)} →</span>
        <button
          type="button"
          class="target-select-btn"
          data-action="open-item-picker"
          data-item-id="${item.id}"
          title="Scegli formato di destinazione"
          ${state.isConverting ? "disabled" : ""}
        >
          <span>${escapeHtml(item.targetFormat.toUpperCase())}</span>
          ${ICONS.chevronDown}
        </button>

        <div class="row-mini-actions">
          ${
            item.status === "converting" || item.status === "queued"
              ? `<button type="button" class="mini-icon-btn danger" data-action="cancel-item" data-item-id="${item.id}" title="Annulla subito questo file">${ICONS.stop}</button>`
              : item.status === "error"
              ? `<button type="button" class="mini-icon-btn accent" data-action="retry-item" data-item-id="${item.id}" title="Riprova questo file" ${state.isConverting ? "disabled" : ""}>${ICONS.refresh}</button>`
              : item.status === "ready"
              ? `<button type="button" class="mini-icon-btn accent" data-action="convert-item" data-item-id="${item.id}" title="Converti solo questo file" ${state.isConverting ? "disabled" : ""}>${ICONS.play}</button>`
              : ""
          }
          ${
            item.status === "done" && item.outputPath
              ? `<button type="button" class="mini-icon-btn accent" data-action="open-file" data-path="${escapeHtml(item.outputPath)}" title="Apri file convertito">${ICONS.openFile}</button>`
              : ""
          }
          <button type="button" class="mini-icon-btn" data-action="duplicate-item" data-item-id="${item.id}" title="Duplica per convertire in un altro formato" ${state.isConverting ? "disabled" : ""}>
            ${ICONS.copy}
          </button>
          <button type="button" class="mini-icon-btn" data-action="focus-item-options" data-item-id="${item.id}" title="Opzioni avanzate">
            ${ICONS.sliders}
          </button>
          ${
            openTargetPath
              ? `<button type="button" class="mini-icon-btn" data-action="reveal-file" data-path="${escapeHtml(openTargetPath)}" title="${item.status === "done" ? "Mostra file convertito nella cartella" : "Mostra originale nella cartella"}">${ICONS.external}</button>`
              : ""
          }
          <button type="button" class="mini-icon-btn danger" data-action="remove-item" data-item-id="${item.id}" title="Rimuovi (Canc)" ${state.isConverting ? "disabled" : ""}>
            ${ICONS.x}
          </button>
        </div>
      </div>
    </article>
  `;
}

function renderPermuteTile(item: QueueItem): string {
  const isSelected = state.selectedItemId === item.id;
  const srcLabel = (item.file.detectedFormat || item.file.extension || "?").toUpperCase();
  const pipelineSummary = describePipeline(
    item.file.detectedFormat,
    item.targetFormat,
    item.file.category,
    state.options
  );
  const st = renderStatusMeta(item);
  const openTargetPath = item.status === "done" && item.outputPath ? item.outputPath : item.file.path;
  const missingEng =
    item.status === "ready"
      ? getMissingEngineFor(
          item.file.detectedFormat || item.file.extension,
          item.targetFormat,
          item.file.category
        )
      : null;

  return `
    <article
      class="permute-tile ${isSelected ? "selected" : ""}"
      data-action="select-item"
      data-item-id="${item.id}"
    >
      ${renderFileThumb(item, true)}

      <div class="permute-body">
        <div>
          <div class="permute-head">
            <span class="file-row-name" title="${escapeHtml(item.file.path)}">${escapeHtml(item.file.name)}</span>
            <div class="row-mini-actions" data-stop-prop="true">
              <button type="button" class="mini-icon-btn" data-action="duplicate-item" data-item-id="${item.id}" title="Duplica per un altro formato" ${state.isConverting ? "disabled" : ""}>
                ${ICONS.copy}
              </button>
              <button type="button" class="mini-icon-btn danger" data-action="remove-item" data-item-id="${item.id}" title="Rimuovi (Canc)" ${state.isConverting ? "disabled" : ""}>
                ${ICONS.x}
              </button>
            </div>
          </div>
          <div class="file-row-bottom tabular" style="margin-top: 3px;">
            <span>${formatBytes(item.file.sizeBytes)} · ${escapeHtml(CATEGORY_META[item.file.category].shortLabel)}</span>
            ${
              missingEng
                ? `<button type="button" class="engine-warn-pill" data-action="toggle-engines" data-stop-prop="true" title="Motore ${escapeHtml(missingEng.name)} non rilevato">${ICONS.alert}<span>${escapeHtml(missingEng.name)}</span></button>`
                : `<span class="file-status-text ${st.cls}" data-progress-label="${item.id}">${escapeHtml(st.label)}</span>`
            }
          </div>
        </div>

        <div class="file-progress-track">
          <div class="file-progress-fill ${st.barCls}" data-progress-bar="${item.id}" style="width: ${st.barWidth}%"></div>
        </div>

        ${
          item.status === "error" && item.errorMessage
            ? `<div class="file-error-line" title="${escapeHtml(item.errorMessage)}">${escapeHtml(item.errorMessage)}</div>`
            : `<div class="file-row-pipeline" style="font-size: 11px; color: var(--text-secondary);" title="${escapeHtml(pipelineSummary)}">
                ${
                  item.status === "done" && item.outputBytes !== undefined
                    ? `<span class="file-saved-pill">${formatSizeDelta(item.file.sizeBytes, item.outputBytes)}</span>`
                    : escapeHtml(pipelineSummary)
                }
              </div>`
        }

        <div class="permute-foot" data-stop-prop="true">
          <span class="src-ext-label">${escapeHtml(srcLabel)} →</span>
          <div style="display: flex; align-items: center; gap: 4px;">
            ${
              item.status === "converting" || item.status === "queued"
                ? `<button type="button" class="mini-icon-btn danger" data-action="cancel-item" data-item-id="${item.id}" title="Annulla subito questo file">${ICONS.stop}</button>`
                : item.status === "error"
                ? `<button type="button" class="mini-icon-btn accent" data-action="retry-item" data-item-id="${item.id}" title="Riprova" ${state.isConverting ? "disabled" : ""}>${ICONS.refresh}</button>`
                : item.status === "ready"
                ? `<button type="button" class="mini-icon-btn accent" data-action="convert-item" data-item-id="${item.id}" title="Converti solo questo" ${state.isConverting ? "disabled" : ""}>${ICONS.play}</button>`
                : ""
            }
            ${
              item.status === "done" && item.outputPath
                ? `<button type="button" class="mini-icon-btn accent" data-action="open-file" data-path="${escapeHtml(item.outputPath)}" title="Apri file convertito">${ICONS.openFile}</button>`
                : ""
            }
            ${
              item.status === "done" && openTargetPath
                ? `<button type="button" class="mini-icon-btn" data-action="reveal-file" data-path="${escapeHtml(openTargetPath)}" title="Mostra nella cartella">${ICONS.external}</button>`
                : ""
            }
            <button
              type="button"
              class="target-select-btn"
              data-action="open-item-picker"
              data-item-id="${item.id}"
              ${state.isConverting ? "disabled" : ""}
            >
              <span>${escapeHtml(item.targetFormat.toUpperCase())}</span>
              ${ICONS.chevronDown}
            </button>
          </div>
        </div>
      </div>
    </article>
  `;
}

function renderMainPane(): string {
  const count = state.queue.length;
  const totalBytes = state.queue.reduce((acc, q) => acc + q.file.sizeBytes, 0);
  const modified = countModifiedOptions();
  const outSummary =
    state.options.outputMode === "custom" && state.options.customOutputDir
      ? state.options.customOutputDir
      : "Stessa cartella";

  const readyCount = state.queue.filter(
    (q) => q.status === "ready" || q.status === "queued" || q.status === "converting"
  ).length;
  const doneItems = state.queue.filter((q) => q.status === "done");
  const doneCount = doneItems.length;
  const errorCount = state.queue.filter((q) => q.status === "error").length;

  const visibleItems = getVisibleQueueItems();
  const showFilterBar = count > 0 && (doneCount > 0 || errorCount > 0);

  const convertedDone = doneItems.filter(
    (q) => !q.skipped && q.outputBytes !== undefined && q.file.sizeBytes > 0
  );
  const doneInputTotal = convertedDone.reduce((acc, q) => acc + q.file.sizeBytes, 0);
  const doneOutputTotal = convertedDone.reduce(
    (acc, q) => acc + (q.outputBytes ?? 0),
    0
  );
  const aggregateDeltaHtml =
    convertedDone.length > 0 && !state.isConverting
      ? `<span class="footer-savings-pill tabular">${formatBytes(doneInputTotal)} → ${formatSizeDelta(doneInputTotal, doneOutputTotal)}</span>`
      : "";

  const pendingToConvert = state.queue.filter((q) => q.status !== "done").length;
  const convertLabel = state.isConverting
    ? state.batchProgress
      ? state.batchProgress.active > 1
        ? `${state.batchProgress.completed}/${state.batchProgress.total} · ${state.batchProgress.active} attivi…`
        : `Conversione ${Math.min(state.batchProgress.completed + state.batchProgress.active, state.batchProgress.total)} / ${state.batchProgress.total}…`
      : "Conversione in corso…"
    : count === 0
      ? "Converti"
      : pendingToConvert === 0
        ? count === 1
          ? "Riconverti 1 file"
          : `Riconverti ${count} file`
        : pendingToConvert === 1
          ? "Converti 1 file"
          : `Converti ${pendingToConvert} file`;

  return `
    <main class="fluent-pane">
      <header class="pane-header">
        <div>
          <h2 class="pane-title">Coda di conversione</h2>
          <p class="pane-subtitle tabular">
            ${
              count === 0
                ? "Trascina file o scegli un preset a sinistra per iniziare"
                : `${count} ${count === 1 ? "file attivo" : "file attivi"} · ${formatBytes(totalBytes)} · Elaborazione locale`
            }
          </p>
        </div>

        <div class="pane-controls">
          ${
            count > 0
              ? `
            <button type="button" class="subtle-pill-btn" data-action="open-batch-picker" title="Applica lo stesso formato a tutti i file compatibili" ${state.isConverting ? "disabled" : ""}>
              <span>Tutti in...</span>
              ${ICONS.chevronDown}
            </button>

            <div class="view-toggle" role="group" aria-label="Modalità vista">
              <button type="button" class="view-toggle-btn ${state.viewMode === "list" ? "active" : ""}" data-action="set-view" data-view="list" title="Vista Lista (Fluent)">
                ${ICONS.listView}
              </button>
              <button type="button" class="view-toggle-btn ${state.viewMode === "tiles" ? "active" : ""}" data-action="set-view" data-view="tiles" title="Vista Tile (Permute)">
                ${ICONS.gridView}
              </button>
            </div>

            <button type="button" class="mini-icon-btn danger" data-action="clear-queue" title="Svuota coda (Ctrl+Shift+Backspace)" ${state.isConverting ? "disabled" : ""}>
              ${ICONS.trash}
            </button>
          `
              : ""
          }

          <button type="button" class="subtle-pill-btn ${state.advancedOpen ? "active" : ""}" data-action="toggle-advanced" title="Opzioni avanzate (Ctrl+,)">
            ${ICONS.sliders}
            <span>Avanzate</span>
            ${modified > 0 ? `<span class="count-badge">${modified}</span>` : ""}
          </button>
        </div>
      </header>

      ${renderAdvancedPanel()}

      <div class="pane-scroll">
        ${
          count === 0
            ? `
          <div class="empty-dropzone" data-action="browse-files" role="button" tabindex="0">
            <div class="empty-icon-circle">${ICONS.upload}</div>
            <h3 class="empty-title">Trascina qui qualsiasi file o cartella</h3>
            <p class="empty-desc">
              Conversione rapida e 100% offline sul tuo computer. Supporta immagini, video, audio, PDF, dati e archivi.
            </p>
            <div class="empty-actions">
              <button type="button" class="btn-fluent-primary" data-action="browse-files" data-stop-prop="true">
                ${ICONS.plus}
                <span>Scegli file</span>
              </button>
              <button type="button" class="btn-fluent-secondary" data-action="browse-folder" data-stop-prop="true">
                ${ICONS.folderPlus}
                <span>Importa cartella</span>
              </button>
            </div>
            <div class="empty-formats">PNG · JPG · WebP · HEIC · MP4 · MOV · MP3 · PDF · DOCX · JSON · CSV · ZIP</div>
          </div>
        `
            : `
          <div class="drop-cue-bar" data-action="browse-files" role="button" tabindex="0">
            ${ICONS.upload}
            <span>Trascina qui altri file o cartelle per aggiungerli alla coda</span>
          </div>

          ${
            showFilterBar
              ? `
            <div class="queue-toolbar">
              <div class="filter-pills" role="group" aria-label="Filtra coda">
                <button type="button" class="filter-pill ${state.queueFilter === "all" ? "active" : ""}" data-action="set-filter" data-filter="all">Tutti <span class="tabular">${count}</span></button>
                ${readyCount > 0 ? `<button type="button" class="filter-pill ${state.queueFilter === "ready" ? "active" : ""}" data-action="set-filter" data-filter="ready">Pronti <span class="tabular">${readyCount}</span></button>` : ""}
                ${doneCount > 0 ? `<button type="button" class="filter-pill ok ${state.queueFilter === "done" ? "active" : ""}" data-action="set-filter" data-filter="done">Completati <span class="tabular">${doneCount}</span></button>` : ""}
                ${errorCount > 0 ? `<button type="button" class="filter-pill err ${state.queueFilter === "error" ? "active" : ""}" data-action="set-filter" data-filter="error">Errori <span class="tabular">${errorCount}</span></button>` : ""}
              </div>
              <div class="queue-toolbar-actions">
                ${
                  errorCount > 0
                    ? `<button type="button" class="toolbar-action-btn warn" data-action="retry-failed" ${state.isConverting ? "disabled" : ""}>${ICONS.refresh}<span>Riprova falliti (${errorCount})</span></button>`
                    : ""
                }
                ${
                  doneCount > 0
                    ? `<button type="button" class="toolbar-action-btn" data-action="clear-done" ${state.isConverting ? "disabled" : ""}>${ICONS.check}<span>Rimuovi completati</span></button>`
                    : ""
                }
              </div>
            </div>
          `
              : ""
          }

          ${
            visibleItems.length === 0
              ? `<div class="queue-filter-empty">Nessun file in questa vista. <button type="button" class="link-btn" data-action="set-filter" data-filter="all">Mostra tutti</button></div>`
              : `<div class="${state.viewMode === "tiles" ? "queue-grid" : "queue-list"}">
                  ${visibleItems
                    .map((item) =>
                      state.viewMode === "tiles"
                        ? renderPermuteTile(item)
                        : renderListItem(item)
                    )
                    .join("")}
                </div>`
          }
        `
        }
      </div>

      <footer class="pane-footer">
        <div class="footer-left">
          <span class="footer-summary tabular" title="${escapeHtml(outSummary)}">
            ${count} file · ${formatBytes(totalBytes)} · Output: <strong>${escapeHtml(outSummary)}</strong>
          </span>
          ${aggregateDeltaHtml}
        </div>
        <div class="footer-actions">
          ${
            state.isConverting
              ? `<button type="button" class="btn-fluent-danger" data-action="stop-conversion" ${state.stopRequested ? "disabled" : ""} title="Interrompe subito tutte le conversioni in corso">
                  ${ICONS.stop}
                  <span>${state.stopRequested ? "Arresto…" : "Ferma"}</span>
                </button>`
              : ""
          }
          <button
            type="button"
            class="btn-fluent-primary"
            data-action="start-conversion"
            title="Avvia conversione (Ctrl+Invio)"
            ${count === 0 || state.isConverting ? "disabled" : ""}
          >
            ${ICONS.bolt}
            <span>${escapeHtml(convertLabel)}</span>
          </button>
        </div>
      </footer>
    </main>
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
        <span>Motori locali rilevati</span>
        <span class="engines-os">${caps ? `${caps.os}/${caps.arch}` : "—"}</span>
      </div>
      ${engines
        .map((eng) => {
          const installCmd = !eng.available ? getEngineInstallCommand(eng.id) : null;
          return `
        <div class="engine-row">
          <div style="min-width: 0;">
            <div class="engine-name">${escapeHtml(eng.name)}</div>
            <div class="engine-sub">${escapeHtml(eng.version ?? eng.role)}</div>
          </div>
          ${
            eng.available
              ? `<span class="engine-status ok">
                  <span class="dot"></span>
                  <span>Pronto</span>
                </span>`
              : installCmd
              ? `<button type="button" class="engine-install-btn" data-action="copy-engine-cmd" data-engine-id="${eng.id}" title="Copia comando: ${escapeHtml(installCmd)}">
                  ${ICONS.copy}
                  <span>Installa</span>
                </button>`
              : `<span class="engine-status">
                  <span class="dot off"></span>
                  <span>Opzionale</span>
                </span>`
          }
        </div>
      `;
        })
        .join("")}
    </div>
  `;
}

function renderFormatPickerPopover(): string {
  if (!state.picker) return "";
  const { anchorRect } = state.picker;
  const popW = 276;
  const popMaxH = 344;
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
      const srcFmt = currentItem
        ? currentItem.file.detectedFormat || currentItem.file.extension
        : "";
      const srcCat = currentItem ? currentItem.file.category : fmt.category;
      const missingEng = getMissingEngineFor(srcFmt, fmt.id, srcCat);
      html += `
        <button
          type="button"
          class="popover-option ${isSelected ? "active" : ""} ${isHighlighted ? "highlighted" : ""} ${missingEng ? "engine-missing" : ""}"
          data-action="choose-format"
          data-format-id="${fmt.id}"
          data-flat-idx="${flatIdx}"
        >
          <div style="min-width: 0; display: flex; flex-direction: column; gap: 1px;">
            <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
              <span class="popover-code">${escapeHtml(fmt.label)}</span>
              ${
                fmt.multiHopVia
                  ? `<span class="popover-hop">via ${escapeHtml(fmt.multiHopVia)}</span>`
                  : ""
              }
              ${
                missingEng
                  ? `<span class="popover-warn" title="Motore ${escapeHtml(missingEng.name)} non installato">Richiede ${escapeHtml(missingEng.name)}</span>`
                  : ""
              }
            </div>
            <span class="popover-desc">${escapeHtml(fmt.description)}</span>
          </div>
          ${isSelected ? `<span style="color: var(--fluent-text); width: 14px;">${ICONS.check}</span>` : ""}
        </button>
      `;
      flatIdx++;
    }
  }
  return html;
}

function renderApp(): void {
  persistPrefsIfChanged();
  const root = document.getElementById("app");
  if (!root) return;

  root.innerHTML = `
    <div class="glass-window">
      ${renderSidebar()}
      ${renderMainPane()}
    </div>

    <div class="drag-overlay ${state.isDragging ? "visible" : ""}" id="drag-overlay" aria-hidden="true">
      <div class="drag-box">
        ${ICONS.upload}
        <h2 class="drag-title">Rilascia qui file o cartelle</h2>
        <p class="drag-sub">Verranno aggiunti subito alla coda di conversione</p>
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
  persistPrefsIfChanged();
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
   Events & Native Tauri Hooks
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
      case "check-updates":
        void checkForAppUpdates(true);
        break;
      case "install-update":
        void installPendingUpdate();
        break;
      case "relaunch-app":
        void relaunch();
        break;
      case "dismiss-update":
        state.updater.dismissed = true;
        renderApp();
        break;
      case "show-update":
        state.updater.dismissed = false;
        renderApp();
        break;
      case "apply-preset": {
        const presetId = actionEl.dataset.presetId;
        if (presetId) void applyPreset(presetId);
        break;
      }
      case "set-view": {
        const view = actionEl.dataset.view as QueueViewMode | undefined;
        if (view) {
          state.viewMode = view;
          renderApp();
        }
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
        if (itemId && !state.isConverting) {
          state.queue = state.queue.filter((q) => q.id !== itemId);
          if (state.selectedItemId === itemId) {
            state.selectedItemId = state.queue[0]?.id ?? null;
          }
          renderApp();
        }
        break;
      }
      case "clear-queue":
        if (!state.isConverting) {
          state.queue = [];
          state.queueFilter = "all";
          state.selectedItemId = null;
          state.activePresetId = null;
          renderApp();
          showToast("Coda svuotata");
        }
        break;
      case "clear-done":
        clearCompletedItems();
        break;
      case "retry-failed":
        void retryFailedItems();
        break;
      case "convert-item":
      case "retry-item": {
        const itemId = actionEl.dataset.itemId;
        if (itemId) void convertSingleItem(itemId);
        break;
      }
      case "duplicate-item": {
        const itemId = actionEl.dataset.itemId;
        if (itemId) duplicateItem(itemId);
        break;
      }
      case "open-file": {
        const path = actionEl.dataset.path;
        if (path) void openFileInOs(path);
        break;
      }
      case "stop-conversion":
        requestStopConversion();
        break;
      case "cancel-item": {
        const itemId = actionEl.dataset.itemId;
        if (itemId) cancelSingleItem(itemId);
        break;
      }
      case "set-filter": {
        const filter = actionEl.dataset.filter as QueueFilter | undefined;
        if (filter) {
          state.queueFilter = filter;
          renderApp();
        }
        break;
      }
      case "copy-engine-cmd": {
        const engId = actionEl.dataset.engineId;
        if (engId) void copyInstallCommand(engId);
        break;
      }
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
          state.advancedTab = tabForCategory(item.file.category);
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
      case "toggle-advanced":
        state.advancedOpen = !state.advancedOpen;
        renderApp();
        break;
      case "set-adv-tab": {
        const tab = actionEl.dataset.tab as AdvancedTab | undefined;
        if (tab) {
          state.advancedTab = tab;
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
      case "set-opt-num": {
        const key = actionEl.dataset.key as keyof AdvancedOptions | undefined;
        const val = actionEl.dataset.value;
        if (key && val !== undefined) {
          const parsed = Number(val);
          if (Number.isFinite(parsed)) {
            (state.options as unknown as Record<string, unknown>)[key] = parsed;
            renderApp();
          }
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
        void runQueueConversion();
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
      const parsed = Number(target.value);
      if (Number.isFinite(parsed) && parsed > 0) {
        (state.options as unknown as Record<string, unknown>)[numKey] = Math.round(parsed);
        updateLivePipelinePreview();
      }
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
      if (state.enginesOpen) {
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
      return;
    }

    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
      if (state.queue.length > 0 && !state.isConverting) {
        ev.preventDefault();
        void runQueueConversion();
      }
      return;
    }

    const activeEl = document.activeElement as HTMLElement | null;
    const isTyping =
      activeEl &&
      (activeEl.tagName === "INPUT" ||
        activeEl.tagName === "TEXTAREA" ||
        activeEl.tagName === "SELECT" ||
        activeEl.isContentEditable);
    if (isTyping || state.enginesOpen) return;

    if (
      (ev.ctrlKey || ev.metaKey) &&
      ev.shiftKey &&
      ev.key === "Backspace" &&
      !state.isConverting &&
      state.queue.length > 0
    ) {
      ev.preventDefault();
      state.queue = [];
      state.queueFilter = "all";
      state.selectedItemId = null;
      state.activePresetId = null;
      renderApp();
      showToast("Coda svuotata");
      return;
    }

    if (
      (ev.key === "Delete" || ev.key === "Backspace") &&
      !state.isConverting &&
      state.selectedItemId
    ) {
      const visible = getVisibleQueueItems();
      const idx = visible.findIndex((q) => q.id === state.selectedItemId);
      if (idx !== -1) {
        ev.preventDefault();
        const removeId = state.selectedItemId;
        state.queue = state.queue.filter((q) => q.id !== removeId);
        const nextVisible = getVisibleQueueItems();
        state.selectedItemId =
          nextVisible[Math.min(idx, nextVisible.length - 1)]?.id ??
          state.queue[0]?.id ??
          null;
        renderApp();
      }
      return;
    }

    if ((ev.key === "ArrowDown" || ev.key === "ArrowUp") && state.queue.length > 0) {
      const visible = getVisibleQueueItems();
      if (visible.length === 0) return;
      ev.preventDefault();
      const curIdx = visible.findIndex((q) => q.id === state.selectedItemId);
      const delta = ev.key === "ArrowDown" ? 1 : -1;
      const nextIdx =
        curIdx === -1
          ? 0
          : (curIdx + delta + visible.length) % visible.length;
      state.selectedItemId = visible[nextIdx].id;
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
    await listen<{ itemId: string; progress: number }>(
      "conversion-progress",
      (event) => {
        const { itemId, progress } = event.payload;
        const item = state.queue.find((q) => q.id === itemId);
        if (!item || item.status !== "converting") return;
        item.progress = progress;
        const bar = document.querySelector<HTMLElement>(
          `[data-progress-bar="${itemId}"]`
        );
        const label = document.querySelector<HTMLElement>(
          `[data-progress-label="${itemId}"]`
        );
        if (bar) bar.style.width = `${progress}%`;
        if (label) label.textContent = `${progress}%`;
      }
    );
  } catch (err) {
    console.warn("Progress listener unavailable:", err);
  }

  try {
    state.appVersion = await getVersion();
  } catch (err) {
    console.warn("App version unavailable:", err);
  }

  try {
    state.capabilities = await invoke<SystemCapabilities>(
      "get_system_capabilities"
    );
    renderApp();
  } catch (err) {
    console.warn("Capabilities probe failed:", err);
  }

  window.setTimeout(() => {
    void checkForAppUpdates(false);
  }, 2500);
}

function setupInstantTooltip(): void {
  let tipEl = document.getElementById("app-tooltip");
  if (!tipEl) {
    tipEl = document.createElement("div");
    tipEl.id = "app-tooltip";
    tipEl.className = "app-tooltip";
    tipEl.setAttribute("role", "tooltip");
    document.body.appendChild(tipEl);
  }

  let activeTarget: HTMLElement | null = null;

  const hide = () => {
    activeTarget = null;
    tipEl!.classList.remove("visible");
  };

  const show = (target: HTMLElement) => {
    const text = target.getAttribute("data-tip");
    if (!text) return;
    activeTarget = target;
    tipEl!.textContent = text;
    tipEl!.classList.remove("below");
    tipEl!.classList.add("visible");

    const rect = target.getBoundingClientRect();
    const tipRect = tipEl!.getBoundingClientRect();
    const gap = 8;
    const pad = 10;

    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(pad, Math.min(left, window.innerWidth - tipRect.width - pad));

    let top = rect.top - tipRect.height - gap;
    if (top < pad) {
      top = rect.bottom + gap;
      tipEl!.classList.add("below");
    }

    tipEl!.style.left = `${Math.round(left)}px`;
    tipEl!.style.top = `${Math.round(top)}px`;
  };

  document.addEventListener("mouseover", (ev) => {
    const el = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-tip]");
    if (el) {
      if (el !== activeTarget) show(el);
    } else if (activeTarget) {
      hide();
    }
  });

  document.addEventListener("mouseout", (ev) => {
    if (!activeTarget) return;
    const related = ev.relatedTarget as HTMLElement | null;
    if (!related || !activeTarget.contains(related)) {
      const nextTip = related?.closest<HTMLElement>("[data-tip]");
      if (nextTip) show(nextTip);
      else hide();
    }
  });

  document.addEventListener("pointerdown", hide, true);
  window.addEventListener("scroll", hide, true);
  window.addEventListener("blur", hide);
}

window.addEventListener("DOMContentLoaded", () => {
  renderApp();
  setupEventListeners();
  setupInstantTooltip();
  void setupTauriNativeHooks();
});
