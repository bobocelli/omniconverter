export type FileCategory =
  | "image"
  | "video"
  | "audio"
  | "document"
  | "data"
  | "archive"
  | "font"
  | "model3d"
  | "unknown";

export type ThemeMode = "dark" | "light";

export type QueueStatus = "ready" | "queued" | "converting" | "done" | "error";

export interface FileInfo {
  path: string;
  name: string;
  stem: string;
  extension: string;
  detectedFormat: string;
  category: FileCategory;
  sizeBytes: number;
  parentDir: string;
  exists: boolean;
  previewDataUrl: string | null;
  durationSecs?: number | null;
}

export interface FormatOption {
  id: string;
  label: string;
  category: FileCategory;
  description: string;
  engine: "rust" | "ffmpeg" | "pandoc" | "magick" | "soffice" | "7z";
  popular?: boolean;
  multiHopVia?: string;
}

export interface PresetDefinition {
  id: string;
  title: string;
  subtitle: string;
  badge: string;
  category: FileCategory;
  acceptCategories: FileCategory[];
  targetFormat: string;
  icon: string;
  optionsPatch: Partial<AdvancedOptions>;
  isCustom?: boolean;
}

export interface AdvancedOptions {
  // General / Output
  outputMode: "same" | "custom";
  customOutputDir: string;
  overwritePolicy: "suffix" | "overwrite" | "skip";
  filenameSuffix: string;
  recursiveFolderImport: boolean;
  maxConcurrency: number;
  // Image
  imageQuality: number;
  imageResizeMode: "original" | "maxWidth" | "scale";
  imageMaxWidth: number;
  imageScalePercent: number;
  stripMetadata: boolean;
  jpgBackground: string;
  // Video & Audio
  videoPreset: "fast" | "balanced" | "quality";
  videoResolution: "original" | "2160p" | "1080p" | "720p" | "480p";
  videoTargetMb: number | null;
  streamCopy: boolean;
  audioBitrate: "128k" | "192k" | "256k" | "320k";
  mediaTrimStart: number | null;
  mediaTrimEnd: number | null;
  // Data & Docs
  dataPrettyPrint: boolean;
  csvDelimiter: "," | ";" | "\t";
  pdfCompression: "none" | "balanced" | "strong";
}

export interface ConvertResult {
  outputPath: string;
  inputBytes: number;
  outputBytes: number;
  elapsedMs: number;
  skipped: boolean;
  engineUsed: string;
}

export interface ImageComparisonPreview {
  beforeDataUrl: string;
  afterDataUrl: string;
  origWidth: number;
  origHeight: number;
  outWidth: number;
  outHeight: number;
  origBytes: number;
  outBytes: number;
  targetFormat: string;
  previewNote: string | null;
}

export interface QueueItem {
  id: string;
  file: FileInfo;
  targetFormat: string;
  status: QueueStatus;
  progress: number;
  activePresetId: string | null;
  optionsOverride?: Partial<AdvancedOptions>;
  source?: "clipboard" | "watch";
  watchRuleId?: string;
  errorMessage?: string;
  outputPath?: string;
  outputBytes?: number;
  elapsedMs?: number;
  skipped?: boolean;
}

export type WatchOutputMode = "subfolder" | "same" | "custom";

export interface WatchFolderRule {
  id: string;
  folderPath: string;
  enabled: boolean;
  recursive: boolean;
  filterCategory: "all" | FileCategory;
  presetId: string | null;
  targetFormat: string;
  outputMode: WatchOutputMode;
  customOutputDir: string;
  autoConvert: boolean;
  processedCount: number;
}

export type EngineSource = "native" | "managed" | "custom" | "system";

export interface EngineStatus {
  id: string;
  name: string;
  available: boolean;
  version: string | null;
  role: string;
  source?: EngineSource | null;
  resolvedPath?: string | null;
  supportsPortable?: boolean;
  managedInstalled?: boolean;
  officialUrl?: string | null;
}

export interface EngineInstallProgress {
  engineId: string;
  stage:
    | "preparing"
    | "downloading"
    | "extracting"
    | "verifying"
    | "installing"
    | "done"
    | "cancelled"
    | "error";
  percent: number | null;
  message: string;
}

export interface SystemCapabilities {
  os: string;
  arch: string;
  cpuCount?: number;
  defaultClipboardOutputDir?: string | null;
  packageManager?: "winget" | "brew" | null;
  engines: EngineStatus[];
}

export type HistoryStatus = "done" | "skipped" | "error";

export type HistorySource = "manual" | "clipboard" | "watch";

export interface HistoryEntry {
  id: string;
  timestampMs: number;
  fileName: string;
  inputPath: string;
  outputPath?: string | null;
  sourceFormat: string;
  targetFormat: string;
  category: FileCategory;
  status: HistoryStatus;
  inputBytes: number;
  outputBytes?: number | null;
  elapsedMs?: number | null;
  engineUsed?: string | null;
  source?: HistorySource | null;
  presetTitle?: string | null;
  errorMessage?: string | null;
  optionsOverride?: Partial<AdvancedOptions> | null;
  outputExists?: boolean;
  inputExists?: boolean;
}
