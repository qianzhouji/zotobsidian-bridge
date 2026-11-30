export function bindReaderPreviewTextSelection(
  preview: HTMLElement,
): () => void {
  const doc = preview.ownerDocument;
  if (!doc) return () => {};
  // Zotero Reader prevents pointer defaults outside its allowlisted controls.
  // Its preview-popup marker keeps native text selection alive in this region.
  preview.classList.add("preview-popup");
  let start: { x: number; y: number } | null = null;
  let dragged = false;
  let suppressClick = false;
  let clearTimer: ReturnType<typeof setTimeout> | undefined;

  const clearSuppressedClick = () => {
    suppressClick = false;
    if (clearTimer) clearTimeout(clearTimer);
    clearTimer = undefined;
  };

  const onMouseDown = (event: MouseEvent) => {
    if (event.button === 0) clearSuppressedClick();
    if (event.button !== 0 || !preview.contains(event.target as Node)) return;
    start = { x: event.clientX, y: event.clientY };
    dragged = false;
  };
  const onMouseMove = (event: MouseEvent) => {
    if (!start || dragged) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (dx * dx + dy * dy >= 16) dragged = true;
  };
  const onMouseUp = () => {
    if (!start) return;
    suppressClick = dragged;
    start = null;
    dragged = false;
    if (clearTimer) clearTimeout(clearTimer);
    if (suppressClick) {
      clearTimer = setTimeout(() => {
        clearSuppressedClick();
      }, 250);
    }
  };
  const onClick = (event: MouseEvent) => {
    if (!suppressClick || event.detail === 0) return;
    clearSuppressedClick();
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  doc.addEventListener("mousedown", onMouseDown, true);
  doc.addEventListener("mousemove", onMouseMove, true);
  doc.addEventListener("mouseup", onMouseUp, true);
  doc.addEventListener("click", onClick, true);
  return () => {
    doc.removeEventListener("mousedown", onMouseDown, true);
    doc.removeEventListener("mousemove", onMouseMove, true);
    doc.removeEventListener("mouseup", onMouseUp, true);
    doc.removeEventListener("click", onClick, true);
    preview.classList.remove("preview-popup");
    if (clearTimer) clearTimeout(clearTimer);
  };
}
