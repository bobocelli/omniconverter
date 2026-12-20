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
  formatTimecode,
  getDefaultTargetFormat,
  getFormatById,
  getTargetFormatsFor,
} from "./catalog";
import { ICONS, getCategoryIcon } from "./icons";
import type {
  AdvancedOptions,
  ConvertResult,
  EngineInstallProgress,
  EngineStatus,
  FileCategory,
  FileInfo,
  FormatOption,
  HistoryEntry,
  HistorySource,
  ImageComparisonPreview,
  PresetDefinition,
  QueueItem,
  SystemCapabilities,
  ThemeMode,
  WatchFolderRule,
  WatchOutputMode,
} from "./types";

type AdvancedTab = "general" | "image" | "media" | "data";
type AdvancedScope = "global" | "item";
type QueueViewMode = "list" | "tiles";
type QueueFilter = "all" | "ready" | "done" | "error";
type MainTab = "queue" | "history";
type HistoryStatusFilter = "all" | "done" | "error";
type HistoryCategoryFilter = "all" | FileCategory;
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

interface PresetDraft {
  title: string;
  category: FileCategory;
  targetFormat: string;
  acceptVideoForAudio: boolean;
  imageQuality: number;
  imageResizeMode: "original" | "maxWidth" | "scale";
  imageMaxWidth: number;
  imageScalePercent: number;
  stripMetadata: boolean;
  jpgBackground: string;
  videoPreset: "fast" | "balanced" | "quality";
  videoResolution: "original" | "2160p" | "1080p" | "720p" | "480p";
  videoTargetMb: number | null;
  streamCopy: boolean;
  audioBitrate: "128k" | "192k" | "256k" | "320k";
  dataPrettyPrint: boolean;
  csvDelimiter: "," | ";" | "\t";
  pdfCompression: "none" | "balanced" | "strong";
  overwritePolicy: "global" | "suffix" | "overwrite" | "skip";
  filenameSuffix: string;
}

interface PresetModalState {
  mode: "create" | "edit";
  editingId: string | null;
  draft: PresetDraft;
  confirmDelete: boolean;
}

interface ImagePreviewModalState {
  itemId: string;
  targetFormat: string;
  imageQuality: number;
  imageResizeMode: "original" | "maxWidth" | "scale";
  imageMaxWidth: number;
  imageScalePercent: number;
  jpgBackground: string;
  pdfCompression: "none" | "balanced" | "strong";
  splitPercent: number;
  loading: boolean;
  error: string | null;
  data: ImageComparisonPreview | null;
  requestSeq: number;
}

interface WatchModalDraft {
  folderPath: string;
  enabled: boolean;
  recursive: boolean;
  filterCategory: "all" | FileCategory;
  presetId: string | null;
  targetFormat: string;
  outputMode: WatchOutputMode;
  customOutputDir: string;
  autoConvert: boolean;
}

interface WatchModalState {
  mode: "create" | "edit";
  editingId: string | null;
  draft: WatchModalDraft;
  confirmDelete: boolean;
}

interface AppState {
  theme: ThemeMode;
  mainTab: MainTab;
  viewMode: QueueViewMode;
  queue: QueueItem[];
  queueFilter: QueueFilter;
  selectedItemId: string | null;
  history: HistoryEntry[];
  historyLoaded: boolean;
  historyQuery: string;
  historyStatusFilter: HistoryStatusFilter;
  historyCategoryFilter: HistoryCategoryFilter;
  historyConfirmClear: boolean;
  activePresetId: string | null;
  customPresets: PresetDefinition[];
  deletingPresetId: string | null;
  presetModal: PresetModalState | null;
  watchFolders: WatchFolderRule[];
  deletingWatchId: string | null;
  watchModal: WatchModalState | null;
  imagePreviewModal: ImagePreviewModalState | null;
  advancedOpen: boolean;
  advancedTab: AdvancedTab;
  advancedScope: AdvancedScope;
  options: AdvancedOptions;
  capabilities: SystemCapabilities | null;
  enginesOpen: boolean;
  enginesModalFocusId: string | null;
  enginesRefreshing: boolean;
  engineInstalls: Record<string, EngineInstallProgress>;
  confirmUninstallEngineId: string | null;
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
const CUSTOM_PRESETS_STORAGE_KEY = "omniconverter.customPresets.v1";
const WATCH_FOLDERS_STORAGE_KEY = "omniconverter.watchFolders.v1";
const HISTORY_FALLBACK_STORAGE_KEY = "omniconverter.history.v1";
const MAX_HISTORY_ENTRIES = 500;

const PRESET_CATEGORIES: FileCategory[] = [
  "image",
  "video",
  "audio",
  "document",
  "data",
  "archive",
];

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

function loadCustomPresets(): PresetDefinition[] {
  try {
    const raw = localStorage.getItem(CUSTOM_PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid: PresetDefinition[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const p = entry as Partial<PresetDefinition>;
      if (
        typeof p.id !== "string" ||
        !p.id.trim() ||
        typeof p.title !== "string" ||
        !p.title.trim() ||
        typeof p.targetFormat !== "string" ||
        !p.targetFormat.trim()
      ) {
        continue;
      }
      const category: FileCategory = PRESET_CATEGORIES.includes(
        p.category as FileCategory
      )
        ? (p.category as FileCategory)
        : "image";
      const acceptCategories: FileCategory[] =
        Array.isArray(p.acceptCategories) && p.acceptCategories.length > 0
          ? p.acceptCategories.filter((c): c is FileCategory =>
              PRESET_CATEGORIES.includes(c as FileCategory)
            )
          : [category];
      const optionsPatch: Partial<AdvancedOptions> =
        p.optionsPatch && typeof p.optionsPatch === "object"
          ? { ...p.optionsPatch }
          : {};
      valid.push({
        id: p.id,
        title: p.title.trim(),
        subtitle:
          typeof p.subtitle === "string" && p.subtitle.trim()
            ? p.subtitle.trim()
            : p.targetFormat.toUpperCase(),
        badge:
          typeof p.badge === "string" && p.badge.trim()
            ? p.badge.trim()
            : p.targetFormat.toUpperCase(),
        category,
        acceptCategories: acceptCategories.length > 0 ? acceptCategories : [category],
        targetFormat: p.targetFormat.toLowerCase(),
        icon: typeof p.icon === "string" ? p.icon : category,
        optionsPatch,
        isCustom: true,
      });
    }
    return valid;
  } catch {
    return [];
  }
}

let lastSavedCustomPresetsJson = "";

function persistCustomPresetsIfChanged(): void {
  try {
    const serialized = JSON.stringify(state.customPresets);
    if (serialized !== lastSavedCustomPresetsJson) {
      localStorage.setItem(CUSTOM_PRESETS_STORAGE_KEY, serialized);
      lastSavedCustomPresetsJson = serialized;
    }
  } catch {
    // ignore storage quota errors
  }
}

function findPresetById(presetId: string | null): PresetDefinition | undefined {
  if (!presetId) return undefined;
  return (
    state.customPresets.find((p) => p.id === presetId) ??
    QUICK_PRESETS.find((p) => p.id === presetId)
  );
}

function loadWatchFolders(): WatchFolderRule[] {
  try {
    const raw = localStorage.getItem(WATCH_FOLDERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: WatchFolderRule[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const r = item as Partial<WatchFolderRule>;
      if (typeof r.id !== "string" || !r.id.trim()) continue;
      if (typeof r.folderPath !== "string" || !r.folderPath.trim()) continue;
      const filterCat =
        r.filterCategory === "all" ||
        (typeof r.filterCategory === "string" &&
          PRESET_CATEGORIES.includes(r.filterCategory as FileCategory))
          ? (r.filterCategory as "all" | FileCategory)
          : "all";
      const outputMode: WatchOutputMode =
        r.outputMode === "same" || r.outputMode === "custom"
          ? r.outputMode
          : "subfolder";
      out.push({
        id: r.id,
        folderPath: r.folderPath,
        enabled: r.enabled !== false,
        recursive: Boolean(r.recursive),
        filterCategory: filterCat,
        presetId: typeof r.presetId === "string" && r.presetId.trim() ? r.presetId : null,
        targetFormat:
          typeof r.targetFormat === "string" && r.targetFormat.trim()
            ? r.targetFormat
            : "auto",
        outputMode,
        customOutputDir:
          typeof r.customOutputDir === "string" ? r.customOutputDir : "",
        autoConvert: r.autoConvert !== false,
        processedCount:
          typeof r.processedCount === "number" && Number.isFinite(r.processedCount)
            ? Math.max(0, Math.floor(r.processedCount))
            : 0,
      });
    }
    return out;
  } catch {
    return [];
  }
}

let lastSavedWatchFoldersJson = "";
function persistWatchFoldersIfChanged(): void {
  try {
    const serialized = JSON.stringify(state.watchFolders);
    if (serialized === lastSavedWatchFoldersJson) return;
    lastSavedWatchFoldersJson = serialized;
    localStorage.setItem(WATCH_FOLDERS_STORAGE_KEY, serialized);
  } catch {
    // ignore storage quota / private mode
  }
}

function joinChildPath(parentDir: string, child: string): string {
  const cleaned = parentDir.replace(/[\\/]+$/, "");
  const sep = cleaned.includes("\\") ? "\\" : "/";
  return `${cleaned}${sep}${child}`;
}

function getWatchRuleOutputDir(rule: WatchFolderRule): string | null {
  if (rule.outputMode === "subfolder") {
    return joinChildPath(rule.folderPath, "converted");
  }
  if (rule.outputMode === "custom" && rule.customOutputDir.trim()) {
    return rule.customOutputDir.trim();
  }
  return null;
}

async function syncWatchFoldersToBackend(): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("sync_watch_folders", {
      rules: state.watchFolders.map((r) => ({
        id: r.id,
        folderPath: r.folderPath,
        enabled: r.enabled,
        recursive: r.recursive,
        outputDir: getWatchRuleOutputDir(r),
      })),
    });
  } catch (err) {
    console.warn("Watch folder sync failed:", err);
  }
}

const initialPrefs = loadSavedPrefs();
const initialCustomPresets = loadCustomPresets();
lastSavedCustomPresetsJson = JSON.stringify(initialCustomPresets);
const initialWatchFolders = loadWatchFolders();
lastSavedWatchFoldersJson = JSON.stringify(initialWatchFolders);

const state: AppState = {
  theme: loadInitialTheme(),
  mainTab: "queue",
  viewMode: initialPrefs.viewMode,
  queue: [],
  queueFilter: "all",
  selectedItemId: null,
  history: [],
  historyLoaded: false,
  historyQuery: "",
  historyStatusFilter: "all",
  historyCategoryFilter: "all",
  historyConfirmClear: false,
  activePresetId: null,
  customPresets: initialCustomPresets,
  deletingPresetId: null,
  presetModal: null,
  watchFolders: initialWatchFolders,
  deletingWatchId: null,
  watchModal: null,
  imagePreviewModal: null,
  advancedOpen: initialPrefs.advancedOpen,
  advancedTab: "image",
  advancedScope: "global",
  options: initialPrefs.options,
  capabilities: null,
  enginesOpen: false,
  enginesModalFocusId: null,
  enginesRefreshing: false,
  engineInstalls: {},
  confirmUninstallEngineId: null,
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
const pendingAutoConvertIds: string[] = [];

const isTauriRuntime = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function loadFallbackHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_FALLBACK_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return (parsed as HistoryEntry[]).slice(0, MAX_HISTORY_ENTRIES);
  } catch {
    return [];
  }
}

function saveFallbackHistory(entries: HistoryEntry[]): void {
  try {
    localStorage.setItem(
      HISTORY_FALLBACK_STORAGE_KEY,
      JSON.stringify(entries.slice(0, MAX_HISTORY_ENTRIES))
    );
  } catch {
    // ignore storage quota errors
  }
}

async function loadHistoryFromStore(silent = true): Promise<void> {
  if (isTauriRuntime()) {
    try {
      const entries = await invoke<HistoryEntry[]>("load_history");
      state.history = Array.isArray(entries) ? entries : [];
      state.historyLoaded = true;
      renderApp();
      if (!silent) {
        showToast("Cronologia aggiornata");
      }
      return;
    } catch (err) {
      console.warn("History load failed:", err);
    }
  }
  state.history = loadFallbackHistory();
  state.historyLoaded = true;
  renderApp();
}

async function recordHistoryEntry(entry: HistoryEntry): Promise<void> {
  let storedEntry: HistoryEntry = {
    ...entry,
    outputExists: entry.status !== "error" && Boolean(entry.outputPath),
    inputExists: true,
  };

  if (isTauriRuntime()) {
    try {
      storedEntry = await invoke<HistoryEntry>("append_history_entry", { entry });
    } catch (err) {
      console.warn("History append failed:", err);
    }
  }

  state.history = [
    storedEntry,
    ...state.history.filter((e) => e.id !== storedEntry.id),
  ].slice(0, MAX_HISTORY_ENTRIES);
  state.historyLoaded = true;

  if (!isTauriRuntime()) {
    saveFallbackHistory(state.history);
  }
}

async function deleteHistoryEntry(id: string): Promise<void> {
  if (isTauriRuntime()) {
    try {
      await invoke<boolean>("delete_history_entry", { id });
    } catch (err) {
      showToast(`Errore eliminazione voce: ${String(err)}`);
      return;
    }
  }
  state.history = state.history.filter((e) => e.id !== id);
  if (!isTauriRuntime()) {
    saveFallbackHistory(state.history);
  }
  renderApp();
}

async function clearHistoryEntries(
  mode: "all" | "errors" | "missing"
): Promise<void> {
  let removed = 0;
  if (isTauriRuntime()) {
    try {
      removed = await invoke<number>("clear_history", { mode });
      const fresh = await invoke<HistoryEntry[]>("load_history");
      state.history = Array.isArray(fresh) ? fresh : [];
    } catch (err) {
      showToast(`Errore pulizia cronologia: ${String(err)}`);
      return;
    }
  } else {
    const before = state.history.length;
    if (mode === "errors") {
      state.history = state.history.filter((e) => e.status !== "error");
    } else if (mode === "missing") {
      state.history = state.history.filter(
        (e) => e.status === "error" || e.outputExists !== false
      );
    } else {
      state.history = [];
    }
    removed = before - state.history.length;
    saveFallbackHistory(state.history);
  }

  state.historyConfirmClear = false;
  if (state.history.length === 0) {
    state.historyQuery = "";
    state.historyStatusFilter = "all";
    state.historyCategoryFilter = "all";
  }
  renderApp();

  if (removed > 0) {
    if (mode === "missing") {
      showToast(
        removed === 1
          ? "Rimossa 1 voce con file mancante"
          : `Rimosse ${removed} voci con file mancanti`
      );
    } else if (mode === "errors") {
      showToast(
        removed === 1 ? "Rimosso 1 errore" : `Rimossi ${removed} errori`
      );
    } else {
      showToast("Cronologia svuotata");
    }
  } else {
    showToast("Nessuna voce da rimuovere");
  }
}

async function requeueHistoryEntry(id: string): Promise<void> {
  const entry = state.history.find((e) => e.id === id);
  if (!entry) return;

  let info: FileInfo | null = null;
  if (isTauriRuntime()) {
    try {
      const inspected = await invoke<FileInfo[]>("inspect_files", {
        paths: [entry.inputPath],
        recursive: false,
      });
      info = inspected.find((f) => f.exists) ?? null;
    } catch (err) {
      showToast(`Impossibile leggere il file: ${String(err)}`);
      return;
    }
  } else {
    const name = entry.fileName;
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
    const stem = dot > 0 ? name.slice(0, dot) : name;
    info = {
      path: entry.inputPath,
      name,
      stem,
      extension: ext,
      detectedFormat: entry.sourceFormat || ext || "unknown",
      category: entry.category,
      sizeBytes: entry.inputBytes,
      parentDir: "",
      exists: true,
      previewDataUrl: null,
      durationSecs: null,
    };
  }

  if (!info) {
    entry.inputExists = false;
    renderApp();
    showToast("Il file originale non esiste più su disco");
    return;
  }

  const newItem: QueueItem = {
    id: uid(),
    file: info,
    targetFormat:
      entry.targetFormat || getDefaultTargetFormat(info.category, info.detectedFormat),
    status: "ready",
    progress: 0,
    activePresetId: null,
    optionsOverride:
      entry.optionsOverride && Object.keys(entry.optionsOverride).length > 0
        ? { ...entry.optionsOverride }
        : undefined,
  };

  state.queue.push(newItem);
  state.selectedItemId = newItem.id;
  state.mainTab = "queue";
  state.queueFilter = "all";
  renderApp();
  showToast(`Rimesso in coda: ${info.name}`);
}

function getFilteredHistoryEntries(): HistoryEntry[] {
  const q = state.historyQuery.trim().toLowerCase();
  return state.history.filter((entry) => {
    if (state.historyStatusFilter === "done" && entry.status === "error") {
      return false;
    }
    if (state.historyStatusFilter === "error" && entry.status !== "error") {
      return false;
    }
    if (
      state.historyCategoryFilter !== "all" &&
      entry.category !== state.historyCategoryFilter
    ) {
      return false;
    }
    if (!q) return true;
    return (
      entry.fileName.toLowerCase().includes(q) ||
      entry.sourceFormat.toLowerCase().includes(q) ||
      entry.targetFormat.toLowerCase().includes(q) ||
      entry.inputPath.toLowerCase().includes(q) ||
      (entry.outputPath ?? "").toLowerCase().includes(q) ||
      (entry.engineUsed ?? "").toLowerCase().includes(q) ||
      (entry.presetTitle ?? "").toLowerCase().includes(q) ||
      (entry.errorMessage ?? "").toLowerCase().includes(q)
    );
  });
}

