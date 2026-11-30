import {
  libraryIdentityKey,
  safePathSegment,
  validateVaultRelativePath,
} from "./models.ts";
import type { LibraryIdentity } from "./models.ts";
import {
  LEGACY_PAPER_STORAGE_DIRECTORY,
  PAPER_STORAGE_DIRECTORY,
} from "./layout-paths.ts";

export interface LayoutCollection {
  library: LibraryIdentity;
  key: string;
  name: string;
  parentKey: string | null;
}

export interface LayoutPaper {
  library: LibraryIdentity;
  key: string;
  title: string;
  paperPath: string;
  collectionKeys: string[];
}

export interface CollectionNavigationPage {
  id: string;
  libraryId: string;
  key: string;
  name: string;
  parentId: string | null;
  childIds: string[];
  papers: LayoutPaper[];
}

export interface CollectionNavigation {
  pages: CollectionNavigationPage[];
  unfiled: { libraryId: string; papers: LayoutPaper[] }[];
}

export interface LiteratureDirectoryRegistry {
  schema: 1;
  vaultId: string;
  outputFolder: string;
  directories: Record<string, string>;
}

function foldedPath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

export function assignLiteratureDirectory(
  registry: LiteratureDirectoryRegistry,
  paper: { library: LibraryIdentity; key: string; title: string },
  occupiedDirectories: readonly string[],
): { registry: LiteratureDirectoryRegistry; directory: string } {
  if (
    registry.schema !== 1 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      registry.vaultId,
    )
  ) {
    throw new Error("Invalid layout registry identity or schema.");
  }
  const root = validateVaultRelativePath(registry.outputFolder);
  if (root !== registry.outputFolder)
    throw new Error("Invalid layout output folder.");
  const prefixes = [
    `${root}/${PAPER_STORAGE_DIRECTORY}/`,
    `${root}/${LEGACY_PAPER_STORAGE_DIRECTORY}/`,
  ];
  const used = new Set<string>();
  for (const [id, directory] of Object.entries(registry.directories)) {
    if (
      !/^(user|group|feed):\d+\/paper\/[A-Za-z0-9_-]+$/.test(id) ||
      validateVaultRelativePath(directory) !== directory ||
      !prefixes.some((prefix) => directory.startsWith(prefix))
    ) {
      throw new Error("Invalid registered literature directory.");
    }
    const folded = foldedPath(directory);
    if (used.has(folded))
      throw new Error("Duplicate registered literature directory.");
    used.add(folded);
  }
  const id = layoutPaperId(paper.library, paper.key);
  if (Object.hasOwn(registry.directories, id)) {
    return { registry, directory: registry.directories[id] };
  }
  for (const directory of occupiedDirectories) {
    if (validateVaultRelativePath(directory) !== directory) {
      throw new Error("Invalid occupied directory.");
    }
    used.add(foldedPath(directory));
  }
  const library = libraryIdentityKey(paper.library).replace(":", "-");
  const directory = `${root}/${PAPER_STORAGE_DIRECTORY}/${safePathSegment(paper.title, "Untitled paper")} (${library}-${sourceKey(paper.key)})`;
  if (used.has(foldedPath(directory))) {
    throw new Error(
      "Literature directory is occupied; manual resolution required.",
    );
  }
  return {
    registry: {
      ...registry,
      directories: { ...registry.directories, [id]: directory },
    },
    directory,
  };
}

function sourceKey(key: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(key)) {
    throw new Error("Invalid Zotero source key.");
  }
  return key;
}

export function layoutPaperId(library: LibraryIdentity, key: string): string {
  return `${libraryIdentityKey(library)}/paper/${sourceKey(key)}`;
}

