export function createReaderCardMarkdownTextarea(
  doc: Document,
  value: string,
): HTMLTextAreaElement {
  const textarea = doc.createElement("textarea");
  textarea.className = "zob-reader-card-textarea";
  textarea.value = value;
  textarea.spellcheck = false;
  return textarea;
}

export function markReaderEditorAsTextEntry(root: HTMLElement): () => void {
  // Reader's FocusManager otherwise treats textarea arrows as view navigation.
  // This marker makes its capture-phase text-entry guard recognize the editor.
  root.classList.add("label-popup");
  const editor = root.querySelector("textarea");
  editor?.setAttribute("contenteditable", "true");
  return () => {
    root.classList.remove("label-popup");
    editor?.removeAttribute("contenteditable");
  };
}
