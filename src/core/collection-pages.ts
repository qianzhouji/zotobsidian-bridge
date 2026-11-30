import { safePathSegment, validateVaultRelativePath } from "./models.ts";
import type { CollectionNavigation } from "./library-layout.ts";
import {
  COLLECTION_INDEX_FILENAME,
  COLLECTION_STORAGE_DIRECTORY,
  UNCATEGORIZED_DIRECTORY,
  isCollectionPagePath,
} from "./layout-paths.ts";

export interface GeneratedCollectionPage {
  collectionId: string;
  relativePath: string;
  managed: string;
}

function text(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/([\\`*_{}[\]()#+.!<>|&-])/g, "\\$1");
}

function link(source: string, target: string, label: string): string {
  const from = validateVaultRelativePath(source).split("/").slice(0, -1);
  const to = validateVaultRelativePath(target).split("/");
  while (from.length && to.length && from[0] === to[0]) {
    from.shift();
    to.shift();
  }
  const relative = [...from.map(() => ".."), ...to]
    .map((part) =>
      encodeURIComponent(part).replace(
        /[!'()*]/g,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
  return `[${text(label)}](${relative})`;
}

function foldedPath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

function allocatePagePath(
  parent: string,
  name: string,
  id: string,
  used: Map<string, string>,
): string {
  let suffix = 1;
  while (true) {
    const segment = suffix === 1 ? name : `${name} - ${suffix}`;
    const path = `${parent}/${segment}/${COLLECTION_INDEX_FILENAME}`;
    const folded = foldedPath(path);
    if (!used.has(folded)) {
      used.set(folded, id);
      return path;
    }
    suffix++;
  }
}

/** Existing page paths remain stable; folder relocation is a separate journaled operation. */
export function generateCollectionPages(
  outputFolder: string,
  navigation: CollectionNavigation,
  existingPaths: Readonly<Record<string, string>> = {},
): GeneratedCollectionPage[] {
  const outputRoot = validateVaultRelativePath(outputFolder);
  const root = `${outputRoot}/${COLLECTION_STORAGE_DIRECTORY}`;
  const pages = new Map(navigation.pages.map((page) => [page.id, page]));
  const assigned = new Map<string, string>();
  const used = new Map<string, string>();
  for (const [id, path] of Object.entries(existingPaths)) {
    if (
      validateVaultRelativePath(path) !== path ||
      !isCollectionPagePath(path, outputRoot)
    ) {
      throw new Error(
        "Registered collection path is outside navigation storage.",
      );
    }
    const folded = foldedPath(path);
    if (used.has(folded))
      throw new Error("Duplicate registered collection path.");
    used.set(folded, id);
    assigned.set(id, path);
  }

  for (const group of navigation.unfiled) {
    const id = `${group.libraryId}/unfiled`;
    if (assigned.has(id)) continue;
    assigned.set(id, allocatePagePath(root, UNCATEGORIZED_DIRECTORY, id, used));
  }

  const assigning = new Set<string>();
  const assign = (id: string): string => {
    const current = assigned.get(id);
    if (current) return current;
    const page = pages.get(id);
    if (!page) throw new Error("Collection page hierarchy is incomplete.");
    if (assigning.has(id))
      throw new Error("Collection page hierarchy contains a cycle.");
    assigning.add(id);
    let parent = root;
    if (page.parentId) {
      const parentPath = assign(page.parentId);
      parent = parentPath.split("/").slice(0, -1).join("/");
    }
    const name = safePathSegment(page.name, "Untitled collection");
    const path = allocatePagePath(parent, name, id, used);
    assigning.delete(id);
    assigned.set(id, path);
    return path;
  };
  const output: GeneratedCollectionPage[] = [];
  for (const page of [...navigation.pages].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  )) {
    const path = assign(page.id);
    const lines = [`# ${text(page.name)}`, ""];
    for (const id of page.childIds) {
      const child = pages.get(id);
      if (!child) throw new Error("Collection child is missing.");
      lines.push(`- ${link(path, assign(id), child.name)}`);
    }
    if (page.childIds.length) lines.push("");
    for (const paper of page.papers)
      lines.push(`- ${link(path, paper.paperPath, paper.title)}`);
    output.push({
      collectionId: page.id,
      relativePath: path,
      managed: `${lines.join("\n")}\n`,
    });
  }
  for (const group of navigation.unfiled) {
    const id = `${group.libraryId}/unfiled`;
    const path = assigned.get(id)!;
    output.push({
      collectionId: id,
      relativePath: path,
      managed: `# ${UNCATEGORIZED_DIRECTORY}\n\n${group.papers.map((paper) => `- ${link(path, paper.paperPath, paper.title)}`).join("\n")}\n`,
    });
  }
  return output.sort((left, right) =>
    left.collectionId < right.collectionId
      ? -1
      : left.collectionId > right.collectionId
        ? 1
        : 0,
  );
}