function formatElapsedMs(ms?: number | null): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m ${rem}s`;
}

function getHistoryDateGroup(
  timestampMs: number,
  now: Date
): "Oggi" | "Ieri" | "Ultimi 7 giorni" | "Più vecchi" {
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate()
  ).getTime();
  const oneDayMs = 24 * 60 * 60 * 1000;
  if (timestampMs >= startOfToday) return "Oggi";
  if (timestampMs >= startOfToday - oneDayMs) return "Ieri";
  if (timestampMs >= startOfToday - 6 * oneDayMs) return "Ultimi 7 giorni";
  return "Più vecchi";
}

const historyTimeFormatter = new Intl.DateTimeFormat("it-IT", {
  hour: "2-digit",
  minute: "2-digit",
});

const historyShortDateTimeFormatter = new Intl.DateTimeFormat("it-IT", {
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

const historyFullDateTimeFormatter = new Intl.DateTimeFormat("it-IT", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function formatHistoryTimestamp(
  timestampMs: number,
  group: "Oggi" | "Ieri" | "Ultimi 7 giorni" | "Più vecchi"
): { short: string; full: string } {
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return { short: "", full: "" };
  const short =
    group === "Oggi" || group === "Ieri"
      ? historyTimeFormatter.format(d)
      : historyShortDateTimeFormatter.format(d);
  return { short, full: historyFullDateTimeFormatter.format(d) };
}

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
  if (o.mediaTrimStart !== d.mediaTrimStart) count++;
  if (o.mediaTrimEnd !== d.mediaTrimEnd) count++;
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

const GLOBAL_ONLY_OPTION_KEYS = new Set<keyof AdvancedOptions>([
  "recursiveFolderImport",
  "maxConcurrency",
]);

function getEffectiveOptions(item?: QueueItem | null): AdvancedOptions {
  if (!item?.optionsOverride) return state.options;
  return {
    ...state.options,
    ...item.optionsOverride,
  };
}

function countItemOverrides(item?: QueueItem | null): number {
  const ov = item?.optionsOverride;
  if (!ov) return 0;
  let count = 0;
  for (const key of Object.keys(ov) as (keyof AdvancedOptions)[]) {
    if (ov[key] === undefined) continue;
    if (key === "customOutputDir" && ov.outputMode !== undefined) continue;
    count++;
  }
  return count;
}

function isKeyOverridden(
  item: QueueItem | null,
  key: keyof AdvancedOptions
): boolean {
  return Boolean(item?.optionsOverride && item.optionsOverride[key] !== undefined);
}

function isItemScopeActive(): boolean {
  return state.advancedScope === "item" && getSelectedOrFirstItem() !== null;
}

function setActiveOptionValue<K extends keyof AdvancedOptions>(
  key: K,
  value: AdvancedOptions[K]
): void {
  if (isItemScopeActive() && !GLOBAL_ONLY_OPTION_KEYS.has(key)) {
    const focus = getSelectedOrFirstItem();
    if (focus) {
      if (!focus.optionsOverride) focus.optionsOverride = {};
      focus.optionsOverride[key] = value;
      return;
    }
  }
  state.options[key] = value;
}

function clearItemOptionOverride(
  item: QueueItem,
  keys: (keyof AdvancedOptions)[]
): void {
  if (!item.optionsOverride) return;
  for (const key of keys) {
    delete item.optionsOverride[key];
  }
  if (Object.keys(item.optionsOverride).length === 0) {
    delete item.optionsOverride;
  }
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
  presetOverride?: PresetDefinition | null,
  onlyExisting = false
): Promise<void> {
  if (!paths.length) return;

  let inspected: FileInfo[] = [];
  if (isTauriRuntime()) {
    try {
      inspected = await invoke<FileInfo[]>("inspect_files", {
        paths,
        recursive: state.options.recursiveFolderImport,
      });
      if (onlyExisting) {
        inspected = inspected.filter((f) => f.exists);
      }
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
        durationSecs: null,
      };
    });
  }

  const existingPaths = new Set(state.queue.map((item) => item.file.path));
  const activePreset =
    presetOverride ??
    findPresetById(state.activePresetId) ??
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
  if (added > 0 && state.mainTab !== "queue") {
    state.mainTab = "queue";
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

function extractLocalPathsFromText(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
  const paths: string[] = [];
  for (const line of lines) {
    if (
      /^[a-zA-Z]:[\\/]/.test(line) ||
      line.startsWith("\\\\") ||
      (line.startsWith("/") && line.length > 2 && !line.startsWith("//"))
    ) {
      paths.push(line);
    }
  }
  return paths;
}

function extFromImageMime(mime: string): string {
  const sub = mime.toLowerCase().split("/")[1]?.split(";")[0]?.trim() ?? "";
  if (sub === "jpeg") return "jpg";
  if (sub === "svg+xml") return "svg";
  if (sub === "x-icon" || sub === "vnd.microsoft.icon") return "ico";
  return sub || "png";
}

async function addClipboardImageBytes(
  bytes: Uint8Array,
  mimeOrExt?: string
): Promise<void> {
  if (!bytes.length) {
    showToast("Nessuna immagine valida negli appunti");
    return;
  }

  const extHint = mimeOrExt?.includes("/")
    ? extFromImageMime(mimeOrExt)
    : mimeOrExt;

  let info: FileInfo;
  if (isTauriRuntime()) {
    try {
      info = await invoke<FileInfo>("save_clipboard_image", {
        bytes: Array.from(bytes),
        ext: extHint ?? null,
      });
    } catch (err) {
      showToast(`Errore incolla immagine: ${String(err)}`);
      return;
    }
  } else {
    const ext = extHint || "png";
    const name = `appunti-${Date.now()}.${ext}`;
    info = {
      path: name,
      name,
      stem: name.replace(/\.[^.]+$/, ""),
      extension: ext,
      detectedFormat: ext,
      category: "image",
      sizeBytes: bytes.byteLength,
      parentDir: "",
      exists: true,
      previewDataUrl: null,
      durationSecs: null,
    };
  }

  const activePreset = findPresetById(state.activePresetId) ?? null;
  let targetFormat = getDefaultTargetFormat(info.category, info.detectedFormat);
  let itemPresetId: string | null = null;
  let optionsOverride: Partial<AdvancedOptions> | undefined;

  if (activePreset && activePreset.acceptCategories.includes(info.category)) {
    targetFormat = activePreset.targetFormat;
    itemPresetId = activePreset.id;
  }

  if (
    state.options.outputMode === "same" &&
    state.capabilities?.defaultClipboardOutputDir
  ) {
    optionsOverride = {
      outputMode: "custom",
      customOutputDir: state.capabilities.defaultClipboardOutputDir,
    };
  }

  const item: QueueItem = {
    id: uid(),
    file: info,
    targetFormat,
    status: "ready",
    progress: 0,
    activePresetId: itemPresetId,
    optionsOverride,
    source: "clipboard",
  };

  state.queue.push(item);
  state.selectedItemId = item.id;
  renderApp();

  const destHint = optionsOverride?.customOutputDir
    ? ` · Output in ${optionsOverride.customOutputDir.split(/[\\/]/).filter(Boolean).pop() ?? "Download"}`
    : "";
  showToast(`Immagine incollata dagli appunti${destHint}`);
}

async function handlePasteEvent(ev: ClipboardEvent): Promise<void> {
  if (state.presetModal || state.watchModal || state.imagePreviewModal) return;
  const activeEl = document.activeElement as HTMLElement | null;
  const isTyping =
    activeEl &&
    (activeEl.tagName === "INPUT" ||
      activeEl.tagName === "TEXTAREA" ||
      activeEl.tagName === "SELECT" ||
      activeEl.isContentEditable);
  if (isTyping) return;

  const dt = ev.clipboardData;
  if (!dt) return;

  const imageItems: File[] = [];
  for (const item of Array.from(dt.items)) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const f = item.getAsFile();
      if (f) imageItems.push(f);
    }
  }

  if (imageItems.length > 0) {
    ev.preventDefault();
    for (const file of imageItems) {
      const buf = await file.arrayBuffer();
      await addClipboardImageBytes(new Uint8Array(buf), file.type || "image/png");
    }
    return;
  }

  const text = dt.getData("text/plain");
  if (text) {
    const paths = extractLocalPathsFromText(text);
    if (paths.length > 0) {
      ev.preventDefault();
      await addFilePaths(paths, null, true);
    }
  }
}

async function pasteFromClipboardButton(): Promise<void> {
  if (!navigator.clipboard) {
    showToast("Usa Ctrl+V per incollare uno screenshot dagli appunti");
    return;
  }

  try {
    if (typeof navigator.clipboard.read === "function") {
      const items = await navigator.clipboard.read();
      let handled = false;
      for (const clipItem of items) {
        const imgType = clipItem.types.find((t) => t.startsWith("image/"));
        if (imgType) {
          const blob = await clipItem.getType(imgType);
          const buf = await blob.arrayBuffer();
          await addClipboardImageBytes(new Uint8Array(buf), imgType);
          handled = true;
        }
      }
      if (handled) return;
    }

    if (typeof navigator.clipboard.readText === "function") {
      const text = await navigator.clipboard.readText();
      const paths = extractLocalPathsFromText(text);
      if (paths.length > 0) {
        await addFilePaths(paths, null, true);
        return;
      }
    }

    showToast("Nessuna immagine negli appunti — fai uno screenshot e premi Ctrl+V");
  } catch {
    showToast("Premi Ctrl+V per incollare direttamente dagli appunti");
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

async function pickOutputFolder(scope: AdvancedScope = "global"): Promise<void> {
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
      const focus = scope === "item" ? getSelectedOrFirstItem() : null;
      if (focus) {
        if (!focus.optionsOverride) focus.optionsOverride = {};
        focus.optionsOverride.outputMode = "custom";
        focus.optionsOverride.customOutputDir = selected;
        renderApp();
        showToast("Cartella di output aggiornata per questo file");
      } else {
        state.options.outputMode = "custom";
        state.options.customOutputDir = selected;
        renderApp();
        showToast("Cartella di output aggiornata");
      }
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
    optionsOverride: orig.optionsOverride ? { ...orig.optionsOverride } : undefined,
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
  if (state.queue.length === 0) {
    state.advancedScope = "global";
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
  const preset = findPresetById(presetId);
  if (!preset) return;

  state.deletingPresetId = null;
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
      delete item.optionsOverride;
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

function getPresetTargetFormats(category: FileCategory): FormatOption[] {
  const list = getTargetFormatsFor(category, "");
  return list.length > 0 ? list : FORMAT_CATALOG.filter((f) => f.popular);
}

function createDraftFromOptions(fromCurrentState: boolean): PresetDraft {
  const focus = fromCurrentState ? getSelectedOrFirstItem() : null;
  const srcOpts = fromCurrentState
    ? isItemScopeActive()
      ? getEffectiveOptions(focus)
      : state.options
    : DEFAULT_ADVANCED_OPTIONS;
  const focusCat =
    focus && PRESET_CATEGORIES.includes(focus.file.category)
      ? focus.file.category
      : "image";
  const formats = getPresetTargetFormats(focusCat);
  const targetFormat =
    focus && formats.some((f) => f.id === focus.targetFormat)
      ? focus.targetFormat
      : formats[0]?.id ?? "webp";

  return {
    title: "",
    category: focusCat,
    targetFormat,
    acceptVideoForAudio: true,
    imageQuality: srcOpts.imageQuality,
    imageResizeMode: srcOpts.imageResizeMode,
    imageMaxWidth: srcOpts.imageMaxWidth,
    imageScalePercent: srcOpts.imageScalePercent,
    stripMetadata: srcOpts.stripMetadata,
    jpgBackground: srcOpts.jpgBackground,
    videoPreset: srcOpts.videoPreset,
    videoResolution: srcOpts.videoResolution,
    videoTargetMb: srcOpts.videoTargetMb,
    streamCopy: srcOpts.streamCopy,
    audioBitrate: srcOpts.audioBitrate,
    dataPrettyPrint: srcOpts.dataPrettyPrint,
    csvDelimiter: srcOpts.csvDelimiter,
    pdfCompression: srcOpts.pdfCompression,
    overwritePolicy:
      fromCurrentState &&
      srcOpts.overwritePolicy !== DEFAULT_ADVANCED_OPTIONS.overwritePolicy
        ? srcOpts.overwritePolicy
        : "global",
    filenameSuffix:
      fromCurrentState &&
      srcOpts.filenameSuffix !== DEFAULT_ADVANCED_OPTIONS.filenameSuffix
        ? srcOpts.filenameSuffix
        : "",
  };
}

function createDraftFromPreset(preset: PresetDefinition): PresetDraft {
  const merged: AdvancedOptions = {
    ...DEFAULT_ADVANCED_OPTIONS,
    ...preset.optionsPatch,
  };
  return {
    title: preset.title,
    category: PRESET_CATEGORIES.includes(preset.category)
      ? preset.category
      : "image",
    targetFormat: preset.targetFormat,
    acceptVideoForAudio:
      preset.category === "audio" && preset.acceptCategories.includes("video"),
    imageQuality: merged.imageQuality,
    imageResizeMode: merged.imageResizeMode,
    imageMaxWidth: merged.imageMaxWidth,
    imageScalePercent: merged.imageScalePercent,
    stripMetadata: merged.stripMetadata,
    jpgBackground: merged.jpgBackground,
    videoPreset: merged.videoPreset,
    videoResolution: merged.videoResolution,
    videoTargetMb: merged.videoTargetMb,
    streamCopy: merged.streamCopy,
    audioBitrate: merged.audioBitrate,
    dataPrettyPrint: merged.dataPrettyPrint,
    csvDelimiter: merged.csvDelimiter,
    pdfCompression: merged.pdfCompression,
    overwritePolicy: preset.optionsPatch.overwritePolicy ?? "global",
    filenameSuffix: preset.optionsPatch.filenameSuffix ?? "",
  };
}

function buildOptionsPatchFromDraft(draft: PresetDraft): Partial<AdvancedOptions> {
  const patch: Partial<AdvancedOptions> = {};
  const tgt = draft.targetFormat.toLowerCase();
  const tgtObj = getFormatById(tgt);
  const isLossyImg = ["jpg", "webp", "avif", "heic"].includes(tgt);
  const isAudioLossy = ["mp3", "m4a", "aac", "ogg", "opus"].includes(tgt);

  if (draft.category === "image") {
    if (tgt === "pdf") {
      patch.pdfCompression = draft.pdfCompression;
      patch.jpgBackground = draft.jpgBackground;
    } else {
      if (isLossyImg) patch.imageQuality = draft.imageQuality;
      patch.imageResizeMode = draft.imageResizeMode;
      if (draft.imageResizeMode === "maxWidth") {
        patch.imageMaxWidth = draft.imageMaxWidth;
      } else if (draft.imageResizeMode === "scale") {
        patch.imageScalePercent = draft.imageScalePercent;
      }
      patch.stripMetadata = draft.stripMetadata;
      if (tgt === "jpg") {
        patch.jpgBackground = draft.jpgBackground;
      }
    }
  } else if (draft.category === "video") {
    if (tgtObj?.category === "audio") {
      if (isAudioLossy) patch.audioBitrate = draft.audioBitrate;
      patch.stripMetadata = draft.stripMetadata;
    } else if (tgt === "gif") {
      patch.videoResolution = draft.videoResolution;
    } else {
      patch.streamCopy = draft.streamCopy;
      patch.stripMetadata = draft.stripMetadata;
      if (!draft.streamCopy) {
        patch.videoPreset = draft.videoPreset;
        patch.videoResolution = draft.videoResolution;
        patch.audioBitrate = draft.audioBitrate;
        patch.videoTargetMb = draft.videoTargetMb;
      }
    }
  } else if (draft.category === "audio") {
    if (isAudioLossy) patch.audioBitrate = draft.audioBitrate;
    patch.stripMetadata = draft.stripMetadata;
  } else if (draft.category === "document") {
    if (tgt === "pdf") {
      patch.pdfCompression = draft.pdfCompression;
    }
  } else if (draft.category === "data") {
    patch.dataPrettyPrint = draft.dataPrettyPrint;
    patch.csvDelimiter = draft.csvDelimiter;
  }

  if (draft.overwritePolicy !== "global") {
    patch.overwritePolicy = draft.overwritePolicy;
  }
  if (draft.filenameSuffix.trim() !== "") {
    patch.filenameSuffix = draft.filenameSuffix.trim();
  }

  return patch;
}

function buildPresetSubtitle(draft: PresetDraft): string {
  const tgt = draft.targetFormat.toUpperCase();
  const tgtLower = draft.targetFormat.toLowerCase();
  const tgtObj = getFormatById(tgtLower);
  const parts: string[] = [tgt];

  if (draft.category === "image") {
    if (tgtLower === "pdf") {
      parts.push(`PDF ${draft.pdfCompression}`);
    } else {
      if (["jpg", "webp", "avif", "heic"].includes(tgtLower)) {
        parts.push(`Qualità ${draft.imageQuality}%`);
      } else {
        parts.push("Lossless");
      }
      if (draft.imageResizeMode === "maxWidth") {
        parts.push(`Max ${draft.imageMaxWidth}px`);
      } else if (draft.imageResizeMode === "scale") {
        parts.push(`Scala ${draft.imageScalePercent}%`);
      }
      if (draft.stripMetadata) parts.push("EXIF rimossi");
    }
  } else if (draft.category === "video") {
    if (tgtObj?.category === "audio") {
      parts.push(
        ["wav", "flac"].includes(tgtLower) ? "Lossless" : draft.audioBitrate
      );
      if (draft.stripMetadata) parts.push("Tag rimossi");
    } else if (tgtLower === "gif") {
      parts.push(
        draft.videoResolution === "original"
          ? "GIF 15 fps"
          : `GIF ${draft.videoResolution}`
      );
    } else if (draft.streamCopy) {
      parts.push("Remux");
    } else {
      parts.push(draft.videoPreset);
      if (draft.videoResolution !== "original") parts.push(draft.videoResolution);
      if (draft.videoTargetMb) parts.push(`≤ ${draft.videoTargetMb} MB`);
    }
  } else if (draft.category === "audio") {
    parts.push(
      ["wav", "flac"].includes(tgtLower) ? "Lossless" : draft.audioBitrate
    );
    if (draft.acceptVideoForAudio) parts.push("anche da video");
    if (draft.stripMetadata) parts.push("Tag rimossi");
  } else if (draft.category === "document") {
    if (tgtLower === "pdf") parts.push(`Compressione ${draft.pdfCompression}`);
  } else if (draft.category === "data") {
    parts.push(draft.dataPrettyPrint ? "Pretty" : "Compatto");
    if (tgtLower === "csv") {
      parts.push(
        draft.csvDelimiter === ";"
          ? "CSV ;"
          : draft.csvDelimiter === "\t"
          ? "CSV Tab"
          : "CSV ,"
      );
    }
  }

  if (draft.filenameSuffix.trim()) {
    parts.push(`suffisso ${draft.filenameSuffix.trim()}`);
  }

  return parts.join(" · ");
}

function getPresetModalElement(): HTMLDialogElement | null {
  return document.getElementById("preset-modal") as HTMLDialogElement | null;
}

function openPresetModal(
  mode: "create" | "edit",
  fromCurrentOptions = false,
  presetId?: string
): void {
  state.enginesOpen = false;
  state.picker = null;
  state.deletingPresetId = null;

  let draft: PresetDraft;
  let editingId: string | null = null;

  if (mode === "edit" && presetId) {
    const existing = state.customPresets.find((p) => p.id === presetId);
    if (!existing) return;
    draft = createDraftFromPreset(existing);
    editingId = existing.id;
  } else {
    draft = createDraftFromOptions(fromCurrentOptions);
  }

  state.presetModal = {
    mode,
    editingId,
    draft,
    confirmDelete: false,
  };

  const dialog = getPresetModalElement();
  if (!dialog) return;
  renderPresetModalContent();
  if (!dialog.open) {
    dialog.showModal();
  }
  const titleInput = dialog.querySelector<HTMLInputElement>("#preset-title-input");
  if (titleInput) {
    titleInput.focus();
    titleInput.setSelectionRange(titleInput.value.length, titleInput.value.length);
  }
}

function closePresetModal(): void {
  const dialog = getPresetModalElement();
  state.presetModal = null;
  if (dialog && dialog.open) {
    dialog.close();
  }
}

function savePresetFromModal(): void {
  const modal = state.presetModal;
  if (!modal) return;

  const title = modal.draft.title.trim();
  if (!title) {
    const input = getPresetModalElement()?.querySelector<HTMLInputElement>(
      "#preset-title-input"
    );
    input?.focus();
    showToast("Inserisci un nome per il preset");
    return;
  }

  const draft = modal.draft;
  const acceptCategories: FileCategory[] =
    draft.category === "audio" && draft.acceptVideoForAudio
      ? ["video", "audio"]
      : [draft.category];
  const optionsPatch = buildOptionsPatchFromDraft(draft);
  const subtitle = buildPresetSubtitle(draft);
  const badge = draft.targetFormat.toUpperCase();

  if (modal.mode === "edit" && modal.editingId) {
    const idx = state.customPresets.findIndex((p) => p.id === modal.editingId);
    if (idx !== -1) {
      state.customPresets[idx] = {
        ...state.customPresets[idx],
        title,
        subtitle,
        badge,
        category: draft.category,
        acceptCategories,
        targetFormat: draft.targetFormat.toLowerCase(),
        icon: draft.category,
        optionsPatch,
        isCustom: true,
      };
    }
    closePresetModal();
    renderApp();
    showToast(`Preset "${title}" aggiornato`);
  } else {
    const newPreset: PresetDefinition = {
      id: `custom-${uid()}`,
      title,
      subtitle,
      badge,
      category: draft.category,
      acceptCategories,
      targetFormat: draft.targetFormat.toLowerCase(),
      icon: draft.category,
      optionsPatch,
      isCustom: true,
    };
    state.customPresets.push(newPreset);
    closePresetModal();
    renderApp();
    showToast(`Preset "${title}" salvato`);
  }
}

function deleteCustomPreset(presetId: string): void {
  const target = state.customPresets.find((p) => p.id === presetId);
  if (!target) return;

  state.customPresets = state.customPresets.filter((p) => p.id !== presetId);
  if (state.activePresetId === presetId) {
    state.activePresetId = null;
  }
  for (const item of state.queue) {
    if (item.activePresetId === presetId) {
      item.activePresetId = null;
    }
  }
  state.deletingPresetId = null;
  if (state.presetModal?.editingId === presetId) {
    closePresetModal();
  }
  renderApp();
  showToast(`Preset "${target.title}" eliminato`);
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
        const eff = getEffectiveOptions(item);
        const result = await invoke<ConvertResult>("convert_file", {
          req: {
            itemId: item.id,
            inputPath: item.file.path,
            sourceFormat: item.file.detectedFormat || item.file.extension,
            targetFormat: item.targetFormat,
            category: item.file.category,
            options: {
              outputMode: eff.outputMode,
              customOutputDir: eff.customOutputDir,
              overwritePolicy: eff.overwritePolicy,
              filenameSuffix: eff.filenameSuffix,
              imageQuality: eff.imageQuality,
              imageResizeMode: eff.imageResizeMode,
              imageMaxWidth: eff.imageMaxWidth,
              imageScalePercent: eff.imageScalePercent,
              stripMetadata: eff.stripMetadata,
              jpgBackground: eff.jpgBackground,
              videoPreset: eff.videoPreset,
              videoResolution: eff.videoResolution,
              videoTargetMb: eff.videoTargetMb,
              streamCopy: eff.streamCopy,
              audioBitrate: eff.audioBitrate,
              mediaTrimStart: eff.mediaTrimStart,
              mediaTrimEnd: eff.mediaTrimEnd,
              dataPrettyPrint: eff.dataPrettyPrint,
              csvDelimiter: eff.csvDelimiter,
              pdfCompression: eff.pdfCompression,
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

        const presetTitle = findPresetById(item.activePresetId)?.title ?? null;
        const entrySource: HistorySource = item.source ?? "manual";
        void recordHistoryEntry({
          id: uid(),
          timestampMs: Date.now(),
          fileName: item.file.name,
          inputPath: item.file.path,
          outputPath: result.outputPath,
          sourceFormat: item.file.detectedFormat || item.file.extension || "unknown",
          targetFormat: item.targetFormat,
          category: item.file.category,
          status: result.skipped ? "skipped" : "done",
          inputBytes: result.inputBytes || item.file.sizeBytes,
          outputBytes: result.outputBytes,
          elapsedMs: result.elapsedMs,
          engineUsed: result.engineUsed || null,
          source: entrySource,
          presetTitle,
          errorMessage: null,
          optionsOverride:
            item.optionsOverride && Object.keys(item.optionsOverride).length > 0
              ? { ...item.optionsOverride }
              : null,
        });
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

          const presetTitle = findPresetById(item.activePresetId)?.title ?? null;
          const entrySource: HistorySource = item.source ?? "manual";
          void recordHistoryEntry({
            id: uid(),
            timestampMs: Date.now(),
            fileName: item.file.name,
            inputPath: item.file.path,
            outputPath: null,
            sourceFormat: item.file.detectedFormat || item.file.extension || "unknown",
            targetFormat: item.targetFormat,
            category: item.file.category,
            status: "error",
            inputBytes: item.file.sizeBytes,
            outputBytes: null,
            elapsedMs: null,
            engineUsed: null,
            source: entrySource,
            presetTitle,
            errorMessage: msg,
            optionsOverride:
              item.optionsOverride && Object.keys(item.optionsOverride).length > 0
                ? { ...item.optionsOverride }
                : null,
          });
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
    pendingAutoConvertIds.length = 0;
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

  if (!wasStopped && pendingAutoConvertIds.length > 0) {
    const queuedIds = pendingAutoConvertIds.splice(0, pendingAutoConvertIds.length);
    const nextTargets = queuedIds
      .map((id) => state.queue.find((q) => q.id === id && q.status === "ready"))
      .filter((q): q is QueueItem => Boolean(q));
    if (nextTargets.length > 0) {
      queueMicrotask(() => {
        void convertItems(nextTargets);
      });
    }
  }
}

function enqueueAutoConvert(itemId: string): void {
  const item = state.queue.find((q) => q.id === itemId && q.status === "ready");
  if (!item) return;
  if (!state.isConverting) {
    void convertItems([item]);
  } else if (!pendingAutoConvertIds.includes(itemId)) {
    pendingAutoConvertIds.push(itemId);
  }
}

function handleWatchFolderFile(ruleId: string, file: FileInfo): void {
  const rule = state.watchFolders.find((r) => r.id === ruleId && r.enabled);
  if (!rule) return;

  if (rule.filterCategory !== "all" && file.category !== rule.filterCategory) {
    return;
  }

  // Skip if same file path is already waiting/converting in queue
  const alreadyActive = state.queue.some(
    (q) =>
      q.file.path === file.path &&
      (q.status === "ready" || q.status === "queued" || q.status === "converting")
  );
  if (alreadyActive) return;

  const preset = rule.presetId ? findPresetById(rule.presetId) ?? null : null;
  let targetFormat = getDefaultTargetFormat(file.category, file.detectedFormat);
  let itemPresetId: string | null = null;
  const optionsOverride: Partial<AdvancedOptions> = {};

  if (preset) {
    if (!preset.acceptCategories.includes(file.category)) {
      return;
    }
    targetFormat = preset.targetFormat;
    itemPresetId = preset.id;
    Object.assign(optionsOverride, preset.optionsPatch);
  } else if (rule.targetFormat && rule.targetFormat !== "auto") {
    const allowed = getTargetFormatsFor(file.category, file.detectedFormat);
    if (allowed.some((f) => f.id === rule.targetFormat)) {
      targetFormat = rule.targetFormat;
    }
  }

  const outDir = getWatchRuleOutputDir(rule);
  if (outDir) {
    optionsOverride.outputMode = "custom";
    optionsOverride.customOutputDir = outDir;
  } else {
    optionsOverride.outputMode = "same";
  }

  const item: QueueItem = {
    id: uid(),
    file,
    targetFormat,
    status: "ready",
    progress: 0,
    activePresetId: itemPresetId,
    optionsOverride,
    source: "watch",
    watchRuleId: rule.id,
  };

  state.queue.push(item);
  if (!state.selectedItemId) {
    state.selectedItemId = item.id;
  }
  rule.processedCount += 1;
  renderApp();

  showToast(
    `Watch Folder: ${file.name} → ${targetFormat.toUpperCase()}${rule.autoConvert ? " avviato" : " in coda"}`
  );

  if (rule.autoConvert) {
    enqueueAutoConvert(item.id);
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
        <button type="button" class="glass-paste-btn" data-action="paste-clipboard" title="Incolla screenshot, immagini o percorsi file dagli appunti (Ctrl+V)">
          <span class="glass-paste-left">
            ${ICONS.clipboard}
            <span>Incolla appunti</span>
          </span>
          <kbd class="glass-kbd">Ctrl+V</kbd>
        </button>

        <div class="sidebar-section">
          <div class="sidebar-section-head">
            <p class="sidebar-label">I miei preset</p>
            <button
              type="button"
              class="sidebar-add-preset-btn"
              data-action="open-preset-modal"
              title="Crea nuovo preset personalizzato"
              aria-label="Crea nuovo preset personalizzato"
            >
              ${ICONS.plus}
            </button>
          </div>
          ${
            state.customPresets.length === 0
              ? `
                <button
                  type="button"
                  class="preset-create-empty-btn"
                  data-action="open-preset-modal"
                  title="Salva una combinazione di formato e opzioni riutilizzabile"
                >
                  ${ICONS.plus}
                  <span>Nuovo preset</span>
                </button>
              `
              : state.customPresets
                  .map((preset) => {
                    const isActive = state.activePresetId === preset.id;
                    const isDeleting = state.deletingPresetId === preset.id;
                    if (isDeleting) {
                      return `
                        <div class="preset-confirm-row" role="group" aria-label="Conferma eliminazione preset">
                          <span class="preset-confirm-text" title="${escapeHtml(preset.title)}">Eliminare?</span>
                          <div class="preset-confirm-actions">
                            <button
                              type="button"
                              class="preset-confirm-btn danger"
                              data-action="confirm-delete-preset"
                              data-preset-id="${preset.id}"
                            >Sì</button>
                            <button
                              type="button"
                              class="preset-confirm-btn"
                              data-action="cancel-delete-preset"
                            >No</button>
                          </div>
                        </div>
                      `;
                    }
                    return `
                      <div class="preset-custom-row ${isActive ? "active" : ""}">
                        <button
                          type="button"
                          class="preset-nav-item custom ${isActive ? "active" : ""}"
                          data-action="apply-preset"
                          data-preset-id="${preset.id}"
                          title="${escapeHtml(preset.subtitle)}"
                        >
                          <span class="preset-nav-title-wrap">
                            <span class="preset-mini-badge">${escapeHtml(preset.badge)}</span>
                            <span class="preset-nav-title">${escapeHtml(preset.title)}</span>
                          </span>
                          ${isActive ? ICONS.check : ""}
                        </button>
                        <div class="preset-row-actions">
                          <button
                            type="button"
                            class="preset-row-icon-btn"
                            data-action="edit-preset"
                            data-preset-id="${preset.id}"
                            title="Modifica preset"
                            aria-label="Modifica preset ${escapeHtml(preset.title)}"
                          >${ICONS.edit}</button>
                          <button
                            type="button"
                            class="preset-row-icon-btn danger"
                            data-action="ask-delete-preset"
                            data-preset-id="${preset.id}"
                            title="Elimina preset"
                            aria-label="Elimina preset ${escapeHtml(preset.title)}"
                          >${ICONS.trash}</button>
                        </div>
                      </div>
                    `;
                  })
                  .join("")
          }
        </div>

        <div class="sidebar-section">
          <div class="sidebar-section-head">
            <p class="sidebar-label">Watch Folder${
              state.watchFolders.some((w) => w.enabled)
                ? ` <span class="watch-live-count">${state.watchFolders.filter((w) => w.enabled).length}</span>`
                : ""
            }</p>
            <button
              type="button"
              class="sidebar-add-preset-btn"
              data-action="open-watch-modal"
              title="Aggiungi cartella osservata (Watch Folder)"
              aria-label="Aggiungi cartella osservata"
            >
              ${ICONS.plus}
            </button>
          </div>
          ${
            state.watchFolders.length === 0
              ? `
                <button
                  type="button"
                  class="preset-create-empty-btn"
                  data-action="open-watch-modal"
                  title="Osserva una cartella e converti automaticamente i nuovi file"
                >
                  ${ICONS.watch}
                  <span>Aggiungi Watch Folder</span>
                </button>
              `
              : state.watchFolders
                  .map((rule) => {
                    const isDeleting = state.deletingWatchId === rule.id;
                    const folderName =
                      rule.folderPath.split(/[\\/]/).filter(Boolean).pop() ??
                      rule.folderPath;
                    const linkedPreset = rule.presetId
                      ? findPresetById(rule.presetId)
                      : null;
                    const targetLabel = linkedPreset
                      ? linkedPreset.badge
                      : rule.targetFormat === "auto"
                        ? "AUTO"
                        : rule.targetFormat.toUpperCase();
                    if (isDeleting) {
                      return `
                        <div class="preset-confirm-row" role="group" aria-label="Conferma eliminazione Watch Folder">
                          <span class="preset-confirm-text" title="${escapeHtml(rule.folderPath)}">Rimuovere?</span>
                          <div class="preset-confirm-actions">
                            <button
                              type="button"
                              class="preset-confirm-btn danger"
                              data-action="confirm-delete-watch"
                              data-watch-id="${rule.id}"
                            >Sì</button>
                            <button
                              type="button"
                              class="preset-confirm-btn"
                              data-action="cancel-delete-watch"
                            >No</button>
                          </div>
                        </div>
                      `;
                    }
                    return `
                      <div class="preset-custom-row watch-nav-row ${rule.enabled ? "watch-active" : "watch-paused"}">
                        <button
                          type="button"
                          class="preset-nav-item custom watch-nav-item"
                          data-action="edit-watch"
                          data-watch-id="${rule.id}"
                          title="${escapeHtml(rule.folderPath)} · ${rule.enabled ? "Attiva" : "In pausa"}${rule.processedCount > 0 ? ` · ${rule.processedCount} elaborati` : ""}"
                        >
                          <span class="preset-nav-title-wrap">
                            <span class="watch-dot ${rule.enabled ? "on" : "off"}"></span>
                            <span class="preset-nav-title">${escapeHtml(folderName)}</span>
                          </span>
                          <span class="watch-badge-wrap">
                            <span class="preset-mini-badge">${escapeHtml(targetLabel)}</span>
                          </span>
                        </button>
                        <div class="preset-row-actions">
                          <button
                            type="button"
                            class="preset-row-icon-btn"
                            data-action="toggle-watch"
                            data-watch-id="${rule.id}"
                            title="${rule.enabled ? "Metti in pausa" : "Riattiva monitoraggio"}"
                            aria-label="${rule.enabled ? "Metti in pausa" : "Riattiva"}"
                          >${rule.enabled ? ICONS.pause : ICONS.play}</button>
                          <button
                            type="button"
                            class="preset-row-icon-btn"
                            data-action="edit-watch"
                            data-watch-id="${rule.id}"
                            title="Modifica Watch Folder"
                            aria-label="Modifica Watch Folder"
                          >${ICONS.edit}</button>
                          <button
                            type="button"
                            class="preset-row-icon-btn danger"
                            data-action="ask-delete-watch"
                            data-watch-id="${rule.id}"
                            title="Elimina Watch Folder"
                            aria-label="Elimina Watch Folder"
                          >${ICONS.trash}</button>
                        </div>
                      </div>
                    `;
                  })
                  .join("")
          }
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
          <button type="button" class="engine-chip" data-action="toggle-engines" title="Gestisci motori di conversione locali">
            <span class="dot ${rustEngine?.available === false ? "off" : ""}"></span>
            <span>Core Rust</span>
          </button>
          <button type="button" class="engine-chip ${isAnyEngineInstalling() ? "installing" : ""}" data-action="toggle-engines" data-engine-id="ffmpeg" title="${isAnyEngineInstalling() ? "Installazione motore in corso — clicca per dettagli" : "Gestisci e installa motori locali (FFmpeg, Pandoc, …)"}">
            <span class="dot ${isEngineInstalling("ffmpeg") ? "busy" : ffmpegEngine?.available ? "" : "off"}"></span>
            <span>${isEngineInstalling("ffmpeg") ? "FFmpeg…" : "FFmpeg"}</span>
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

const PREVIEWABLE_IMAGE_INPUTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "bmp",
  "tiff",
  "tif",
  "ico",
  "gif",
]);

const PREVIEWABLE_IMAGE_TARGETS = new Set([
  "jpg",
  "webp",
  "png",
  "gif",
  "bmp",
  "tiff",
  "ico",
  "pdf",
]);

function canPreviewImage(item: QueueItem): boolean {
  if (item.file.category !== "image" || !item.file.exists) return false;
  const src = (item.file.detectedFormat || item.file.extension || "").toLowerCase();
  const dst = (item.targetFormat || "").toLowerCase();
  return PREVIEWABLE_IMAGE_INPUTS.has(src) && PREVIEWABLE_IMAGE_TARGETS.has(dst);
}

function parseTimecodeInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes(":")) {
    const parts = trimmed.split(":").map((p) => Number(p.trim()));
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
    if (parts.length === 2) {
      return Math.round((parts[0] * 60 + parts[1]) * 10) / 10;
    }
    if (parts.length === 3) {
      return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 10) / 10;
    }
    return null;
  }
  const num = Number(trimmed.replace(",", "."));
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 10) / 10;
}

function renderMediaTrimField(
  o: AdvancedOptions,
  focusItem: QueueItem | null,
  itemScope: boolean,
  ovCls: (...keys: (keyof AdvancedOptions)[]) => string,
  ovResetBtn: (keys: (keyof AdvancedOptions)[], label: string) => string
): string {
  const totalDur =
    focusItem &&
    (focusItem.file.category === "video" || focusItem.file.category === "audio") &&
    focusItem.file.durationSecs != null &&
    focusItem.file.durationSecs > 0
      ? focusItem.file.durationSecs
      : null;

  const startVal = o.mediaTrimStart;
  const endVal = o.mediaTrimEnd;
  const hasTrim = startVal != null || endVal != null;
  const invalidRange =
    startVal != null && endVal != null && endVal <= startVal + 0.05;

  const effectiveStart = startVal ?? 0;
  const effectiveEnd = endVal ?? totalDur;
  const clipDur =
    effectiveEnd != null && effectiveEnd > effectiveStart
      ? effectiveEnd - effectiveStart
      : null;

  const clipBadge = invalidRange
    ? `<span class="trim-clip-badge error" id="trim-clip-badge">Intervallo non valido</span>`
    : hasTrim && clipDur != null
    ? `<span class="trim-clip-badge active tabular" id="trim-clip-badge">Clip: ${formatTimecode(clipDur)}</span>`
    : totalDur != null
    ? `<span class="trim-clip-badge tabular" id="trim-clip-badge">Durata: ${formatTimecode(totalDur)}</span>`
    : `<span class="trim-clip-badge" id="trim-clip-badge">Intero file</span>`;

  let sliderHtml = "";
  if (totalDur != null && totalDur > 0.5) {
    const sSlider = Math.max(0, Math.min(totalDur, startVal ?? 0));
    const eSlider = Math.max(sSlider, Math.min(totalDur, endVal ?? totalDur));
    const leftPct = (sSlider / totalDur) * 100;
    const widthPct = Math.max(0.5, ((eSlider - sSlider) / totalDur) * 100);
    const step = totalDur > 60 ? "0.5" : "0.1";
    sliderHtml = `
      <div class="trim-slider-wrap" data-total-dur="${totalDur.toFixed(2)}">
        <div class="trim-slider-track">
          <div class="trim-slider-fill" id="trim-track-fill" style="left: ${leftPct.toFixed(2)}%; width: ${widthPct.toFixed(2)}%;"></div>
        </div>
        <input
          type="range"
          class="trim-range-input trim-range-start"
          min="0"
          max="${totalDur.toFixed(2)}"
          step="${step}"
          value="${sSlider.toFixed(2)}"
          data-trim-range="mediaTrimStart"
          aria-label="Inizio taglio (secondi)"
        />
        <input
          type="range"
          class="trim-range-input trim-range-end"
          min="0"
          max="${totalDur.toFixed(2)}"
          step="${step}"
          value="${eSlider.toFixed(2)}"
          data-trim-range="mediaTrimEnd"
          aria-label="Fine taglio (secondi)"
        />
      </div>
    `;
  }

  return `
    <div class="adv-field adv-field-trim ${ovCls("mediaTrimStart", "mediaTrimEnd")}">
      <div class="adv-field-head">
        <span class="adv-label" data-tip="Taglia una porzione del video o audio (formato mm:ss o secondi). Funziona anche con Copia diretta.">
          ${ICONS.scissors} Taglio (Trim)
        </span>
        <div class="adv-field-head-right">
          ${clipBadge}
          ${
            hasTrim
              ? `<button type="button" class="adv-ov-reset" data-action="clear-trim" title="Rimuovi taglio">${ICONS.x}</button>`
              : ""
          }
          ${itemScope ? ovResetBtn(["mediaTrimStart", "mediaTrimEnd"], "Taglio") : ""}
        </div>
      </div>
      <div class="trim-inputs-row">
        <label class="trim-input-group">
          <span class="trim-input-prefix">Da</span>
          <input
            id="opt-trim-start"
            class="input-box tabular"
            type="text"
            placeholder="00:00"
            value="${startVal != null ? escapeHtml(formatTimecode(startVal)) : ""}"
            data-trim-input="mediaTrimStart"
            autocomplete="off"
          />
        </label>
        <span class="trim-arrow">→</span>
        <label class="trim-input-group">
          <span class="trim-input-prefix">A</span>
          <input
            id="opt-trim-end"
            class="input-box tabular"
            type="text"
            placeholder="${totalDur != null ? escapeHtml(formatTimecode(totalDur)) : "Fine"}"
            value="${endVal != null ? escapeHtml(formatTimecode(endVal)) : ""}"
            data-trim-input="mediaTrimEnd"
            autocomplete="off"
          />
        </label>
      </div>
      ${sliderHtml}
    </div>
  `;
}

function renderAdvancedPanel(): string {
  if (!state.advancedOpen) return "";
  const focusItem = getSelectedOrFirstItem();
  const itemScope = state.advancedScope === "item" && focusItem !== null;
  const o = itemScope ? getEffectiveOptions(focusItem) : state.options;
  const itemOverrideCount = focusItem ? countItemOverrides(focusItem) : 0;

  const hasOv = (...keys: (keyof AdvancedOptions)[]): boolean =>
    itemScope && keys.some((k) => isKeyOverridden(focusItem, k));

  const ovCls = (...keys: (keyof AdvancedOptions)[]): string =>
    hasOv(...keys) ? "is-overridden" : "";

  const ovResetBtn = (keys: (keyof AdvancedOptions)[], label: string): string =>
    hasOv(...keys)
      ? `<button type="button" class="adv-ov-reset" data-action="clear-item-opt" data-keys="${keys.join(",")}" title="Ripristina ${escapeHtml(label)} al valore globale">${ICONS.x}</button>`
      : "";

  const previewText = focusItem
    ? describePipeline(
        focusItem.file.detectedFormat,
        focusItem.targetFormat,
        focusItem.file.category,
        getEffectiveOptions(focusItem)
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
    const globalOnlyFields = itemScope
      ? `
      <div class="adv-field adv-field-hint">
        <span class="adv-label">Impostazioni di coda</span>
        <span class="adv-hint">Conversioni parallele e importazione sottocartelle sono globali (passa a Globali per modificarle).</span>
      </div>
      `
      : `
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

    fieldsHtml = `
      <div class="adv-field ${ovCls("outputMode", "customOutputDir")}">
        <div class="adv-field-head">
          <span class="adv-label" data-tip="Salva il file convertito nella stessa cartella dell'originale oppure in una cartella scelta da te.">Destinazione</span>
          ${ovResetBtn(["outputMode", "customOutputDir"], "Destinazione")}
        </div>
        <div class="segmented">
          <button type="button" class="seg-btn ${o.outputMode === "same" ? "active" : ""}" data-action="set-opt" data-key="outputMode" data-value="same">Stessa</button>
          <button type="button" class="seg-btn ${o.outputMode === "custom" ? "active" : ""}" data-action="set-opt" data-key="outputMode" data-value="custom">Scelta</button>
        </div>
        ${
          o.outputMode === "custom"
            ? `<button type="button" class="adv-folder-btn" data-action="pick-output-dir" data-scope="${itemScope ? "item" : "global"}" title="${escapeHtml(o.customOutputDir || "Scegli cartella")}">${ICONS.folder} <span>${escapeHtml(folderDisplay)}</span></button>`
            : ""
        }
      </div>
      <div class="adv-field ${ovCls("overwritePolicy")}">
        <div class="adv-field-head">
          <span class="adv-label" data-tip="Sceglie cosa fare se esiste già un file con lo stesso nome: aggiungi suffisso, sovrascrivi o salta.">Se esiste già</span>
          ${ovResetBtn(["overwritePolicy"], "Se esiste già")}
        </div>
        <div class="segmented">
          <button type="button" class="seg-btn ${o.overwritePolicy === "suffix" ? "active" : ""}" data-action="set-opt" data-key="overwritePolicy" data-value="suffix">Suffisso</button>
          <button type="button" class="seg-btn ${o.overwritePolicy === "overwrite" ? "active" : ""}" data-action="set-opt" data-key="overwritePolicy" data-value="overwrite">Sovrascr.</button>
          <button type="button" class="seg-btn ${o.overwritePolicy === "skip" ? "active" : ""}" data-action="set-opt" data-key="overwritePolicy" data-value="skip">Salta</button>
        </div>
      </div>
      <div class="adv-field ${o.overwritePolicy !== "suffix" ? "is-dimmed" : ""} ${ovCls("filenameSuffix")}">
        <div class="adv-field-head">
          <label class="adv-label" for="opt-suffix" data-tip="Testo aggiunto alla fine del nome file per non sovrascrivere l'originale (es. foto_converted.jpg).">Suffisso nome</label>
          ${ovResetBtn(["filenameSuffix"], "Suffisso nome")}
        </div>
        <input id="opt-suffix" class="input-box" type="text" value="${escapeHtml(o.filenameSuffix)}" data-live-opt="filenameSuffix" placeholder="_converted" ${o.overwritePolicy !== "suffix" ? "disabled" : ""} />
      </div>
      ${globalOnlyFields}
    `;
  } else if (state.advancedTab === "image") {
    if (focusCat === "image" && targetFmt === "pdf") {
      fieldsHtml = `
        <div class="adv-field ${ovCls("pdfCompression")}">
          <div class="adv-field-head">
            <span class="adv-label" data-tip="No = qualità massima; Media = buon equilibrio; Forte = riduce molto il peso comprimendo l'immagine.">Compressione PDF</span>
            ${ovResetBtn(["pdfCompression"], "Compressione PDF")}
          </div>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.pdfCompression === "none" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="none">No</button>
            <button type="button" class="seg-btn ${o.pdfCompression === "balanced" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="balanced">Media</button>
            <button type="button" class="seg-btn ${o.pdfCompression === "strong" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="strong">Forte</button>
          </div>
        </div>
        <div class="adv-field ${ovCls("jpgBackground")}">
          <div class="adv-field-head">
            <span class="adv-label" data-tip="Colore usato per riempire le aree trasparenti (es. PNG) quando esporti in PDF.">Sfondo trasparenze</span>
            ${ovResetBtn(["jpgBackground"], "Sfondo trasparenze")}
          </div>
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
          <div class="adv-field ${ovCls("imageQuality")}">
            <div class="adv-field-head">
              <label class="adv-label" for="opt-img-quality" data-tip="Più è alta, più l'immagine è nitida ma pesa di più. 80–85% è il miglior compromesso.">Qualità</label>
              <div class="adv-field-head-right">
                <span class="adv-val tabular" id="val-imageQuality">${o.imageQuality}%</span>
                ${ovResetBtn(["imageQuality"], "Qualità")}
              </div>
            </div>
            <input id="opt-img-quality" class="range-input" type="range" min="10" max="100" step="1" value="${o.imageQuality}" data-live-range="imageQuality" />
          </div>
        `;

      const resizeValueField =
        o.imageResizeMode === "maxWidth"
          ? `
            <div class="adv-field ${ovCls("imageMaxWidth")}">
              <div class="adv-field-head">
                <label class="adv-label" for="opt-img-maxw" data-tip="Ridimensiona l'immagine solo se supera questa larghezza, mantenendo le proporzioni.">Larghezza max (px)</label>
                ${ovResetBtn(["imageMaxWidth"], "Larghezza max")}
              </div>
              <input id="opt-img-maxw" class="input-box" type="number" min="32" max="16000" step="10" value="${o.imageMaxWidth}" data-live-number="imageMaxWidth" />
            </div>
          `
          : o.imageResizeMode === "scale"
          ? `
            <div class="adv-field ${ovCls("imageScalePercent")}">
              <div class="adv-field-head">
                <label class="adv-label" for="opt-img-scale" data-tip="Riduce o ingrandisce l'immagine in percentuale rispetto alle dimensioni originali.">Scala</label>
                <div class="adv-field-head-right">
                  <span class="adv-val tabular" id="val-imageScalePercent">${o.imageScalePercent}%</span>
                  ${ovResetBtn(["imageScalePercent"], "Scala")}
                </div>
              </div>
              <input id="opt-img-scale" class="range-input" type="range" min="10" max="200" step="5" value="${o.imageScalePercent}" data-live-range="imageScalePercent" />
            </div>
          `
          : "";

      const jpgBgField =
        targetFmt === "jpg"
          ? `
            <div class="adv-field ${ovCls("jpgBackground")}">
              <div class="adv-field-head">
                <span class="adv-label" data-tip="Colore usato per riempire le aree trasparenti (es. PNG o WebP) salvando in JPG.">Sfondo trasparenze</span>
                ${ovResetBtn(["jpgBackground"], "Sfondo trasparenze")}
              </div>
              <div class="color-pick-row">
                <input type="color" class="color-swatch" value="${escapeHtml(o.jpgBackground)}" data-live-opt="jpgBackground" />
                <span class="adv-val tabular">${escapeHtml(o.jpgBackground.toUpperCase())}</span>
              </div>
            </div>
          `
          : "";

      fieldsHtml = `
        ${qualityField}
        <div class="adv-field ${ovCls("imageResizeMode")}">
          <div class="adv-field-head">
            <span class="adv-label" data-tip="Orig. non modifica la misura; Max px limita la larghezza; Scala % ridimensiona in percentuale.">Ridimensiona</span>
            ${ovResetBtn(["imageResizeMode", "imageMaxWidth", "imageScalePercent"], "Ridimensiona")}
          </div>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.imageResizeMode === "original" ? "active" : ""}" data-action="set-opt" data-key="imageResizeMode" data-value="original">Orig.</button>
            <button type="button" class="seg-btn ${o.imageResizeMode === "maxWidth" ? "active" : ""}" data-action="set-opt" data-key="imageResizeMode" data-value="maxWidth">Max px</button>
            <button type="button" class="seg-btn ${o.imageResizeMode === "scale" ? "active" : ""}" data-action="set-opt" data-key="imageResizeMode" data-value="scale">Scala %</button>
          </div>
        </div>
        ${resizeValueField}
        <div class="adv-field ${ovCls("stripMetadata")}" style="justify-content: center;">
          <div class="adv-switch-row">
            <button type="button" class="switch-inline" data-action="toggle-opt" data-key="stripMetadata">
              <span class="adv-label" style="color: var(--text-primary);" data-tip="Elimina dati nascosti come posizione GPS, modello fotocamera e data di scatto.">Rimuovi EXIF (Privacy)</span>
              <span class="switch-track ${o.stripMetadata ? "on" : ""}"></span>
            </button>
            ${ovResetBtn(["stripMetadata"], "Rimuovi EXIF")}
          </div>
        </div>
        ${jpgBgField}
      `;
    }
  } else if (state.advancedTab === "media") {
    const trimField = renderMediaTrimField(o, focusItem, itemScope, ovCls, ovResetBtn);
    if (isAudioLossy) {
      fieldsHtml = `
        <div class="adv-field ${ovCls("audioBitrate")}">
          <div class="adv-field-head">
            <span class="adv-label" data-tip="Definisce la qualità audio: 128k leggero, 192k bilanciato, 256k alto, 320k qualità massima.">Qualità Audio (Bitrate)</span>
            <div class="adv-field-head-right">
              <span class="adv-val tabular">${o.audioBitrate}</span>
              ${ovResetBtn(["audioBitrate"], "Bitrate Audio")}
            </div>
          </div>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.audioBitrate === "128k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="128k">128k</button>
            <button type="button" class="seg-btn ${o.audioBitrate === "192k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="192k">192k</button>
            <button type="button" class="seg-btn ${o.audioBitrate === "256k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="256k">256k</button>
            <button type="button" class="seg-btn ${o.audioBitrate === "320k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="320k">320k</button>
          </div>
        </div>
        <div class="adv-field ${ovCls("stripMetadata")}" style="justify-content: center;">
          <div class="adv-switch-row">
            <button type="button" class="switch-inline" data-action="toggle-opt" data-key="stripMetadata">
              <span class="adv-label" style="color: var(--text-primary);" data-tip="Rimuove tag interni come autore, titolo, commenti e info del dispositivo.">Rimuovi metadati / Tag</span>
              <span class="switch-track ${o.stripMetadata ? "on" : ""}"></span>
            </button>
            ${ovResetBtn(["stripMetadata"], "Rimuovi metadati")}
          </div>
        </div>
        ${trimField}
      `;
    } else if (isAudioLossless) {
      fieldsHtml = `
        <div class="adv-field adv-field-hint">
          <span class="adv-label">Audio Lossless (${targetFmt.toUpperCase()})</span>
          <span class="adv-hint">Qualità originale senza perdita: nessun bitrate da comprimere.</span>
        </div>
        <div class="adv-field ${ovCls("stripMetadata")}" style="justify-content: center;">
          <div class="adv-switch-row">
            <button type="button" class="switch-inline" data-action="toggle-opt" data-key="stripMetadata">
              <span class="adv-label" style="color: var(--text-primary);" data-tip="Rimuove tag interni come autore, titolo, commenti e info del dispositivo.">Rimuovi metadati / Tag</span>
              <span class="switch-track ${o.stripMetadata ? "on" : ""}"></span>
            </button>
            ${ovResetBtn(["stripMetadata"], "Rimuovi metadati")}
          </div>
        </div>
        ${trimField}
      `;
    } else if (isGifTarget) {
      fieldsHtml = `
        <div class="adv-field ${ovCls("videoResolution")}">
          <div class="adv-field-head">
            <label class="adv-label" for="opt-video-res" data-tip="Riduce le dimensioni della GIF per ottenere un file molto più leggero.">Risoluzione GIF</label>
            ${ovResetBtn(["videoResolution"], "Risoluzione GIF")}
          </div>
          <select id="opt-video-res" class="select-box" data-select-opt="videoResolution">
            <option value="original" ${o.videoResolution === "original" ? "selected" : ""}>Originale (max 720px)</option>
            <option value="1080p" ${o.videoResolution === "1080p" ? "selected" : ""}>1080p</option>
            <option value="720p" ${o.videoResolution === "720p" ? "selected" : ""}>720p</option>
            <option value="480p" ${o.videoResolution === "480p" ? "selected" : ""}>480p (consigliata)</option>
          </select>
        </div>
        ${trimField}
      `;
    } else {
      const dim = o.streamCopy ? "is-dimmed" : "";
      const dis = o.streamCopy ? "disabled" : "";
      fieldsHtml = `
        <div class="adv-field ${dim} ${ovCls("videoPreset")}">
          <div class="adv-field-head">
            <span class="adv-label" data-tip="Veloce = conversione rapida; Bilanc. = compromesso ideale; Qualità = compressione più precisa.">Profilo FFmpeg</span>
            ${ovResetBtn(["videoPreset"], "Profilo FFmpeg")}
          </div>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.videoPreset === "fast" ? "active" : ""}" data-action="set-opt" data-key="videoPreset" data-value="fast" ${dis}>Veloce</button>
            <button type="button" class="seg-btn ${o.videoPreset === "balanced" ? "active" : ""}" data-action="set-opt" data-key="videoPreset" data-value="balanced" ${dis}>Bilanc.</button>
            <button type="button" class="seg-btn ${o.videoPreset === "quality" ? "active" : ""}" data-action="set-opt" data-key="videoPreset" data-value="quality" ${dis}>Qualità</button>
          </div>
        </div>
        <div class="adv-field ${dim} ${ovCls("videoResolution")}">
          <div class="adv-field-head">
            <label class="adv-label" for="opt-video-res" data-tip="Scala il video alla risoluzione scelta mantenendo le proporzioni. Originale non ridimensiona.">Risoluzione</label>
            ${ovResetBtn(["videoResolution"], "Risoluzione")}
          </div>
          <select id="opt-video-res" class="select-box" data-select-opt="videoResolution" ${dis}>
            <option value="original" ${o.videoResolution === "original" ? "selected" : ""}>Originale</option>
            <option value="2160p" ${o.videoResolution === "2160p" ? "selected" : ""}>4K (2160p)</option>
            <option value="1080p" ${o.videoResolution === "1080p" ? "selected" : ""}>1080p</option>
            <option value="720p" ${o.videoResolution === "720p" ? "selected" : ""}>720p</option>
            <option value="480p" ${o.videoResolution === "480p" ? "selected" : ""}>480p</option>
          </select>
        </div>
        <div class="adv-field ${dim} ${ovCls("audioBitrate")}">
          <div class="adv-field-head">
            <span class="adv-label" data-tip="Qualità della traccia audio del video: 128k leggero, 192k bilanciato, 320k massimo.">Bitrate Audio</span>
            <div class="adv-field-head-right">
              <span class="adv-val tabular">${o.audioBitrate}</span>
              ${ovResetBtn(["audioBitrate"], "Bitrate Audio")}
            </div>
          </div>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.audioBitrate === "128k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="128k" ${dis}>128k</button>
            <button type="button" class="seg-btn ${o.audioBitrate === "192k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="192k" ${dis}>192k</button>
            <button type="button" class="seg-btn ${o.audioBitrate === "256k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="256k" ${dis}>256k</button>
            <button type="button" class="seg-btn ${o.audioBitrate === "320k" ? "active" : ""}" data-action="set-opt" data-key="audioBitrate" data-value="320k" ${dis}>320k</button>
          </div>
        </div>
        <div class="adv-field ${dim} ${ovCls("videoTargetMb")}">
          <div class="adv-field-head">
            <label class="adv-label" for="opt-target-mb" data-tip="Calcola automaticamente il bitrate per restare sotto questo peso (es. 9.5 MB per Discord).">Limite dimensione (MB)</label>
            ${ovResetBtn(["videoTargetMb"], "Limite dimensione")}
          </div>
          <input id="opt-target-mb" class="input-box" type="number" min="1" max="4096" step="0.5" placeholder="Max MB (es. 9.5)" value="${o.videoTargetMb ?? ""}" data-live-nullable-number="videoTargetMb" ${dis} />
        </div>
        <div class="adv-field ${ovCls("streamCopy")}" style="justify-content: center;">
          <div class="adv-switch-row">
            <button type="button" class="switch-inline" data-action="toggle-opt" data-key="streamCopy">
              <span class="adv-label" style="color: var(--text-primary);" data-tip="Cambia solo il contenitore (es. MKV → MP4) senza ricodificare: istantaneo e senza perdita di qualità.">Copia diretta (Remux)</span>
              <span class="switch-track ${o.streamCopy ? "on" : ""}"></span>
            </button>
            ${ovResetBtn(["streamCopy"], "Copia diretta")}
          </div>
        </div>
        <div class="adv-field ${ovCls("stripMetadata")}" style="justify-content: center;">
          <div class="adv-switch-row">
            <button type="button" class="switch-inline" data-action="toggle-opt" data-key="stripMetadata">
              <span class="adv-label" style="color: var(--text-primary);" data-tip="Rimuove tag interni, commenti e dati del dispositivo dal file video.">Rimuovi metadati</span>
              <span class="switch-track ${o.stripMetadata ? "on" : ""}"></span>
            </button>
            ${ovResetBtn(["stripMetadata"], "Rimuovi metadati")}
          </div>
        </div>
        ${trimField}
      `;
    }
  } else {
    if (focusCat === "data") {
      fieldsHtml = `
        <div class="adv-field ${ovCls("dataPrettyPrint")}" style="justify-content: center;">
          <div class="adv-switch-row">
            <button type="button" class="switch-inline" data-action="toggle-opt" data-key="dataPrettyPrint">
              <span class="adv-label" style="color: var(--text-primary);" data-tip="Formatta il file con rientri leggibili. Disattivalo per un output compatto.">Pretty-Print JSON/YAML</span>
              <span class="switch-track ${o.dataPrettyPrint ? "on" : ""}"></span>
            </button>
            ${ovResetBtn(["dataPrettyPrint"], "Pretty-Print")}
          </div>
        </div>
        <div class="adv-field ${ovCls("csvDelimiter")}">
          <div class="adv-field-head">
            <span class="adv-label" data-tip="Carattere che separa le colonne: virgola (standard), punto e virgola (Excel italiano) o Tab.">Separatore CSV</span>
            ${ovResetBtn(["csvDelimiter"], "Separatore CSV")}
          </div>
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
        <div class="adv-field ${ovCls("dataPrettyPrint")}" style="justify-content: center;">
          <div class="adv-switch-row">
            <button type="button" class="switch-inline" data-action="toggle-opt" data-key="dataPrettyPrint">
              <span class="adv-label" style="color: var(--text-primary);" data-tip="Formatta il file con rientri leggibili. Disattivalo per un output compatto.">Pretty-Print JSON/YAML</span>
              <span class="switch-track ${o.dataPrettyPrint ? "on" : ""}"></span>
            </button>
            ${ovResetBtn(["dataPrettyPrint"], "Pretty-Print")}
          </div>
        </div>
        <div class="adv-field ${ovCls("csvDelimiter")}">
          <div class="adv-field-head">
            <span class="adv-label" data-tip="Carattere che separa le colonne: virgola (standard), punto e virgola (Excel italiano) o Tab.">Separatore CSV</span>
            ${ovResetBtn(["csvDelimiter"], "Separatore CSV")}
          </div>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.csvDelimiter === "," ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value=",">,</button>
            <button type="button" class="seg-btn ${o.csvDelimiter === ";" ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value=";">;</button>
            <button type="button" class="seg-btn ${o.csvDelimiter === "\t" ? "active" : ""}" data-action="set-opt" data-key="csvDelimiter" data-value="\t">Tab</button>
          </div>
        </div>
        <div class="adv-field ${ovCls("pdfCompression")}">
          <div class="adv-field-head">
            <span class="adv-label" data-tip="No = qualità massima; Media = buon equilibrio; Forte = riduce molto il peso del PDF.">Compressione PDF</span>
            ${ovResetBtn(["pdfCompression"], "Compressione PDF")}
          </div>
          <div class="segmented">
            <button type="button" class="seg-btn ${o.pdfCompression === "none" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="none">No</button>
            <button type="button" class="seg-btn ${o.pdfCompression === "balanced" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="balanced">Media</button>
            <button type="button" class="seg-btn ${o.pdfCompression === "strong" ? "active" : ""}" data-action="set-opt" data-key="pdfCompression" data-value="strong">Forte</button>
          </div>
        </div>
      `;
    }
  }

  const scopeBarHtml = focusItem
    ? `
      <div class="adv-scope-bar">
        <div class="adv-scope-switch" role="group" aria-label="Ambito opzioni avanzate">
          <button type="button" class="adv-scope-btn ${!itemScope ? "active" : ""}" data-action="set-adv-scope" data-scope="global">
            Globali
          </button>
          <button type="button" class="adv-scope-btn ${itemScope ? "active" : ""}" data-action="set-adv-scope" data-scope="item" title="${escapeHtml(focusItem.file.name)}">
            <span>Solo:</span>
            <span class="adv-scope-name">${escapeHtml(focusItem.file.name)}</span>
            ${itemOverrideCount > 0 ? `<span class="adv-scope-badge tabular">${itemOverrideCount}</span>` : ""}
          </button>
        </div>
        <span class="adv-scope-hint">
          ${
            itemScope
              ? itemOverrideCount > 0
                ? `${itemOverrideCount} ${itemOverrideCount === 1 ? "opzione personalizzata" : "opzioni personalizzate"} per questo file`
                : "Eredita le opzioni globali · modifica per personalizzare"
              : "Applica a tutti i file senza override"
          }
        </span>
      </div>
    `
    : "";

  return `
    <div class="adv-panel-wrap">
      <section class="adv-panel ${itemScope ? "is-item-scope" : ""}" aria-label="Opzioni avanzate">
        ${scopeBarHtml}

        <div class="adv-top-bar">
          <div class="adv-tabs">
            <button type="button" class="adv-tab ${state.advancedTab === "image" ? "active" : ""}" data-action="set-adv-tab" data-tab="image">Immagini</button>
            <button type="button" class="adv-tab ${state.advancedTab === "media" ? "active" : ""}" data-action="set-adv-tab" data-tab="media">Video / Audio</button>
            <button type="button" class="adv-tab ${state.advancedTab === "data" ? "active" : ""}" data-action="set-adv-tab" data-tab="data">Dati / PDF</button>
            <button type="button" class="adv-tab ${state.advancedTab === "general" ? "active" : ""}" data-action="set-adv-tab" data-tab="general">Output</button>
          </div>
          <div class="adv-top-actions">
            <button type="button" class="link-btn accent" data-action="save-current-as-preset" title="${itemScope ? "Salva le opzioni effettive di questo file come preset" : "Salva le opzioni correnti come preset personalizzato"}">
              ${ICONS.bookmark}
              <span>Salva preset</span>
            </button>
            <button type="button" class="link-btn" data-action="reset-options" ${itemScope && itemOverrideCount === 0 ? "disabled" : ""}>
              ${itemScope ? "Usa globali" : "Ripristina"}
            </button>
          </div>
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
  const previewable = canPreviewImage(item);
  const durTag =
    (cat === "video" || cat === "audio") &&
    item.file.durationSecs != null &&
    item.file.durationSecs > 0
      ? `<span class="thumb-duration-tag tabular">${formatTimecode(item.file.durationSecs)}</span>`
      : "";

  return `
    <div
      class="${cls} cat-${cat} ${previewable ? "is-previewable" : ""}"
      ${
        previewable
          ? `data-action="open-image-preview" data-item-id="${item.id}" data-stop-prop="true" title="Confronta Prima / Dopo"`
          : ""
      }
    >
      ${
        item.file.previewDataUrl
          ? `<img src="${item.file.previewDataUrl}" alt="" loading="lazy" />`
          : getCategoryIcon(cat)
      }
      ${previewable ? `<span class="thumb-compare-hint" aria-hidden="true">${ICONS.compare}</span>` : ""}
      ${durTag}
      <span class="thumb-ext-tag">${escapeHtml(srcLabel)}</span>
    </div>
  `;
}

function renderListItem(item: QueueItem): string {
  const isSelected = state.selectedItemId === item.id;
  const srcLabel = (item.file.detectedFormat || item.file.extension || "?").toUpperCase();
  const effOptions = getEffectiveOptions(item);
  const ovCount = countItemOverrides(item);
  const pipelineSummary = describePipeline(
    item.file.detectedFormat,
    item.targetFormat,
    item.file.category,
    effOptions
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
            item.source === "clipboard"
              ? `<span class="item-source-pill clipboard" title="Incollato dagli appunti">${ICONS.clipboard}<span>Appunti</span></span>`
              : item.source === "watch"
                ? `<span class="item-source-pill watch" title="Aggiunto da Watch Folder">${ICONS.watch}<span>Watch</span></span>`
                : ""
          }
          ${
            ovCount > 0
              ? `<button type="button" class="item-override-pill tabular" data-action="focus-item-options" data-item-id="${item.id}" data-stop-prop="true" title="Questo file ha ${ovCount} ${ovCount === 1 ? "opzione personalizzata" : "opzioni personalizzate"} — clicca per modificare">${ICONS.sliders}<span>${ovCount} pers.</span></button>`
              : ""
          }
          ${
            missingEng
              ? `<button type="button" class="engine-warn-pill" data-action="toggle-engines" data-engine-id="${missingEng.id}" data-stop-prop="true" title="Motore ${escapeHtml(missingEng.name)} non rilevato — clicca per installarlo">${ICONS.alert}<span>Richiede ${escapeHtml(missingEng.name)}</span></button>`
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
                    : item.file.durationSecs != null && item.file.durationSecs > 0
                    ? `${formatBytes(item.file.sizeBytes)} · ${formatTimecode(item.file.durationSecs)}`
                    : formatBytes(item.file.sizeBytes)
                }</span>
                <span class="file-row-pipeline" data-item-pipeline="${item.id}" title="${escapeHtml(item.outputPath ?? pipelineSummary)}">${escapeHtml(pipelineSummary)}</span>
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
          ${
            canPreviewImage(item)
              ? `<button type="button" class="mini-icon-btn" data-action="open-image-preview" data-item-id="${item.id}" title="Anteprima Prima / Dopo">${ICONS.compare}</button>`
              : ""
          }
          <button type="button" class="mini-icon-btn" data-action="duplicate-item" data-item-id="${item.id}" title="Duplica per convertire in un altro formato" ${state.isConverting ? "disabled" : ""}>
            ${ICONS.copy}
          </button>
          <button type="button" class="mini-icon-btn ${ovCount > 0 ? "accent has-override" : ""}" data-action="focus-item-options" data-item-id="${item.id}" title="${ovCount > 0 ? `Opzioni personalizzate (${ovCount})` : "Personalizza opzioni per questo file"}">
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
  const effOptions = getEffectiveOptions(item);
  const ovCount = countItemOverrides(item);
  const pipelineSummary = describePipeline(
    item.file.detectedFormat,
    item.targetFormat,
    item.file.category,
    effOptions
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
            ${
              item.source === "clipboard"
                ? `<span class="item-source-pill clipboard" title="Incollato dagli appunti">Appunti</span>`
                : item.source === "watch"
                  ? `<span class="item-source-pill watch" title="Aggiunto da Watch Folder">Watch</span>`
                  : ""
            }
            <div class="row-mini-actions" data-stop-prop="true">
              ${
                canPreviewImage(item)
                  ? `<button type="button" class="mini-icon-btn" data-action="open-image-preview" data-item-id="${item.id}" title="Anteprima Prima / Dopo">${ICONS.compare}</button>`
                  : ""
              }
              <button type="button" class="mini-icon-btn ${ovCount > 0 ? "accent has-override" : ""}" data-action="focus-item-options" data-item-id="${item.id}" title="${ovCount > 0 ? `Opzioni personalizzate (${ovCount})` : "Personalizza opzioni per questo file"}">
                ${ICONS.sliders}
              </button>
              <button type="button" class="mini-icon-btn" data-action="duplicate-item" data-item-id="${item.id}" title="Duplica per un altro formato" ${state.isConverting ? "disabled" : ""}>
                ${ICONS.copy}
              </button>
              <button type="button" class="mini-icon-btn danger" data-action="remove-item" data-item-id="${item.id}" title="Rimuovi (Canc)" ${state.isConverting ? "disabled" : ""}>
                ${ICONS.x}
              </button>
            </div>
          </div>
          <div class="file-row-bottom tabular" style="margin-top: 3px;">
            <span>${formatBytes(item.file.sizeBytes)}${
              item.file.durationSecs != null && item.file.durationSecs > 0
                ? ` · ${formatTimecode(item.file.durationSecs)}`
                : ` · ${escapeHtml(CATEGORY_META[item.file.category].shortLabel)}`
            }</span>
            ${
              ovCount > 0
                ? `<button type="button" class="item-override-pill tabular" data-action="focus-item-options" data-item-id="${item.id}" data-stop-prop="true" title="Questo file ha ${ovCount} ${ovCount === 1 ? "opzione personalizzata" : "opzioni personalizzate"}">${ovCount} pers.</button>`
                : ""
            }
            ${
              missingEng
                ? `<button type="button" class="engine-warn-pill" data-action="toggle-engines" data-engine-id="${missingEng.id}" data-stop-prop="true" title="Motore ${escapeHtml(missingEng.name)} non rilevato — clicca per installarlo">${ICONS.alert}<span>${escapeHtml(missingEng.name)}</span></button>`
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
            : `<div class="file-row-pipeline" data-item-pipeline="${item.id}" style="font-size: 11px; color: var(--text-secondary);" title="${escapeHtml(pipelineSummary)}">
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