export function layoutCollectionId(
  library: LibraryIdentity,
  key: string,
): string {
  return `${libraryIdentityKey(library)}/collection/${sourceKey(key)}`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function comparePapers(left: LayoutPaper, right: LayoutPaper): number {
  return (
    compareText(left.title.normalize("NFC"), right.title.normalize("NFC")) ||
    compareText(
      layoutPaperId(left.library, left.key),
      layoutPaperId(right.library, right.key),
    )
  );
}

/** Projects a complete source snapshot without reading or writing the Vault. */
export function buildCollectionNavigation(
  outputFolder: string,
  collections: readonly LayoutCollection[],
  papers: readonly LayoutPaper[],
  options: { complete: boolean },
): CollectionNavigation {
  if (!options.complete) {
    throw new Error("Collection snapshot is incomplete; refusing projection.");
  }
  const root = validateVaultRelativePath(outputFolder);
  const paperRoots = [
    `${root}/${PAPER_STORAGE_DIRECTORY}/`,
    `${root}/${LEGACY_PAPER_STORAGE_DIRECTORY}/`,
  ];
  const byId = new Map<string, LayoutCollection>();
  for (const collection of collections) {
    const id = layoutCollectionId(collection.library, collection.key);
    if (byId.has(id)) throw new Error(`Duplicate collection identity: ${id}`);
    if (collection.parentKey !== null) sourceKey(collection.parentKey);
    byId.set(id, collection);
  }

  const verified = new Set<string>();
  for (const id of byId.keys()) {
    const ancestors = new Set<string>();
    let cursor: string | null = id;
    while (cursor !== null && !verified.has(cursor)) {
      if (ancestors.has(cursor))
        throw new Error("Collection hierarchy contains a cycle.");
      ancestors.add(cursor);
      const collection = byId.get(cursor);
      if (!collection) throw new Error(`Missing parent collection: ${cursor}`);
      cursor =
        collection.parentKey === null
          ? null
          : layoutCollectionId(collection.library, collection.parentKey);
    }
    for (const ancestor of ancestors) verified.add(ancestor);
  }

  const active = new Set<string>();
  const members = new Map<string, LayoutPaper[]>();
  const unfiled = new Map<string, LayoutPaper[]>();
  const paperIds = new Set<string>();
  const paperPaths = new Set<string>();
  for (const paper of papers) {
    const id = layoutPaperId(paper.library, paper.key);
    const path = validateVaultRelativePath(paper.paperPath);
    if (
      path !== paper.paperPath ||
      !paperRoots.some((paperRoot) => path.startsWith(paperRoot)) ||
      !path.endsWith(".md")
    ) {
      throw new Error(
        `Paper path is outside the literature directory: ${path}`,
      );
    }
    const foldedPath = path.normalize("NFC").toLowerCase();
    if (paperIds.has(id) || paperPaths.has(foldedPath)) {
      throw new Error(
        "Duplicate paper identity or path in collection snapshot.",
      );
    }
    paperIds.add(id);
    paperPaths.add(foldedPath);
    const libraryId = libraryIdentityKey(paper.library);
    const uniqueKeys = new Set(paper.collectionKeys);
    if (uniqueKeys.size === 0) {
      const entries = unfiled.get(libraryId) ?? [];
      entries.push(paper);
      unfiled.set(libraryId, entries);
    }
    for (const key of uniqueKeys) {
      const collectionId = layoutCollectionId(paper.library, key);
      if (!byId.has(collectionId)) {
        throw new Error(
          `Missing collection in complete snapshot: ${collectionId}`,
        );
      }
      const entries = members.get(collectionId) ?? [];
      entries.push(paper);
      members.set(collectionId, entries);
      let cursor: string | null = collectionId;
      while (cursor !== null) {
        const collection: LayoutCollection = byId.get(cursor)!;
        active.add(cursor);
        cursor =
          collection.parentKey === null
            ? null
            : layoutCollectionId(collection.library, collection.parentKey);
      }
    }
  }

  const children = new Map<string, string[]>();
  for (const id of active) {
    const collection = byId.get(id)!;
    if (collection.parentKey === null) continue;
    const parentId = layoutCollectionId(
      collection.library,
      collection.parentKey,
    );
    const ids = children.get(parentId) ?? [];
    ids.push(id);
    children.set(parentId, ids);
  }

  const pages = [...active]
    .map((id): CollectionNavigationPage => {
      const collection = byId.get(id)!;
      const parentId =
        collection.parentKey === null
          ? null
          : layoutCollectionId(collection.library, collection.parentKey);
      return {
        id,
        libraryId: libraryIdentityKey(collection.library),
        key: collection.key,
        name: collection.name,
        parentId,
        childIds: [...(children.get(id) ?? [])].sort(compareText),
        papers: [...(members.get(id) ?? [])].sort(comparePapers),
      };
    })
    .sort((left, right) => compareText(left.id, right.id));

  return {
    pages,
    unfiled: [...unfiled]
      .map(([libraryId, entries]) => ({
        libraryId,
        papers: [...entries].sort(comparePapers),
      }))
      .sort((left, right) => compareText(left.libraryId, right.libraryId)),
  };
}
