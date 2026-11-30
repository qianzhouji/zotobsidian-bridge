import {
  buildCollectionNavigation,
  type LayoutCollection,
  type LayoutPaper,
} from "../core/library-layout.ts";
import { generateCollectionPages } from "../core/collection-pages.ts";
import {
  readCollectionCheckpoint,
  synchronizeCollectionPages,
  type CollectionSyncContext,
  type CollectionSyncCheckpoint,
} from "../core/collection-sync.ts";
import {
  prepareCollectionPage,
  enqueueCollectionPage,
  collectCollectionPageResponse,
  acknowledgeCollectionPageResponse,
  collectionPageRequestExists,
  collectionNavigationAvailable,
} from "../adapters/collection-queue.ts";
import {
  findMarkdownByFrontmatter,
  readVaultFile,
} from "../adapters/vault-storage.ts";
import { readFrontmatterValue } from "../core/markdown.ts";
import {
  getIndexPath,
  getLibraryIdentity,
  getOutputFolder,
  getPreference,
  getVaultPath,
  validateVault,
} from "./annotation-card.ts";
import { libraryIdentityKey } from "../core/models.ts";
import {
  LITERATURE_LAYOUT_FILE,
  readLiteratureLayoutMarker,
} from "../core/literature-layout.ts";
import { acquireMigrationWriterLease } from "../adapters/migration-writer-lease.ts";
import {
  collectionPageIdentity,
  readCollectionPathRegistry,
} from "../core/collection-path-registry.ts";
import { splitCollectionIndex } from "../core/collection-index.ts";
import {
  isLibraryInCollectionScope,
  readCollectionNavigationScope,
} from "../core/collection-scope.ts";
import {
  readCollectionSourceSnapshot,
  type CollectionSourceSnapshot,
} from "../core/collection-source-snapshot.ts";
import {
  LEGACY_PAPER_STORAGE_DIRECTORY,
  PAPER_STORAGE_DIRECTORY,
} from "../core/layout-paths.ts";

let tail: Promise<unknown> = Promise.resolve();
let snapshotGeneration = 0;
let collectionSnapshotDirty = false;
let collectionSnapshotRequiresFullScan = false;
const changedPaperItemIDs = new Set<number>();
let collectionRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let automaticRefreshRunning = false;

function scheduleCollectionRefresh(delay = 500): void {
  if (collectionRefreshTimer !== null) clearTimeout(collectionRefreshTimer);
  collectionRefreshTimer = setTimeout(() => {
    collectionRefreshTimer = null;
    void refreshCollectionNavigationAutomatically();
  }, delay);
}

export function notifyCollectionNavigationChange(): void {
  snapshotGeneration++;
  collectionSnapshotDirty = true;
  collectionSnapshotRequiresFullScan = true;
  changedPaperItemIDs.clear();
  scheduleCollectionRefresh();
}

function notifyCollectionPaperChanges(ids: readonly number[]): void {
  if (!ids.length) return;
  snapshotGeneration++;
  collectionSnapshotDirty = true;
  if (!collectionSnapshotRequiresFullScan)
    for (const id of ids) changedPaperItemIDs.add(id);
  scheduleCollectionRefresh();
}

function isRegularLibraryItem(value: unknown): value is Zotero.Item {
  if (!value || typeof value !== "object") return false;
  const item = value as Zotero.Item;
  return typeof item.isRegularItem === "function" && item.isRegularItem();
}

function snapshotItems(extraData: unknown): unknown[] {
  return Array.isArray(extraData)
    ? extraData
    : extraData && typeof extraData === "object"
      ? Object.values(extraData as Record<string, unknown>)
      : [];
}