function renderHistoryRow(
  entry: HistoryEntry,
  group: "Oggi" | "Ieri" | "Ultimi 7 giorni" | "Più vecchi"
): string {
  const isError = entry.status === "error";
  const isSkipped = entry.status === "skipped";
  const outputMissing = !isError && entry.outputExists === false;
  const inputMissing = entry.inputExists === false;
  const ts = formatHistoryTimestamp(entry.timestampMs, group);
  const srcFmt = (entry.sourceFormat || "?").toUpperCase();
  const dstFmt = (entry.targetFormat || "?").toUpperCase();
  const elapsed = formatElapsedMs(entry.elapsedMs);

  const sourcePill =
    entry.source === "clipboard"
      ? `<span class="item-source-pill clipboard" title="Incollato dagli appunti">Appunti</span>`
      : entry.source === "watch"
        ? `<span class="item-source-pill watch" title="Convertito da Watch Folder">Watch</span>`
        : "";

  const presetPill = entry.presetTitle
    ? `<span class="history-preset-pill" title="Preset usato">${escapeHtml(entry.presetTitle)}</span>`
    : "";

  let statusMeta = "";
  if (isError) {
    const errText = entry.errorMessage || "Errore durante la conversione";
    statusMeta = `<span class="history-err-text" title="${escapeHtml(errText)}">${escapeHtml(errText)}</span>`;
  } else if (isSkipped) {
    statusMeta = `<span class="history-badge-muted">Saltato (già esistente)</span>`;
  } else if (
    entry.outputBytes !== null &&
    entry.outputBytes !== undefined &&
    entry.inputBytes > 0
  ) {
    statusMeta = `<span class="history-size-delta tabular">${formatBytes(entry.inputBytes)} → ${formatSizeDelta(entry.inputBytes, entry.outputBytes)}</span>`;
  } else if (entry.outputBytes !== null && entry.outputBytes !== undefined) {
    statusMeta = `<span class="history-size-delta tabular">${formatBytes(entry.outputBytes)}</span>`;
  }

  return `
    <article class="history-row ${isError ? "is-error" : ""} ${outputMissing ? "is-missing" : ""}">
      <div class="history-cat-icon cat-${entry.category}" aria-hidden="true">
        ${getCategoryIcon(entry.category)}
      </div>

      <div class="history-main">
        <div class="history-title-line">
          <span class="history-filename" title="${escapeHtml(entry.outputPath || entry.inputPath)}">${escapeHtml(entry.fileName)}</span>
          ${sourcePill}
          ${presetPill}
          ${outputMissing ? `<span class="history-missing-pill" title="Il file di output non è più nel percorso originale">File spostato</span>` : ""}
          <span class="history-time tabular" title="${escapeHtml(ts.full)}">${escapeHtml(ts.short)}</span>
        </div>

        <div class="history-meta-line">
          <span class="history-flow-pill">
            <span>${escapeHtml(srcFmt)}</span>
            ${ICONS.arrowRight}
            <strong>${escapeHtml(dstFmt)}</strong>
          </span>
          ${entry.engineUsed ? `<span class="history-engine-pill">${escapeHtml(entry.engineUsed)}</span>` : ""}
          ${elapsed ? `<span class="history-elapsed tabular">${escapeHtml(elapsed)}</span>` : ""}
          ${statusMeta}
        </div>
      </div>

      <div class="history-actions">
        ${
          !isError && entry.outputPath
            ? `
          <button
            type="button"
            class="mini-icon-btn"
            data-action="open-history-output"
            data-history-id="${entry.id}"
            title="${outputMissing ? "File di output non più disponibile" : "Apri file convertito"}"
            ${outputMissing ? "disabled" : ""}
          >${ICONS.openFile}</button>
          <button
            type="button"
            class="mini-icon-btn"
            data-action="reveal-history-output"
            data-history-id="${entry.id}"
            title="${outputMissing ? "File di output non più disponibile" : "Mostra nella cartella"}"
            ${outputMissing ? "disabled" : ""}
          >${ICONS.external}</button>
        `
            : ""
        }
        <button
          type="button"
          class="mini-icon-btn"
          data-action="requeue-history"
          data-history-id="${entry.id}"
          title="${inputMissing ? "File originale non trovato su disco" : "Rimetti in coda con le stesse impostazioni"}"
          ${inputMissing ? "disabled" : ""}
        >${ICONS.requeue}</button>
        <button
          type="button"
          class="mini-icon-btn danger"
          data-action="delete-history-entry"
          data-history-id="${entry.id}"
          title="Rimuovi dalla cronologia"
        >${ICONS.x}</button>
      </div>
    </article>
  `;
}

