import type {
  AdvancedOptions,
  FileCategory,
  FormatOption,
  PresetDefinition,
} from "./types";

export const CATEGORY_META: Record<
  FileCategory,
  { label: string; shortLabel: string }
> = {
  image: { label: "Immagini", shortLabel: "Immagine" },
  video: { label: "Video", shortLabel: "Video" },
  audio: { label: "Audio", shortLabel: "Audio" },
  document: { label: "Documenti", shortLabel: "Documento" },
  data: { label: "Dati & Dev", shortLabel: "Dati" },
  archive: { label: "Archivi", shortLabel: "Archivio" },
  font: { label: "Font", shortLabel: "Font" },
  model3d: { label: "Modelli 3D", shortLabel: "3D" },
  unknown: { label: "Altro", shortLabel: "File" },
};

export const FORMAT_CATALOG: FormatOption[] = [
  // Images
  { id: "webp", label: "WEBP", category: "image", description: "Leggero e moderno per web", engine: "rust", popular: true },
  { id: "jpg", label: "JPG", category: "image", description: "Compatibilità universale foto", engine: "rust", popular: true },
  { id: "png", label: "PNG", category: "image", description: "Senza perdita, supporta trasparenza", engine: "rust", popular: true },
  { id: "avif", label: "AVIF", category: "image", description: "Compressione estrema nuova gen", engine: "rust", popular: true },
  { id: "ico", label: "ICO", category: "image", description: "Icona Windows / Favicon", engine: "rust" },
  { id: "bmp", label: "BMP", category: "image", description: "Bitmap non compresso", engine: "rust" },
  { id: "tiff", label: "TIFF", category: "image", description: "Alta fedeltà per stampa", engine: "rust" },
  { id: "gif", label: "GIF", category: "image", description: "Immagine o clip animata", engine: "ffmpeg" },

  // Video
  { id: "mp4", label: "MP4", category: "video", description: "H.264/H.265 universale", engine: "ffmpeg", popular: true },
  { id: "webm", label: "WEBM", category: "video", description: "Leggero per web & Discord", engine: "ffmpeg", popular: true },
  { id: "mkv", label: "MKV", category: "video", description: "Contenitore multi-traccia", engine: "ffmpeg" },
  { id: "mov", label: "MOV", category: "video", description: "QuickTime / Apple / Editing", engine: "ffmpeg" },
  { id: "avi", label: "AVI", category: "video", description: "Compatibilità legacy", engine: "ffmpeg" },

  // Audio
  { id: "mp3", label: "MP3", category: "audio", description: "Audio universale compatto", engine: "ffmpeg", popular: true },
  { id: "wav", label: "WAV", category: "audio", description: "Audio PCM non compresso", engine: "ffmpeg", popular: true },
  { id: "flac", label: "FLAC", category: "audio", description: "Lossless ad alta qualità", engine: "ffmpeg", popular: true },
  { id: "m4a", label: "M4A", category: "audio", description: "AAC ottimizzato Apple/mobile", engine: "ffmpeg" },
  { id: "ogg", label: "OGG", category: "audio", description: "Vorbis open-source", engine: "ffmpeg" },
  { id: "opus", label: "OPUS", category: "audio", description: "Massima efficienza vocale/web", engine: "ffmpeg" },

  // Documents
  { id: "pdf", label: "PDF", category: "document", description: "Documento portabile standard", engine: "soffice", popular: true },
  { id: "docx", label: "DOCX", category: "document", description: "Microsoft Word", engine: "pandoc", popular: true },
  { id: "md", label: "MD", category: "document", description: "Markdown pulito", engine: "pandoc", popular: true },
  { id: "html", label: "HTML", category: "document", description: "Pagina web standalone", engine: "pandoc" },
  { id: "txt", label: "TXT", category: "document", description: "Solo testo semplice", engine: "pandoc" },
  { id: "epub", label: "EPUB", category: "document", description: "E-book standard", engine: "pandoc" },

  // Data
  { id: "json", label: "JSON", category: "data", description: "Dati strutturati standard", engine: "rust", popular: true },
  { id: "yaml", label: "YAML", category: "data", description: "Configurazioni leggibili", engine: "rust", popular: true },
  { id: "toml", label: "TOML", category: "data", description: "Configurazione minimale", engine: "rust", popular: true },
  { id: "csv", label: "CSV", category: "data", description: "Tabella separata da virgole", engine: "rust", popular: true },
  { id: "xml", label: "XML", category: "data", description: "Markup strutturato", engine: "rust" },
  { id: "xlsx", label: "XLSX", category: "data", description: "Foglio di calcolo Excel", engine: "rust" },

  // Archives
  { id: "zip", label: "ZIP", category: "archive", description: "Archivio universale", engine: "rust", popular: true },
  { id: "7z", label: "7Z", category: "archive", description: "Compressione elevata 7-Zip", engine: "7z", popular: true },
  { id: "tar", label: "TAR", category: "archive", description: "Archivio Unix non compresso", engine: "rust" },
  { id: "gz", label: "TAR.GZ", category: "archive", description: "Archivio TAR compresso GZip", engine: "rust" },

  // Fonts
  { id: "woff2", label: "WOFF2", category: "font", description: "Webfont ultra-compresso", engine: "rust", popular: true },
  { id: "ttf", label: "TTF", category: "font", description: "TrueType Desktop", engine: "rust" },
  { id: "otf", label: "OTF", category: "font", description: "OpenType Pro", engine: "rust" },

  // 3D
  { id: "glb", label: "GLB", category: "model3d", description: "glTF binario moderno", engine: "rust", popular: true },
  { id: "obj", label: "OBJ", category: "model3d", description: "Mesh universale Wavefront", engine: "rust" },
  { id: "stl", label: "STL", category: "model3d", description: "Pronto per stampa 3D", engine: "rust" },
];