export async function notifyCollectionNavigationItemChange(
  event: _ZoteroTypes.Notifier.Event,
  type: _ZoteroTypes.Notifier.Type,
  ids: (string | number)[],
  extraData: unknown,
): Promise<void> {
  if (type === "collection" || type === "collection-item" || type === "trash") {
    notifyCollectionNavigationChange();
    return;
  }
  if (type !== "item") return;
  if (!["add", "modify", "delete", "move", "trash", "refresh"].includes(event))
    return;

  if (event === "delete") {
    const removedItems = snapshotItems(extraData);
    const identifiedItems = removedItems.filter(
      (value) =>
        Boolean(value) &&
        typeof value === "object" &&
        typeof (value as Zotero.Item).isRegularItem === "function",
    );
    if (identifiedItems.length === removedItems.length && removedItems.length) {
      if (removedItems.some(isRegularLibraryItem))
        notifyCollectionNavigationChange();
      return;
    }
  }

  const modifiedPaperIDs: number[] = [];
  for (const value of ids) {
    const id = typeof value === "number" ? value : Number(value);
    if (!Number.isSafeInteger(id)) continue;
    const item = await Zotero.Items.getAsync(id);
    if (isRegularLibraryItem(item)) {
      if (event === "modify") modifiedPaperIDs.push(id);
      else {
        notifyCollectionNavigationChange();
        return;
      }
    }
    if (!item) {
      // An unresolved notification cannot be safely applied to the cached snapshot.
      if (["modify", "delete", "trash", "refresh"].includes(event)) {
        notifyCollectionNavigationChange();
        return;
      }
    }
  }
  if (event === "modify") notifyCollectionPaperChanges(modifiedPaperIDs);
}

async function refreshCollectionNavigationAutomatically(): Promise<void> {
  if (!collectionSnapshotDirty) return;
  if (automaticRefreshRunning) return;
  automaticRefreshRunning = true;
  const generation = snapshotGeneration;
  try {
    const target = await context();
    if (!target || !(await collectionNavigationAvailable(target))) return;
    const incrementalIDs = collectionSnapshotRequiresFullScan
      ? []
      : [...changedPaperItemIDs];
    await refreshCollectionNavigationWithChanges(incrementalIDs);
  } catch (error) {
    Zotero.debug(
      `[Zotero Obsidian Bridge] Automatic collection refresh remains pending: ${String(error)}`,
    );
  } finally {
    automaticRefreshRunning = false;
    if (snapshotGeneration !== generation) scheduleCollectionRefresh();
  }
}

function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const next = tail.then(operation, operation);
  tail = next.catch(() => {});
  return next;
}

async function context(): Promise<CollectionSyncContext | null> {
  if (getPreference("writerMode") !== "companion")
    throw new Error("Collection navigation requires companion mode.");
  const vaultId = getPreference("companionVaultId");
  const outputFolder = getOutputFolder();
  const vaultRoot = getVaultPath();
  if (!vaultId || !vaultRoot)
    throw new Error("Collection navigation pairing is incomplete.");
  const markerContents = await readVaultFile(
    vaultRoot,
    `${outputFolder}/${LITERATURE_LAYOUT_FILE}`,
  );
  if (markerContents === null) return null;
  const marker = readLiteratureLayoutMarker(JSON.parse(markerContents), {
    vaultId,
    outputFolder,
  });
  return {
    vaultId,
    outputFolder,
    layoutGeneration: marker.generation,
  };
}

async function stateFile(value: CollectionSyncContext): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([
        getVaultPath(),
        value.vaultId,
        value.outputFolder,
        value.layoutGeneration,
      ]),
    ),
  );
  const key = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return PathUtils.join(
    PathUtils.parent(getIndexPath())!,
    `collections-${key}.json`,
  );
}

function sourceSnapshotFile(checkpointFile: string): string {
  return `${checkpointFile}.source.json`;
}

async function loadSourceSnapshot(
  file: string,
  target: CollectionSyncContext,
): Promise<CollectionSourceSnapshot | null> {
  if (!(await IOUtils.exists(file))) return null;
  const source = Zotero.File.pathToFile(file);
  if (source.isSymlink() || source.fileSize > 32 * 1024 * 1024)
    throw new Error("Unsafe or oversized collection source snapshot.");
  return readCollectionSourceSnapshot(await IOUtils.readJSON(file), target);
}