function renderHistoryListContent(): string {
  const filtered = getFilteredHistoryEntries();
  if (filtered.length === 0) {
    return `
      <div class="queue-filter-empty">
        Nessuna voce corrisponde ai filtri attuali.
        <button type="button" class="link-btn" data-action="reset-history-filters">Ripristina filtri</button>
      </div>
    `;
  }

  const now = new Date();
  const groupOrder: Array<"Oggi" | "Ieri" | "Ultimi 7 giorni" | "Più vecchi"> = [
    "Oggi",
    "Ieri",
    "Ultimi 7 giorni",
    "Più vecchi",
  ];
  const buckets = new Map<
    "Oggi" | "Ieri" | "Ultimi 7 giorni" | "Più vecchi",
    HistoryEntry[]
  >();

  for (const entry of filtered) {
    const g = getHistoryDateGroup(entry.timestampMs, now);
    const list = buckets.get(g) ?? [];
    list.push(entry);
    buckets.set(g, list);
  }

  return groupOrder
    .map((group) => {
      const items = buckets.get(group);
      if (!items || items.length === 0) return "";
      return `
        <section class="history-group">
          <div class="history-group-head">
            <span class="history-group-title">${group}</span>
            <span class="history-group-count tabular">${items.length}</span>
          </div>
          <div class="history-list">
            ${items.map((entry) => renderHistoryRow(entry, group)).join("")}
          </div>
        </section>
      `;
    })
    .join("");
}

function renderHistoryPaneBody(): string {
  const all = state.history;
  if (all.length === 0) {
    return `
      <div class="history-empty-state">
        <div class="empty-icon-circle">${ICONS.history}</div>
        <h3 class="empty-title">Nessuna conversione in cronologia</h3>
        <p class="empty-desc">
          Ogni file convertito (manuale, da appunti o Watch Folder) viene salvato automaticamente qui tra una sessione e l'altra.
        </p>
        <div class="empty-actions">
          <button type="button" class="btn-fluent-primary" data-action="set-main-tab" data-tab="queue">
            <span>Vai alla coda</span>
          </button>
        </div>
      </div>
    `;
  }

  const doneEntries = all.filter((e) => e.status === "done");
  const errorEntries = all.filter((e) => e.status === "error");
  const sizedEntries = doneEntries.filter(
    (e) => e.inputBytes > 0 && e.outputBytes !== null && e.outputBytes !== undefined
  );
  const totalIn = sizedEntries.reduce((acc, e) => acc + e.inputBytes, 0);
  const totalOut = sizedEntries.reduce((acc, e) => acc + (e.outputBytes ?? 0), 0);
  const savedBytes = totalIn - totalOut;
  const savedPct = totalIn > 0 ? Math.round((savedBytes / totalIn) * 100) : 0;
  const savedDisplay =
    totalIn === 0
      ? "—"
      : savedBytes >= 0
        ? `${formatBytes(savedBytes)} (${savedPct >= 0 ? `-${savedPct}%` : `+${Math.abs(savedPct)}%`})`
        : `+${formatBytes(Math.abs(savedBytes))}`;

  return `
    <div class="history-stats-bar" aria-label="Riepilogo cronologia">
      <div class="history-stat-card">
        <span class="history-stat-label">Completate</span>
        <strong class="history-stat-value tabular">${doneEntries.length}</strong>
      </div>
      <div class="history-stat-card ${savedBytes > 0 ? "positive" : ""}">
        <span class="history-stat-label">Spazio risparmiato</span>
        <strong class="history-stat-value tabular">${savedDisplay}</strong>
      </div>
      <button
        type="button"
        class="history-stat-card clickable ${errorEntries.length > 0 ? "has-err" : ""}"
        data-action="set-history-status"
        data-status="${state.historyStatusFilter === "error" ? "all" : "error"}"
        title="${errorEntries.length > 0 ? "Filtra solo gli errori" : "Nessun errore registrato"}"
        ${errorEntries.length === 0 ? "disabled" : ""}
      >
        <span class="history-stat-label">Errori</span>
        <strong class="history-stat-value tabular">${errorEntries.length}</strong>
      </button>
    </div>

    <div class="history-toolbar">
      <div class="history-search-wrap">
        ${ICONS.search}
        <input
          type="text"
          id="history-search-input"
          class="history-search-input"
          placeholder="Cerca file, formato, motore o preset…"
          value="${escapeHtml(state.historyQuery)}"
          aria-label="Cerca nella cronologia"
        />
        ${
          state.historyQuery
            ? `<button type="button" class="history-search-clear" data-action="clear-history-query" title="Pulisci ricerca" aria-label="Pulisci ricerca">${ICONS.x}</button>`
            : ""
        }
      </div>

      <div class="history-toolbar-right">
        <div class="filter-pills" role="group" aria-label="Filtra per stato">
          <button type="button" class="filter-pill ${state.historyStatusFilter === "all" ? "active" : ""}" data-action="set-history-status" data-status="all">Tutti <span class="tabular">${all.length}</span></button>
          <button type="button" class="filter-pill ok ${state.historyStatusFilter === "done" ? "active" : ""}" data-action="set-history-status" data-status="done">Completati <span class="tabular">${all.length - errorEntries.length}</span></button>
          ${errorEntries.length > 0 ? `<button type="button" class="filter-pill err ${state.historyStatusFilter === "error" ? "active" : ""}" data-action="set-history-status" data-status="error">Errori <span class="tabular">${errorEntries.length}</span></button>` : ""}
        </div>

        <select class="history-cat-select" data-history-cat="true" aria-label="Filtra per categoria">
          <option value="all" ${state.historyCategoryFilter === "all" ? "selected" : ""}>Tutte le categorie</option>
          <option value="image" ${state.historyCategoryFilter === "image" ? "selected" : ""}>Immagini</option>
          <option value="video" ${state.historyCategoryFilter === "video" ? "selected" : ""}>Video</option>
          <option value="audio" ${state.historyCategoryFilter === "audio" ? "selected" : ""}>Audio</option>
          <option value="document" ${state.historyCategoryFilter === "document" ? "selected" : ""}>Documenti</option>
          <option value="data" ${state.historyCategoryFilter === "data" ? "selected" : ""}>Dati</option>
          <option value="archive" ${state.historyCategoryFilter === "archive" ? "selected" : ""}>Archivi</option>
        </select>
      </div>
    </div>

    <div id="history-list-container">
      ${renderHistoryListContent()}
    </div>
  `;
}

