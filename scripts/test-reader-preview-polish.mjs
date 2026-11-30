import assert from "node:assert/strict";
import { writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import process from "node:process";
import { URL, fileURLToPath } from "node:url";
import { build } from "esbuild";
import { parseHTML } from "linkedom";
import {
  hasReaderPreviewContent,
  initialReaderCardMode,
  normalizeReaderPreviewFontPercent,
  stepReaderPreviewFontPercent,
} from "../src/core/reader-preview.ts";
import { bindReaderPreviewTextSelection } from "../src/services/reader-preview-selection.ts";

const require = createRequire(import.meta.url);
const tempDirectory = mkdtempSync(path.join(tmpdir(), "zob-reader-preview-"));
process.on("exit", () =>
  rmSync(tempDirectory, { recursive: true, force: true }),
);
const controlsBundle = await build({
  entryPoints: [
    fileURLToPath(
      new URL("../src/services/reader-preview-controls.ts", import.meta.url),
    ),
  ],
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
});
const controlsPath = path.join(tempDirectory, "reader-preview-controls.cjs");
writeFileSync(controlsPath, controlsBundle.outputFiles[0].contents);
const { createReaderPreviewZoomControls } = require(controlsPath);

assert.equal(hasReaderPreviewContent(" \n\t"), false);
assert.equal(initialReaderCardMode("\n  "), "edit");
for (const markdown of ["$x^2$", "[[Bayes]]", "![plot](assets/a.png)", "---\n"])
  assert.equal(initialReaderCardMode(markdown), "preview");
assert.equal(normalizeReaderPreviewFontPercent(undefined), 100);
assert.equal(normalizeReaderPreviewFontPercent("invalid"), 100);
assert.equal(normalizeReaderPreviewFontPercent(20), 80);
assert.equal(normalizeReaderPreviewFontPercent(191), 160);
assert.equal(normalizeReaderPreviewFontPercent(145), 150);
assert.equal(stepReaderPreviewFontPercent(80, -1), 80);
assert.equal(stepReaderPreviewFontPercent(160, 1), 160);
assert.equal(stepReaderPreviewFontPercent(100, 1), 110);

const { document, window } = parseHTML(
  "<html><head></head><body><div id='preview'><p>Plain text <a href='#note'>linked text</a></p></div></body></html>",
);
const preview = document.querySelector("#preview");
const link = preview.querySelector("a");
const prefKey =
  "extensions.zotero.zoteroobsidianbridge.readerPreviewFontPercent";
const prefs = new Map([[prefKey, 100]]);
const writes = [];
globalThis.Zotero = {
  Prefs: {
    get(key, local) {
      assert.equal(local, true, "preview zoom is read from the local profile");
      return prefs.get(key);
    },
    set(key, value, local) {
      assert.equal(local, true, "preview zoom is stored in the local profile");
      writes.push({ key, value });
      prefs.set(key, value);
    },
  },
  debug() {},
};
globalThis.addon = {
  data: {
    config: { addonRef: "zoteroobsidianbridge" },
    locale: {
      current: {
        formatMessagesSync(messages) {
          return messages.map(({ id }) => ({ value: id, attributes: null }));
        },
      },
    },
  },
};

const zoom = createReaderPreviewZoomControls(document, preview);
document.body.append(zoom.element);
assert.equal(zoom.element.hidden, true);
zoom.setVisible(true);
assert.equal(zoom.element.hidden, false);
const [decrease, increase] = zoom.element.querySelectorAll("button");
const zoomValue = zoom.element.querySelector(
  ".zob-reader-card-preview-zoom-value",
);
assert.equal(zoomValue.textContent, "100%");
assert.equal(
  zoomValue.getAttribute("aria-live"),
  "polite",
  "the current preview font size is announced accessibly",
);
assert.equal(
  decrease.getAttribute("aria-label"),
  "zoteroobsidianbridge-reader-card-font-out",
);
increase.click();
assert.equal(prefs.get(prefKey), 110);
assert.equal(zoomValue.textContent, "110%");
assert.equal(preview.dataset.fontPercent, "110");
assert.equal(
  preview.style.getPropertyValue("--zob-reader-preview-font-size"),
  "14.3px",
);
for (let index = 0; index < 20; index++) increase.click();
assert.equal(prefs.get(prefKey), 160);
assert.equal(zoomValue.textContent, "160%");
assert.equal(increase.disabled, true);
for (let index = 0; index < 20; index++) decrease.click();
assert.equal(prefs.get(prefKey), 80);
assert.equal(zoomValue.textContent, "80%");
assert.equal(decrease.disabled, true);
assert.equal(writes.length, 14, "only actual size changes are persisted");
zoom.dispose();

const disposeSelection = bindReaderPreviewTextSelection(preview);
let navigations = 0;
preview.addEventListener("click", () => navigations++);
const mouse = (type, options = {}) => {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries(options))
    Object.defineProperty(event, key, { value });
  return event;
};
link.dispatchEvent(mouse("mousedown", { button: 0, clientX: 5, clientY: 5 }));
document.dispatchEvent(mouse("mouseup", { button: 0, clientX: 5, clientY: 5 }));
const normalClick = mouse("click", { button: 0, detail: 1 });
link.dispatchEvent(normalClick);
assert.equal(normalClick.defaultPrevented, false);
assert.equal(navigations, 1, "a regular click remains navigable");

link.dispatchEvent(mouse("mousedown", { button: 0, clientX: 5, clientY: 5 }));
document.dispatchEvent(
  mouse("mousemove", { buttons: 1, clientX: 12, clientY: 5 }),
);
document.dispatchEvent(
  mouse("mouseup", { button: 0, clientX: 12, clientY: 5 }),
);
const dragClick = mouse("click", { button: 0, detail: 1 });
link.dispatchEvent(dragClick);
assert.equal(dragClick.defaultPrevented, true);

const keyboardClick = mouse("click", { button: 0, detail: 0 });
const navigationsBeforeKeyboard = navigations;
link.dispatchEvent(keyboardClick);
assert.equal(keyboardClick.defaultPrevented, false);
assert.equal(
  navigations,
  navigationsBeforeKeyboard + 1,
  "keyboard-generated activation is preserved",
);

link.dispatchEvent(mouse("mousedown", { button: 0, clientX: 5, clientY: 5 }));
document.dispatchEvent(
  mouse("mousemove", { buttons: 1, clientX: 12, clientY: 5 }),
);
document.dispatchEvent(
  mouse("mouseup", { button: 0, clientX: 12, clientY: 5 }),
);
const outsideClick = mouse("click", { button: 0, detail: 1 });
document.body.dispatchEvent(outsideClick);
assert.equal(
  outsideClick.defaultPrevented,
  true,
  "a drag released outside the preview cannot trigger popup dismissal",
);

link.dispatchEvent(mouse("mousedown", { button: 0, clientX: 5, clientY: 5 }));
document.dispatchEvent(
  mouse("mousemove", { buttons: 1, clientX: 12, clientY: 5 }),
);
document.dispatchEvent(
  mouse("mouseup", { button: 0, clientX: 12, clientY: 5 }),
);
document.body.dispatchEvent(mouse("mousedown", { button: 0 }));
const nextClick = mouse("click", { button: 0, detail: 1 });
link.dispatchEvent(nextClick);
assert.equal(
  nextClick.defaultPrevented,
  false,
  "a later independent click is not swallowed when a drag emitted no click",
);

disposeSelection();
process.stdout.write("Reader preview polish regressions passed.\n");