async function saveSourceSnapshot(
  file: string,
  target: CollectionSyncContext,
  data: Pick<CollectionSourceSnapshot, "collections" | "papers">,
): Promise<void> {
  const snapshot = readCollectionSourceSnapshot(
    { schema: 1, ...target, ...data },
    target,
  );
  if (
    new TextEncoder().encode(JSON.stringify(snapshot)).length >
    32 * 1024 * 1024
  )
    throw new Error("Collection source snapshot exceeds the file size limit.");
  const directory = PathUtils.parent(file);
  if (!directory)
    throw new Error("Collection source snapshot path is unavailable.");
  if (await IOUtils.exists(file)) {
    const existing = Zotero.File.pathToFile(file);
    if (existing.isSymlink() || existing.fileSize > 32 * 1024 * 1024)
      throw new Error("Unsafe or oversized collection source snapshot.");
  }
  await IOUtils.makeDirectory(directory, {
    createAncestors: true,
    ignoreExisting: true,
  });
  await IOUtils.writeJSON(file, snapshot, {
    mode: "overwrite",
    tmpPath: `${file}.${crypto.randomUUID()}.tmp`,
    backupFile: `${file}.bak`,
    flush: true,
  });
}

function adapters(file: string, target: CollectionSyncContext) {
  return {
    load: async () => {
      if (!(await IOUtils.exists(file))) return null;
      const existing = Zotero.File.pathToFile(file);
      if (existing.isSymlink() || existing.fileSize > 32 * 1024 * 1024)
        throw new Error("Unsafe or oversized collection checkpoint.");
      return IOUtils.readJSON(file);
    },
    save: async (state: CollectionSyncCheckpoint) => {
      readCollectionCheckpoint(state, target);
      if (
        new TextEncoder().encode(JSON.stringify(state)).length >
        32 * 1024 * 1024
      )
        throw new Error("Collection checkpoint exceeds the size limit.");
      const directory = PathUtils.parent(file);
      if (!directory)
        throw new Error("Collection checkpoint path is unavailable.");
      await IOUtils.makeDirectory(directory, {
        createAncestors: true,
        ignoreExisting: true,
      });
      await IOUtils.writeJSON(file, state, {
        mode: "overwrite",
        tmpPath: `${file}.${crypto.randomUUID()}.tmp`,
        backupFile: `${file}.bak`,
        flush: true,
      });
    },
    prepare: prepareCollectionPage,
    enqueue: enqueueCollectionPage,
    receipt: collectCollectionPageResponse,
    acknowledge: acknowledgeCollectionPageResponse,
    requestExists: collectionPageRequestExists,
  };
}