export const DEFAULT_ADVANCED_OPTIONS: AdvancedOptions = {
  outputMode: "same",
  customOutputDir: "",
  overwritePolicy: "suffix",
  filenameSuffix: "_converted",
  recursiveFolderImport: false,
  maxConcurrency: 0,
  imageQuality: 85,
  imageResizeMode: "original",
  imageMaxWidth: 1920,
  imageScalePercent: 75,
  stripMetadata: false,
  jpgBackground: "#ffffff",
  videoPreset: "balanced",
  videoResolution: "original",
  videoTargetMb: null,
  streamCopy: false,
  audioBitrate: "192k",
  mediaTrimStart: null,
  mediaTrimEnd: null,
  dataPrettyPrint: true,
  csvDelimiter: ",",
  pdfCompression: "balanced",
};

export const QUICK_PRESETS: PresetDefinition[] = [
  {
    id: "img-webp",
    title: "Immagini → WebP",
    subtitle: "Peso -70%, qualità 85%",
    badge: "WEBP",
    category: "image",
    acceptCategories: ["image"],
    targetFormat: "webp",
    icon: "image",
    optionsPatch: { imageQuality: 85, stripMetadata: true },
  },
  {
    id: "heic-jpg",
    title: "HEIC / PNG → JPG",
    subtitle: "Foto compatibili ovunque",
    badge: "JPG",
    category: "image",
    acceptCategories: ["image"],
    targetFormat: "jpg",
    icon: "image",
    optionsPatch: { imageQuality: 90 },
  },
  {
    id: "video-mp3",
    title: "Estrai Audio MP3",
    subtitle: "Da qualsiasi video, 192 kbps",
    badge: "MP3",
    category: "audio",
    acceptCategories: ["video", "audio"],
    targetFormat: "mp3",
    icon: "audio",
    optionsPatch: { audioBitrate: "192k" },
  },
  {
    id: "video-discord",
    title: "Video per Discord",
    subtitle: "MP4 ottimizzato < 10 MB",
    badge: "<10MB",
    category: "video",
    acceptCategories: ["video"],
    targetFormat: "mp4",
    icon: "video",
    optionsPatch: { videoTargetMb: 9.5, videoResolution: "720p", videoPreset: "balanced" },
  },
  {
    id: "video-gif",
    title: "Video → GIF",
    subtitle: "Clip animata pronta da condividere",
    badge: "GIF",
    category: "video",
    acceptCategories: ["video"],
    targetFormat: "gif",
    icon: "video",
    optionsPatch: { videoResolution: "480p" },
  },
  {
    id: "data-json",
    title: "Dati → JSON / YAML",
    subtitle: "CSV, YAML, TOML, XML istantanei",
    badge: "JSON",
    category: "data",
    acceptCategories: ["data"],
    targetFormat: "json",
    icon: "data",
    optionsPatch: { dataPrettyPrint: true },
  },
];

