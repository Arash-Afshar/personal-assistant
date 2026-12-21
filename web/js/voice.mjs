/**
 * Chat voice capture — mirrors iOS VoiceRecorder + /api/sessions/.../voice.
 * Live mic when the page is a secure context; callers can fall back to an
 * audio file pick on Tailscale http://100.x where getUserMedia is blocked.
 *
 * Holds a screen Wake Lock for the whole take so phones don’t dim/lock mid-sentence.
 * The lock is requested before getUserMedia so Safari still has a user gesture.
 *
 * Uploads send the raw audio Blob (not base64 JSON) so long takes stay small.
 * Bitrate is speech-oriented (~24 kb/s) to maximize duration for a given size.
 */

import { createScreenWakeLock } from "./wake-lock.mjs";

const MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
];

/** Speech-friendly target; Opus will encode lower when the content is quiet. */
const SPEECH_BITS_PER_SECOND = 24_000;

export function canRecordLive(globals = globalThis) {
  return !!(
    globals.isSecureContext
    && globals.MediaRecorder
    && globals.navigator?.mediaDevices?.getUserMedia
  );
}

export function preferredMimeType(globals = globalThis) {
  const MR = globals.MediaRecorder;
  if (!MR?.isTypeSupported) return "";
  for (const mime of MIME_CANDIDATES) {
    if (MR.isTypeSupported(mime)) return mime;
  }
  return "";
}

/** Map MediaRecorder / file MIME or name to the bridge `format` field. */
export function formatFromMimeOrName(mimeOrName) {
  const raw = String(mimeOrName || "").trim().toLowerCase();
  if (!raw) return "webm";
  const base = raw.includes("/") ? raw.split(";")[0].trim() : raw;
  if (base.includes("webm") || base.endsWith(".webm")) return "webm";
  if (base.includes("ogg") || base.includes("opus") || base.endsWith(".ogg") || base.endsWith(".oga")) {
    return "ogg";
  }
  if (base.includes("mp4") || base.includes("m4a") || base.includes("aac") || base.endsWith(".m4a") || base.endsWith(".mp4")) {
    return "m4a";
  }
  if (base.includes("mpeg") || base.includes("mp3") || base.endsWith(".mp3")) return "mp3";
  if (base.includes("wav") || base.endsWith(".wav")) return "wav";
  if (base.includes("caf") || base.endsWith(".caf")) return "caf";
  const ext = base.includes(".") ? base.split(".").pop() : "";
  return ext || "webm";
}

/** Content-Type for a raw voice POST. */
export function contentTypeForFormat(format, fallbackMime = "") {
  const fmt = String(format || "").trim().toLowerCase();
  if (fmt === "webm") return "audio/webm";
  if (fmt === "ogg" || fmt === "oga" || fmt === "opus") return "audio/ogg";
  if (fmt === "m4a" || fmt === "mp4" || fmt === "aac") return "audio/mp4";
  if (fmt === "mp3" || fmt === "mpeg") return "audio/mpeg";
  if (fmt === "wav") return "audio/wav";
  if (fmt === "caf") return "audio/x-caf";
  const mime = String(fallbackMime || "").split(";")[0].trim();
  return mime.startsWith("audio/") ? mime : "application/octet-stream";
}

/** Path + query for a binary voice upload. */
export function voiceUploadUrl(path, format) {
  const base = String(path || "");
  const fmt = String(format || "webm").trim() || "webm";
  const join = base.includes("?") ? "&" : "?";
  return `${base}${join}format=${encodeURIComponent(fmt)}`;
}

/** Fetch init for posting a raw audio Blob. */
export function voiceUploadInit(blob, format) {
  const fmt = format || formatFromMimeOrName(blob?.type);
  return {
    method: "POST",
    headers: {
      "Content-Type": contentTypeForFormat(fmt, blob?.type),
    },
    body: blob,
  };
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error("Could not read audio"));
    reader.readAsDataURL(blob);
  });
}

/** @returns {Promise<{ blob: Blob, format: string }>} */
export async function audioFileToPayload(file) {
  const format = formatFromMimeOrName(file.type || file.name);
  return { blob: file, format, name: file.name || `voice.${format}` };
}

export class VoiceRecorder {
  constructor(globals = globalThis) {
    this.globals = globals;
    this._stream = null;
    this._recorder = null;
    this._chunks = [];
    this._mime = "";
    this._stopped = null;
    this._wake = createScreenWakeLock(globals);
  }

  get isRecording() {
    return this._recorder?.state === "recording";
  }

  async start() {
    if (this.isRecording) return;
    if (!canRecordLive(this.globals)) {
      throw new Error("Microphone needs a secure page (HTTPS or localhost).");
    }
    // Kick off Wake Lock in this turn (before any await) so iOS/Safari still
    // treat it as part of the mic tap’s user gesture.
    void this._wake.setActive(true);
    const mime = preferredMimeType(this.globals);
    try {
      const stream = await this.globals.navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
        video: false,
      });
      this._stream = stream;
      this._chunks = [];
      this._mime = mime;
      const options = mime
        ? { mimeType: mime, audioBitsPerSecond: SPEECH_BITS_PER_SECOND }
        : { audioBitsPerSecond: SPEECH_BITS_PER_SECOND };
      let recorder;
      try {
        recorder = new this.globals.MediaRecorder(stream, options);
      } catch {
        recorder = new this.globals.MediaRecorder(stream);
      }
      this._mime = recorder.mimeType || mime || "audio/webm";
      this._stopped = new Promise((resolve) => {
        recorder.ondataavailable = (event) => {
          if (event.data?.size) this._chunks.push(event.data);
        };
        recorder.onstop = () => {
          const blob = new Blob(this._chunks, { type: this._mime || "audio/webm" });
          this._teardownStream();
          this._recorder = null;
          resolve(blob.size ? blob : null);
        };
        recorder.onerror = () => {
          this._teardownStream();
          this._recorder = null;
          resolve(null);
        };
      });
      this._recorder = recorder;
      recorder.start(250);
    } catch (error) {
      this._teardownStream();
      void this._wake.setActive(false);
      throw error;
    }
  }

  /** Stop and return recorded Blob, or null. */
  async stop() {
    try {
      if (!this._recorder || this._recorder.state === "inactive") {
        this._teardownStream();
        return null;
      }
      const pending = this._stopped;
      this._recorder.stop();
      return pending;
    } finally {
      void this._wake.setActive(false);
    }
  }

  /** Stop without returning audio. */
  stopDiscarding() {
    try {
      if (!this._recorder || this._recorder.state === "inactive") {
        this._teardownStream();
        return;
      }
      this._chunks = [];
      const rec = this._recorder;
      rec.ondataavailable = null;
      rec.onstop = () => {
        this._teardownStream();
        this._recorder = null;
      };
      try {
        rec.stop();
      } catch {
        this._teardownStream();
        this._recorder = null;
      }
    } finally {
      void this._wake.setActive(false);
    }
  }

  _teardownStream() {
    if (this._stream) {
      for (const track of this._stream.getTracks()) track.stop();
      this._stream = null;
    }
  }
}