async function verifiedCollectionPathMoves(
  root: string,
  target: CollectionSyncContext,
  checkpoint: CollectionSyncCheckpoint,
): Promise<{ paths: Record<string, string>; authorized: Map<string, string> }> {
  const configuredQueue = getPreference("companionQueuePath");
  if (!configuredQueue || !PathUtils.isAbsolute(configuredQueue))
    return { paths: {}, authorized: new Map() };
  const queueRoot = PathUtils.normalize(configuredQueue);
  const registryPath = PathUtils.join(queueRoot, "navigation", "paths.json");
  let cursor: string | null = registryPath;
  while (cursor) {
    const file = Zotero.File.pathToFile(cursor);
    if (file.exists() && file.isSymlink())
      throw new Error("Collection path registry cannot follow symbolic links.");
    const parent = PathUtils.parent(cursor);
    if (!parent || parent === cursor) break;
    cursor = parent;
  }
  if (!(await IOUtils.exists(registryPath)))
    return { paths: {}, authorized: new Map() };
  const registryFile = Zotero.File.pathToFile(registryPath);
  if (registryFile.isSymlink() || registryFile.fileSize > 4 * 1024 * 1024)
    throw new Error("Unsafe or oversized collection path registry.");
  const registry = readCollectionPathRegistry(
    await IOUtils.readJSON(registryPath),
    {
      vaultId: target.vaultId,
      outputFolder: target.outputFolder,
      layoutGeneration: target.layoutGeneration,
    },
  );
  const paths: Record<string, string> = {};
  const authorized = new Map<string, string>();
  for (const [collectionId, relativePath] of Object.entries(registry.pages)) {
    const previous = checkpoint.pages[collectionId];
    if (!previous || previous.relativePath === relativePath) continue;
    if (
      checkpoint.pending.some(
        (job) => job.request.collectionId === collectionId,
      )
    )
      continue;
    const oldContents = await readVaultFile(root, previous.relativePath);
    if (oldContents !== null)
      throw new Error(
        `Collection page move is ambiguous; both registered and new paths exist: ${collectionId}`,
      );
    const movedContents = await readVaultFile(root, relativePath);
    if (
      movedContents === null ||
      collectionPageIdentity(movedContents) !== collectionId ||
      splitCollectionIndex(movedContents).managed !== previous.managed
    ) {
      throw new Error(
        `Moved collection page identity or managed content changed: ${collectionId}`,
      );
    }
    paths[collectionId] = relativePath;
    authorized.set(collectionId, relativePath);
  }
  return { paths, authorized };
}

async function snapshot(
  root: string,
  folder: string,
): Promise<{ collections: LayoutCollection[]; papers: LayoutPaper[] }> {
  const generation = snapshotGeneration;
  const layout = await readVaultFile(
    root,
    `${folder}/${LITERATURE_LAYOUT_FILE}`,
  );
  if (layout === null)
    throw new Error(
      "Enable separated literature storage or complete the legacy migration before classification.",
    );
  const literatureLayout = readLiteratureLayoutMarker(JSON.parse(layout), {
    vaultId: getPreference("companionVaultId"),
    outputFolder: folder,
  });
  const paths = await findMarkdownByFrontmatter(root, folder, {
    type: "zotero-paper",
  });
  if (paths.length > 10000)
    throw new Error("Collection snapshot exceeds the document limit.");
  if (
    paths.some(
      (path) =>
        !path.startsWith(
          `${folder}/${literatureLayout.literatureDirectory}/`,
        ) &&
        !path.startsWith(`${folder}/${PAPER_STORAGE_DIRECTORY}/`) &&
        !path.startsWith(`${folder}/${LEGACY_PAPER_STORAGE_DIRECTORY}/`),
    )
  ) {
    throw new Error(
      "Legacy literature directories require a verified layout migration before classification.",
    );
  }
  const libraries = new Map(
    Zotero.Libraries.getAll()
      .filter(
        (library) =>
          library.libraryType === "user" || library.libraryType === "group",
      )
      .map((library) => [
        libraryIdentityKey(getLibraryIdentity(library.libraryID)),
        library,
      ]),
  );
  const scope = readCollectionNavigationScope(
    Zotero.Prefs.get(
      "extensions.zotero.zoteroobsidianbridge.collectionNavigationScope",
      true,
    ),
  );
  const papers: LayoutPaper[] = [];
  const usedLibraries = new Set<number>();
  for (const path of paths) {
    const markdown = await readVaultFile(root, path);
    if (markdown === null)
      throw new Error(
        "A paper disappeared while taking the collection snapshot.",
      );
    const libraryKey = readFrontmatterValue(markdown, "zotero_library");
    const itemKey = readFrontmatterValue(markdown, "zotero_item_key");
    const paperId = readFrontmatterValue(markdown, "bridge_paper_id");
    if (
      typeof libraryKey !== "string" ||
      typeof itemKey !== "string" ||
      paperId !== `${libraryKey}/paper/${itemKey}`
    ) {
      throw new Error("Paper identity is missing or ambiguous.");
    }
    const [libraryType, rawTypeID] = libraryKey.split(":");
    const typeID = Number(rawTypeID);
    if (
      (libraryType !== "user" && libraryType !== "group") ||
      !Number.isSafeInteger(typeID) ||
      typeID < 0
    ) {
      throw new Error("Paper library identity is invalid.");
    }
    const libraryIdentity = { type: libraryType, typeID } as const;
    if (!isLibraryInCollectionScope(scope, libraryIdentity)) continue;
    const library = libraries.get(libraryKey);
    if (!library)
      throw new Error(
        "A paper's Zotero library is unavailable; previous classification was preserved.",
      );
    usedLibraries.add(library.libraryID);
    const item = await Zotero.Items.getByLibraryAndKeyAsync(
      library.libraryID,
      itemKey,
    );
    if (!item)
      throw new Error(
        "A source paper is unavailable; previous classification was preserved.",
      );
    if (item.deleted) continue;
    const membership = item.getCollections();
    const keys = membership.map((id) => {
      const collection = Zotero.Collections.get(id);
      if (!collection || collection.libraryID !== library.libraryID)
        throw new Error("Collection membership is incomplete.");
      return collection.key;
    });
    papers.push({
      library: libraryIdentity,
      key: itemKey,
      title: String(item.getField("title") || itemKey),
      paperPath: path,
      collectionKeys: keys,
    });
  }
  const collections: LayoutCollection[] = [];
  for (const libraryID of usedLibraries) {
    const identity = getLibraryIdentity(libraryID);
    for (const collection of Zotero.Collections.getByLibrary(libraryID, true)) {
      const parent = collection.parentID
        ? Zotero.Collections.get(collection.parentID)
        : null;
      if (collection.parentID && (!parent || parent.libraryID !== libraryID))
        throw new Error("Collection ancestry is incomplete.");
      collections.push({
        library: identity,
        key: collection.key,
        name: collection.name,
        parentKey: parent?.key ?? null,
      });
      if (collections.length > 10000)
        throw new Error("Collection tree exceeds the supported limit.");
    }
  }
  if (generation !== snapshotGeneration)
    throw new Error(
      "Zotero changed during classification; retry without replacing the previous navigation.",
    );
  return { collections, papers };
}