function renderMainPane(): string {
  const count = state.queue.length;
  const historyCount = state.history.length;
  const isHistoryTab = state.mainTab === "history";
  const missingHistoryCount = state.history.filter(
    (e) => e.status !== "error" && e.outputExists === false
  ).length;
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

  const subtitleText = isHistoryTab
    ? historyCount === 0
      ? "Storico locale delle conversioni recenti (max 500 voci)"
      : `${historyCount} ${historyCount === 1 ? "voce salvata" : "voci salvate"} · Persistenza locale`
    : count === 0
      ? "Trascina file o scegli un preset a sinistra per iniziare"
      : `${count} ${count === 1 ? "file attivo" : "file attivi"} · ${formatBytes(totalBytes)} · Elaborazione locale`;

  return `
    <main class="fluent-pane">
      <header class="pane-header">
        <div class="pane-title-group">
          <div class="pane-tab-switch" role="tablist" aria-label="Vista principale">
            <button
              type="button"
              role="tab"
              aria-selected="${!isHistoryTab}"
              class="pane-tab-btn ${!isHistoryTab ? "active" : ""}"
              data-action="set-main-tab"
              data-tab="queue"
            >
              <span>Coda</span>
              ${count > 0 ? `<span class="pane-tab-count tabular">${count}</span>` : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected="${isHistoryTab}"
              class="pane-tab-btn ${isHistoryTab ? "active" : ""}"
              data-action="set-main-tab"
              data-tab="history"
              title="Cronologia conversioni (Ctrl+H)"
            >
              ${ICONS.history}
              <span>Cronologia</span>
              ${historyCount > 0 ? `<span class="pane-tab-count tabular">${historyCount}</span>` : ""}
            </button>
          </div>
          <p class="pane-subtitle tabular">${subtitleText}</p>
        </div>

        <div class="pane-controls">
          ${
            isHistoryTab
              ? `
            <button type="button" class="subtle-pill-btn" data-action="refresh-history" title="Ricontrolla i file sul disco">
              ${ICONS.refresh}
              <span>Aggiorna</span>
            </button>
            ${
              missingHistoryCount > 0
                ? `<button type="button" class="subtle-pill-btn" data-action="clear-history-missing" title="Rimuove dalla cronologia le voci il cui file di output è stato spostato o eliminato">
                    <span>Pulisci mancanti (${missingHistoryCount})</span>
                  </button>`
                : ""
            }
            ${
              historyCount > 0
                ? state.historyConfirmClear
                  ? `<div class="history-clear-confirm" role="group" aria-label="Conferma svuotamento cronologia">
                      <span>Svuotare?</span>
                      <button type="button" class="preset-confirm-btn danger" data-action="confirm-clear-history">Sì</button>
                      <button type="button" class="preset-confirm-btn" data-action="cancel-clear-history">No</button>
                    </div>`
                  : `<button type="button" class="mini-icon-btn danger" data-action="ask-clear-history" title="Svuota tutta la cronologia">
                      ${ICONS.trash}
                    </button>`
                : ""
            }
          `
              : `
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
          `
          }
        </div>
      </header>

      ${!isHistoryTab ? renderAdvancedPanel() : ""}

      <div class="pane-scroll">
        ${
          isHistoryTab
            ? renderHistoryPaneBody()
            : count === 0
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
              <button type="button" class="btn-fluent-secondary" data-action="paste-clipboard" data-stop-prop="true" title="Incolla screenshot o immagini dagli appunti (Ctrl+V)">
                ${ICONS.clipboard}
                <span>Incolla (Ctrl+V)</span>
              </button>
            </div>
            <div class="empty-formats">PNG · JPG · WebP · HEIC · MP4 · MOV · MP3 · PDF · DOCX · JSON · CSV · ZIP</div>
          </div>
        `
              : `
          <div class="drop-cue-bar" data-action="browse-files" role="button" tabindex="0">
            ${ICONS.upload}
            <span>Trascina qui altri file, cartelle o incolla uno screenshot con Ctrl+V</span>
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

      ${
        !isHistoryTab
          ? `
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
      `
          : ""
      }
    </main>
  `;
}

function isEngineInstalling(engineId: string): boolean {
  const p = state.engineInstalls[engineId];
  if (!p) return false;
  return (
    p.stage === "preparing" ||
    p.stage === "downloading" ||
    p.stage === "extracting" ||
    p.stage === "verifying" ||
    p.stage === "installing"
  );
}

function isAnyEngineInstalling(): boolean {
  return Object.keys(state.engineInstalls).some((id) => isEngineInstalling(id));
}

function getEnginesModalElement(): HTMLDialogElement | null {
  return document.getElementById("engines-modal") as HTMLDialogElement | null;
}

function openEnginesModal(focusEngineId?: string | null): void {
  state.picker = null;
  state.pickerQuery = "";
  state.enginesOpen = true;
  state.enginesModalFocusId = focusEngineId ?? null;
  state.confirmUninstallEngineId = null;

  const dialog = getEnginesModalElement();
  if (!dialog) return;
  renderEnginesModalContent();
  if (!dialog.open) {
    dialog.showModal();
  }
  if (focusEngineId) {
    window.requestAnimationFrame(() => {
      const card = dialog.querySelector<HTMLElement>(
        `[data-engine-card="${focusEngineId}"]`
      );
      card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }
}

function closeEnginesModal(): void {
  const dialog = getEnginesModalElement();
  if (dialog && dialog.open) {
    dialog.close();
  }
  state.enginesOpen = false;
  state.enginesModalFocusId = null;
  state.confirmUninstallEngineId = null;
}

async function refreshSystemCapabilities(silent = false): Promise<void> {
  if (!isTauriRuntime()) return;
  state.enginesRefreshing = true;
  renderEnginesModalContent();
  try {
    state.capabilities = await invoke<SystemCapabilities>(
      "get_system_capabilities"
    );
    if (!silent) {
      const ready = state.capabilities.engines.filter((e) => e.available).length;
      showToast(
        `Motori aggiornati: ${ready}/${state.capabilities.engines.length} pronti`
      );
    }
  } catch (err) {
    if (!silent) {
      showToast(`Rilevamento motori fallito: ${String(err)}`);
    }
  } finally {
    state.enginesRefreshing = false;
    renderApp();
    renderEnginesModalContent();
  }
}

async function startEngineInstall(
  engineId: string,
  mode: "portable" | "package_manager"
): Promise<void> {
  if (!isTauriRuntime()) {
    await copyInstallCommand(engineId);
    return;
  }
  if (isEngineInstalling(engineId)) return;

  state.confirmUninstallEngineId = null;
  state.engineInstalls[engineId] = {
    engineId,
    stage: mode === "portable" ? "preparing" : "installing",
    percent: mode === "portable" ? 0 : null,
    message:
      mode === "portable"
        ? "Preparazione download portabile…"
        : `Avvio installazione con ${state.capabilities?.packageManager ?? "package manager"}…`,
  };
  renderApp();
  renderEnginesModalContent();

  try {
    const updated = await invoke<EngineStatus>("install_engine", {
      engineId,
      mode,
    });
    state.engineInstalls[engineId] = {
      engineId,
      stage: "done",
      percent: 100,
      message: `${updated.name} pronto${updated.version ? ` (${updated.version})` : ""}`,
    };
    await refreshSystemCapabilities(true);
    showToast(`${updated.name} installato e pronto all'uso`);
  } catch (err) {
    const raw = String(err);
    if (raw.includes("__CANCELLED__")) {
      state.engineInstalls[engineId] = {
        engineId,
        stage: "cancelled",
        percent: null,
        message: "Installazione annullata.",
      };
      showToast("Installazione annullata");
    } else {
      state.engineInstalls[engineId] = {
        engineId,
        stage: "error",
        percent: null,
        message: raw,
      };
      showToast(`Errore installazione: ${raw}`);
    }
    renderApp();
    renderEnginesModalContent();
  }
}

async function cancelEngineInstall(engineId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("cancel_engine_install", { engineId });
  } catch (err) {
    showToast(`Impossibile annullare: ${String(err)}`);
  }
}

async function pickCustomEnginePath(engineId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  const eng = state.capabilities?.engines.find((e) => e.id === engineId);
  try {
    const selected = await openDialog({
      multiple: false,
      directory: false,
      title: `Seleziona eseguibile ${eng?.name ?? engineId}`,
    });
    if (!selected || typeof selected !== "string") return;
    const updated = await invoke<EngineStatus>("set_custom_engine_path", {
      engineId,
      path: selected,
    });
    delete state.engineInstalls[engineId];
    await refreshSystemCapabilities(true);
    showToast(`${updated.name} collegato: ${updated.version ?? "Pronto"}`);
  } catch (err) {
    showToast(`Eseguibile non valido: ${String(err)}`);
  }
}

async function clearCustomEnginePath(engineId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke<EngineStatus>("set_custom_engine_path", {
      engineId,
      path: null,
    });
    await refreshSystemCapabilities(true);
    showToast("Ripristinato rilevamento automatico");
  } catch (err) {
    showToast(`Errore ripristino percorso: ${String(err)}`);
  }
}

async function uninstallManagedEngine(engineId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke<EngineStatus>("uninstall_managed_engine", { engineId });
    state.confirmUninstallEngineId = null;
    delete state.engineInstalls[engineId];
    await refreshSystemCapabilities(true);
    showToast("Motore portabile rimosso");
  } catch (err) {
    showToast(`Impossibile rimuovere motore: ${String(err)}`);
  }
}

