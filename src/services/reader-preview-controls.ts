import {
  normalizeReaderPreviewFontPercent,
  stepReaderPreviewFontPercent,
} from "../core/reader-preview.ts";
import { getString } from "../utils/locale.ts";

const fontPreference =
  "extensions.zotero.zoteroobsidianbridge.readerPreviewFontPercent";

export interface ReaderPreviewZoomControls {
  element: HTMLElement;
  setVisible(visible: boolean): void;
  dispose(): void;
}

function currentFontPercent(): number {
  try {
    return normalizeReaderPreviewFontPercent(
      Zotero.Prefs.get(fontPreference, true),
    );
  } catch {
    return 100;
  }
}

function visibleScrollAnchor(preview: HTMLElement): {
  element: Element;
  top: number;
  ratio: number;
} | null {
  const previewRect = preview.getBoundingClientRect();
  const children = Array.from(preview.children);
  const element = children.find((child) => {
    const rect = child.getBoundingClientRect();
    return rect.bottom > previewRect.top && rect.top < previewRect.bottom;
  });
  if (!element) return null;
  const maxScroll = preview.scrollHeight - preview.clientHeight;
  return {
    element,
    top: element.getBoundingClientRect().top - previewRect.top,
    ratio: maxScroll > 0 ? preview.scrollTop / maxScroll : 0,
  };
}

export function createReaderPreviewZoomControls(
  doc: Document,
  preview: HTMLElement,
): ReaderPreviewZoomControls {
  let percent = currentFontPercent();
  let disposed = false;
  const element = doc.createElement("span");
  element.className = "zob-reader-card-preview-zoom";
  element.hidden = true;
  element.setAttribute("role", "group");
  const value = doc.createElement("span");
  value.className = "zob-reader-card-preview-zoom-value";
  value.setAttribute("role", "status");
  value.setAttribute("aria-live", "polite");

  const makeButton = (direction: -1 | 1) => {
    const button = doc.createElement("button");
    button.type = "button";
    button.textContent = direction < 0 ? "−" : "+";
    const message =
      direction < 0 ? "reader-card-font-out" : "reader-card-font-in";
    button.title = getString(message);
    button.setAttribute("aria-label", getString(message));
    button.dataset.direction = String(direction);
    button.addEventListener("click", () => {
      if (disposed) return;
      const next = stepReaderPreviewFontPercent(percent, direction);
      if (next === percent) return;
      try {
        Zotero.Prefs.set(fontPreference, next, true);
      } catch (error) {
        Zotero.debug(
          `[Zotero Obsidian Bridge] Could not save Reader preview font size: ${String(error)}`,
        );
        return;
      }
      const anchor = visibleScrollAnchor(preview);
      const oldMaxScroll = preview.scrollHeight - preview.clientHeight;
      const oldRatio = oldMaxScroll > 0 ? preview.scrollTop / oldMaxScroll : 0;
      percent = next;
      preview.dataset.fontPercent = String(percent);
      preview.style.setProperty(
        "--zob-reader-preview-font-size",
        `${(13 * percent) / 100}px`,
      );
      if (anchor?.element.isConnected) {
        const previewTop = preview.getBoundingClientRect().top;
        const nextTop = anchor.element.getBoundingClientRect().top;
        preview.scrollTop += nextTop - previewTop - anchor.top;
      } else {
        const maxScroll = preview.scrollHeight - preview.clientHeight;
        preview.scrollTop = Math.max(0, maxScroll * oldRatio);
      }
      updateButtons();
    });
    return button;
  };

  const decrease = makeButton(-1);
  const increase = makeButton(1);
  element.append(value, decrease, increase);

  function updateButtons(): void {
    value.textContent = `${percent}%`;
    decrease.disabled = percent <= 80;
    increase.disabled = percent >= 160;
  }

  preview.dataset.fontPercent = String(percent);
  preview.style.setProperty(
    "--zob-reader-preview-font-size",
    `${(13 * percent) / 100}px`,
  );
  updateButtons();

  return {
    element,
    setVisible(visible) {
      element.hidden = !visible;
    },
    dispose() {
      disposed = true;
      element.remove();
    },
  };
}