async function updateSourceSnapshot(
  root: string,
  target: CollectionSyncContext,
  previous: CollectionSourceSnapshot,
  itemIDs: readonly number[],
): Promise<Pick<CollectionSourceSnapshot, "collections" | "papers"> | null> {
  const scope = readCollectionNavigationScope(
    Zotero.Prefs.get(
      "extensions.zotero.zoteroobsidianbridge.collectionNavigationScope",
      true,
    ),
  );
  const papers = previous.papers.map((paper) => ({
    ...paper,
    library: { ...paper.library },
    collectionKeys: [...paper.collectionKeys],
  }));
  const libraries = new Map(
    Zotero.Libraries.getAll()
      .filter(
        (library) =>
          library.libraryType === "user" || library.libraryType === "group",
      )
      .map((library) => [
        libraryIdentityKey(getLibraryIdentity(library.libraryID)),
        library,
      ]),
  );
  const collectionIDs = new Set(
    previous.collections.map(
      (collection) =>
        `${libraryIdentityKey(collection.library)}/${collection.key}`,
    ),
  );
  const seen = new Set<number>();
  for (const itemID of itemIDs) {
    if (seen.has(itemID)) continue;
    seen.add(itemID);
    const item = await Zotero.Items.getAsync(itemID);
    if (
      !isRegularLibraryItem(item) ||
      item.deleted ||
      !Number.isSafeInteger(item.libraryID) ||
      typeof item.key !== "string"
    )
      return null;
    const identity = getLibraryIdentity(item.libraryID);
    if (!isLibraryInCollectionScope(scope, identity)) return null;
    const libraryKey = libraryIdentityKey(identity);
    if (!libraries.has(libraryKey)) return null;
    const paper = papers.find(
      (candidate) =>
        candidate.library.type === identity.type &&
        candidate.library.typeID === identity.typeID &&
        candidate.key === item.key,
    );
    if (!paper) return null;
    const contents = await readVaultFile(root, paper.paperPath);
    if (
      contents === null ||
      readFrontmatterValue(contents, "zotero_library") !== libraryKey ||
      readFrontmatterValue(contents, "zotero_item_key") !== item.key ||
      readFrontmatterValue(contents, "bridge_paper_id") !==
        `${libraryKey}/paper/${item.key}`
    )
      return null;
    const collectionKeys: string[] = [];
    for (const id of item.getCollections()) {
      const collection = Zotero.Collections.get(id);
      if (!collection || collection.libraryID !== item.libraryID) return null;
      if (!collectionIDs.has(`${libraryKey}/${collection.key}`)) return null;
      if (collectionKeys.includes(collection.key)) return null;
      collectionKeys.push(collection.key);
    }
    paper.title = String(item.getField("title") || item.key);
    paper.collectionKeys = collectionKeys;
  }
  return {
    collections: previous.collections.map((collection) => ({
      ...collection,
      library: { ...collection.library },
    })),
    papers,
  };
}

