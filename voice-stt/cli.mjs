#!/usr/bin/env node
/**
 * PA local STT CLI — same stack as t3code (transcribe-cpp + GGUF).
 *
 * Usage: node cli.mjs <audio-path>
 * Env:   PA_VOICE_MODEL  absolute path to .gguf (required unless --model)
 *
 * Prints one JSON line: { "ok": true, "text": "…" } | { "ok": false, "error": "…" }
 */
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";
import { TranscribeModel } from "transcribe-cpp";

const SAMPLE_RATE = 16_000;

function fail(msg, code = 1) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(msg) }) + "\n");
  process.exit(code);
}

function parseArgs(argv) {
  let model = process.env.PA_VOICE_MODEL || "";
  let audio = "";
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--model" && argv[i + 1]) {
      model = argv[++i];
      continue;
    }
    if (!audio) audio = a;
  }
  return { model, audio };
}

function wavToPcmF32(buf) {
  if (buf.toString("ascii", 0, 4) !== "RIFF") {
    throw new Error("not a WAV file");
  }
  let offset = 12;
  let dataOffset = -1;
  let dataSize = 0;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bits = buf.readUInt16LE(offset + 22);
    } else if (id === "data") {
      dataOffset = offset + 8;
      dataSize = size;
      break;
    }
    offset += 8 + size + (size & 1);
  }
  if (dataOffset < 0) throw new Error("WAV missing data chunk");
  if (bits !== 16) throw new Error(`need 16-bit PCM WAV, got ${bits}-bit`);
  // Never trust the header's dataSize: clamp to bytes actually present so
  // a crafted header cannot force a huge allocation (OOM) in the CLI.
  const safeDataSize = Math.min(dataSize, Math.max(0, buf.length - dataOffset));
  const frames = Math.floor(safeDataSize / 2 / Math.max(channels, 1));
  const out = new Float32Array(frames);
  const view = new DataView(buf.buffer, buf.byteOffset + dataOffset, safeDataSize);
  for (let i = 0, o = 0; o < frames; i += channels, o++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += view.getInt16((i + c) * 2, true);
    }
    out[o] = sum / channels / 32768;
  }
  return { pcm: out, sampleRate };
}

function toWav16kMono(sourcePath) {
  const ext = extname(sourcePath).toLowerCase();
  if (ext === ".wav") {
    const buf = readFileSync(sourcePath);
    try {
      const parsed = wavToPcmF32(buf);
      if (parsed.sampleRate === SAMPLE_RATE) return parsed;
    } catch {
      // fall through to ffmpeg re-encode
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "pa-voice-"));
  const wav = join(dir, "clip.wav");
  try {
    const r = spawnSync(
      "ffmpeg",
      ["-y", "-i", sourcePath, "-ac", "1", "-ar", String(SAMPLE_RATE), wav],
      { encoding: "utf8" },
    );
    if (r.status !== 0 || !existsSync(wav)) {
      const detail = (r.stderr || r.stdout || "ffmpeg failed").trim().slice(-400);
      throw new Error(detail || "ffmpeg failed");
    }
    return wavToPcmF32(readFileSync(wav));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const { model, audio } = parseArgs(process.argv);
  if (!audio) fail("usage: pa-transcribe [--model path.gguf] <audio>");
  if (!model) fail("set PA_VOICE_MODEL or pass --model to a .gguf file");
  if (!existsSync(model)) fail(`model not found: ${model}`);
  if (!existsSync(audio)) fail(`audio not found: ${audio}`);

  const { pcm } = toWav16kMono(audio);
  if (!pcm.length) fail("audio is empty");

  const loaded = await TranscribeModel.load(model);
  try {
    const result = await loaded.transcribe(pcm, { language: "en" });
    const text = String(result?.text || "").trim();
    if (!text) fail("No speech detected", 2);
    process.stdout.write(JSON.stringify({ ok: true, text }) + "\n");
  } finally {
    loaded.dispose();
  }
}

main().catch((err) => fail(err?.message || err));
