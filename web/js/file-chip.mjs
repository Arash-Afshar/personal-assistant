/**
 * In-app handling for agent download chips.
 *
 * On iOS standalone / mobile Safari, navigating to an image URL leaves the PWA
 * stuck on a system preview with no back path into chat. Keep images inside PA
 * and download other files via blob URLs without leaving the document.
 */

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|heic|svg)$/i;

let openPreview = null;

export function isImageDelivery(name = "", mime = "") {
  const type = String(mime || "").toLowerCase();
  if (type.startsWith("image/")) return true;
  return IMAGE_RE.test(String(name || ""));
}

function revokeLater(url) {
  if (!url || !url.startsWith("blob:")) return;
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }, 60_000);
}

async function fetchDeliveryBlob(url) {
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const blob = await res.blob();
  const type = blob.type || res.headers.get("content-type") || "";
  return { blob, type };
}

function triggerBlobDownload(blob, name) {
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = name || "download";
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  revokeLater(objectUrl);
}

async function shareOrDownload(blob, name, mime) {
  const fileName = name || "download";
  const type = mime || blob.type || "application/octet-stream";
  const nav = typeof navigator !== "undefined" ? navigator : null;
  if (nav?.canShare && nav.share) {
    try {
      const file = new File([blob], fileName, { type });
      if (nav.canShare({ files: [file] })) {
        await nav.share({ files: [file], title: fileName });
        return;
      }
    } catch (err) {
      if (err?.name === "AbortError") return;
      // Fall through to download.
    }
  }
  triggerBlobDownload(blob, fileName);
}

function ensurePreviewRoot() {
  let root = document.getElementById("pa-file-preview");
  if (root) return root;
  root = document.createElement("div");
  root.id = "pa-file-preview";
  root.className = "file-preview";
  root.hidden = true;
  root.innerHTML =
    `<div class="file-preview-bar">` +
      `<button type="button" class="file-preview-close" data-file-preview-close>Close</button>` +
      `<span class="file-preview-title" data-file-preview-title></span>` +
      `<button type="button" class="file-preview-share" data-file-preview-share>Save</button>` +
    `</div>` +
    `<div class="file-preview-body" data-file-preview-body></div>`;
  document.body.appendChild(root);
  root.addEventListener("click", (event) => {
    const t = event.target.closest("[data-file-preview-close],[data-file-preview-share]");
    if (!t) return;
    if (t.matches("[data-file-preview-close]")) {
      closeFilePreview();
      return;
    }
    if (t.matches("[data-file-preview-share]") && openPreview) {
      void shareOrDownload(openPreview.blob, openPreview.name, openPreview.mime);
    }
  });
  return root;
}

export function closeFilePreview() {
  const root = document.getElementById("pa-file-preview");
  if (root) {
    root.hidden = true;
    const body = root.querySelector("[data-file-preview-body]");
    if (body) body.innerHTML = "";
  }
  if (openPreview?.objectUrl) revokeLater(openPreview.objectUrl);
  openPreview = null;
}

function showImagePreview({ blob, name, mime }) {
  const root = ensurePreviewRoot();
  const title = root.querySelector("[data-file-preview-title]");
  const body = root.querySelector("[data-file-preview-body]");
  if (openPreview?.objectUrl) revokeLater(openPreview.objectUrl);
  const objectUrl = URL.createObjectURL(blob);
  openPreview = { blob, name, mime, objectUrl };
  if (title) title.textContent = name || "Image";
  if (body) {
    body.innerHTML = `<img class="file-preview-img" src="${objectUrl}" alt="">`;
  }
  root.hidden = false;
}

/**
 * Handle a download-chip click. Always prevents leaving the PA document.
 * @returns {Promise<boolean>} true if handled
 */
export async function handleFileChipClick(event, chip) {
  if (!chip) return false;
  const url = chip.getAttribute("href");
  if (!url || url === "#") return false;
  event.preventDefault();
  event.stopPropagation();

  const name = chip.getAttribute("download") || chip.dataset.name || "download";
  const mime = chip.dataset.mime || "";
  const wantImage = isImageDelivery(name, mime);

  try {
    const { blob, type } = await fetchDeliveryBlob(url);
    const resolvedMime = type || mime;
    if (wantImage || isImageDelivery(name, resolvedMime)) {
      showImagePreview({ blob, name, mime: resolvedMime });
      return true;
    }
    await shareOrDownload(blob, name, resolvedMime);
    return true;
  } catch (err) {
    console.warn("file chip failed", err);
    // Last resort: allow the browser to try the original href.
    window.location.assign(url);
    return true;
  }
}
