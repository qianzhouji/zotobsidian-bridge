import { libraryIdentityKey, safePathSegment } from "../core/models.ts";
import type { AnnotationRecord, PaperRecord } from "../core/models.ts";
import { readFrontmatterValue } from "../core/markdown.ts";
import {
  moveVaultFile,
  readVaultFile,
  findMarkdownByFrontmatter,
} from "../adapters/vault-storage.ts";
import {
  LITERATURE_LAYOUT_FILE,
  readLiteratureLayoutMarker,
} from "../core/literature-layout.ts";
export interface PaperLocation {
  directory: string;
  paperPath: string;
}

export async function literatureOutputFolder(
  vaultPath: string,
  outputFolder: string,
): Promise<string> {
  const contents = await readVaultFile(
    vaultPath,
    `${outputFolder}/${LITERATURE_LAYOUT_FILE}`,
  );
  if (contents === null) return outputFolder;
  const vaultId = Zotero.Prefs.get(
    "extensions.zotero.zoteroobsidianbridge.companionVaultId",
    true,
  );
  const marker = readLiteratureLayoutMarker(JSON.parse(contents), {
    vaultId: typeof vaultId === "string" ? vaultId : "",
    outputFolder,
  });
  return `${outputFolder}/${marker.literatureDirectory}`;
}

export async function resolvePaperLocation(
  vaultPath: string,
  outputFolder: string,
  paper: Pick<PaperRecord, "identity" | "key" | "title">,
): Promise<PaperLocation> {
  const root = await literatureOutputFolder(vaultPath, outputFolder);
  if (root === outputFolder) {
    const directory = relativePaperDirectory(outputFolder, paper);
    return { directory, paperPath: `${directory}/Paper.md` };
  }
  const id = `${libraryIdentityKey(paper.identity)}/paper/${paper.key}`;
  const matches = await findMarkdownByFrontmatter(vaultPath, outputFolder, {
    bridge_paper_id: id,
  });
  if (matches.length > 1)
    throw new Error(
      "Multiple paper notes share the same identity; no directory was selected.",
    );
  if (matches.length === 1) {
    const paperPath = matches[0];
    const acceptedRoots = [`${outputFolder}/Papers/`, `${outputFolder}/文献/`];
    if (!acceptedRoots.some((candidate) => paperPath.startsWith(candidate)))
      throw new Error(
        "The registered paper is outside the active literature layout.",
      );
    return {
      directory: paperPath.split("/").slice(0, -1).join("/"),
      paperPath,
    };
  }
  const orphanedCards = await findMarkdownByFrontmatter(
    vaultPath,
    outputFolder,
    {
      type: "zotero-annotation",
      zotero_library: libraryIdentityKey(paper.identity),
      zotero_paper_key: paper.key,
    },
  );
  if (orphanedCards.length)
    throw new Error(
      "The paper note is missing while linked annotations remain; restore it before adding another card.",
    );
  const notes = await findMarkdownByFrontmatter(vaultPath, outputFolder, {
    type: "zotero-note",
    zotero_library: libraryIdentityKey(paper.identity),
    zotero_parent_item_key: paper.key,
  });
  const directories = new Set<string>();
  for (const path of notes) {
    const parts = path.split("/");
    if (
      parts.at(-2) !== "Notes" ||
      ![`${outputFolder}/Papers/`, `${outputFolder}/文献/`].some((candidate) =>
        path.startsWith(candidate),
      )
    )
      throw new Error("Parent-note storage cannot be resolved safely.");
    directories.add(parts.slice(0, -2).join("/"));
  }
  if (directories.size > 1)
    throw new Error("Parent notes occupy multiple literature directories.");
  const directory = [...directories][0] ?? relativePaperDirectory(root, paper);
  return { directory, paperPath: `${directory}/Paper.md` };
}

export function relativePaperDirectory(
  outputFolder: string,
  paper: Pick<PaperRecord, "identity" | "key" | "title">,
): string {
  const libraryKey = safePathSegment(
    libraryIdentityKey(paper.identity).replace(":", "-"),
    "library",
  );
  const itemKey = safePathSegment(paper.key, "item");
  const paperFolder = `${safePathSegment(paper.title, "Untitled paper")} (${libraryKey}-${itemKey})`;
  return `${outputFolder}/${paperFolder}`;
}

function pageOrdinal(pageIndex: number | null): string {
  return String(pageIndex === null ? 0 : pageIndex + 1).padStart(2, "0");
}

export async function annotationCardPath(
  vaultPath: string,
  outputFolder: string,
  paper: PaperRecord,
  annotation: AnnotationRecord,
  existingPath?: string,
  sourceID?: string,
  paperDirectory?: string,
): Promise<string> {
  const directory = `${paperDirectory ?? (await resolvePaperLocation(vaultPath, outputFolder, paper)).directory}/Annotations`;
  const pagePrefix = `P${pageOrdinal(annotation.pageIndex)}N`;
  for (let ordinal = 1; ordinal < 1_000_000; ordinal++) {
    const filename = `${pagePrefix}${String(ordinal).padStart(2, "0")}.md`;
    const candidate = `${directory}/${filename}`;
    if (candidate === existingPath) return candidate;
    const current = await readVaultFile(vaultPath, candidate);
    if (current === null) return candidate;
    if (
      sourceID &&
      readFrontmatterValue(current, "bridge_source_id") === sourceID
    ) {
      throw new Error(
        `Another card already uses the new page-numbered path: ${candidate}`,
      );
    }
  }
  throw new Error(
    `Could not allocate a card number on PDF page ${pageOrdinal(annotation.pageIndex)}.`,
  );
}

export async function migrateLegacyAnnotationCardPath(
  vaultPath: string,
  outputFolder: string,
  paper: PaperRecord,
  annotation: AnnotationRecord,
  currentPath: string,
  cardID: string,
  sourceID: string,
): Promise<string> {
  const legacyFilename = `${safePathSegment(annotation.key, "annotation")}.md`;
  if (currentPath.split("/").at(-1) !== legacyFilename) return currentPath;

  const numberedPath = await annotationCardPath(
    vaultPath,
    outputFolder,
    paper,
    annotation,
    currentPath,
    sourceID,
  );
  if (numberedPath === currentPath) return currentPath;

  await moveVaultFile(vaultPath, currentPath, numberedPath, cardID, sourceID);
  return numberedPath;
}
