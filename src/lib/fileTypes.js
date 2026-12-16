// Upload type checks. The type is detected from the file's first bytes, not from the
// name or the browser-supplied MIME type, so a renamed file cannot slip through.
const fs = require("fs/promises");
const env = require("../config/env");

const MB = 1024 * 1024;

/** Allowed types: detected MIME type -> kind, file extension and size limit. */
const TYPES = {
  "video/mp4": { kind: "video", ext: "mp4" },
  "video/quicktime": { kind: "video", ext: "mov" },
  "video/webm": { kind: "video", ext: "webm" },
  "application/pdf": { kind: "document", ext: "pdf" },
  "text/vtt": { kind: "caption", ext: "vtt" },
  "image/png": { kind: "image", ext: "png" },
  "image/jpeg": { kind: "image", ext: "jpg" },
  "image/webp": { kind: "image", ext: "webp" },
};

const LIMITS = {
  video: env.MAX_VIDEO_UPLOAD_MB * MB,
  document: env.MAX_DOCUMENT_UPLOAD_MB * MB,
  caption: 2 * MB,
  image: 10 * MB,
};

/** Evidence answers (photos and videos of a completed task) uploaded by students. */
const EVIDENCE_LIMITS = { image: 15 * MB, video: env.MAX_EVIDENCE_VIDEO_MB * MB };
const MAX_EVIDENCE_BYTES = Math.max(...Object.values(EVIDENCE_LIMITS));
/** Most photos and videos one evidence answer may have. */
const MAX_EVIDENCE_FILES = 5;
/** What the student app shows next to an evidence question. */
const EVIDENCE_RULES = {
  maxFiles: MAX_EVIDENCE_FILES,
  maxImageMb: Math.floor(EVIDENCE_LIMITS.image / MB),
  maxVideoMb: Math.floor(EVIDENCE_LIMITS.video / MB),
};

/** Largest file any kind allows; the upload parser stops reading beyond this. */
const MAX_UPLOAD_BYTES = Math.max(...Object.values(LIMITS));

/** Detects the MIME type from the file signature, or returns null if it isn't allowed. */
function sniff(buf) {
  const ascii = (start, end) => buf.subarray(start, end).toString("latin1");
  if (ascii(0, 5) === "%PDF-") return "application/pdf";
  if (buf[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "video/webm";
  if (ascii(4, 8) === "ftyp") return ascii(8, 12) === "qt  " ? "video/quicktime" : "video/mp4";
  // WebVTT: optional UTF-8 BOM, then "WEBVTT" followed by space, tab or newline.
  const text = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? ascii(3, 10) : ascii(0, 7);
  if (/^WEBVTT(\s|$)/.test(text)) return "text/vtt";
  return null;
}

/** Reads the start of an uploaded file and returns { mimeType, kind, ext, maxBytes } or null. */
async function detectFileType(filePath) {
  const handle = await fs.open(filePath, "r");
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    const mimeType = sniff(buf.subarray(0, bytesRead));
    if (!mimeType) return null;
    const type = TYPES[mimeType];
    return { mimeType, ...type, maxBytes: LIMITS[type.kind] };
  } finally {
    await handle.close();
  }
}

module.exports = { detectFileType, MAX_UPLOAD_BYTES, LIMITS, TYPES, EVIDENCE_LIMITS, MAX_EVIDENCE_BYTES, MAX_EVIDENCE_FILES, EVIDENCE_RULES };
