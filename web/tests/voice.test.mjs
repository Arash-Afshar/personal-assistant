import assert from "node:assert/strict";
import test from "node:test";
import {
  VoiceRecorder,
  canRecordLive,
  contentTypeForFormat,
  formatFromMimeOrName,
  preferredMimeType,
  submitVoiceJob,
  voiceJobNotice,
  voiceUploadInit,
  voiceUploadUrl,
} from "../js/voice.mjs";

test("formatFromMimeOrName maps MediaRecorder and file types", () => {
  assert.equal(formatFromMimeOrName("audio/webm;codecs=opus"), "webm");
  assert.equal(formatFromMimeOrName("audio/ogg"), "ogg");
  assert.equal(formatFromMimeOrName("audio/mp4"), "m4a");
  assert.equal(formatFromMimeOrName("clip.m4a"), "m4a");
  assert.equal(formatFromMimeOrName("note.wav"), "wav");
  assert.equal(formatFromMimeOrName(""), "webm");
});

test("canRecordLive requires secure context and MediaRecorder", () => {
  assert.equal(
    canRecordLive({
      isSecureContext: false,
      MediaRecorder: function MediaRecorder() {},
      navigator: { mediaDevices: { getUserMedia() {} } },
    }),
    false,
  );
  assert.equal(
    canRecordLive({
      isSecureContext: true,
      MediaRecorder: function MediaRecorder() {},
      navigator: { mediaDevices: { getUserMedia() {} } },
    }),
    true,
  );
  assert.equal(
    canRecordLive({
      isSecureContext: true,
      MediaRecorder: undefined,
      navigator: { mediaDevices: { getUserMedia() {} } },
    }),
    false,
  );
});

test("preferredMimeType picks the first supported candidate", () => {
  const globals = {
    MediaRecorder: {
      isTypeSupported(mime) {
        return mime === "audio/ogg;codecs=opus";
      },
    },
  };
  assert.equal(preferredMimeType(globals), "audio/ogg;codecs=opus");
  assert.equal(preferredMimeType({ MediaRecorder: {} }), "");
});

test("voiceUploadUrl and voiceUploadInit send raw audio", () => {
  assert.equal(
    voiceUploadUrl("/api/sessions/s1/voice", "webm"),
    "/api/sessions/s1/voice?format=webm",
  );
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" });
  const init = voiceUploadInit(blob, "webm");
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "audio/webm");
  assert.equal(init.body, blob);
  assert.equal(contentTypeForFormat("m4a"), "audio/mp4");
});

test("voiceJobNotice maps plugin-api phases", () => {
  assert.equal(voiceJobNotice("transcribing"), "Transcribing…");
  assert.equal(voiceJobNotice("interpreting"), "Updating…");
  assert.equal(voiceJobNotice("queued"), "Working…");
});

test("submitVoiceJob polls until done", async () => {
  const blob = new Blob([new Uint8Array([1])], { type: "audio/webm" });
  const calls = [];
  const phases = [];
  let polls = 0;
  async function api(path, init) {
    calls.push({ path, method: init?.method || "GET" });
    if (String(path).startsWith("/api/todos/voice?") && init?.method === "POST") {
      return { jobId: "abc", status: "queued", phase: "queued" };
    }
    polls += 1;
    if (polls < 2) return { jobId: "abc", status: "running", phase: "transcribing" };
    return {
      jobId: "abc",
      status: "done",
      phase: "done",
      tasks: [{ id: "1", title: "Call" }],
      summary: "Added",
      text: "call",
    };
  }

  const body = await submitVoiceJob({
    api,
    uploadPath: "/api/todos/voice",
    blob,
    format: "webm",
    pollMs: 10,
    onProgress(phase) {
      phases.push(phase);
    },
  });

  assert.equal(body.summary, "Added");
  assert.equal(body.tasks[0].title, "Call");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[1].path, "/api/todos/voice/abc");
  assert.ok(phases.includes("queued"));
  assert.ok(phases.includes("transcribing"));
});

test("submitVoiceJob accepts legacy sync responses", async () => {
  const blob = new Blob([new Uint8Array([1])], { type: "audio/webm" });
  async function api() {
    return { tasks: [{ id: "1" }], text: "hi", summary: "ok" };
  }
  const body = await submitVoiceJob({ api, uploadPath: "/api/todos/voice", blob });
  assert.equal(body.summary, "ok");
});

test("VoiceRecorder requests a screen wake lock before getUserMedia", async () => {
  const order = [];
  const listeners = new Map();
  const track = { stop() {} };
  const stream = { getTracks: () => [track] };

  function MockMediaRecorder() {
    this.state = "inactive";
    this.mimeType = "audio/webm";
    this.start = () => {
      this.state = "recording";
    };
    this.stop = () => {
      this.state = "inactive";
      this.onstop?.();
    };
  }
  MockMediaRecorder.isTypeSupported = () => true;

  const wakeLock = {
    request(type) {
      assert.equal(type, "screen");
      order.push("wake");
      const lock = {
        addEventListener() {},
        async release() {
          order.push("wake-release");
        },
      };
      return Promise.resolve(lock);
    },
  };

  const globals = {
    isSecureContext: true,
    MediaRecorder: MockMediaRecorder,
    navigator: {
      wakeLock,
      mediaDevices: {
        async getUserMedia() {
          order.push("mic");
          return stream;
        },
      },
    },
    document: {
      visibilityState: "visible",
      addEventListener(type, fn) {
        listeners.set(type, fn);
      },
      removeEventListener(type, fn) {
        if (listeners.get(type) === fn) listeners.delete(type);
      },
    },
  };

  const recorder = new VoiceRecorder(globals);
  await recorder.start();
  assert.deepEqual(order, ["wake", "mic"]);
  assert.equal(recorder.isRecording, true);

  await recorder.stop();
  assert.ok(order.includes("wake-release"));
});