async function openEngineOfficialUrl(url: string): Promise<void> {
  if (!url) return;
  if (isTauriRuntime()) {
    try {
      await invoke("open_external_url", { url });
      return;
    } catch {
      // Fallback below
    }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function handleEngineInstallProgress(payload: EngineInstallProgress): void {
  const prev = state.engineInstalls[payload.engineId];
  const wasInstalling = prev ? isEngineInstalling(payload.engineId) : false;
  state.engineInstalls[payload.engineId] = payload;
  const nowInstalling = isEngineInstalling(payload.engineId);

  const dialog = getEnginesModalElement();
  if (!dialog || !dialog.open) {
    if (wasInstalling !== nowInstalling) {
      renderApp();
    }
    return;
  }

  // Fast DOM update while staying in an active install stage
  if (wasInstalling && nowInstalling) {
    const bar = dialog.querySelector<HTMLElement>(
      `[data-engine-prog-bar="${payload.engineId}"]`
    );
    const msg = dialog.querySelector<HTMLElement>(
      `[data-engine-prog-msg="${payload.engineId}"]`
    );
    const pct = dialog.querySelector<HTMLElement>(
      `[data-engine-prog-pct="${payload.engineId}"]`
    );
    if (bar) {
      if (payload.percent != null) {
        bar.classList.remove("indeterminate");
        bar.style.width = `${Math.max(2, Math.min(100, payload.percent))}%`;
      } else {
        bar.classList.add("indeterminate");
        bar.style.width = "";
      }
    }
    if (msg) msg.textContent = payload.message;
    if (pct) {
      pct.textContent =
        payload.percent != null ? `${Math.round(payload.percent)}%` : "";
    }
    return;
  }

  renderEnginesModalContent();
  if (wasInstalling !== nowInstalling) {
    renderApp();
  }
}

function formatEngineSourceLabel(source?: string | null): string | null {
  switch (source) {
    case "native":
      return "Integrato";
    case "managed":
      return "Portabile";
    case "custom":
      return "Personalizzato";
    case "system":
      return "Sistema";
    default:
      return null;
  }
}

function renderEnginesModalContent(): void {
  const dialog = getEnginesModalElement();
  if (!dialog) return;
  const caps = state.capabilities;
  const engines = caps?.engines ?? [];
  const readyCount = engines.filter((e) => e.available).length;
  const pm = caps?.packageManager ?? null;
  const pmLabel = pm === "winget" ? "winget" : pm === "brew" ? "Homebrew" : null;

  dialog.innerHTML = `
    <div class="preset-modal-shell engines-modal-shell">
      <header class="preset-modal-head">
        <div>
          <h2 class="preset-modal-title" id="engines-modal-title">Motori di conversione</h2>
          <p class="preset-modal-sub tabular">
            ${
              caps
                ? `${readyCount}/${engines.length} pronti · ${escapeHtml(caps.os)}/${escapeHtml(caps.arch)}${pmLabel ? ` · ${pmLabel} rilevato` : ""}`
                : "Rilevamento motori locali…"
            }
          </p>
        </div>
        <div class="engines-head-actions">
          <button
            type="button"
            class="btn-ghost engines-refresh-btn ${state.enginesRefreshing ? "spinning" : ""}"
            data-eng-action="refresh"
            ${state.enginesRefreshing ? "disabled" : ""}
            title="Rileva nuovamente tutti i motori"
          >
            ${ICONS.refresh}
            <span>Rileva</span>
          </button>
          <button type="button" class="icon-btn" data-eng-action="close" aria-label="Chiudi">
            ${ICONS.x}
          </button>
        </div>
      </header>

      <div class="preset-modal-body engines-modal-body">
        ${
          engines.length === 0
            ? `<div class="engines-empty-note">Avvia l'app desktop per rilevare e installare i motori locali.</div>`
            : engines
                .map((eng) => {
                  const prog = state.engineInstalls[eng.id];
                  const installing = isEngineInstalling(eng.id);
                  const focused = state.enginesModalFocusId === eng.id;
                  const srcLabel = formatEngineSourceLabel(eng.source);
                  const installCmd = getEngineInstallCommand(eng.id);
                  const confirmingUninstall =
                    state.confirmUninstallEngineId === eng.id;

                  return `
                    <section
                      class="engine-card ${eng.available ? "is-ready" : "is-missing"} ${focused ? "is-focused" : ""} ${installing ? "is-installing" : ""}"
                      data-engine-card="${eng.id}"
                    >
                      <div class="engine-card-top">
                        <div class="engine-card-info">
                          <div class="engine-card-title-row">
                            <span class="engine-card-name">${escapeHtml(eng.name)}</span>
                            ${
                              srcLabel
                                ? `<span class="engine-source-pill source-${eng.source ?? "system"}">${escapeHtml(srcLabel)}</span>`
                                : ""
                            }
                            ${
                              focused && !eng.available
                                ? `<span class="engine-needed-pill">Richiesto dalla coda</span>`
                                : ""
                            }
                          </div>
                          <div class="engine-card-role">${escapeHtml(eng.role)}</div>
                          ${
                            eng.version
                              ? `<div class="engine-card-meta tabular" title="${escapeHtml(eng.resolvedPath ?? eng.version)}">
                                  <span>${escapeHtml(eng.version)}</span>
                                  ${
                                    eng.resolvedPath && eng.resolvedPath !== eng.id
                                      ? `<span class="engine-card-path">${escapeHtml(eng.resolvedPath)}</span>`
                                      : ""
                                  }
                                </div>`
                              : ""
                          }
                        </div>

                        <div class="engine-card-badge">
                          ${
                            installing
                              ? `<span class="engine-status busy">
                                  <span class="dot busy"></span>
                                  <span>In corso</span>
                                </span>`
                              : eng.available
                              ? `<span class="engine-status ok">
                                  <span class="dot"></span>
                                  <span>Pronto</span>
                                </span>`
                              : `<span class="engine-status missing">
                                  <span class="dot off"></span>
                                  <span>Mancante</span>
                                </span>`
                          }
                        </div>
                      </div>

                      ${
                        installing && prog
                          ? `
                            <div class="engine-progress-box">
                              <div class="engine-progress-track">
                                <div
                                  class="engine-progress-fill ${prog.percent == null ? "indeterminate" : ""}"
                                  data-engine-prog-bar="${eng.id}"
                                  style="${prog.percent != null ? `width: ${Math.max(2, Math.min(100, prog.percent))}%` : ""}"
                                ></div>
                              </div>
                              <div class="engine-progress-meta">
                                <span class="engine-progress-msg" data-engine-prog-msg="${eng.id}">${escapeHtml(prog.message)}</span>
                                <span class="engine-progress-pct tabular" data-engine-prog-pct="${eng.id}">${prog.percent != null ? `${Math.round(prog.percent)}%` : ""}</span>
                              </div>
                            </div>
                          `
                          : prog && prog.stage === "error"
                          ? `<div class="engine-feedback-err">${ICONS.alert}<span>${escapeHtml(prog.message)}</span></div>`
                          : ""
                      }

                      ${
                        eng.id !== "rust"
                          ? `
                            <div class="engine-card-actions">
                              ${
                                installing
                                  ? `
                                    <button
                                      type="button"
                                      class="btn-ghost engine-act-danger"
                                      data-eng-action="cancel-install"
                                      data-engine-id="${eng.id}"
                                    >
                                      ${ICONS.stop}
                                      <span>Annulla</span>
                                    </button>
                                  `
                                  : !eng.available
                                  ? `
                                    ${
                                      eng.supportsPortable
                                        ? `<button
                                            type="button"
                                            class="btn-primary engine-act-primary"
                                            data-eng-action="install-portable"
                                            data-engine-id="${eng.id}"
                                            title="Scarica i binari portabili nella cartella di OmniConverter senza privilegi admin"
                                          >
                                            ${ICONS.download}
                                            <span>Scarica (portabile)</span>
                                          </button>`
                                        : ""
                                    }
                                    ${
                                      pmLabel
                                        ? `<button
                                            type="button"
                                            class="${eng.supportsPortable ? "btn-ghost" : "btn-primary engine-act-primary"}"
                                            data-eng-action="install-pm"
                                            data-engine-id="${eng.id}"
                                            title="Installa sul sistema tramite ${pmLabel}"
                                          >
                                            ${ICONS.download}
                                            <span>Installa con ${pmLabel}</span>
                                          </button>`
                                        : ""
                                    }
                                    <button
                                      type="button"
                                      class="btn-ghost"
                                      data-eng-action="pick-path"
                                      data-engine-id="${eng.id}"
                                      title="Seleziona manualmente il file eseguibile già presente sul PC"
                                    >
                                      ${ICONS.folder}
                                      <span>Scegli eseguibile…</span>
                                    </button>
                                    ${
                                      installCmd
                                        ? `<button
                                            type="button"
                                            class="btn-ghost"
                                            data-eng-action="copy-cmd"
                                            data-engine-id="${eng.id}"
                                            title="Copia comando: ${escapeHtml(installCmd)}"
                                          >
                                            ${ICONS.copy}
                                            <span>Copia comando</span>
                                          </button>`
                                        : ""
                                    }
                                    ${
                                      eng.officialUrl
                                        ? `<button
                                            type="button"
                                            class="btn-ghost"
                                            data-eng-action="open-url"
                                            data-url="${escapeHtml(eng.officialUrl)}"
                                            title="Apri pagina ufficiale di download"
                                          >
                                            ${ICONS.external}
                                            <span>Sito</span>
                                          </button>`
                                        : ""
                                    }
                                  `
                                  : `
                                    ${
                                      eng.source === "custom"
                                        ? `<button
                                            type="button"
                                            class="btn-ghost"
                                            data-eng-action="clear-path"
                                            data-engine-id="${eng.id}"
                                            title="Torna al rilevamento automatico"
                                          >
                                            ${ICONS.refresh}
                                            <span>Ripristina auto</span>
                                          </button>`
                                        : ""
                                    }
                                    <button
                                      type="button"
                                      class="btn-ghost"
                                      data-eng-action="pick-path"
                                      data-engine-id="${eng.id}"
                                      title="Usa un eseguibile diverso"
                                    >
                                      ${ICONS.folder}
                                      <span>Cambia percorso…</span>
                                    </button>
                                    ${
                                      eng.managedInstalled
                                        ? confirmingUninstall
                                          ? `
                                            <span class="engine-confirm-inline">
                                              <span>Rimuovere?</span>
                                              <button
                                                type="button"
                                                class="btn-ghost engine-act-danger"
                                                data-eng-action="confirm-uninstall"
                                                data-engine-id="${eng.id}"
                                              >Conferma</button>
                                              <button
                                                type="button"
                                                class="btn-ghost"
                                                data-eng-action="cancel-uninstall"
                                              >Annulla</button>
                                            </span>
                                          `
                                          : `<button
                                              type="button"
                                              class="btn-ghost engine-act-danger"
                                              data-eng-action="ask-uninstall"
                                              data-engine-id="${eng.id}"
                                              title="Rimuove i file scaricati nella cartella dati di OmniConverter"
                                            >
                                              ${ICONS.trash}
                                              <span>Rimuovi</span>
                                            </button>`
                                        : ""
                                    }
                                  `
                              }
                            </div>
                          `
                          : ""
                      }
                    </section>
                  `;
                })
                .join("")
        }
      </div>

      <footer class="preset-modal-foot engines-modal-foot">
        <span class="engines-foot-note">
          I motori portabili sono salvati localmente in OmniConverter senza privilegi di amministratore.
        </span>
        <button type="button" class="btn-ghost" data-eng-action="close">Chiudi</button>
      </footer>
    </div>
  `;
}

function setupEnginesModalDialog(): void {
  if (getEnginesModalElement()) return;

  const dialog = document.createElement("dialog");
  dialog.id = "engines-modal";
  dialog.className = "preset-modal engines-modal";
  dialog.setAttribute("closedby", "any");
  dialog.setAttribute("aria-labelledby", "engines-modal-title");
  document.body.appendChild(dialog);

  dialog.addEventListener("close", () => {
    dialog.returnValue = "";
    state.enginesOpen = false;
    state.enginesModalFocusId = null;
    state.confirmUninstallEngineId = null;
  });

  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const isOutside = (ev: PointerEvent): boolean => {
      const r = dialog.getBoundingClientRect();
      return (
        ev.clientX < r.left ||
        ev.clientX > r.right ||
        ev.clientY < r.top ||
        ev.clientY > r.bottom
      );
    };
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (ev) => {
      pressedOutside = isOutside(ev);
    });
    dialog.addEventListener("pointerup", (ev) => {
      if (pressedOutside && isOutside(ev)) {
        dialog.close();
      }
      pressedOutside = false;
    });
  }

  dialog.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const actionEl = target.closest<HTMLElement>("[data-eng-action]");
    if (!actionEl) return;

    const act = actionEl.dataset.engAction;
    const engId = actionEl.dataset.engineId;

    switch (act) {
      case "close":
        closeEnginesModal();
        break;
      case "refresh":
        void refreshSystemCapabilities(false);
        break;
      case "install-portable":
        if (engId) void startEngineInstall(engId, "portable");
        break;
      case "install-pm":
        if (engId) void startEngineInstall(engId, "package_manager");
        break;
      case "cancel-install":
        if (engId) void cancelEngineInstall(engId);
        break;
      case "pick-path":
        if (engId) void pickCustomEnginePath(engId);
        break;
      case "clear-path":
        if (engId) void clearCustomEnginePath(engId);
        break;
      case "copy-cmd":
        if (engId) void copyInstallCommand(engId);
        break;
      case "open-url": {
        const url = actionEl.dataset.url;
        if (url) void openEngineOfficialUrl(url);
        break;
      }
      case "ask-uninstall":
        if (engId) {
          state.confirmUninstallEngineId = engId;
          renderEnginesModalContent();
        }
        break;
      case "cancel-uninstall":
        state.confirmUninstallEngineId = null;
        renderEnginesModalContent();
        break;
      case "confirm-uninstall":
        if (engId) void uninstallManagedEngine(engId);
        break;
    }
  });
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

function renderPresetModalFields(draft: PresetDraft): string {
  const tgt = draft.targetFormat.toLowerCase();
  const tgtObj = getFormatById(tgt);
  const isLossyImg = ["jpg", "webp", "avif", "heic"].includes(tgt);
  const isAudioLossy = ["mp3", "m4a", "aac", "ogg", "opus"].includes(tgt);

  if (draft.category === "image") {
    if (tgt === "pdf") {
      return `
        <div class="adv-field">
          <span class="adv-label">Compressione PDF</span>
          <div class="segmented">
            <button type="button" class="seg-btn ${draft.pdfCompression === "none" ? "active" : ""}" data-pm-set="pdfCompression" data-value="none">No</button>
            <button type="button" class="seg-btn ${draft.pdfCompression === "balanced" ? "active" : ""}" data-pm-set="pdfCompression" data-value="balanced">Media</button>
            <button type="button" class="seg-btn ${draft.pdfCompression === "strong" ? "active" : ""}" data-pm-set="pdfCompression" data-value="strong">Forte</button>
          </div>
        </div>
        <div class="adv-field">
          <span class="adv-label">Sfondo trasparenze</span>
          <div class="color-pick-row">
            <input type="color" class="color-swatch" value="${escapeHtml(draft.jpgBackground)}" data-pm-live="jpgBackground" />
            <span class="adv-val tabular" id="pm-val-jpgBackground">${escapeHtml(draft.jpgBackground.toUpperCase())}</span>
          </div>
        </div>
      `;
    }

    return `
      ${
        isLossyImg
          ? `
            <div class="adv-field">
              <div class="adv-field-head">
                <label class="adv-label" for="pm-img-quality">Qualità</label>
                <span class="adv-val tabular" id="pm-val-imageQuality">${draft.imageQuality}%</span>
              </div>
              <input id="pm-img-quality" class="range-input" type="range" min="10" max="100" step="1" value="${draft.imageQuality}" data-pm-range="imageQuality" />
            </div>
          `
          : `
            <div class="adv-field adv-field-hint">
              <span class="adv-label">Qualità (${escapeHtml(tgt.toUpperCase())})</span>
              <span class="adv-hint">Formato lossless: qualità originale preservata.</span>
            </div>
          `
      }
      <div class="adv-field">
        <span class="adv-label">Ridimensiona</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${draft.imageResizeMode === "original" ? "active" : ""}" data-pm-set="imageResizeMode" data-value="original">Orig.</button>
          <button type="button" class="seg-btn ${draft.imageResizeMode === "maxWidth" ? "active" : ""}" data-pm-set="imageResizeMode" data-value="maxWidth">Max px</button>
          <button type="button" class="seg-btn ${draft.imageResizeMode === "scale" ? "active" : ""}" data-pm-set="imageResizeMode" data-value="scale">Scala %</button>
        </div>
      </div>
      ${
        draft.imageResizeMode === "maxWidth"
          ? `
            <div class="adv-field">
              <label class="adv-label" for="pm-img-maxw">Larghezza max (px)</label>
              <input id="pm-img-maxw" class="input-box" type="number" min="32" max="16000" step="10" value="${draft.imageMaxWidth}" data-pm-number="imageMaxWidth" />
            </div>
          `
          : draft.imageResizeMode === "scale"
          ? `
            <div class="adv-field">
              <div class="adv-field-head">
                <label class="adv-label" for="pm-img-scale">Scala</label>
                <span class="adv-val tabular" id="pm-val-imageScalePercent">${draft.imageScalePercent}%</span>
              </div>
              <input id="pm-img-scale" class="range-input" type="range" min="10" max="200" step="5" value="${draft.imageScalePercent}" data-pm-range="imageScalePercent" />
            </div>
          `
          : ""
      }
      <div class="adv-field" style="justify-content: center;">
        <button type="button" class="switch-inline" data-pm-toggle="stripMetadata">
          <span class="adv-label" style="color: var(--text-primary);">Rimuovi EXIF (Privacy)</span>
          <span class="switch-track ${draft.stripMetadata ? "on" : ""}"></span>
        </button>
      </div>
      ${
        tgt === "jpg"
          ? `
            <div class="adv-field">
              <span class="adv-label">Sfondo trasparenze</span>
              <div class="color-pick-row">
                <input type="color" class="color-swatch" value="${escapeHtml(draft.jpgBackground)}" data-pm-live="jpgBackground" />
                <span class="adv-val tabular" id="pm-val-jpgBackground">${escapeHtml(draft.jpgBackground.toUpperCase())}</span>
              </div>
            </div>
          `
          : ""
      }
    `;
  }

  if (draft.category === "video") {
    if (tgtObj?.category === "audio") {
      return `
        ${
          isAudioLossy
            ? `
              <div class="adv-field">
                <div class="adv-field-head">
                  <span class="adv-label">Bitrate Audio</span>
                  <span class="adv-val tabular">${draft.audioBitrate}</span>
                </div>
                <div class="segmented">
                  <button type="button" class="seg-btn ${draft.audioBitrate === "128k" ? "active" : ""}" data-pm-set="audioBitrate" data-value="128k">128k</button>
                  <button type="button" class="seg-btn ${draft.audioBitrate === "192k" ? "active" : ""}" data-pm-set="audioBitrate" data-value="192k">192k</button>
                  <button type="button" class="seg-btn ${draft.audioBitrate === "256k" ? "active" : ""}" data-pm-set="audioBitrate" data-value="256k">256k</button>
                  <button type="button" class="seg-btn ${draft.audioBitrate === "320k" ? "active" : ""}" data-pm-set="audioBitrate" data-value="320k">320k</button>
                </div>
              </div>
            `
            : `
              <div class="adv-field adv-field-hint">
                <span class="adv-label">Audio Lossless (${escapeHtml(tgt.toUpperCase())})</span>
                <span class="adv-hint">Nessuna compressione distruttiva.</span>
              </div>
            `
        }
        <div class="adv-field" style="justify-content: center;">
          <button type="button" class="switch-inline" data-pm-toggle="stripMetadata">
            <span class="adv-label" style="color: var(--text-primary);">Rimuovi metadati / Tag</span>
            <span class="switch-track ${draft.stripMetadata ? "on" : ""}"></span>
          </button>
        </div>
      `;
    }

    if (tgt === "gif") {
      return `
        <div class="adv-field">
          <label class="adv-label" for="pm-video-res">Risoluzione GIF</label>
          <select id="pm-video-res" class="select-box" data-pm-select="videoResolution">
            <option value="original" ${draft.videoResolution === "original" ? "selected" : ""}>Originale (max 720px)</option>
            <option value="1080p" ${draft.videoResolution === "1080p" ? "selected" : ""}>1080p</option>
            <option value="720p" ${draft.videoResolution === "720p" ? "selected" : ""}>720p</option>
            <option value="480p" ${draft.videoResolution === "480p" ? "selected" : ""}>480p (consigliata)</option>
          </select>
        </div>
        <div class="adv-field adv-field-hint">
          <span class="adv-label">GIF Palette 256</span>
          <span class="adv-hint">Ottimizzazione adattiva a 15 fps con FFmpeg.</span>
        </div>
      `;
    }

    const dim = draft.streamCopy ? "is-dimmed" : "";
    const dis = draft.streamCopy ? "disabled" : "";
    return `
      <div class="adv-field ${dim}">
        <span class="adv-label">Profilo FFmpeg</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${draft.videoPreset === "fast" ? "active" : ""}" data-pm-set="videoPreset" data-value="fast" ${dis}>Veloce</button>
          <button type="button" class="seg-btn ${draft.videoPreset === "balanced" ? "active" : ""}" data-pm-set="videoPreset" data-value="balanced" ${dis}>Bilanc.</button>
          <button type="button" class="seg-btn ${draft.videoPreset === "quality" ? "active" : ""}" data-pm-set="videoPreset" data-value="quality" ${dis}>Qualità</button>
        </div>
      </div>
      <div class="adv-field ${dim}">
        <label class="adv-label" for="pm-video-res">Risoluzione</label>
        <select id="pm-video-res" class="select-box" data-pm-select="videoResolution" ${dis}>
          <option value="original" ${draft.videoResolution === "original" ? "selected" : ""}>Originale</option>
          <option value="2160p" ${draft.videoResolution === "2160p" ? "selected" : ""}>4K (2160p)</option>
          <option value="1080p" ${draft.videoResolution === "1080p" ? "selected" : ""}>1080p</option>
          <option value="720p" ${draft.videoResolution === "720p" ? "selected" : ""}>720p</option>
          <option value="480p" ${draft.videoResolution === "480p" ? "selected" : ""}>480p</option>
        </select>
      </div>
      <div class="adv-field ${dim}">
        <div class="adv-field-head">
          <span class="adv-label">Bitrate Audio</span>
          <span class="adv-val tabular">${draft.audioBitrate}</span>
        </div>
        <div class="segmented">
          <button type="button" class="seg-btn ${draft.audioBitrate === "128k" ? "active" : ""}" data-pm-set="audioBitrate" data-value="128k" ${dis}>128k</button>
          <button type="button" class="seg-btn ${draft.audioBitrate === "192k" ? "active" : ""}" data-pm-set="audioBitrate" data-value="192k" ${dis}>192k</button>
          <button type="button" class="seg-btn ${draft.audioBitrate === "256k" ? "active" : ""}" data-pm-set="audioBitrate" data-value="256k" ${dis}>256k</button>
          <button type="button" class="seg-btn ${draft.audioBitrate === "320k" ? "active" : ""}" data-pm-set="audioBitrate" data-value="320k" ${dis}>320k</button>
        </div>
      </div>
      <div class="adv-field ${dim}">
        <label class="adv-label" for="pm-target-mb">Limite dimensione (MB)</label>
        <input id="pm-target-mb" class="input-box" type="number" min="1" max="4096" step="0.5" placeholder="Es. 9.5 (opzionale)" value="${draft.videoTargetMb ?? ""}" data-pm-nullable-number="videoTargetMb" ${dis} />
      </div>
      <div class="adv-field" style="justify-content: center;">
        <button type="button" class="switch-inline" data-pm-toggle="streamCopy">
          <span class="adv-label" style="color: var(--text-primary);">Copia diretta (Remux)</span>
          <span class="switch-track ${draft.streamCopy ? "on" : ""}"></span>
        </button>
      </div>
      <div class="adv-field" style="justify-content: center;">
        <button type="button" class="switch-inline" data-pm-toggle="stripMetadata">
          <span class="adv-label" style="color: var(--text-primary);">Rimuovi metadati</span>
          <span class="switch-track ${draft.stripMetadata ? "on" : ""}"></span>
        </button>
      </div>
    `;
  }

  if (draft.category === "audio") {
    return `
      ${
        isAudioLossy
          ? `
            <div class="adv-field">
              <div class="adv-field-head">
                <span class="adv-label">Qualità Audio (Bitrate)</span>
                <span class="adv-val tabular">${draft.audioBitrate}</span>
              </div>
              <div class="segmented">
                <button type="button" class="seg-btn ${draft.audioBitrate === "128k" ? "active" : ""}" data-pm-set="audioBitrate" data-value="128k">128k</button>
                <button type="button" class="seg-btn ${draft.audioBitrate === "192k" ? "active" : ""}" data-pm-set="audioBitrate" data-value="192k">192k</button>
                <button type="button" class="seg-btn ${draft.audioBitrate === "256k" ? "active" : ""}" data-pm-set="audioBitrate" data-value="256k">256k</button>
                <button type="button" class="seg-btn ${draft.audioBitrate === "320k" ? "active" : ""}" data-pm-set="audioBitrate" data-value="320k">320k</button>
              </div>
            </div>
          `
          : `
            <div class="adv-field adv-field-hint">
              <span class="adv-label">Audio Lossless (${escapeHtml(tgt.toUpperCase())})</span>
              <span class="adv-hint">Qualità originale senza perdita.</span>
            </div>
          `
      }
      <div class="adv-field" style="justify-content: center;">
        <button type="button" class="switch-inline" data-pm-toggle="acceptVideoForAudio">
          <span class="adv-label" style="color: var(--text-primary);">Accetta anche video (estrai audio)</span>
          <span class="switch-track ${draft.acceptVideoForAudio ? "on" : ""}"></span>
        </button>
      </div>
      <div class="adv-field" style="justify-content: center;">
        <button type="button" class="switch-inline" data-pm-toggle="stripMetadata">
          <span class="adv-label" style="color: var(--text-primary);">Rimuovi metadati / Tag</span>
          <span class="switch-track ${draft.stripMetadata ? "on" : ""}"></span>
        </button>
      </div>
    `;
  }

  if (draft.category === "document") {
    if (tgt === "pdf") {
      return `
        <div class="adv-field">
          <span class="adv-label">Compressione PDF</span>
          <div class="segmented">
            <button type="button" class="seg-btn ${draft.pdfCompression === "none" ? "active" : ""}" data-pm-set="pdfCompression" data-value="none">No</button>
            <button type="button" class="seg-btn ${draft.pdfCompression === "balanced" ? "active" : ""}" data-pm-set="pdfCompression" data-value="balanced">Media</button>
            <button type="button" class="seg-btn ${draft.pdfCompression === "strong" ? "active" : ""}" data-pm-set="pdfCompression" data-value="strong">Forte</button>
          </div>
        </div>
      `;
    }
    return `
      <div class="adv-field adv-field-hint">
        <span class="adv-label">Documento (${escapeHtml(tgt.toUpperCase())})</span>
        <span class="adv-hint">Conversione standard UTF-8 senza parametri aggiuntivi.</span>
      </div>
    `;
  }

  if (draft.category === "data") {
    return `
      <div class="adv-field" style="justify-content: center;">
        <button type="button" class="switch-inline" data-pm-toggle="dataPrettyPrint">
          <span class="adv-label" style="color: var(--text-primary);">Pretty-Print JSON/YAML</span>
          <span class="switch-track ${draft.dataPrettyPrint ? "on" : ""}"></span>
        </button>
      </div>
      <div class="adv-field">
        <span class="adv-label">Separatore CSV</span>
        <div class="segmented">
          <button type="button" class="seg-btn ${draft.csvDelimiter === "," ? "active" : ""}" data-pm-set="csvDelimiter" data-value=",">,</button>
          <button type="button" class="seg-btn ${draft.csvDelimiter === ";" ? "active" : ""}" data-pm-set="csvDelimiter" data-value=";">;</button>
          <button type="button" class="seg-btn ${draft.csvDelimiter === "\t" ? "active" : ""}" data-pm-set="csvDelimiter" data-value="\t">Tab</button>
        </div>
      </div>
    `;
  }

  return `
    <div class="adv-field adv-field-hint">
      <span class="adv-label">Archivio (${escapeHtml(tgt.toUpperCase())})</span>
      <span class="adv-hint">Ricompressione locale con protezione percorsi.</span>
    </div>
  `;
}

function renderPresetModalContent(): void {
  const dialog = getPresetModalElement();
  const modal = state.presetModal;
  if (!dialog || !modal) return;

  const { draft, mode, confirmDelete } = modal;
  const formats = getPresetTargetFormats(draft.category);
  const summary = buildPresetSubtitle(draft);
  const canSave = draft.title.trim().length > 0;

  dialog.innerHTML = `
    <form class="preset-modal-shell" id="preset-modal-form" novalidate>
      <header class="preset-modal-head">
        <div>
          <h1 class="preset-modal-title" id="preset-modal-title">
            ${mode === "edit" ? "Modifica preset" : "Nuovo preset personalizzato"}
          </h1>
          <p class="preset-modal-sub">
            Salva formato e opzioni per applicarli con un clic dalla sidebar.
          </p>
        </div>
        <button
          type="button"
          class="mini-icon-btn"
          data-pm-action="close"
          aria-label="Chiudi finestra preset"
          title="Chiudi (Esc)"
        >
          ${ICONS.x}
        </button>
      </header>

      <div class="preset-modal-body">
        <div class="pm-row-2">
          <div class="adv-field">
            <label class="adv-label" for="preset-title-input">Nome preset</label>
            <input
              id="preset-title-input"
              class="input-box"
              type="text"
              maxlength="40"
              placeholder="Es. Foto Web 1200px, Audio Podcast..."
              value="${escapeHtml(draft.title)}"
              data-pm-live="title"
              autocomplete="off"
              autofocus
            />
          </div>

          <div class="adv-field">
            <label class="adv-label" for="pm-target-format">Formato di destinazione</label>
            <select id="pm-target-format" class="select-box" data-pm-select="targetFormat">
              ${formats
                .map(
                  (fmt) => `
                <option value="${escapeHtml(fmt.id)}" ${fmt.id === draft.targetFormat ? "selected" : ""}>
                  ${escapeHtml(fmt.label)} — ${escapeHtml(fmt.description)}
                </option>
              `
                )
                .join("")}
            </select>
          </div>
        </div>

        <div class="adv-field">
          <span class="adv-label">Categoria file sorgente</span>
          <div class="pm-cat-pills" role="group" aria-label="Categoria file sorgente">
            ${PRESET_CATEGORIES.map((cat) => {
              const active = draft.category === cat;
              return `
                <button
                  type="button"
                  class="pm-cat-pill ${active ? "active" : ""}"
                  data-pm-category="${cat}"
                >
                  ${getCategoryIcon(cat)}
                  <span>${escapeHtml(CATEGORY_META[cat].label)}</span>
                </button>
              `;
            }).join("")}
          </div>
        </div>

        <div class="pm-section-box">
          <div class="pm-section-label">Opzioni di conversione</div>
          <div class="pm-options-grid">
            ${renderPresetModalFields(draft)}
          </div>
        </div>

        <div class="pm-section-box compact">
          <div class="pm-section-label">Output (opzionale — lascia predefinito per usare le impostazioni globali)</div>
          <div class="pm-row-2">
            <div class="adv-field">
              <span class="adv-label">Se esiste già</span>
              <div class="segmented">
                <button type="button" class="seg-btn ${draft.overwritePolicy === "global" ? "active" : ""}" data-pm-set="overwritePolicy" data-value="global">Globale</button>
                <button type="button" class="seg-btn ${draft.overwritePolicy === "suffix" ? "active" : ""}" data-pm-set="overwritePolicy" data-value="suffix">Suffisso</button>
                <button type="button" class="seg-btn ${draft.overwritePolicy === "overwrite" ? "active" : ""}" data-pm-set="overwritePolicy" data-value="overwrite">Sovrascr.</button>
                <button type="button" class="seg-btn ${draft.overwritePolicy === "skip" ? "active" : ""}" data-pm-set="overwritePolicy" data-value="skip">Salta</button>
              </div>
            </div>
            <div class="adv-field">
              <label class="adv-label" for="pm-suffix">Suffisso nome file</label>
              <input
                id="pm-suffix"
                class="input-box"
                type="text"
                maxlength="24"
                placeholder="Globale (es. _web)"
                value="${escapeHtml(draft.filenameSuffix)}"
                data-pm-live="filenameSuffix"
              />
            </div>
          </div>
        </div>

        <div class="pm-summary-strip">
          <span class="pm-summary-label">Riepilogo</span>
          <span class="pm-summary-text tabular" id="pm-summary-live">${escapeHtml(summary)}</span>
        </div>
      </div>

      <footer class="preset-modal-foot">
        <div class="pm-foot-left">
          ${
            mode === "edit" && modal.editingId
              ? confirmDelete
                ? `
                  <span class="pm-delete-confirm-text">Eliminare definitivamente?</span>
                  <button type="button" class="btn-fluent-danger compact" data-pm-action="confirm-delete">Elimina</button>
                  <button type="button" class="btn-fluent-secondary compact" data-pm-action="cancel-delete">Annulla</button>
                `
                : `
                  <button type="button" class="pm-delete-trigger" data-pm-action="ask-delete">
                    ${ICONS.trash}
                    <span>Elimina preset</span>
                  </button>
                `
              : ""
          }
        </div>
        <div class="pm-foot-right">
          <button type="button" class="btn-fluent-secondary" data-pm-action="close">Annulla</button>
          <button
            type="submit"
            class="btn-fluent-primary"
            id="pm-save-btn"
            ${canSave ? "" : "disabled"}
          >
            ${ICONS.check}
            <span>${mode === "edit" ? "Salva modifiche" : "Crea preset"}</span>
          </button>
        </div>
      </footer>
    </form>
  `;
}

function updatePresetModalLiveSummary(): void {
  const modal = state.presetModal;
  const dialog = getPresetModalElement();
  if (!modal || !dialog) return;

  const summaryEl = dialog.querySelector<HTMLElement>("#pm-summary-live");
  if (summaryEl) {
    summaryEl.textContent = buildPresetSubtitle(modal.draft);
  }
  const saveBtn = dialog.querySelector<HTMLButtonElement>("#pm-save-btn");
  if (saveBtn) {
    saveBtn.disabled = modal.draft.title.trim().length === 0;
  }
}

function setupPresetModalDialog(): void {
  if (getPresetModalElement()) return;

  const dialog = document.createElement("dialog");
  dialog.id = "preset-modal";
  dialog.className = "preset-modal";
  dialog.setAttribute("closedby", "any");
  dialog.setAttribute("aria-labelledby", "preset-modal-title");
  document.body.appendChild(dialog);

  // Sync state and reset returnValue whenever closed (Esc, backdrop, button)
  dialog.addEventListener("close", () => {
    dialog.returnValue = "";
    state.presetModal = null;
  });

  // Fallback for WebViews/browsers without native closedby="any" support
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const isOutside = (ev: PointerEvent): boolean => {
      const r = dialog.getBoundingClientRect();
      return (
        ev.clientX < r.left ||
        ev.clientX > r.right ||
        ev.clientY < r.top ||
        ev.clientY > r.bottom
      );
    };
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (ev) => {
      pressedOutside = isOutside(ev);
    });
    dialog.addEventListener("pointerup", (ev) => {
      if (pressedOutside && isOutside(ev)) {
        dialog.close();
      }
      pressedOutside = false;
    });
  }

  dialog.addEventListener("submit", (ev) => {
    ev.preventDefault();
    savePresetFromModal();
  });

  dialog.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target || !state.presetModal) return;

    const actionEl = target.closest<HTMLElement>("[data-pm-action]");
    if (actionEl) {
      const act = actionEl.dataset.pmAction;
      if (act === "close") {
        closePresetModal();
      } else if (act === "ask-delete") {
        state.presetModal.confirmDelete = true;
        renderPresetModalContent();
      } else if (act === "cancel-delete") {
        state.presetModal.confirmDelete = false;
        renderPresetModalContent();
      } else if (act === "confirm-delete" && state.presetModal.editingId) {
        deleteCustomPreset(state.presetModal.editingId);
      }
      return;
    }

    const catEl = target.closest<HTMLElement>("[data-pm-category]");
    if (catEl) {
      const cat = catEl.dataset.pmCategory as FileCategory | undefined;
      if (cat && PRESET_CATEGORIES.includes(cat)) {
        state.presetModal.draft.category = cat;
        const formats = getPresetTargetFormats(cat);
        if (!formats.some((f) => f.id === state.presetModal!.draft.targetFormat)) {
          state.presetModal.draft.targetFormat = formats[0]?.id ?? "webp";
        }
        renderPresetModalContent();
      }
      return;
    }

    const setEl = target.closest<HTMLElement>("[data-pm-set]");
    if (setEl) {
      const key = setEl.dataset.pmSet as keyof PresetDraft | undefined;
      const val = setEl.dataset.value;
      if (key && val !== undefined) {
        (state.presetModal.draft as unknown as Record<string, unknown>)[key] = val;
        renderPresetModalContent();
      }
      return;
    }

    const toggleEl = target.closest<HTMLElement>("[data-pm-toggle]");
    if (toggleEl) {
      const key = toggleEl.dataset.pmToggle as keyof PresetDraft | undefined;
      if (key) {
        const cur = Boolean(state.presetModal.draft[key]);
        (state.presetModal.draft as unknown as Record<string, unknown>)[key] = !cur;
        renderPresetModalContent();
      }
    }
  });

  dialog.addEventListener("input", (ev) => {
    const target = ev.target as HTMLInputElement | null;
    if (!target || !state.presetModal) return;

    const liveKey = target.dataset.pmLive as keyof PresetDraft | undefined;
    if (liveKey) {
      (state.presetModal.draft as unknown as Record<string, unknown>)[liveKey] =
        target.value;
      if (liveKey === "jpgBackground") {
        const valEl = dialog.querySelector<HTMLElement>("#pm-val-jpgBackground");
        if (valEl) valEl.textContent = target.value.toUpperCase();
      }
      updatePresetModalLiveSummary();
      return;
    }

    const rangeKey = target.dataset.pmRange as keyof PresetDraft | undefined;
    if (rangeKey) {
      const num = Number(target.value);
      (state.presetModal.draft as unknown as Record<string, unknown>)[rangeKey] = num;
      const valEl = dialog.querySelector<HTMLElement>(`#pm-val-${rangeKey}`);
      if (valEl) valEl.textContent = `${num}%`;
      updatePresetModalLiveSummary();
      return;
    }

    const numKey = target.dataset.pmNumber as keyof PresetDraft | undefined;
    if (numKey) {
      const parsed = Number(target.value);
      if (Number.isFinite(parsed) && parsed > 0) {
        (state.presetModal.draft as unknown as Record<string, unknown>)[numKey] =
          Math.round(parsed);
        updatePresetModalLiveSummary();
      }
      return;
    }

    const nullableNumKey = target.dataset.pmNullableNumber as
      | keyof PresetDraft
      | undefined;
    if (nullableNumKey) {
      const parsed = target.value.trim() === "" ? null : Number(target.value);
      (state.presetModal.draft as unknown as Record<string, unknown>)[
        nullableNumKey
      ] = parsed && parsed > 0 ? parsed : null;
      updatePresetModalLiveSummary();
    }
  });

  dialog.addEventListener("change", (ev) => {
    const target = ev.target as HTMLSelectElement | null;
    if (!target || !state.presetModal) return;

    const selectKey = target.dataset.pmSelect as keyof PresetDraft | undefined;
    if (selectKey) {
      (state.presetModal.draft as unknown as Record<string, unknown>)[selectKey] =
        target.value;
      renderPresetModalContent();
    }
  });
}