function projectCollectionPages(
  target: CollectionSyncContext,
  checkpoint: CollectionSyncCheckpoint,
  data: Pick<CollectionSourceSnapshot, "collections" | "papers">,
  movedPaths: Record<string, string>,
) {
  const navigation = buildCollectionNavigation(
    target.outputFolder,
    data.collections,
    data.papers,
    { complete: true },
  );
  const paths = Object.fromEntries(
    Object.entries(checkpoint.pages).map(([id, page]) => [
      id,
      page.relativePath,
    ]),
  );
  Object.assign(paths, movedPaths);
  for (const job of checkpoint.pending)
    paths[job.request.collectionId] = job.request.relativePath;
  const pages = generateCollectionPages(target.outputFolder, navigation, paths);
  const activeIds = new Set(pages.map((page) => page.collectionId));
  for (const [collectionId, previous] of Object.entries(checkpoint.pages)) {
    if (activeIds.has(collectionId)) continue;
    pages.push({
      collectionId,
      relativePath: previous.relativePath,
      managed:
        "# Collection not currently indexed\n\nNo synchronized Zotero literature currently references this collection. This page is retained to preserve its path and personal content.",
    });
  }
  pages.sort((left, right) =>
    left.collectionId < right.collectionId
      ? -1
      : left.collectionId > right.collectionId
        ? 1
        : 0,
  );
  return pages;
}

function sourceSnapshotMatchesPlan(
  target: CollectionSyncContext,
  checkpoint: CollectionSyncCheckpoint,
  data: Pick<CollectionSourceSnapshot, "collections" | "papers">,
  movedPaths: Record<string, string>,
): boolean {
  if (!checkpoint.planned.length) return false;
  const projected = projectCollectionPages(
    target,
    checkpoint,
    data,
    movedPaths,
  );
  return (
    projected.length === checkpoint.planned.length &&
    projected.every((page, index) => {
      const planned = checkpoint.planned[index];
      return (
        page.collectionId === planned.collectionId &&
        page.relativePath === planned.relativePath &&
        page.managed === planned.managed
      );
    })
  );
}

