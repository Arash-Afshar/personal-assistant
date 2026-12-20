import test from "node:test";
import assert from "node:assert/strict";
import { isImageDelivery } from "../js/file-chip.mjs";

test("isImageDelivery detects mime and extensions", () => {
  assert.equal(isImageDelivery("shot.png", ""), true);
  assert.equal(isImageDelivery("cover.JPG", ""), true);
  assert.equal(isImageDelivery("doc.md", "image/jpeg"), true);
  assert.equal(isImageDelivery("notes.md", "text/markdown"), false);
  assert.equal(isImageDelivery("archive.zip", ""), false);
});