function renderApp(): void {
  persistPrefsIfChanged();
  persistCustomPresetsIfChanged();
  persistWatchFoldersIfChanged();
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
  const focusItem = getSelectedOrFirstItem();
  if (!focusItem) return;
  const summary = describePipeline(
    focusItem.file.detectedFormat,
    focusItem.targetFormat,
    focusItem.file.category,
    getEffectiveOptions(focusItem)
  );
  const el = document.getElementById("pipeline-preview-live");
  if (el) {
    el.textContent = summary;
  }
  if (focusItem.status !== "done") {
    const rowEl = document.querySelector<HTMLElement>(
      `[data-item-pipeline="${focusItem.id}"]`
    );
    if (rowEl) {
      rowEl.textContent = summary;
      rowEl.title = summary;
    }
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
      case "toggle-engines": {
        const focusId = actionEl.dataset.engineId ?? null;
        openEnginesModal(focusId);
        break;
      }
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
      case "paste-clipboard":
        void pasteFromClipboardButton();
        break;
      case "open-watch-modal":
        openWatchModal("create");
        break;
      case "edit-watch": {
        const watchId = actionEl.dataset.watchId;
        if (watchId) openWatchModal("edit", watchId);
        break;
      }
      case "toggle-watch": {
        const watchId = actionEl.dataset.watchId;
        if (watchId) toggleWatchFolder(watchId);
        break;
      }
      case "ask-delete-watch": {
        const watchId = actionEl.dataset.watchId;
        if (watchId) {
          state.deletingWatchId = watchId;
          renderApp();
        }
        break;
      }
      case "cancel-delete-watch":
        state.deletingWatchId = null;
        renderApp();
        break;
      case "confirm-delete-watch": {
        const watchId = actionEl.dataset.watchId;
        if (watchId) deleteWatchFolder(watchId);
        break;
      }
      case "pick-output-dir": {
        const scope =
          actionEl.dataset.scope === "item" ? "item" : "global";
        void pickOutputFolder(scope);
        break;
      }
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
      case "open-preset-modal":
        openPresetModal("create", false);
        break;
      case "save-current-as-preset":
        openPresetModal("create", true);
        break;
      case "edit-preset": {
        const presetId = actionEl.dataset.presetId;
        if (presetId) openPresetModal("edit", false, presetId);
        break;
      }
      case "ask-delete-preset": {
        const presetId = actionEl.dataset.presetId;
        if (presetId) {
          state.deletingPresetId = presetId;
          renderApp();
        }
        break;
      }
      case "cancel-delete-preset":
        state.deletingPresetId = null;
        renderApp();
        break;
      case "confirm-delete-preset": {
        const presetId = actionEl.dataset.presetId;
        if (presetId) deleteCustomPreset(presetId);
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
          if (state.advancedScope === "item" && state.advancedTab !== "general") {
            const clicked = state.queue.find((q) => q.id === itemId);
            if (clicked) {
              state.advancedTab = tabForCategory(clicked.file.category);
            }
          }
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
          if (state.queue.length === 0) {
            state.advancedScope = "global";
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
          state.advancedScope = "global";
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
      case "open-image-preview": {
        const itemId = actionEl.dataset.itemId;
        if (itemId) openImagePreviewModal(itemId);
        break;
      }
      case "clear-trim": {
        setActiveOptionValue("mediaTrimStart", null);
        setActiveOptionValue("mediaTrimEnd", null);
        renderApp();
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
          state.advancedScope = "item";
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
      case "set-adv-scope": {
        const scope = actionEl.dataset.scope as AdvancedScope | undefined;
        if (scope === "global" || scope === "item") {
          state.advancedScope = scope;
          if (scope === "item" && state.advancedTab !== "general") {
            const focus = getSelectedOrFirstItem();
            if (focus) {
              state.advancedTab = tabForCategory(focus.file.category);
            }
          }
          renderApp();
        }
        break;
      }
      case "clear-item-opt": {
        const rawKeys = actionEl.dataset.keys;
        const focus = getSelectedOrFirstItem();
        if (rawKeys && focus) {
          const keys = rawKeys
            .split(",")
            .map((k) => k.trim())
            .filter(Boolean) as (keyof AdvancedOptions)[];
          clearItemOptionOverride(focus, keys);
          renderApp();
        }
        break;
      }
      case "set-opt": {
        const key = actionEl.dataset.key as keyof AdvancedOptions | undefined;
        const val = actionEl.dataset.value;
        if (key && val !== undefined) {
          setActiveOptionValue(key, val as AdvancedOptions[typeof key]);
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
            setActiveOptionValue(key, parsed as AdvancedOptions[typeof key]);
            renderApp();
          }
        }
        break;
      }
      case "toggle-opt": {
        const key = actionEl.dataset.key as keyof AdvancedOptions | undefined;
        if (key) {
          const currentOpts =
            isItemScopeActive() && !GLOBAL_ONLY_OPTION_KEYS.has(key)
              ? getEffectiveOptions(getSelectedOrFirstItem())
              : state.options;
          const cur = Boolean(currentOpts[key]);
          setActiveOptionValue(key, (!cur) as AdvancedOptions[typeof key]);
          renderApp();
        }
        break;
      }
      case "reset-options":
        if (isItemScopeActive()) {
          const focus = getSelectedOrFirstItem();
          if (focus && focus.optionsOverride) {
            delete focus.optionsOverride;
            renderApp();
            showToast("Opzioni del file ripristinate ai valori globali");
          }
        } else {
          state.options = { ...DEFAULT_ADVANCED_OPTIONS };
          state.activePresetId = null;
          renderApp();
          showToast("Opzioni globali ripristinate");
        }
        break;
      case "start-conversion":
        void runQueueConversion();
        break;
      case "set-main-tab": {
        const tab = actionEl.dataset.tab === "history" ? "history" : "queue";
        if (state.mainTab !== tab) {
          state.mainTab = tab;
          state.historyConfirmClear = false;
          if (tab === "history") {
            void loadHistoryFromStore(true);
          }
          renderApp();
        }
        break;
      }
      case "refresh-history":
        void loadHistoryFromStore(false);
        break;
      case "set-history-status": {
        const nextStatus = actionEl.dataset.status as HistoryStatusFilter | undefined;
        if (nextStatus === "all" || nextStatus === "done" || nextStatus === "error") {
          state.historyStatusFilter = nextStatus;
          renderApp();
        }
        break;
      }
      case "clear-history-query":
        state.historyQuery = "";
        renderApp();
        break;
      case "reset-history-filters":
        state.historyQuery = "";
        state.historyStatusFilter = "all";
        state.historyCategoryFilter = "all";
        renderApp();
        break;
      case "open-history-output": {
        const historyId = actionEl.dataset.historyId;
        const entry = state.history.find((e) => e.id === historyId);
        if (entry?.outputPath && entry.outputExists !== false) {
          void openFileInOs(entry.outputPath);
        }
        break;
      }
      case "reveal-history-output": {
        const historyId = actionEl.dataset.historyId;
        const entry = state.history.find((e) => e.id === historyId);
        if (entry?.outputPath && entry.outputExists !== false) {
          void revealFileInOs(entry.outputPath);
        }
        break;
      }
      case "requeue-history": {
        const historyId = actionEl.dataset.historyId;
        if (historyId) void requeueHistoryEntry(historyId);
        break;
      }
      case "delete-history-entry": {
        const historyId = actionEl.dataset.historyId;
        if (historyId) void deleteHistoryEntry(historyId);
        break;
      }
      case "clear-history-missing":
        void clearHistoryEntries("missing");
        break;
      case "ask-clear-history":
        state.historyConfirmClear = true;
        renderApp();
        break;
      case "cancel-clear-history":
        state.historyConfirmClear = false;
        renderApp();
        break;
      case "confirm-clear-history":
        void clearHistoryEntries("all");
        break;
    }
  });

  root.addEventListener("input", (ev) => {
    const target = ev.target as HTMLInputElement | null;
    if (!target) return;

    if (target.id === "history-search-input") {
      state.historyQuery = target.value;
      const container = document.getElementById("history-list-container");
      if (container) container.innerHTML = renderHistoryListContent();
      return;
    }

    if (target.id === "format-picker-search") {
      state.pickerQuery = target.value;
      state.pickerHighlightIndex = 0;
      const listEl = document.getElementById("format-popover-list");
      if (listEl) listEl.innerHTML = renderFormatPickerListItems();
      return;
    }

    const trimRangeKey = target.dataset.trimRange as
      | "mediaTrimStart"
      | "mediaTrimEnd"
      | undefined;
    if (trimRangeKey) {
      const wrap = target.closest<HTMLElement>(".trim-slider-wrap");
      const totalDur = Number(wrap?.dataset.totalDur ?? "0");
      const raw = Number(target.value);
      if (Number.isFinite(raw) && totalDur > 0) {
        const rounded = Math.round(raw * 10) / 10;
        const focusItem = getSelectedOrFirstItem();
        const eff = isItemScopeActive() ? getEffectiveOptions(focusItem) : state.options;
        const curStart = eff.mediaTrimStart ?? 0;
        const curEnd = eff.mediaTrimEnd ?? totalDur;

        let nextStart = curStart;
        let nextEnd = curEnd;
        if (trimRangeKey === "mediaTrimStart") {
          nextStart = Math.min(rounded, Math.max(0, curEnd - 0.5));
          target.value = nextStart.toFixed(2);
          setActiveOptionValue("mediaTrimStart", nextStart <= 0.05 ? null : nextStart);
          const inp = document.getElementById("opt-trim-start") as HTMLInputElement | null;
          if (inp) inp.value = nextStart <= 0.05 ? "" : formatTimecode(nextStart);
        } else {
          nextEnd = Math.max(rounded, Math.min(totalDur, curStart + 0.5));
          target.value = nextEnd.toFixed(2);
          setActiveOptionValue("mediaTrimEnd", nextEnd >= totalDur - 0.15 ? null : nextEnd);
          const inp = document.getElementById("opt-trim-end") as HTMLInputElement | null;
          if (inp) inp.value = nextEnd >= totalDur - 0.15 ? "" : formatTimecode(nextEnd);
        }

        const fill = document.getElementById("trim-track-fill");
        if (fill) {
          const leftPct = (nextStart / totalDur) * 100;
          const widthPct = Math.max(0.5, ((nextEnd - nextStart) / totalDur) * 100);
          fill.style.left = `${leftPct.toFixed(2)}%`;
          fill.style.width = `${widthPct.toFixed(2)}%`;
        }
        const badge = document.getElementById("trim-clip-badge");
        if (badge) {
          const clip = Math.max(0, nextEnd - nextStart);
          const active = nextStart > 0.05 || nextEnd < totalDur - 0.15;
          badge.textContent = active
            ? `Clip: ${formatTimecode(clip)}`
            : `Durata: ${formatTimecode(totalDur)}`;
          badge.classList.toggle("active", active);
          badge.classList.remove("error");
        }
        updateLivePipelinePreview();
      }
      return;
    }

    const rangeKey = target.dataset.liveRange as keyof AdvancedOptions | undefined;
    if (rangeKey) {
      const num = Number(target.value);
      setActiveOptionValue(rangeKey, num as AdvancedOptions[typeof rangeKey]);
      const valEl = document.getElementById(`val-${rangeKey}`);
      if (valEl) valEl.textContent = `${num}%`;
      updateLivePipelinePreview();
      return;
    }

    const numKey = target.dataset.liveNumber as keyof AdvancedOptions | undefined;
    if (numKey) {
      const parsed = Number(target.value);
      if (Number.isFinite(parsed) && parsed > 0) {
        setActiveOptionValue(
          numKey,
          Math.round(parsed) as AdvancedOptions[typeof numKey]
        );
        updateLivePipelinePreview();
      }
      return;
    }

    const nullableNumKey = target.dataset.liveNullableNumber as
      | keyof AdvancedOptions
      | undefined;
    if (nullableNumKey) {
      const parsed = target.value.trim() === "" ? null : Number(target.value);
      setActiveOptionValue(
        nullableNumKey,
        (parsed && parsed > 0 ? parsed : null) as AdvancedOptions[typeof nullableNumKey]
      );
      updateLivePipelinePreview();
      return;
    }

    const textKey = target.dataset.liveOpt as keyof AdvancedOptions | undefined;
    if (textKey) {
      setActiveOptionValue(textKey, target.value as AdvancedOptions[typeof textKey]);
      updateLivePipelinePreview();
    }
  });

  root.addEventListener("change", (ev) => {
    const target = ev.target as HTMLSelectElement | HTMLInputElement | null;
    if (!target) return;

    if (target.dataset.historyCat === "true") {
      state.historyCategoryFilter = (target.value || "all") as HistoryCategoryFilter;
      renderApp();
      return;
    }

    const selectKey = target.dataset.selectOpt as keyof AdvancedOptions | undefined;
    if (selectKey) {
      setActiveOptionValue(selectKey, target.value as AdvancedOptions[typeof selectKey]);
      renderApp();
      return;
    }

    const trimInputKey = target.dataset.trimInput as
      | "mediaTrimStart"
      | "mediaTrimEnd"
      | undefined;
    if (trimInputKey) {
      let parsed = parseTimecodeInput(target.value);
      const focusItem = getSelectedOrFirstItem();
      const totalDur = focusItem?.file.durationSecs ?? null;
      if (parsed !== null && totalDur != null && totalDur > 0) {
        parsed = Math.min(parsed, Math.round(totalDur * 10) / 10);
      }
      if (trimInputKey === "mediaTrimStart" && parsed !== null && parsed <= 0.05) {
        parsed = null;
      }
      if (
        trimInputKey === "mediaTrimEnd" &&
        parsed !== null &&
        totalDur != null &&
        parsed >= totalDur - 0.1
      ) {
        parsed = null;
      }
      setActiveOptionValue(trimInputKey, parsed);
      renderApp();
      return;
    }

    if (
      target.dataset.liveRange ||
      target.dataset.liveNumber ||
      target.dataset.liveNullableNumber ||
      target.dataset.liveOpt ||
      target.dataset.trimRange
    ) {
      renderApp();
    }
  });

  window.addEventListener("keydown", (ev) => {
    if (state.presetModal || state.imagePreviewModal) {
      // Native <dialog> handles Esc, focus containment, and form submit
      return;
    }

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

    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "h") {
      ev.preventDefault();
      state.mainTab = state.mainTab === "history" ? "queue" : "history";
      state.historyConfirmClear = false;
      if (state.mainTab === "history") {
        void loadHistoryFromStore(true);
      }
      renderApp();
      return;
    }

    if ((ev.ctrlKey || ev.metaKey) && ev.key === ",") {
      ev.preventDefault();
      if (state.mainTab === "history") {
        state.mainTab = "queue";
      }
      state.advancedOpen = !state.advancedOpen;
      renderApp();
      return;
    }

    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
      if (state.mainTab === "queue" && state.queue.length > 0 && !state.isConverting) {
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
      state.advancedScope = "global";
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
        if (state.queue.length === 0) {
          state.advancedScope = "global";
        }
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
      if (state.advancedScope === "item" && state.advancedTab !== "general") {
        state.advancedTab = tabForCategory(visible[nextIdx].file.category);
      }
      renderApp();
    }
  });

  window.addEventListener("paste", (ev) => {
    void handlePasteEvent(ev);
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
    await listen<{ ruleId: string; file: FileInfo }>(
      "watch-folder-file",
      (event) => {
        handleWatchFolderFile(event.payload.ruleId, event.payload.file);
      }
    );
  } catch (err) {
    console.warn("Watch folder listener unavailable:", err);
  }

  try {
    await listen<EngineInstallProgress>(
      "engine-install-progress",
      (event) => {
        handleEngineInstallProgress(event.payload);
      }
    );
  } catch (err) {
    console.warn("Engine install progress listener unavailable:", err);
  }

  void syncWatchFoldersToBackend();
  void loadHistoryFromStore(true);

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

let previewDebounceTimer: number | null = null;

function getImagePreviewModalElement(): HTMLDialogElement | null {
  return document.getElementById("image-preview-modal") as HTMLDialogElement | null;
}

function closeImagePreviewModal(): void {
  if (previewDebounceTimer !== null) {
    window.clearTimeout(previewDebounceTimer);
    previewDebounceTimer = null;
  }
  const dialog = getImagePreviewModalElement();
  if (dialog && dialog.open) {
    dialog.close();
  }
  state.imagePreviewModal = null;
}

function openImagePreviewModal(itemId: string): void {
  const item = state.queue.find((q) => q.id === itemId);
  if (!item || !canPreviewImage(item)) return;

  if (!isTauriRuntime()) {
    showToast("Anteprima Prima/Dopo disponibile nell'app desktop Tauri.");
    return;
  }

  const eff = getEffectiveOptions(item);
  state.imagePreviewModal = {
    itemId: item.id,
    targetFormat: item.targetFormat.toLowerCase(),
    imageQuality: eff.imageQuality,
    imageResizeMode: eff.imageResizeMode,
    imageMaxWidth: eff.imageMaxWidth,
    imageScalePercent: eff.imageScalePercent,
    jpgBackground: eff.jpgBackground,
    pdfCompression: eff.pdfCompression,
    splitPercent: 50,
    loading: true,
    error: null,
    data: null,
    requestSeq: 0,
  };

  renderImagePreviewModalContent();
  const dialog = getImagePreviewModalElement();
  if (dialog && !dialog.open) {
    dialog.showModal();
  }
  void fetchImageComparisonPreview();
}

function scheduleImageComparisonFetch(): void {
  if (previewDebounceTimer !== null) {
    window.clearTimeout(previewDebounceTimer);
  }
  previewDebounceTimer = window.setTimeout(() => {
    previewDebounceTimer = null;
    void fetchImageComparisonPreview();
  }, 140);
}

async function fetchImageComparisonPreview(): Promise<void> {
  const modal = state.imagePreviewModal;
  if (!modal) return;
  const item = state.queue.find((q) => q.id === modal.itemId);
  if (!item) {
    closeImagePreviewModal();
    return;
  }

  const seq = ++modal.requestSeq;
  modal.loading = true;
  modal.error = null;
  const loaderEl = getImagePreviewModalElement()?.querySelector<HTMLElement>(
    "#preview-stage-loader"
  );
  if (loaderEl) loaderEl.classList.add("visible");

  try {
    const eff = getEffectiveOptions(item);
    const data = await invoke<ImageComparisonPreview>("preview_image_comparison", {
      req: {
        inputPath: item.file.path,
        targetFormat: modal.targetFormat,
        options: {
          outputMode: eff.outputMode,
          customOutputDir: eff.customOutputDir,
          overwritePolicy: eff.overwritePolicy,
          filenameSuffix: eff.filenameSuffix,
          imageQuality: modal.imageQuality,
          imageResizeMode: modal.imageResizeMode,
          imageMaxWidth: modal.imageMaxWidth,
          imageScalePercent: modal.imageScalePercent,
          stripMetadata: eff.stripMetadata,
          jpgBackground: modal.jpgBackground,
          videoPreset: eff.videoPreset,
          videoResolution: eff.videoResolution,
          videoTargetMb: eff.videoTargetMb,
          streamCopy: eff.streamCopy,
          audioBitrate: eff.audioBitrate,
          mediaTrimStart: eff.mediaTrimStart,
          mediaTrimEnd: eff.mediaTrimEnd,
          dataPrettyPrint: eff.dataPrettyPrint,
          csvDelimiter: eff.csvDelimiter,
          pdfCompression: modal.pdfCompression,
        },
      },
    });
    if (!state.imagePreviewModal || state.imagePreviewModal.requestSeq !== seq) {
      return;
    }
    state.imagePreviewModal.data = data;
    state.imagePreviewModal.loading = false;
    state.imagePreviewModal.error = null;
    updateImagePreviewStageDom();
  } catch (err) {
    if (!state.imagePreviewModal || state.imagePreviewModal.requestSeq !== seq) {
      return;
    }
    state.imagePreviewModal.loading = false;
    state.imagePreviewModal.error = String(err);
    updateImagePreviewStageDom();
  }
}

function buildImagePreviewStageParts(
  item: QueueItem,
  modal: ImagePreviewModalState
): { stageInnerHtml: string; footSummary: string; noteText: string | null } {
  const srcLabel = (item.file.detectedFormat || item.file.extension || "IMG").toUpperCase();
  const tgtLabel = modal.targetFormat.toUpperCase();
  const data = modal.data;

  let deltaBadgeHtml = "";
  let footSummary = "Calcolo anteprima in corso…";
  if (data) {
    const diff = data.outBytes - data.origBytes;
    const pct =
      data.origBytes > 0 ? Math.round((diff / data.origBytes) * 100) : 0;
    const isSmaller = diff <= 0;
    const deltaText =
      diff === 0 ? "0%" : isSmaller ? `${pct}%` : `+${pct}%`;
    deltaBadgeHtml = `<span class="preview-delta-pill ${isSmaller ? "saved" : "larger"} tabular">${deltaText}</span>`;
    footSummary = isSmaller
      ? `Risparmio stimato: ${formatBytes(Math.abs(diff))} (${deltaText}) · ${data.outWidth}×${data.outHeight} px`
      : `Dimensione stimata: ${formatBytes(data.outBytes)} (${deltaText}) · ${data.outWidth}×${data.outHeight} px`;
  } else if (modal.error) {
    footSummary = "Anteprima non disponibile";
  }

  const stageInnerHtml = modal.error
    ? `<div class="preview-stage-empty error">${ICONS.alert}<span>${escapeHtml(modal.error)}</span></div>`
    : data
    ? `
      <img class="preview-img preview-img-after" src="${data.afterDataUrl}" alt="Dopo (${escapeHtml(tgtLabel)})" draggable="false" />
      <img class="preview-img preview-img-before" src="${data.beforeDataUrl}" alt="Prima (${escapeHtml(srcLabel)})" draggable="false" />
      <div class="preview-corner-pill before tabular">
        <span>PRIMA · ${escapeHtml(srcLabel)}</span>
        <span class="preview-pill-meta">${data.origWidth}×${data.origHeight} · ${formatBytes(data.origBytes)}</span>
      </div>
      <div class="preview-corner-pill after tabular">
        <span>DOPO · ${escapeHtml(tgtLabel)}</span>
        <span class="preview-pill-meta">${data.outWidth}×${data.outHeight} · ${formatBytes(data.outBytes)}</span>
        ${deltaBadgeHtml}
      </div>
      <div
        class="preview-divider"
        id="preview-compare-handle"
        role="slider"
        tabindex="0"
        aria-label="Posizione confronto Prima e Dopo"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-valuenow="${Math.round(modal.splitPercent)}"
      >
        <span class="preview-divider-knob">${ICONS.compare}</span>
      </div>
    `
    : `<div class="preview-stage-empty"><span>Generazione anteprima…</span></div>`;

  return {
    stageInnerHtml: `${stageInnerHtml}<div class="preview-stage-loader ${modal.loading ? "visible" : ""}" id="preview-stage-loader"><span>Aggiornamento…</span></div>`,
    footSummary,
    noteText: data?.previewNote ?? null,
  };
}

function updateImagePreviewStageDom(): void {
  const dialog = getImagePreviewModalElement();
  const modal = state.imagePreviewModal;
  if (!dialog || !modal) return;
  const item = state.queue.find((q) => q.id === modal.itemId);
  if (!item) return;

  const stage = dialog.querySelector<HTMLElement>("#preview-compare-stage");
  const foot = dialog.querySelector<HTMLElement>("#preview-foot-summary");
  const note = dialog.querySelector<HTMLElement>("#preview-note-bar");
  if (!stage || !foot) {
    renderImagePreviewModalContent();
    return;
  }

  const parts = buildImagePreviewStageParts(item, modal);
  stage.style.setProperty("--split", `${modal.splitPercent}%`);
  stage.innerHTML = parts.stageInnerHtml;
  foot.textContent = parts.footSummary;
  if (note) {
    if (parts.noteText) {
      note.textContent = parts.noteText;
      note.hidden = false;
    } else {
      note.textContent = "";
      note.hidden = true;
    }
  }
}

function updateImagePreviewSplitDom(pct: number): void {
  const modal = state.imagePreviewModal;
  const dialog = getImagePreviewModalElement();
  if (!modal || !dialog) return;
  const clamped = Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
  modal.splitPercent = clamped;

  const stage = dialog.querySelector<HTMLElement>("#preview-compare-stage");
  if (stage) {
    stage.style.setProperty("--split", `${clamped}%`);
  }
  const handle = dialog.querySelector<HTMLElement>("#preview-compare-handle");
  if (handle) {
    handle.setAttribute("aria-valuenow", String(Math.round(clamped)));
  }
}

function applyImagePreviewToItem(): void {
  const modal = state.imagePreviewModal;
  if (!modal) return;
  const item = state.queue.find((q) => q.id === modal.itemId);
  if (!item) {
    closeImagePreviewModal();
    return;
  }

  item.targetFormat = modal.targetFormat;
  const g = state.options;
  if (!item.optionsOverride) item.optionsOverride = {};

  const applyField = <K extends keyof AdvancedOptions>(
    key: K,
    val: AdvancedOptions[K]
  ) => {
    if (val === g[key]) {
      delete item.optionsOverride![key];
    } else {
      item.optionsOverride![key] = val;
    }
  };

  applyField("imageQuality", modal.imageQuality);
  applyField("imageResizeMode", modal.imageResizeMode);
  applyField("imageMaxWidth", modal.imageMaxWidth);
  applyField("imageScalePercent", modal.imageScalePercent);
  applyField("jpgBackground", modal.jpgBackground);
  applyField("pdfCompression", modal.pdfCompression);

  if (Object.keys(item.optionsOverride).length === 0) {
    delete item.optionsOverride;
  }

  closeImagePreviewModal();
  renderApp();
  showToast(`Impostazioni applicate a ${item.file.name}`);
}

function renderImagePreviewModalContent(): void {
  const dialog = getImagePreviewModalElement();
  const modal = state.imagePreviewModal;
  if (!dialog || !modal) return;

  const item = state.queue.find((q) => q.id === modal.itemId);
  if (!item) {
    closeImagePreviewModal();
    return;
  }

  const srcLabel = (item.file.detectedFormat || item.file.extension || "IMG").toUpperCase();
  const tgtLabel = modal.targetFormat.toUpperCase();
  const isJpgLike = modal.targetFormat === "jpg";
  const isPdfTarget = modal.targetFormat === "pdf";

  const availableTargets = getTargetFormatsFor("image", item.file.detectedFormat).filter(
    (f) => PREVIEWABLE_IMAGE_TARGETS.has(f.id)
  );
  const stageParts = buildImagePreviewStageParts(item, modal);

  dialog.innerHTML = `
    <div class="preview-modal-shell">
      <header class="preview-modal-head">
        <div class="preview-modal-head-info">
          <h1 class="preset-modal-title" id="image-preview-title">
            Anteprima Prima / Dopo
          </h1>
          <p class="preset-modal-sub tabular">
            ${escapeHtml(item.file.name)} · <strong>${escapeHtml(srcLabel)} → ${escapeHtml(tgtLabel)}</strong>
          </p>
        </div>
        <button
          type="button"
          class="mini-icon-btn"
          data-ip-action="close"
          aria-label="Chiudi anteprima"
          title="Chiudi (Esc)"
        >
          ${ICONS.x}
        </button>
      </header>

      <div class="preview-modal-body">
        <div
          class="preview-compare-stage"
          id="preview-compare-stage"
          style="--split: ${modal.splitPercent}%"
        >
          ${stageParts.stageInnerHtml}
        </div>

        <div class="preview-note-bar" id="preview-note-bar" ${stageParts.noteText ? "" : "hidden"}>${
          stageParts.noteText ? escapeHtml(stageParts.noteText) : ""
        }</div>

        <div class="preview-controls-bar">
          <div class="adv-field">
            <label class="adv-label" for="ip-target-format">Formato</label>
            <select id="ip-target-format" class="select-box" data-ip-select="targetFormat">
              ${availableTargets
                .map(
                  (f) =>
                    `<option value="${escapeHtml(f.id)}" ${f.id === modal.targetFormat ? "selected" : ""}>${escapeHtml(f.label)}</option>`
                )
                .join("")}
            </select>
          </div>

          ${
            isJpgLike
              ? `
                <div class="adv-field">
                  <div class="adv-field-head">
                    <label class="adv-label" for="ip-quality">Qualità JPG</label>
                    <span class="adv-val tabular" id="ip-val-quality">${modal.imageQuality}%</span>
                  </div>
                  <input id="ip-quality" class="range-input" type="range" min="10" max="100" step="1" value="${modal.imageQuality}" data-ip-range="imageQuality" />
                </div>
              `
              : isPdfTarget
              ? `
                <div class="adv-field">
                  <span class="adv-label">Compressione PDF</span>
                  <div class="segmented">
                    <button type="button" class="seg-btn ${modal.pdfCompression === "none" ? "active" : ""}" data-ip-set="pdfCompression" data-ip-val="none">No</button>
                    <button type="button" class="seg-btn ${modal.pdfCompression === "balanced" ? "active" : ""}" data-ip-set="pdfCompression" data-ip-val="balanced">Media</button>
                    <button type="button" class="seg-btn ${modal.pdfCompression === "strong" ? "active" : ""}" data-ip-set="pdfCompression" data-ip-val="strong">Forte</button>
                  </div>
                </div>
              `
              : `
                <div class="adv-field adv-field-hint">
                  <span class="adv-label">Codifica ${escapeHtml(tgtLabel)}</span>
                  <span class="adv-hint">Qualità lossless (nessuna compressione lossy).</span>
                </div>
              `
          }

          <div class="adv-field">
            <span class="adv-label">Ridimensiona</span>
            <div class="segmented">
              <button type="button" class="seg-btn ${modal.imageResizeMode === "original" ? "active" : ""}" data-ip-set="imageResizeMode" data-ip-val="original">Orig.</button>
              <button type="button" class="seg-btn ${modal.imageResizeMode === "maxWidth" ? "active" : ""}" data-ip-set="imageResizeMode" data-ip-val="maxWidth">Max px</button>
              <button type="button" class="seg-btn ${modal.imageResizeMode === "scale" ? "active" : ""}" data-ip-set="imageResizeMode" data-ip-val="scale">Scala %</button>
            </div>
          </div>

          ${
            modal.imageResizeMode === "maxWidth"
              ? `
                <div class="adv-field">
                  <label class="adv-label" for="ip-maxw">Larghezza max</label>
                  <input id="ip-maxw" class="input-box tabular" type="number" min="32" max="16000" step="10" value="${modal.imageMaxWidth}" data-ip-num="imageMaxWidth" />
                </div>
              `
              : modal.imageResizeMode === "scale"
              ? `
                <div class="adv-field">
                  <div class="adv-field-head">
                    <label class="adv-label" for="ip-scale">Scala</label>
                    <span class="adv-val tabular" id="ip-val-scale">${modal.imageScalePercent}%</span>
                  </div>
                  <input id="ip-scale" class="range-input" type="range" min="10" max="200" step="5" value="${modal.imageScalePercent}" data-ip-range="imageScalePercent" />
                </div>
              `
              : ""
          }
        </div>
      </div>

      <footer class="preset-modal-foot">
        <div class="pm-foot-left">
          <span class="preview-foot-summary tabular" id="preview-foot-summary">${escapeHtml(stageParts.footSummary)}</span>
        </div>
        <div class="pm-foot-right">
          <button type="button" class="btn-fluent-secondary" data-ip-action="close">
            Chiudi
          </button>
          <button type="button" class="btn-fluent-primary" data-ip-action="apply">
            ${ICONS.check}
            <span>Applica al file</span>
          </button>
        </div>
      </footer>
    </div>
  `;
}

function setupImagePreviewModalDialog(): void {
  if (getImagePreviewModalElement()) return;

  const dialog = document.createElement("dialog");
  dialog.id = "image-preview-modal";
  dialog.className = "preview-modal";
  dialog.setAttribute("closedby", "any");
  dialog.setAttribute("aria-labelledby", "image-preview-title");
  document.body.appendChild(dialog);

  dialog.addEventListener("close", () => {
    dialog.returnValue = "";
    if (previewDebounceTimer !== null) {
      window.clearTimeout(previewDebounceTimer);
      previewDebounceTimer = null;
    }
    state.imagePreviewModal = null;
  });

  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const isOutside = (ev: PointerEvent): boolean => {
      const r = dialog.getBoundingClientRect();
      return (
        ev.clientX < r.left ||
        ev.clientX > r.right ||
        ev.clientY < r.top ||
        ev.clientY > r.bottom
      );
    };
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (ev) => {
      pressedOutside = isOutside(ev);
    });
    dialog.addEventListener("pointerup", (ev) => {
      if (pressedOutside && isOutside(ev)) {
        dialog.close();
      }
      pressedOutside = false;
    });
  }

  let draggingStage: HTMLElement | null = null;
  const updateFromPointer = (ev: PointerEvent, stage: HTMLElement) => {
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((ev.clientX - rect.left) / rect.width) * 100;
    updateImagePreviewSplitDom(pct);
  };

  dialog.addEventListener("pointerdown", (ev) => {
    const stage = (ev.target as HTMLElement | null)?.closest<HTMLElement>(
      "#preview-compare-stage"
    );
    if (!stage || !state.imagePreviewModal?.data) return;
    draggingStage = stage;
    try {
      stage.setPointerCapture(ev.pointerId);
    } catch {
      // ignore
    }
    updateFromPointer(ev, stage);
  });

  dialog.addEventListener("pointermove", (ev) => {
    if (!draggingStage) return;
    updateFromPointer(ev, draggingStage);
  });

  const endDrag = () => {
    draggingStage = null;
  };
  dialog.addEventListener("pointerup", endDrag);
  dialog.addEventListener("pointercancel", endDrag);

  dialog.addEventListener("keydown", (ev) => {
    const handle = (ev.target as HTMLElement | null)?.closest<HTMLElement>(
      "#preview-compare-handle"
    );
    if (!handle || !state.imagePreviewModal) return;
    const step = ev.shiftKey ? 10 : 2;
    if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      updateImagePreviewSplitDom(state.imagePreviewModal.splitPercent - step);
    } else if (ev.key === "ArrowRight") {
      ev.preventDefault();
      updateImagePreviewSplitDom(state.imagePreviewModal.splitPercent + step);
    } else if (ev.key === "Home") {
      ev.preventDefault();
      updateImagePreviewSplitDom(0);
    } else if (ev.key === "End") {
      ev.preventDefault();
      updateImagePreviewSplitDom(100);
    }
  });

  dialog.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target || !state.imagePreviewModal) return;

    const actEl = target.closest<HTMLElement>("[data-ip-action]");
    if (actEl) {
      const act = actEl.dataset.ipAction;
      if (act === "close") closeImagePreviewModal();
      else if (act === "apply") applyImagePreviewToItem();
      return;
    }

    const setEl = target.closest<HTMLElement>("[data-ip-set]");
    if (setEl) {
      const key = setEl.dataset.ipSet;
      const val = setEl.dataset.ipVal;
      if (key === "imageResizeMode" && (val === "original" || val === "maxWidth" || val === "scale")) {
        state.imagePreviewModal.imageResizeMode = val;
        renderImagePreviewModalContent();
        void fetchImageComparisonPreview();
      } else if (key === "pdfCompression" && (val === "none" || val === "balanced" || val === "strong")) {
        state.imagePreviewModal.pdfCompression = val;
        renderImagePreviewModalContent();
        void fetchImageComparisonPreview();
      }
    }
  });

  dialog.addEventListener("input", (ev) => {
    const target = ev.target as HTMLInputElement | null;
    if (!target || !state.imagePreviewModal) return;

    const rangeKey = target.dataset.ipRange;
    if (rangeKey === "imageQuality") {
      const num = Number(target.value);
      state.imagePreviewModal.imageQuality = num;
      const lbl = dialog.querySelector<HTMLElement>("#ip-val-quality");
      if (lbl) lbl.textContent = `${num}%`;
      scheduleImageComparisonFetch();
      return;
    }
    if (rangeKey === "imageScalePercent") {
      const num = Number(target.value);
      state.imagePreviewModal.imageScalePercent = num;
      const lbl = dialog.querySelector<HTMLElement>("#ip-val-scale");
      if (lbl) lbl.textContent = `${num}%`;
      scheduleImageComparisonFetch();
      return;
    }

    const numKey = target.dataset.ipNum;
    if (numKey === "imageMaxWidth") {
      const num = Number(target.value);
      if (Number.isFinite(num) && num >= 32) {
        state.imagePreviewModal.imageMaxWidth = Math.round(num);
        scheduleImageComparisonFetch();
      }
    }
  });

  dialog.addEventListener("change", (ev) => {
    const target = ev.target as HTMLSelectElement | null;
    if (!target || !state.imagePreviewModal) return;
    if (target.dataset.ipSelect === "targetFormat") {
      state.imagePreviewModal.targetFormat = target.value;
      renderImagePreviewModalContent();
      void fetchImageComparisonPreview();
    }
  });
}

