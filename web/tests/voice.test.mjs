import assert from "node:assert/strict";
import test from "node:test";
import {
  VoiceRecorder,
  canRecordLive,
  contentTypeForFormat,
  formatFromMimeOrName,
  preferredMimeType,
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
