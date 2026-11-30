import {
  parseMarkdownFrontmatter,
  readFrontmatterValue,
  splitBridgeMetadata,
  updateAnnotationCardMetadata,
} from "./markdown.ts";

const sourceStart = "<!-- zotero-obsidian-bridge:source:start -->";
const sourceEnd = "<!-- zotero-obsidian-bridge:source:end -->";
const notesHeading = "## My notes";

export interface UserNoteContent {
  title: string;
  markdown: string;
}

interface NotesSection {
  headingLine: number;
  beforeSource: boolean;
}

function locateSourceMarkers(body: string): { start: number; end: number } {
  const lines = body.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const markers: Array<{ index: number; marker: string }> = [];
  let fence: "```" | "~~~" | null = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].replace(/\r?\n$/, "");
    const fenceMatch = /^\s*(```|~~~)/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1] as "```" | "~~~";
      else if (fenceMatch[1] === fence) fence = null;
      continue;
    }
    if (!fence && (line === sourceStart || line === sourceEnd)) {
      markers.push({ index, marker: line });
    }
  }
  if (
    markers.length !== 2 ||
    markers[0].marker !== sourceStart ||
    markers[1].marker !== sourceEnd
  ) {
    throw new Error("Card source section is missing or ambiguous.");
  }
  return { start: markers[0].index, end: markers[1].index };
}

function locateNotesSection(
  lines: string[],
  source: { start: number; end: number },
): NotesSection {
  const find = (start: number, end: number) => {
    for (let index = start; index < end; index++) {
      if (lines[index].replace(/\r?\n$/, "") === notesHeading) return index;
    }
    return -1;
  };
  const beforeSource = find(0, source.start);
  if (beforeSource >= 0) {
    return { headingLine: beforeSource, beforeSource: true };
  }
  const afterSource = find(source.end + 1, lines.length);
  if (afterSource >= 0) {
    return { headingLine: afterSource, beforeSource: false };
  }
  throw new Error("Card has no user-owned 'My notes' section.");
}

export function readUserNoteContent(markdown: string): UserNoteContent {
  const parsed = parseMarkdownFrontmatter(markdown);
  const { body } = splitBridgeMetadata(parsed.body);
  const markers = locateSourceMarkers(body);
  const lines = body.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const section = locateNotesSection(lines, markers);
  let userMarkdown = lines
    .slice(
      section.headingLine + 1,
      section.beforeSource ? markers.start : lines.length,
    )
    .join("");
  if (userMarkdown.startsWith("\r\n")) userMarkdown = userMarkdown.slice(2);
  else if (userMarkdown.startsWith("\n")) userMarkdown = userMarkdown.slice(1);
  if (section.beforeSource) {
    if (userMarkdown.endsWith("\r\n\r\n")) {
      userMarkdown = userMarkdown.slice(0, -4);
    } else if (userMarkdown.endsWith("\n\n")) {
      userMarkdown = userMarkdown.slice(0, -2);
    }
  }
  if (section.beforeSource) {
    // Recover notes written below the source by older notes-first cards.
    const tail = lines
      .slice(markers.end + 1)
      .join("")
      .replace(/^(?:\r?\n)+/, "");
    if (tail.trim()) {
      if (!userMarkdown.trim()) {
        userMarkdown = tail;
      } else {
        const separator = userMarkdown.endsWith("\n\n")
          ? ""
          : userMarkdown.endsWith("\n")
            ? "\n"
            : "\n\n";
        userMarkdown += separator + tail;
      }
    }
  }
  const title = readFrontmatterValue(markdown, "note_title");
  return {
    title: typeof title === "string" ? title : "",
    markdown: userMarkdown,
  };
}

export function readSourceMarkdown(markdown: string): string {
  const { body } = parseMarkdownFrontmatter(markdown);
  const markers = locateSourceMarkers(body);
  const lines = body.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  return lines
    .slice(markers.start + 1, markers.end)
    .join("")
    .trim();
}

export function replaceUserNoteContent(
  markdown: string,
  content: UserNoteContent,
): string {
  const parsed = parseMarkdownFrontmatter(markdown);
  const { body: withoutMetadata, block } = splitBridgeMetadata(parsed.body);
  const markers = locateSourceMarkers(withoutMetadata);
  const lines = withoutMetadata.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const section = locateNotesSection(lines, markers);
  const prefixEnd = section.beforeSource ? section.headingLine : markers.start;
  const prefix = lines.slice(0, prefixEnd).join("");
  const sourceBlock = lines.slice(markers.start, markers.end + 1).join("");
  const sourceContext = section.beforeSource
    ? ""
    : lines.slice(markers.end + 1, section.headingLine).join("");
  const sourceArea = `${prefix}${sourceBlock}${block ? `${block}\n` : ""}${sourceContext}`;
  const normalizedSourceArea = sourceArea.replace(/(?:\r?\n)+$/, "");
  const notesSection = `${notesHeading}\n\n${content.markdown}`;
  const restoredBody = `${normalizedSourceArea}\n\n${notesSection}`;
  const withUpdatedBody = `---\n${parsed.document.toString({ lineWidth: 0 })}---${restoredBody}`;
  if (readFrontmatterValue(markdown, "type") === "zotero-annotation") {
    return updateAnnotationCardMetadata(withUpdatedBody, {
      note_title: content.title.trim() || null,
    });
  }
  parsed.document.set("note_title", content.title.trim() || null);
  return `---\n${parsed.document.toString({ lineWidth: 0 })}---${restoredBody}`;
}

export function sameUserNoteContent(
  left: UserNoteContent,
  right: UserNoteContent,
): boolean {
  return left.title === right.title && left.markdown === right.markdown;
}
