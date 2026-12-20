/**
 * Chat media attach helpers — file picker + clipboard paste share one path.
 */

const MEDIA_MIME = /^(image|video)\//;
const MEDIA_EXT = /\.(png|jpe?g|gif|webp|heic|bmp|tiff?|mp4|mov|webm|m4v)$/i;
const VIDEO_EXT = /\.(mp4|mov|webm|m4v)$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|heic|bmp|tiff?)$/i;

let attachSeq = 0;

/** Prefer MIME subtype; fall back to filename extension. */
export function mediaFormatFromFile(file) {
  const mime = String(file?.type || "").toLowerCase().split(";")[0].trim();
  if (MEDIA_MIME.test(mime)) {
    const sub = mime.split("/")[1] || "";
    if (sub === "jpeg") return "jpg";
    if (sub === "quicktime") return "mov";
    if (sub.startsWith("x-")) return sub.slice(2) || "bin";
    if (sub) return sub;
  }
  const name = String(file?.name || "");
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  if (ext === "jpeg") return "jpg";
  return ext || "bin";
}

/** "image" | "video" | "file" for pending composer preview. */
export function mediaKindFromFile(file) {
  const type = String(file?.type || "").toLowerCase();
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("image/")) return "image";
  const name = String(file?.name || "");
  if (VIDEO_EXT.test(name)) return "video";
  if (IMAGE_EXT.test(name)) return "image";
  return "file";
}

export function isChatMediaFile(file) {
  if (!file) return false;
  const type = String(file.type || "").toLowerCase();
  if (MEDIA_MIME.test(type)) return true;
  return MEDIA_EXT.test(String(file.name || ""));
}

/** Any non-empty File/Blob is attachable (photos, videos, docs). */
export function isChatAttachFile(file) {
  if (!file) return false;
  if (typeof file.size === "number" && file.size <= 0) return false;
  return true;
}

/**
 * First image/video File on a paste/drop DataTransfer, or null.
 * Checks items (typed clipboard) then files.
 */
export function mediaFileFromClipboard(clipboardData) {
  if (!clipboardData) return null;
  const items = clipboardData.items;
  if (items?.length) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || item.kind !== "file") continue;
      if (!MEDIA_MIME.test(String(item.type || "").toLowerCase())) continue;
      const file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
      if (file && isChatMediaFile(file)) return file;
    }
  }
  const files = clipboardData.files;
  if (files?.length) {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (isChatMediaFile(file)) return file;
    }
  }
  return null;
}

/** All attachable Files from a file-input / drop FileList. */
export function attachFilesFromList(fileList) {
  const out = [];
  if (!fileList?.length) return out;
  for (let i = 0; i < fileList.length; i += 1) {
    const file = fileList[i];
    if (isChatAttachFile(file)) out.push(file);
  }
  return out;
}

/**
 * Stage a File for the composer strip.
 * @returns {{ id: string, file: File, name: string, kind: string, mime: string, previewUrl: string|null }}
 */
export function createPendingAttachment(file) {
  const kind = mediaKindFromFile(file);
  const mime = String(file.type || "").split(";")[0].trim()
    || (kind === "image" ? "image/png" : kind === "video" ? "video/mp4" : "application/octet-stream");
  const name = String(file.name || "").trim()
    || (kind === "image" ? `paste.${mediaFormatFromFile(file)}` : `file.${mediaFormatFromFile(file)}`);
  const id = `att-${Date.now()}-${attachSeq += 1}`;
  const previewUrl = kind === "image" ? URL.createObjectURL(file) : null;
  return { id, file, name, kind, mime, previewUrl };
}

export function revokePendingAttachment(item) {
  if (item?.previewUrl) {
    try {
      URL.revokeObjectURL(item.previewUrl);
    } catch {
      // ignore
    }
  }
}

export function revokePendingAttachments(items) {
  for (const item of items || []) revokePendingAttachment(item);
}

/** Path + query for a binary attachment upload. */
export function attachmentUploadUrl(sessionId, filename) {
  const base = `/api/sessions/${encodeURIComponent(sessionId)}/attachments`;
  const name = String(filename || "file").trim() || "file";
  return `${base}?filename=${encodeURIComponent(name)}`;
}

/** Fetch init for posting a raw attachment Blob. */
export function attachmentUploadInit(file) {
  const mime = String(file?.type || "").split(";")[0].trim() || "application/octet-stream";
  return {
    method: "POST",
    headers: {
      "Content-Type": mime,
    },
    body: file,
  };
}

/** Append uploaded paths to the user prompt so the agent can open them. */
export function composeMessageWithAttachments(text, uploaded) {
  const body = String(text || "").trim();
  const files = Array.isArray(uploaded) ? uploaded.filter((u) => u?.relativePath || u?.path) : [];
  if (!files.length) return body;
  const lines = files.map((u) => {
    const rel = String(u.relativePath || u.path || "").trim();
    const name = String(u.name || "").trim();
    return name && name !== rel ? `- ${rel} (${name})` : `- ${rel}`;
  });
  const block = `Attached files (in the project workspace):\n${lines.join("\n")}`;
  if (!body) return block;
  return `${body}\n\n${block}`;
}

/** Typed draft + transcript + uploaded files as one user message. */
export function composeVoiceMessage({ transcript = "", draft = "", uploaded = [] } = {}) {
  const spoken = String(transcript || "").trim();
  const typed = String(draft || "").trim();
  const body = [typed, spoken].filter(Boolean).join("\n\n");
  return composeMessageWithAttachments(body, uploaded);
}