export function getFormatById(id: string): FormatOption | undefined {
  return FORMAT_CATALOG.find((f) => f.id === id);
}

export function getTargetFormatsFor(
  sourceCategory: FileCategory,
  sourceFormat: string
): FormatOption[] {
  const src = sourceFormat.toLowerCase();
  let targets: FormatOption[] = [];

  switch (sourceCategory) {
    case "image":
      targets = FORMAT_CATALOG.filter(
        (f) => f.category === "image" || f.id === "pdf"
      );
      break;
    case "video":
      targets = FORMAT_CATALOG.filter(
        (f) =>
          f.category === "video" ||
          f.category === "audio" ||
          f.id === "gif"
      );
      break;
    case "audio":
      targets = FORMAT_CATALOG.filter((f) => f.category === "audio");
      break;
    case "document":
      targets = FORMAT_CATALOG.filter(
        (f) =>
          f.category === "document" ||
          f.id === "png" ||
          f.id === "jpg"
      ).map((f) => {
        if (src !== "pdf" && (f.id === "png" || f.id === "jpg")) {
          return { ...f, multiHopVia: "PDF" };
        }
        return f;
      });
      break;
    case "data":
      targets = FORMAT_CATALOG.filter((f) => f.category === "data");
      break;
    case "archive":
      targets = FORMAT_CATALOG.filter((f) => f.category === "archive");
      break;
    case "font":
      targets = FORMAT_CATALOG.filter((f) => f.category === "font");
      break;
    case "model3d":
      targets = FORMAT_CATALOG.filter((f) => f.category === "model3d");
      break;
    default:
      targets = FORMAT_CATALOG.filter((f) => f.popular);
      break;
  }

  // Allow same-format target for re-compression/resize on image, video, audio, pdf
  const recompressible = new Set(["jpg", "png", "webp", "avif", "mp4", "mkv", "mov", "webm", "mp3", "pdf"]);
  return targets.filter((f) => f.id !== src || recompressible.has(src));
}

export function getDefaultTargetFormat(
  sourceCategory: FileCategory,
  sourceFormat: string
): string {
  const src = sourceFormat.toLowerCase();
  const preferredMap: Record<string, string> = {
    heic: "jpg",
    png: "webp",
    jpg: "webp",
    webp: "png",
    avif: "png",
    bmp: "png",
    tiff: "png",
    svg: "png",
    psd: "png",
    mov: "mp4",
    mkv: "mp4",
    avi: "mp4",
    webm: "mp4",
    mp4: "webm",
    wav: "mp3",
    flac: "mp3",
    m4a: "mp3",
    ogg: "mp3",
    mp3: "wav",
    docx: "pdf",
    doc: "pdf",
    pptx: "pdf",
    md: "pdf",
    html: "pdf",
    txt: "pdf",
    pdf: "png",
    json: "yaml",
    yaml: "json",
    toml: "json",
    xml: "json",
    csv: "json",
    xlsx: "csv",
    zip: "7z",
    "7z": "zip",
    rar: "zip",
    tar: "zip",
    gz: "zip",
    ttf: "woff2",
    otf: "woff2",
    obj: "glb",
    fbx: "glb",
    stl: "glb",
  };

  if (preferredMap[src]) {
    return preferredMap[src];
  }
  const available = getTargetFormatsFor(sourceCategory, src);
  return available[0]?.id ?? "pdf";
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, exp);
  return `${val >= 100 || exp === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[exp]}`;
}

