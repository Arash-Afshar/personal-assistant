import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { composerHtml, voiceListeningHtml } from "../js/chat.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("composer shows mic button when idle in chat", () => {
  const html = composerHtml({ draft: "" });
  assert.match(html, /data-mic/);
  assert.match(html, /aria-label="Speak"/);
  assert.match(html, /data-attach/);
  assert.match(html, /composer-panel/);
  assert.match(html, /composer-actions/);
  assert.match(html, /data-send/);
  assert.doesNotMatch(html, /Transcribing/);
});

test("composer opts out of iOS address / contact autofill", () => {
  const html = composerHtml({ draft: "hi" });
  assert.match(html, /<form class="composer-panel"[^>]*autocomplete="off"/);
  assert.match(html, /name="pa_chat_draft"/);
  assert.match(html, /autocomplete="off"/);
  assert.match(html, /inputmode="text"/);
  assert.match(html, /data-form-type="other"/);
});

test("voice send path does not set a Sent: notice", () => {
  const src = readFileSync(join(root, "js/app.mjs"), "utf8");
  assert.doesNotMatch(src, /notice\s*=\s*`Sent:/);
  assert.doesNotMatch(src, /notice\s*=\s*['"]Sent:/);
});

test("composer lists pending attachments and enables send without draft", () => {
  const idle = composerHtml({ draft: "" });
  assert.match(idle, /data-send[^>]*disabled/);

  const withDraft = composerHtml({ draft: "hi" });
  assert.doesNotMatch(withDraft, /data-send[^>]*disabled/);

  const withFile = composerHtml({
    draft: "",
    attachments: [{ id: "a1", name: "shot.png", kind: "image", previewUrl: "blob:test" }],
  });
  assert.match(withFile, /composer-attach-strip/);
  assert.match(withFile, /data-remove-attach="a1"/);
  assert.match(withFile, /data-attach="a1"/);
  assert.doesNotMatch(withFile, /data-send[^>]*disabled/);
});

test("app syncs send disabled state while typing in the composer", () => {
  const src = readFileSync(join(root, "js/app.mjs"), "utf8");
  assert.match(src, /function syncComposerSendEnabled/);
  assert.match(src, /\[data-composer\].*\{[\s\S]*state\.draft = t\.value;[\s\S]*syncComposerSendEnabled\(\);/m);
});

test("composer shows listening / send-voice controls while recording", () => {
  const html = composerHtml({ recording: true });
  assert.match(html, /Listening…/);
  assert.match(html, /data-mic/);
  assert.match(html, /aria-label="Send voice"/);
  assert.match(html, /data-cancel-voice/);
  assert.match(html, /data-attach/);
});

test("voiceListeningHtml can hide attach for plugin surfaces", () => {
  const html = voiceListeningHtml({ showAttach: false });
  assert.match(html, /Listening…/);
  assert.match(html, /aria-label="Send voice"/);
  assert.match(html, /data-cancel-voice/);
  assert.doesNotMatch(html, /data-attach/);
});

test("composer keeps staged attachments visible while recording", () => {
  const html = composerHtml({
    recording: true,
    attachments: [{ id: "a1", name: "shot.png", kind: "image", previewUrl: "blob:test" }],
  });
  assert.match(html, /composer-attach-strip/);
  assert.match(html, /data-remove-attach="a1"/);
  assert.match(html, /Listening…/);
});

test("composer shows transcribing state without send-voice", () => {
  const html = composerHtml({ transcribing: true });
  assert.match(html, /Transcribing…/);
  assert.match(html, /data-cancel-voice/);
  assert.doesNotMatch(html, /aria-label="Send voice"/);
});

test("app posts raw audio Blob via voiceUpload helpers", () => {
  const src = readFileSync(join(root, "js/app.mjs"), "utf8");
  assert.match(src, /voiceUploadUrl/);
  assert.match(src, /voiceUploadInit/);
  assert.match(src, /\/api\/sessions\/\$\{encodeURIComponent\(sessionId\)\}\/voice/);
  assert.doesNotMatch(src, /JSON\.stringify\(\{\s*audio:/);
  assert.match(src, /composeVoiceMessage/);
  assert.match(src, /uploadPendingAttachments/);
  assert.match(src, /await sendMessage\(sessionId,\s*composed\)/);
  assert.match(src, /canRecordLive/);
  assert.match(src, /audioFileToPayload/);
  assert.match(src, /data-mic/);
  assert.match(src, /data-cancel-voice/);
});