async function refreshCurrentCollectionSnapshot(
  target: CollectionSyncContext,
  incrementalItemIDs: readonly number[] = [],
  generation = snapshotGeneration,
): Promise<{ pending: number; conflicts: number; pages: number }> {
  const root = getVaultPath();
  await validateVault(root);
  const file = await stateFile(target);
  const io = adapters(file, target);
  const checkpoint = readCollectionCheckpoint(await io.load(), target);
  const sourceFile = sourceSnapshotFile(file);
  const movedPages = await verifiedCollectionPathMoves(
    root,
    target,
    checkpoint,
  );
  let data: Pick<CollectionSourceSnapshot, "collections" | "papers"> | null =
    null;
  if (incrementalItemIDs.length) {
    try {
      const cached = await loadSourceSnapshot(sourceFile, target);
      if (
        cached &&
        sourceSnapshotMatchesPlan(target, checkpoint, cached, movedPages.paths)
      )
        data = await updateSourceSnapshot(
          root,
          target,
          cached,
          incrementalItemIDs,
        );
    } catch (error) {
      Zotero.debug(
        `[Zotero Obsidian Bridge] Ignoring collection cache and taking a full snapshot: ${String(error)}`,
      );
    }
  }
  if (!data) data = await snapshot(root, target.outputFolder);
  const scope = readCollectionNavigationScope(
    Zotero.Prefs.get(
      "extensions.zotero.zoteroobsidianbridge.collectionNavigationScope",
      true,
    ),
  );
  if (
    data.papers.length === 0 &&
    scope.mode === "all" &&
    Object.keys(checkpoint.pages).length > 0
  ) {
    throw new Error(
      "No synchronized papers were found; existing collection navigation was preserved. Check the Vault, library scope and paper metadata before retrying.",
    );
  }
  const pages = projectCollectionPages(
    target,
    checkpoint,
    data,
    movedPages.paths,
  );
  const state = await synchronizeCollectionPages(
    target,
    pages,
    io,
    movedPages.authorized,
  );
  if (!(await IOUtils.exists(file))) await io.save(state);
  await saveSourceSnapshot(sourceFile, target, data);
  if (generation === snapshotGeneration) collectionSnapshotDirty = false;
  return {
    pending: state.pending.length,
    conflicts: Object.keys(state.conflicts).length,
    pages: pages.length,
  };
}

export function refreshCollectionNavigation(): Promise<{
  pending: number;
  conflicts: number;
  pages: number;
}> {
  return refreshCollectionNavigationWithChanges([]);
}

function refreshCollectionNavigationWithChanges(
  incrementalItemIDs: readonly number[],
): Promise<{ pending: number; conflicts: number; pages: number }> {
  const generation = snapshotGeneration;
  return serialize(async () => {
    const releaseLease = await acquireMigrationWriterLease();
    try {
      const target = await context();
      if (!target)
        throw new Error(
          "Enable separated literature storage before refreshing collection navigation.",
        );
      const result = await refreshCurrentCollectionSnapshot(
        target,
        incrementalItemIDs,
        generation,
      );
      if (snapshotGeneration === generation) {
        collectionSnapshotRequiresFullScan = false;
        if (incrementalItemIDs.length)
          for (const id of incrementalItemIDs) changedPaperItemIDs.delete(id);
        else changedPaperItemIDs.clear();
      }
      return result;
    } finally {
      await releaseLease();
    }
  });
}

export function reconcileCollectionNavigation(): Promise<void> {
  return serialize(async () => {
    if (
      getPreference("writerMode") !== "companion" ||
      !getPreference("companionVaultId") ||
      !getVaultPath()
    )
      return;
    const releaseLease = await acquireMigrationWriterLease();
    try {
      const target = await context();
      if (!target) return;
      const file = await stateFile(target);
      const hasCheckpoint = await IOUtils.exists(file);
      const hasSource = await IOUtils.exists(sourceSnapshotFile(file));
      if (collectionSnapshotDirty || !hasCheckpoint || !hasSource) {
        if (!(await collectionNavigationAvailable(target))) return;
        await refreshCurrentCollectionSnapshot(target);
        return;
      }
      await synchronizeCollectionPages(target, null, adapters(file, target));
    } finally {
      await releaseLease();
    }
  });
}

export function stopCollectionNavigationNotifications(): void {
  if (collectionRefreshTimer !== null) clearTimeout(collectionRefreshTimer);
  collectionRefreshTimer = null;
}

export async function waitForCollectionNavigation(): Promise<void> {
  await tail;
}
