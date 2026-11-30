const startMarker = "<!-- zotero-obsidian-bridge:collection:start -->";
const endMarker = "<!-- zotero-obsidian-bridge:collection:end -->";

export interface CollectionIndexParts {
  prefix: string;
  managed: string;
  suffix: string;
}

function assertSafeManagedContent(content: string): void {
  if (content.includes(startMarker) || content.includes(endMarker)) {
    throw new Error("Collection content contains a reserved marker.");
  }
}

function markersAreOutsideFences(markdown: string): boolean {
  let fence: { character: string; length: number } | null = null;
  for (const line of markdown.split("\n")) {
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (opening) {
      const token = opening[1];
      if (!fence) {
        fence = { character: token[0], length: token.length };
      } else if (
        token[0] === fence.character &&
        token.length >= fence.length &&
        /^\s*$/.test(line.slice(opening[0].length))
      ) {
        fence = null;
      }
      continue;
    }
    if (fence && (line.includes(startMarker) || line.includes(endMarker))) {
      return false;
    }
  }
  return true;
}

/** Split only unambiguous, complete managed blocks; never repair a damaged page. */
export function splitCollectionIndex(markdown: string): CollectionIndexParts {
  const start = markdown.indexOf(startMarker);
  const end = markdown.indexOf(endMarker);
  if (
    start < 0 ||
    end < start + startMarker.length ||
    !markersAreOutsideFences(markdown) ||
    markdown.indexOf(startMarker, start + startMarker.length) !== -1 ||
    markdown.indexOf(endMarker, end + endMarker.length) !== -1
  ) {
    throw new Error("Collection page markers are missing or ambiguous.");
  }
  const afterStart = start + startMarker.length;
  if (
    (start > 0 && markdown[start - 1] !== "\n") ||
    !markdown.slice(afterStart).startsWith("\n") ||
    (end > 0 && markdown[end - 1] !== "\n") ||
    (end + endMarker.length < markdown.length &&
      markdown[end + endMarker.length] !== "\n")
  ) {
    throw new Error("Collection page markers are not on separate lines.");
  }
  return {
    prefix: markdown.slice(0, start),
    managed: markdown.slice(afterStart + 1, end),
    suffix: markdown.slice(end + endMarker.length),
  };
}

export function createCollectionIndex(managed: string): string {
  assertSafeManagedContent(managed);
  const normalized = managed.endsWith("\n") ? managed : `${managed}\n`;
  return `${startMarker}\n${normalized}${endMarker}\n`;
}

/** Refuse concurrent edits to the generated block and preserve all other bytes. */
export function updateCollectionIndex(
  current: string,
  expectedManaged: string,
  nextManaged: string,
): string {
  assertSafeManagedContent(nextManaged);
  const parts = splitCollectionIndex(current);
  if (parts.managed !== expectedManaged) {
    throw new Error("Collection managed content changed; refusing overwrite.");
  }
  const next = nextManaged.endsWith("\n") ? nextManaged : `${nextManaged}\n`;
  return `${parts.prefix}${startMarker}\n${next}${endMarker}${parts.suffix}`;
}
