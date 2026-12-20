import assert from "node:assert/strict";
import test from "node:test";
import {
  attachFilesFromList,
  composeMessageWithAttachments,
  composeVoiceMessage,
  isChatAttachFile,
  isChatMediaFile,
  mediaFileFromClipboard,
  mediaFormatFromFile,
  mediaKindFromFile,
} from "../js/chat-attach.mjs";

test("mediaKindFromFile and format prefer MIME then extension", () => {
  assert.equal(mediaKindFromFile({ type: "image/png", name: "x.bin" }), "image");
  assert.equal(mediaKindFromFile({ type: "video/mp4", name: "clip" }), "video");
  assert.equal(mediaKindFromFile({ type: "", name: "notes.pdf" }), "file");
  assert.equal(mediaFormatFromFile({ type: "image/jpeg", name: "a.jpeg" }), "jpg");
  assert.equal(mediaFormatFromFile({ type: "", name: "clip.MOV" }), "mov");
});

test("isChatMediaFile vs isChatAttachFile", () => {
  assert.equal(isChatMediaFile({ type: "image/png", name: "a.png", size: 10 }), true);
  assert.equal(isChatMediaFile({ type: "application/pdf", name: "a.pdf", size: 10 }), false);
  assert.equal(isChatAttachFile({ type: "application/pdf", name: "a.pdf", size: 10 }), true);
  assert.equal(isChatAttachFile({ type: "image/png", name: "a.png", size: 0 }), false);
});

test("mediaFileFromClipboard prefers typed image items", () => {
  const png = { type: "image/png", name: "paste.png", size: 4 };
  const clip = {
    items: [
      { kind: "string", type: "text/plain", getAsFile: () => null },
      { kind: "file", type: "image/png", getAsFile: () => png },
    ],
    files: [],
  };
  assert.equal(mediaFileFromClipboard(clip), png);
  assert.equal(mediaFileFromClipboard(null), null);
});

test("attachFilesFromList skips empties", () => {
  const files = attachFilesFromList([
    { type: "image/png", name: "a.png", size: 1 },
    { type: "text/plain", name: "empty.txt", size: 0 },
    { type: "application/pdf", name: "doc.pdf", size: 20 },
  ]);
  assert.equal(files.length, 2);
  assert.equal(files[1].name, "doc.pdf");
});

test("composeMessageWithAttachments appends workspace paths", () => {
  assert.equal(composeMessageWithAttachments("hi", []), "hi");
  assert.match(
    composeMessageWithAttachments("Look", [{ relativePath: ".pa-uploads/a.png", name: "a.png" }]),
    /Look[\s\S]*Attached files[\s\S]*\.pa-uploads\/a\.png/,
  );
  assert.match(
    composeMessageWithAttachments("", [{ relativePath: ".pa-uploads/clip.mp4", name: "clip.mp4" }]),
    /^Attached files/,
  );
});

test("composeVoiceMessage joins draft, transcript, and files", () => {
  assert.equal(composeVoiceMessage({ transcript: "hello" }), "hello");
  assert.match(
    composeVoiceMessage({
      draft: "look",
      transcript: "what's this",
      uploaded: [{ relativePath: "/tmp/shot.png", name: "shot.png" }],
    }),
    /look\n\nwhat's this[\s\S]*Attached files[\s\S]*shot\.png/,
  );
});