export function formatTimecode(secs: number): string {
  if (!Number.isFinite(secs) || secs < 0) return "00:00";
  const rounded = Math.round(secs * 10) / 10;
  const whole = Math.floor(rounded);
  const tenths = Math.round((rounded - whole) * 10);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  const base = h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  return tenths > 0 ? `${base}.${tenths}` : base;
}

export function describePipeline(
  sourceFormat: string,
  targetFormat: string,
  category: FileCategory,
  options: AdvancedOptions
): string {
  const src = sourceFormat.toUpperCase() || "FILE";
  const tgt = targetFormat.toUpperCase();
  const targetObj = getTargetFormatsFor(category, sourceFormat).find(
    (f) => f.id === targetFormat
  );
  const route = targetObj?.multiHopVia
    ? `${src} → ${targetObj.multiHopVia} → ${tgt}`
    : `${src} → ${tgt}`;

  if (category === "image") {
    if (targetFormat === "pdf") {
      return `${route}  ·  Compressione PDF ${options.pdfCompression}`;
    }
    const isLossyImg = ["jpg", "webp", "avif", "heic"].includes(targetFormat);
    const parts: string[] = [];
    if (isLossyImg) {
      parts.push(`Qualità ${options.imageQuality}%`);
    } else {
      parts.push("Lossless");
    }
    if (options.imageResizeMode === "maxWidth") {
      parts.push(`Max ${options.imageMaxWidth}px`);
    } else if (options.imageResizeMode === "scale") {
      parts.push(`Scala ${options.imageScalePercent}%`);
    }
    if (options.stripMetadata) parts.push("EXIF rimossi");
    return `${route}  ·  ${parts.join(" · ")}`;
  }

  if (category === "video" || category === "audio") {
    const parts: string[] = [];
    if (targetObj?.category === "audio") {
      if (targetFormat === "wav" || targetFormat === "flac") {
        parts.push("Audio Lossless");
      } else {
        parts.push(`Audio ${options.audioBitrate}`);
      }
      if (options.stripMetadata) parts.push("Tag rimossi");
    } else if (targetFormat === "gif") {
      parts.push("GIF palette 256");
      if (options.videoResolution !== "original") {
        parts.push(options.videoResolution);
      }
    } else if (options.streamCopy) {
      parts.push("Stream Copy (senza ricodifica)");
    } else {
      parts.push(`Preset ${options.videoPreset}`);
      if (options.videoResolution !== "original") {
        parts.push(options.videoResolution);
      }
      parts.push(`Audio ${options.audioBitrate}`);
      if (options.videoTargetMb) {
        parts.push(`Target ≤ ${options.videoTargetMb} MB`);
      }
    }
    if (options.mediaTrimStart != null || options.mediaTrimEnd != null) {
      const s = options.mediaTrimStart != null ? formatTimecode(options.mediaTrimStart) : "00:00";
      const e = options.mediaTrimEnd != null ? formatTimecode(options.mediaTrimEnd) : "fine";
      parts.push(`✂ ${s}–${e}`);
    }
    return `${route}  ·  ${parts.join(" · ")}`;
  }

  if (category === "data") {
    const parts = [options.dataPrettyPrint ? "Formattato" : "Compatto"];
    if (targetFormat === "csv" || sourceFormat === "csv") {
      const sepLabel =
        options.csvDelimiter === ";"
          ? "punto e virgola"
          : options.csvDelimiter === "\t"
          ? "tab"
          : "virgola";
      parts.push(`CSV (${sepLabel})`);
    }
    return `${route}  ·  ${parts.join(" · ")}`;
  }

  if (targetFormat === "pdf") {
    return `${route}  ·  Compressione ${options.pdfCompression}`;
  }

  return route;
}