/* ==========================================================================
   WATCH FOLDER EDITOR MODAL (<dialog>)
   ========================================================================== */

function getWatchModalElement(): HTMLDialogElement | null {
  return document.getElementById("watch-modal") as HTMLDialogElement | null;
}

function getWatchFormatOptions(filterCategory: "all" | FileCategory): FormatOption[] {
  if (filterCategory === "all") {
    return FORMAT_CATALOG.filter((f) => f.popular);
  }
  return getTargetFormatsFor(filterCategory, "");
}

function openWatchModal(mode: "create" | "edit", ruleId?: string): void {
  state.enginesOpen = false;
  state.picker = null;
  state.deletingWatchId = null;

  let draft: WatchModalDraft;
  let editingId: string | null = null;

  if (mode === "edit" && ruleId) {
    const existing = state.watchFolders.find((r) => r.id === ruleId);
    if (!existing) return;
    editingId = existing.id;
    draft = {
      folderPath: existing.folderPath,
      enabled: existing.enabled,
      recursive: existing.recursive,
      filterCategory: existing.filterCategory,
      presetId: existing.presetId,
      targetFormat: existing.targetFormat,
      outputMode: existing.outputMode,
      customOutputDir: existing.customOutputDir,
      autoConvert: existing.autoConvert,
    };
  } else {
    draft = {
      folderPath: "",
      enabled: true,
      recursive: false,
      filterCategory: "image",
      presetId: null,
      targetFormat: "webp",
      outputMode: "subfolder",
      customOutputDir: "",
      autoConvert: true,
    };
  }

  state.watchModal = {
    mode,
    editingId,
    draft,
    confirmDelete: false,
  };

  const dialog = getWatchModalElement();
  if (!dialog) return;
  renderWatchModalContent();
  if (!dialog.open) {
    dialog.showModal();
  }
}

function closeWatchModal(): void {
  const dialog = getWatchModalElement();
  state.watchModal = null;
  if (dialog && dialog.open) {
    dialog.close();
  }
}

function toggleWatchFolder(ruleId: string): void {
  const rule = state.watchFolders.find((r) => r.id === ruleId);
  if (!rule) return;
  rule.enabled = !rule.enabled;
  renderApp();
  void syncWatchFoldersToBackend();
  const folderName =
    rule.folderPath.split(/[\\/]/).filter(Boolean).pop() ?? rule.folderPath;
  showToast(
    rule.enabled
      ? `Watch Folder "${folderName}" attivata`
      : `Watch Folder "${folderName}" in pausa`
  );
}

function deleteWatchFolder(ruleId: string): void {
  const idx = state.watchFolders.findIndex((r) => r.id === ruleId);
  if (idx === -1) return;
  const [removed] = state.watchFolders.splice(idx, 1);
  state.deletingWatchId = null;
  if (state.watchModal?.editingId === ruleId) {
    closeWatchModal();
  }
  renderApp();
  void syncWatchFoldersToBackend();
  const folderName =
    removed.folderPath.split(/[\\/]/).filter(Boolean).pop() ?? removed.folderPath;
  showToast(`Watch Folder "${folderName}" rimossa`);
}

async function pickWatchFolderPath(
  targetField: "folderPath" | "customOutputDir"
): Promise<void> {
  if (!state.watchModal) return;
  if (!isTauriRuntime()) {
    showToast("Selettore cartella disponibile nell'app desktop");
    return;
  }
  try {
    const selected = await openDialog({
      multiple: false,
      directory: true,
      title:
        targetField === "folderPath"
          ? "Scegli cartella da osservare"
          : "Scegli cartella di output",
    });
    if (typeof selected === "string" && selected.length > 0 && state.watchModal) {
      state.watchModal.draft[targetField] = selected;
      renderWatchModalContent();
    }
  } catch (err) {
    showToast(`Errore selezione cartella: ${String(err)}`);
  }
}

function saveWatchFromModal(): void {
  const modal = state.watchModal;
  if (!modal) return;
  const d = modal.draft;
  const folderPath = d.folderPath.trim();
  if (!folderPath) {
    showToast("Seleziona una cartella da osservare");
    return;
  }
  if (d.outputMode === "custom" && !d.customOutputDir.trim()) {
    showToast("Seleziona una cartella di output personalizzata");
    return;
  }

  if (modal.mode === "edit" && modal.editingId) {
    const existing = state.watchFolders.find((r) => r.id === modal.editingId);
    if (existing) {
      existing.folderPath = folderPath;
      existing.enabled = d.enabled;
      existing.recursive = d.recursive;
      existing.filterCategory = d.filterCategory;
      existing.presetId = d.presetId;
      existing.targetFormat = d.targetFormat;
      existing.outputMode = d.outputMode;
      existing.customOutputDir = d.customOutputDir.trim();
      existing.autoConvert = d.autoConvert;
    }
  } else {
    state.watchFolders.push({
      id: `watch-${uid()}`,
      folderPath,
      enabled: d.enabled,
      recursive: d.recursive,
      filterCategory: d.filterCategory,
      presetId: d.presetId,
      targetFormat: d.targetFormat,
      outputMode: d.outputMode,
      customOutputDir: d.customOutputDir.trim(),
      autoConvert: d.autoConvert,
      processedCount: 0,
    });
  }

  const isEdit = modal.mode === "edit";
  closeWatchModal();
  renderApp();
  void syncWatchFoldersToBackend();
  showToast(isEdit ? "Watch Folder aggiornata" : "Watch Folder attivata");
}

function renderWatchModalContent(): void {
  const dialog = getWatchModalElement();
  const modal = state.watchModal;
  if (!dialog || !modal) return;
  const d = modal.draft;
  const isEdit = modal.mode === "edit";

  const allPresets = [...state.customPresets, ...QUICK_PRESETS];
  const compatiblePresets =
    d.filterCategory === "all"
      ? allPresets
      : allPresets.filter((p) => p.acceptCategories.includes(d.filterCategory as FileCategory));

  const formatOptions = getWatchFormatOptions(d.filterCategory);

  dialog.innerHTML = `
    <form class="preset-modal-form" method="dialog" novalidate>
      <header class="preset-modal-head">
        <div>
          <h2 class="preset-modal-title" id="watch-modal-title">
            ${isEdit ? "Modifica Watch Folder" : "Nuova Watch Folder"}
          </h2>
          <p class="preset-modal-sub">
            Monitora una cartella locale: solo i file nuovi aggiunti da ora in poi verranno elaborati.
          </p>
        </div>
        <button
          type="button"
          class="mini-icon-btn"
          data-wm-action="close"
          aria-label="Chiudi finestra"
          title="Chiudi (Esc)"
        >${ICONS.x}</button>
      </header>

      <div class="preset-modal-body">
        <div class="pm-field">
          <label class="pm-label" for="watch-folder-path">Cartella da osservare</label>
          <div class="wm-path-row">
            <input
              id="watch-folder-path"
              type="text"
              class="pm-input"
              placeholder="Es. C:\\Users\\...\\Desktop\\DaConvertire"
              value="${escapeHtml(d.folderPath)}"
              data-wm-input="folderPath"
              required
            />
            <button type="button" class="btn-fluent-secondary" data-wm-action="pick-folder">
              ${ICONS.folder}
              <span>Sfoglia</span>
            </button>
          </div>
        </div>

        <div class="pm-row-2">
          <div class="pm-field">
            <label class="pm-label" for="watch-filter-cat">Tipo di file</label>
            <select id="watch-filter-cat" class="adv-select" data-wm-select="filterCategory">
              <option value="all" ${d.filterCategory === "all" ? "selected" : ""}>Tutti i file supportati</option>
              ${PRESET_CATEGORIES.map(
                (cat) =>
                  `<option value="${cat}" ${d.filterCategory === cat ? "selected" : ""}>${escapeHtml(CATEGORY_META[cat].label)}</option>`
              ).join("")}
            </select>
          </div>

          <div class="pm-field">
            <label class="pm-label" for="watch-preset-select">Preset (opzionale)</label>
            <select id="watch-preset-select" class="adv-select" data-wm-select="presetId">
              <option value="" ${!d.presetId ? "selected" : ""}>Nessuno (scegli formato)</option>
              ${compatiblePresets
                .map(
                  (p) =>
                    `<option value="${escapeHtml(p.id)}" ${d.presetId === p.id ? "selected" : ""}>${escapeHtml(p.title)} (${escapeHtml(p.badge)})</option>`
                )
                .join("")}
            </select>
          </div>
        </div>

        ${
          !d.presetId
            ? `
          <div class="pm-field">
            <label class="pm-label" for="watch-target-fmt">Formato di destinazione</label>
            <select id="watch-target-fmt" class="adv-select" data-wm-select="targetFormat">
              <option value="auto" ${d.targetFormat === "auto" ? "selected" : ""}>Automatico (consigliato per tipo file)</option>
              ${formatOptions
                .map(
                  (f) =>
                    `<option value="${escapeHtml(f.id)}" ${d.targetFormat === f.id ? "selected" : ""}>${escapeHtml(f.label)} — ${escapeHtml(f.description)}</option>`
                )
                .join("")}
            </select>
          </div>
        `
            : ""
        }

        <div class="pm-field">
          <label class="pm-label" for="watch-output-mode">Destinazione file convertiti</label>
          <select id="watch-output-mode" class="adv-select" data-wm-select="outputMode">
            <option value="subfolder" ${d.outputMode === "subfolder" ? "selected" : ""}>Sottocartella /converted (consigliato)</option>
            <option value="same" ${d.outputMode === "same" ? "selected" : ""}>Stessa cartella (anti-loop attivo)</option>
            <option value="custom" ${d.outputMode === "custom" ? "selected" : ""}>Cartella personalizzata…</option>
          </select>
        </div>

        ${
          d.outputMode === "custom"
            ? `
          <div class="pm-field">
            <label class="pm-label" for="watch-custom-out">Cartella di output</label>
            <div class="wm-path-row">
              <input
                id="watch-custom-out"
                type="text"
                class="pm-input"
                placeholder="Scegli dove salvare i file convertiti"
                value="${escapeHtml(d.customOutputDir)}"
                data-wm-input="customOutputDir"
              />
              <button type="button" class="btn-fluent-secondary" data-wm-action="pick-output">
                ${ICONS.folder}
                <span>Sfoglia</span>
              </button>
            </div>
          </div>
        `
            : ""
        }

        <div class="pm-checks-stack">
          <label class="adv-checkbox-label">
            <input type="checkbox" ${d.autoConvert ? "checked" : ""} data-wm-check="autoConvert" />
            <span>Converti automaticamente appena arriva un nuovo file</span>
          </label>
          <label class="adv-checkbox-label">
            <input type="checkbox" ${d.recursive ? "checked" : ""} data-wm-check="recursive" />
            <span>Includi sottocartelle</span>
          </label>
          <label class="adv-checkbox-label">
            <input type="checkbox" ${d.enabled ? "checked" : ""} data-wm-check="enabled" />
            <span>Monitoraggio attivo subito</span>
          </label>
        </div>
      </div>

      <footer class="preset-modal-foot">
        <div class="pm-foot-left">
          ${
            isEdit && modal.editingId
              ? modal.confirmDelete
                ? `
                  <span class="pm-delete-confirm-label">Rimuovere questa Watch Folder?</span>
                  <button type="button" class="btn-modal-danger" data-wm-action="confirm-delete">Sì, rimuovi</button>
                  <button type="button" class="btn-modal-ghost" data-wm-action="cancel-delete">Annulla</button>
                `
                : `
                  <button type="button" class="btn-modal-danger-ghost" data-wm-action="ask-delete">
                    ${ICONS.trash}
                    <span>Rimuovi</span>
                  </button>
                `
              : ""
          }
        </div>
        <div class="pm-foot-right">
          <button type="button" class="btn-modal-ghost" data-wm-action="close">Annulla</button>
          <button type="submit" class="btn-fluent-primary">
            ${ICONS.check}
            <span>${isEdit ? "Salva modifiche" : "Attiva Watch Folder"}</span>
          </button>
        </div>
      </footer>
    </form>
  `;
}

function setupWatchModalDialog(): void {
  if (getWatchModalElement()) return;

  const dialog = document.createElement("dialog");
  dialog.id = "watch-modal";
  dialog.className = "preset-modal watch-modal";
  dialog.setAttribute("closedby", "any");
  dialog.setAttribute("aria-labelledby", "watch-modal-title");
  document.body.appendChild(dialog);

  dialog.addEventListener("close", () => {
    dialog.returnValue = "";
    state.watchModal = null;
  });

  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const isOutside = (ev: PointerEvent): boolean => {
      const r = dialog.getBoundingClientRect();
      return (
        ev.clientX < r.left ||
        ev.clientX > r.right ||
        ev.clientY < r.top ||
        ev.clientY > r.bottom
      );
    };
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (ev) => {
      pressedOutside = isOutside(ev);
    });
    dialog.addEventListener("pointerup", (ev) => {
      if (pressedOutside && isOutside(ev)) {
        dialog.close();
      }
      pressedOutside = false;
    });
  }

  dialog.addEventListener("submit", (ev) => {
    ev.preventDefault();
    saveWatchFromModal();
  });

  dialog.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target || !state.watchModal) return;
    const actionEl = target.closest<HTMLElement>("[data-wm-action]");
    if (!actionEl) return;
    const act = actionEl.dataset.wmAction;
    if (act === "close") {
      closeWatchModal();
    } else if (act === "pick-folder") {
      void pickWatchFolderPath("folderPath");
    } else if (act === "pick-output") {
      void pickWatchFolderPath("customOutputDir");
    } else if (act === "ask-delete") {
      state.watchModal.confirmDelete = true;
      renderWatchModalContent();
    } else if (act === "cancel-delete") {
      state.watchModal.confirmDelete = false;
      renderWatchModalContent();
    } else if (act === "confirm-delete" && state.watchModal.editingId) {
      deleteWatchFolder(state.watchModal.editingId);
    }
  });

  dialog.addEventListener("input", (ev) => {
    const target = ev.target as HTMLInputElement | null;
    if (!target || !state.watchModal) return;
    const key = target.dataset.wmInput;
    if (key === "folderPath") {
      state.watchModal.draft.folderPath = target.value;
    } else if (key === "customOutputDir") {
      state.watchModal.draft.customOutputDir = target.value;
    }
  });

  dialog.addEventListener("change", (ev) => {
    const target = ev.target as HTMLInputElement | HTMLSelectElement | null;
    if (!target || !state.watchModal) return;
    const d = state.watchModal.draft;

    const sel = target.dataset.wmSelect;
    if (sel === "filterCategory") {
      const nextCat = target.value as "all" | FileCategory;
      d.filterCategory = nextCat;
      if (d.presetId) {
        const p = findPresetById(d.presetId);
        if (
          p &&
          nextCat !== "all" &&
          !p.acceptCategories.includes(nextCat)
        ) {
          d.presetId = null;
        }
      }
      if (nextCat !== "all" && d.targetFormat !== "auto") {
        const opts = getTargetFormatsFor(nextCat, "");
        if (!opts.some((f) => f.id === d.targetFormat)) {
          d.targetFormat = opts[0]?.id ?? "auto";
        }
      }
      renderWatchModalContent();
      return;
    }
    if (sel === "presetId") {
      d.presetId = target.value || null;
      renderWatchModalContent();
      return;
    }
    if (sel === "targetFormat") {
      d.targetFormat = target.value;
      return;
    }
    if (sel === "outputMode") {
      d.outputMode = target.value as WatchOutputMode;
      renderWatchModalContent();
      return;
    }

    const chk = target.dataset.wmCheck;
    if (chk && target instanceof HTMLInputElement) {
      if (chk === "autoConvert") d.autoConvert = target.checked;
      if (chk === "recursive") d.recursive = target.checked;
      if (chk === "enabled") d.enabled = target.checked;
    }
  });
}

window.addEventListener("DOMContentLoaded", () => {
  renderApp();
  setupPresetModalDialog();
  setupWatchModalDialog();
  setupImagePreviewModalDialog();
  setupEnginesModalDialog();
  setupEventListeners();
  setupInstantTooltip();
  if (!isTauriRuntime()) {
    void loadHistoryFromStore(true);
  }
  void setupTauriNativeHooks();
});
