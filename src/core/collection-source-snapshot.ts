import type { LayoutCollection, LayoutPaper } from "./library-layout.ts";
import type { CollectionSyncContext } from "./collection-sync.ts";
import { validateVaultRelativePath } from "./models.ts";
import type { LibraryIdentity } from "./models.ts";
import {
  LEGACY_PAPER_STORAGE_DIRECTORY,
  PAPER_STORAGE_DIRECTORY,
} from "./layout-paths.ts";

export interface CollectionSourceSnapshot extends CollectionSyncContext {
  schema: 1;
  collections: LayoutCollection[];
  papers: LayoutPaper[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validIdentity(value: unknown): value is LibraryIdentity {
  return (
    isRecord(value) &&
    (value.type === "user" || value.type === "group") &&
    Number.isSafeInteger(value.typeID) &&
    Number(value.typeID) >= 0
  );
}

function validKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value);
}

function collectionId(library: LibraryIdentity, key: string): string {
  return `${library.type}:${library.typeID}/collection/${key}`;
}

export function readCollectionSourceSnapshot(
  value: unknown,
  context: CollectionSyncContext,
): CollectionSourceSnapshot {
  if (
    !isRecord(value) ||
    value.schema !== 1 ||
    value.vaultId !== context.vaultId ||
    value.outputFolder !== context.outputFolder ||
    value.layoutGeneration !== context.layoutGeneration ||
    !Array.isArray(value.collections) ||
    !Array.isArray(value.papers) ||
    value.collections.length > 10000 ||
    value.papers.length > 10000
  ) {
    throw new Error("Invalid or mismatched collection source snapshot.");
  }

  const collections: LayoutCollection[] = [];
  const collectionIds = new Set<string>();
  let bytes = 0;
  for (const candidate of value.collections) {
    if (
      !isRecord(candidate) ||
      !validIdentity(candidate.library) ||
      !validKey(candidate.key) ||
      typeof candidate.name !== "string" ||
      candidate.name.length > 4096 ||
      (candidate.parentKey !== null && !validKey(candidate.parentKey))
    ) {
      throw new Error("Invalid collection source snapshot entry.");
    }
    const id = collectionId(candidate.library, candidate.key);
    if (collectionIds.has(id))
      throw new Error("Duplicate collection source snapshot identity.");
    collectionIds.add(id);
    bytes += new TextEncoder().encode(candidate.name).length;
    collections.push({
      library: { ...candidate.library },
      key: candidate.key,
      name: candidate.name,
      parentKey: candidate.parentKey,
    });
  }

  const papers: LayoutPaper[] = [];
  const paperIds = new Set<string>();
  const paperPaths = new Set<string>();
  const paperPrefixes = [
    `${context.outputFolder}/${PAPER_STORAGE_DIRECTORY}/`,
    `${context.outputFolder}/${LEGACY_PAPER_STORAGE_DIRECTORY}/`,
  ];
  for (const candidate of value.papers) {
    if (
      !isRecord(candidate) ||
      !validIdentity(candidate.library) ||
      !validKey(candidate.key) ||
      typeof candidate.title !== "string" ||
      candidate.title.length > 10000 ||
      typeof candidate.paperPath !== "string" ||
      !Array.isArray(candidate.collectionKeys) ||
      candidate.collectionKeys.length > 10000
    ) {
      throw new Error("Invalid paper source snapshot entry.");
    }
    const paperPath = validateVaultRelativePath(candidate.paperPath);
    if (
      paperPath !== candidate.paperPath ||
      !paperPrefixes.some((prefix) => paperPath.startsWith(prefix))
    )
      throw new Error(
        "Paper source snapshot path is outside literature storage.",
      );
    const id = `${candidate.library.type}:${candidate.library.typeID}/paper/${candidate.key}`;
    const foldedPath = paperPath.normalize("NFC").toLowerCase();
    if (paperIds.has(id) || paperPaths.has(foldedPath))
      throw new Error("Duplicate paper source snapshot identity or path.");
    paperIds.add(id);
    paperPaths.add(foldedPath);
    const keys = new Set<string>();
    for (const key of candidate.collectionKeys) {
      if (!validKey(key) || keys.has(key))
        throw new Error("Invalid paper collection membership snapshot.");
      if (!collectionIds.has(collectionId(candidate.library, key)))
        throw new Error("Paper references an uncached collection.");
      keys.add(key);
    }
    bytes +=
      new TextEncoder().encode(candidate.title).length +
      new TextEncoder().encode(paperPath).length;
    papers.push({
      library: { ...candidate.library },
      key: candidate.key,
      title: candidate.title,
      paperPath,
      collectionKeys: [...keys],
    });
  }
  if (bytes > 16 * 1024 * 1024)
    throw new Error("Collection source snapshot exceeds the size limit.");
  if (new TextEncoder().encode(JSON.stringify(value)).length > 32 * 1024 * 1024)
    throw new Error(
      "Collection source snapshot exceeds the serialized size limit.",
    );

  for (const collection of collections) {
    if (
      collection.parentKey !== null &&
      !collectionIds.has(collectionId(collection.library, collection.parentKey))
    ) {
      throw new Error("Collection source snapshot has a missing parent.");
    }
  }

  return {
    schema: 1,
    vaultId: context.vaultId,
    outputFolder: context.outputFolder,
    layoutGeneration: context.layoutGeneration,
    collections,
    papers,
  };
}
