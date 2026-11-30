import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  App,
  FileSystemAdapter,
  MarkdownView,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TAbstractFile,
  TFile,
  TFolder,
  resolveSubpath,
} from "obsidian";
import {
  assertAllowedCompanionPath,
  assertCompanionVaultPairing,
  COMPANION_PROTOCOL_VERSION,
  MAX_COMPANION_RESOURCE_BYTES,
  type CompanionWriteRequest,
  type CompanionWriteResponse,
  type CompanionProtocolVersion,
  normalizeVaultRelativePath,
  validateCompanionAck,
  validateCompanionRequest,
} from "../../src/adapters/companion-protocol.ts";
import {
  assertImageDecodable,
  detectImageFormat,
} from "../../src/core/image-resource.ts";
import {
  hasSameMarkdownExceptUpdatedAt,
  readFrontmatterValue,
} from "../../src/core/markdown.ts";
import {
  assertQueueOutsideVault,
  assertVaultPathContained,
} from "./path-safety.ts";
import {
  acquireQueueOwnership,
  QueueOwnershipError,
  type QueueOwnership,
} from "./queue-ownership.ts";
import { isRetryableFileError, retryDelayMs } from "./retry-policy.ts";
import { NoteQueryService } from "./note-query-service.ts";
import { GraphVisibilityController } from "./graph-visibility.ts";
import { validateNoteQueryPath } from "../../src/core/note-query-protocol.ts";
import { processCollectionQueue } from "./collection-queue.ts";
import { publishCollectionPagePath } from "./collection-path-registry.ts";
import { collectionPageIdentity } from "../../src/core/collection-path-registry.ts";
import {
  auditLiteratureMigrationFiles,
  previewLiteratureMigration,
  sameLiteratureMigrationSnapshot,
  type LiteratureMigrationPreview,
} from "./literature-migration.ts";
import {
  activeLiteratureMigration,
  activeMigrationWriterCount,
  createLiteratureMigration,
  resumeLiteratureMigration,
  rollbackLiteratureMigration,
} from "./literature-migration-transaction.ts";
import {
  LITERATURE_LAYOUT_FILE,
  readLiteratureLayoutMarker,
  assertLiteratureWritePath,
} from "../../src/core/literature-layout.ts";
import {
  COLLECTION_INDEX_FILENAME,
  COLLECTION_STORAGE_DIRECTORY,
  LEGACY_COLLECTION_INDEX_FILENAME,
  LEGACY_COLLECTION_STORAGE_DIRECTORY,
  PAPER_STORAGE_DIRECTORY,
} from "../../src/core/layout-paths.ts";

interface BridgeSettings {
  queueDirectory: string;
  outputFolder: string;
  vaultId: string;
  notePreviewEnabled: boolean;
  noteReadFolders: string[];
  hideZoteroNotesInGraph: boolean;
  collectionNavigationEnabled: boolean;
  migrationTransactionId: string;
}

const DEFAULT_SETTINGS: BridgeSettings = {
  queueDirectory: "",
  outputFolder: "Zotero Literature",
  vaultId: "",
  notePreviewEnabled: false,
  noteReadFolders: [],
  hideZoteroNotesInGraph: true,
  collectionNavigationEnabled: false,
  migrationTransactionId: "",
};
const pollIntervalMs = 200;

class DeferredWriteError extends Error {}
class WriteConflictError extends Error {}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function writeIdentity(markdown: string): { cardId: string; sourceId: string } {
  const cardId =
    readFrontmatterValue(markdown, "bridge_card_id") ??
    readFrontmatterValue(markdown, "bridge_paper_id");
  const sourceId = readFrontmatterValue(markdown, "bridge_source_id");
  if (
    typeof cardId !== "string" ||
    typeof sourceId !== "string" ||
    !cardId ||
    !sourceId
  ) {
    throw new WriteConflictError(
      "Markdown is missing bridge identity metadata.",
    );
  }
  return { cardId, sourceId };
}

function existingMatchesRequest(
  markdown: string,
  request: CompanionWriteRequest,
): boolean {
  try {
    const identity = writeIdentity(markdown);
    return (
      identity.cardId === request.cardId &&
      identity.sourceId === request.sourceId
    );
  } catch {
    const type = readFrontmatterValue(markdown, "type");
    const library = readFrontmatterValue(markdown, "zotero_library");
    const itemKey = readFrontmatterValue(markdown, "zotero_item_key");
    return (
      type === "zotero-paper" &&
      typeof library === "string" &&
      typeof itemKey === "string" &&
      request.sourceId === `${library}/paper/${itemKey}` &&
      request.cardId === request.sourceId
    );
  }
}

function hasSameContentExceptUpdatedAt(
  current: string,
  requested: string,
): boolean {
  return hasSameMarkdownExceptUpdatedAt(current, requested);
}

function isInsideActiveEditor(app: App, pathValue: string): boolean {
  return app.workspace.getLeavesOfType("markdown").some((leaf) => {
    const view = leaf.view;
    return view instanceof MarkdownView && view.file?.path === pathValue;
  });
}

function isSameOrInsidePath(candidate: string, root: string): boolean {
  const normalizedCandidate = candidate.replace(/\\/g, "/");
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/$/, "");
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}/`)
  );
}

export default class ZoteroObsidianBridgePlugin extends Plugin {
  settings: BridgeSettings = DEFAULT_SETTINGS;
  private processing = false;
  private layoutTransition = false;
  private unloading = false;
  private status: HTMLElement | null = null;
  private queueOwnership: QueueOwnership | null = null;
  private readonly deferredRequests = new Set<string>();
  private readonly retryState = new Map<
    string,
    { attempts: number; nextAttemptAt: number }
  >();
  private heartbeatWriting = false;
  private collectionPathMoveTail: Promise<void> = Promise.resolve();
  private noteQueries?: NoteQueryService;
  private graphVisibility?: GraphVisibilityController;
  private noteQueryConfiguration: Promise<void> = Promise.resolve();

  async onload(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...(await this.loadData()) };
    this.graphVisibility = new GraphVisibilityController(this.app);
    if (!this.settings.vaultId) {
      this.settings.vaultId = crypto.randomUUID();
      await this.saveData(this.settings);
    }
    this.status = this.addStatusBarItem();
    this.status.setText("Zotero Bridge: queue not configured");
    this.addSettingTab(new BridgeSettingTab(this.app, this));
    void this.writeStatusHeartbeat();
    this.registerInterval(
      window.setInterval(() => void this.writeStatusHeartbeat(), 5000),
    );
    this.addCommand({
      id: "process-zotero-bridge-queue",
      name: "Process Zotero Bridge queue",
      callback: () => {
        this.retryState.clear();
        void this.processQueue();
      },
    });
    this.addCommand({
      id: "copy-zotero-bridge-vault-id",
      name: "Copy Zotero Bridge Vault pairing ID",
      callback: async () => {
        await navigator.clipboard.writeText(this.settings.vaultId);
        new Notice("Vault pairing ID copied.");
      },
    });
    this.registerInterval(
      window.setInterval(() => void this.processQueue(), pollIntervalMs),
    );
    void this.processQueue();
    this.app.workspace.onLayoutReady(() => {
      void this.configureNoteQueries();
      void this.configureGraphVisibility();
    });
    this.registerEvent(
      this.app.workspace.on(
        "layout-change",
        () => void this.configureGraphVisibility(),
      ),
    );
    this.registerEvent(
      this.app.metadataCache.on("changed", (file, data, cache) =>
        this.noteQueries?.update(file, data, cache),
      ),
    );
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file instanceof TFile) this.noteQueries?.update(file);
      }),
    );
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile) this.noteQueries?.update(file);
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) =>
        this.noteQueries?.remove(file.path),
      ),
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFolder) {
          this.noteQueries?.removeTree(oldPath);
          const prefix = `${file.path.replace(/\/$/, "")}/`;
          for (const child of this.app.vault.getFiles()) {
            if (child.path.startsWith(prefix)) this.noteQueries?.update(child);
          }
          const categoryRoots = [
            `${this.settings.outputFolder}/${COLLECTION_STORAGE_DIRECTORY}/`,
            `${this.settings.outputFolder}/${LEGACY_COLLECTION_STORAGE_DIRECTORY}/`,
          ];
          if (
            categoryRoots.some(
              (root) => oldPath.startsWith(root) || file.path.startsWith(root),
            )
          ) {
            void this.recordCollectionPageMoves(
              this.app.vault
                .getFiles()
                .filter((child) => child.path.startsWith(prefix)),
            ).catch(
              (error) =>
                new Notice(
                  `Collection page path was not registered: ${String(error)}`,
                ),
            );
          }
          return;
        }
        this.noteQueries?.remove(oldPath);
        if (file instanceof TFile) {
          this.noteQueries?.update(file);
          if (
            [
              `${this.settings.outputFolder}/${COLLECTION_STORAGE_DIRECTORY}/`,
              `${this.settings.outputFolder}/${LEGACY_COLLECTION_STORAGE_DIRECTORY}/`,
            ].some((root) => file.path.startsWith(root))
          ) {
            void this.recordCollectionPageMoves([file]).catch(
              (error) =>
                new Notice(
                  `Collection page path was not registered: ${String(error)}`,
                ),
            );
          }
        }
      }),
    );
  }

  onunload(): void {
    this.unloading = true;
    void this.configureNoteQueries();
    void this.graphVisibility?.apply(
      false,
      this.settings.outputFolder || DEFAULT_SETTINGS.outputFolder,
    );
    if (!this.processing) void this.releaseQueueOwnership();
  }

  async saveSettings(): Promise<void> {
    if (this.layoutTransition)
      throw new Error(
        "Wait for the layout operation before changing settings.",
      );
    this.settings.noteReadFolders ??= [];
    if (this.settings.noteReadFolders.length > 32)
      throw new Error("At most 32 read folders are allowed.");
    this.settings.noteReadFolders.forEach(validateNoteQueryPath);
    const persisted = (await this.loadData()) as Partial<BridgeSettings> | null;
    const oldQueue = persisted?.queueDirectory?.trim() || "";
    const changedPairing =
      oldQueue !== this.settings.queueDirectory.trim() ||
      (persisted?.outputFolder ?? DEFAULT_SETTINGS.outputFolder) !==
        this.settings.outputFolder.trim();
    if (oldQueue && changedPairing) await this.assertQueueEmpty(oldQueue);
    this.settings.outputFolder = normalizeVaultRelativePath(
      this.settings.outputFolder || DEFAULT_SETTINGS.outputFolder,
    );
    if (this.settings.queueDirectory.trim()) {
      if (!path.isAbsolute(this.settings.queueDirectory.trim())) {
        throw new Error("The companion queue folder must be an absolute path.");
      }
      const queuePath = path.resolve(this.settings.queueDirectory);
      await this.assertQueueOutsideVaultRealPath(queuePath);
    }
    if (
      this.queueOwnership &&
      path.dirname(this.queueOwnership.lockPath) !==
        path.resolve(this.settings.queueDirectory)
    ) {
      await this.releaseQueueOwnership();
    }
    await this.saveData(this.settings);
    await this.configureNoteQueries();
    await this.configureGraphVisibility();
    await this.writeStatusHeartbeat();
    void this.processQueue();
  }

  async initializeLiteratureStorage(): Promise<void> {
    if (this.processing || this.layoutTransition || this.unloading)
      throw new Error("Wait for the current companion operation to finish.");
    this.layoutTransition = true;
    try {
      const directories = await this.queuePaths();
      await this.claimQueueOwnership();
      await this.assertQueueEmpty(path.dirname(directories.requests));
      const root = normalizeVaultRelativePath(this.settings.outputFolder);
      const markerPath = `${root}/${LITERATURE_LAYOUT_FILE}`;
      await this.assertVaultPathContained(markerPath);
      if (await this.activeLiteratureLayout()) return;
      const adapter = this.app.vault.adapter;
      if (!(adapter instanceof FileSystemAdapter))
        throw new Error("Literature layout requires a local filesystem Vault.");
      const absoluteRoot = path.join(adapter.getBasePath(), ...root.split("/"));
      const children = await fs
        .readdir(absoluteRoot)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
      if (children.length > 0) {
        throw new Error(
          "Existing output contents require a verified migration; nothing was moved.",
        );
      }
      if (
        this.app.workspace
          .getLeavesOfType("markdown")
          .some(
            (leaf) =>
              leaf.view instanceof MarkdownView &&
              leaf.view.file?.path.startsWith(`${root}/`),
          )
      ) {
        throw new Error(
          "Close active literature notes before enabling the new layout.",
        );
      }
      await this.ensureFolder(root);
      await this.assertVaultPathContained(markerPath);
      const marker = {
        schema: 1,
        layout: "separated",
        literatureDirectory: PAPER_STORAGE_DIRECTORY,
        vaultId: this.settings.vaultId,
        outputFolder: root,
        generation: 1,
      };
      const absoluteMarker = path.join(absoluteRoot, LITERATURE_LAYOUT_FILE);
      const temporary = `${absoluteMarker}.${crypto.randomUUID()}.tmp`;
      try {
        const handle = await fs.open(temporary, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify(marker), "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.link(temporary, absoluteMarker);
      } finally {
        await fs.rm(temporary, { force: true });
      }
      await this.ensureFolder(`${root}/${PAPER_STORAGE_DIRECTORY}`);
    } finally {
      this.layoutTransition = false;
    }
  }

  private async activeLiteratureLayout() {
    const root = normalizeVaultRelativePath(this.settings.outputFolder);
    const relativePath = `${root}/${LITERATURE_LAYOUT_FILE}`;
    await this.assertVaultPathContained(relativePath);
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter))
      throw new WriteConflictError(
        "Literature layout requires a local filesystem Vault.",
      );
    const absolute = path.join(
      adapter.getBasePath(),
      ...relativePath.split("/"),
    );
    const stat = await fs
      .lstat(absolute)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
    if (!stat) return null;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384)
      throw new WriteConflictError("Unsafe literature layout marker.");
    return readLiteratureLayoutMarker(
      JSON.parse(await fs.readFile(absolute, "utf8")),
      { vaultId: this.settings.vaultId, outputFolder: root },
    );
  }

  private recordCollectionPageMoves(files: TFile[]): Promise<void> {
    this.collectionPathMoveTail = this.collectionPathMoveTail
      .catch(() => {})
      .then(async () => {
        const queueDirectory = this.settings.queueDirectory.trim();
        if (!queueDirectory || !path.isAbsolute(queueDirectory)) return;
        const layout = await this.activeLiteratureLayout();
        if (!layout) return;
        const outputFolder = normalizeVaultRelativePath(
          this.settings.outputFolder,
        );
        await this.assertQueueOutsideVaultRealPath(queueDirectory);
        for (const file of files) {
          if (
            ![
              `${outputFolder}/${COLLECTION_STORAGE_DIRECTORY}/`,
              `${outputFolder}/${LEGACY_COLLECTION_STORAGE_DIRECTORY}/`,
            ].some((root) => file.path.startsWith(root)) ||
            ![
              COLLECTION_INDEX_FILENAME.replace(/\.md$/, ""),
              LEGACY_COLLECTION_INDEX_FILENAME.replace(/\.md$/, ""),
            ].includes(file.basename)
          )
            continue;
          const identity = collectionPageIdentity(
            await this.app.vault.read(file),
          );
          if (!identity) continue;
          await publishCollectionPagePath(
            queueDirectory,
            {
              vaultId: this.settings.vaultId,
              outputFolder,
              layoutGeneration: layout.generation,
            },
            identity,
            file.path,
          );
        }
      });
    return this.collectionPathMoveTail;
  }

  async previewLiteratureStorageMigration() {
    const root = normalizeVaultRelativePath(this.settings.outputFolder);
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter))
      throw new WriteConflictError(
        "Literature migration requires a local filesystem Vault.",
      );
    const preview = await previewLiteratureMigration(root, {
      files: () =>
        this.app.vault
          .getFiles()
          .map((file) => ({ path: file.path, size: file.stat.size })),
      read: async (relativePath) => {
        await this.assertVaultPathContained(relativePath);
        const file = this.app.vault.getAbstractFileByPath(relativePath);
        if (!(file instanceof TFile))
          throw new Error("A migration source disappeared.");
        return new Uint8Array(await this.app.vault.readBinary(file));
      },
      exists: (relativePath) =>
        this.app.vault.getAbstractFileByPath(relativePath) !== null,
    });
    const movedRoots = preview.folders.map((folder) => folder.source);
    const externalPaths = new Set<string>();
    for (const [sourcePath, targets] of Object.entries(
      this.app.metadataCache.resolvedLinks,
    )) {
      if (movedRoots.some((root) => isSameOrInsidePath(sourcePath, root)))
        continue;
      const referencesMovedFile = Object.keys(targets).some((target) =>
        movedRoots.some((root) => isSameOrInsidePath(target, root)),
      );
      if (!referencesMovedFile || !sourcePath.toLowerCase().endsWith(".md"))
        continue;
      if (externalPaths.has(sourcePath)) continue;
      externalPaths.add(sourcePath);
      if (externalPaths.size > 10000)
        throw new WriteConflictError(
          "Migration has more than 10,000 external Markdown references.",
        );
      const file = this.app.vault.getAbstractFileByPath(sourcePath);
      if (!(file instanceof TFile) || file.stat.size > 32 * 1024 * 1024)
        throw new WriteConflictError(
          `Cannot snapshot external Markdown reference: ${sourcePath}`,
        );
      const bytes = new Uint8Array(await this.app.vault.readBinary(file));
      preview.externalFiles ??= [];
      preview.externalFiles.push({
        path: sourcePath,
        size: bytes.byteLength,
        sha256: sha256Bytes(bytes),
      });
    }
    preview.externalFiles?.sort((left, right) =>
      left.path.localeCompare(right.path),
    );
    preview.conflicts.push(
      ...(await auditLiteratureMigrationFiles(adapter.getBasePath(), preview)),
    );
    return preview;
  }

  private assertNoMigrationEditors(paths: string[]): void {
    const active = this.app.workspace
      .getLeavesOfType("markdown")
      .filter((leaf) => {
        const view = leaf.view;
        const filePath =
          view instanceof MarkdownView ? view.file?.path : undefined;
        if (!filePath) return false;
        return paths.some((root) =>
          root.endsWith("/")
            ? isSameOrInsidePath(filePath, root.slice(0, -1))
            : filePath === root,
        );
      });
    if (active.length)
      throw new WriteConflictError(
        "Close open literature notes and external Markdown referrers before migration recovery.",
      );
  }

  private async beginLiteratureMigrationOperation(
    transactionId?: string,
  ): Promise<{ queueRoot: string; vaultRoot: string; outputFolder: string }> {
    if (this.processing || this.layoutTransition || this.unloading)
      throw new Error("Wait for the current companion operation to finish.");
    this.layoutTransition = true;
    try {
      await this.noteQueries?.stop();
      this.noteQueries = undefined;
      const adapter = this.app.vault.adapter;
      if (!(adapter instanceof FileSystemAdapter))
        throw new WriteConflictError(
          "Literature migration requires a local filesystem Vault.",
        );
      const directories = await this.queuePaths();
      const queueRoot = path.dirname(directories.requests);
      await this.claimQueueOwnership();
      await this.assertQueueEmpty(queueRoot);
      const active = await activeLiteratureMigration(queueRoot);
      if (active && (!transactionId || active.transactionId !== transactionId))
        throw new WriteConflictError(
          `Migration ${active.transactionId} must be resumed or rolled back first.`,
        );
      const outputFolder = normalizeVaultRelativePath(
        this.settings.outputFolder || DEFAULT_SETTINGS.outputFolder,
      );
      this.assertNoMigrationEditors([`${outputFolder}/`]);
      return {
        queueRoot,
        vaultRoot: path.resolve(adapter.getBasePath()),
        outputFolder,
      };
    } catch (error) {
      this.layoutTransition = false;
      await this.restartNoteQueriesUnlessMigrating();
      throw error;
    }
  }

  private async restartNoteQueriesUnlessMigrating(): Promise<void> {
    const configured = this.settings.queueDirectory.trim();
    if (configured && path.isAbsolute(configured)) {
      const active = await activeLiteratureMigration(path.resolve(configured));
      if (active) return;
    }
    await this.configureNoteQueries();
  }

  private async finishLiteratureMigrationOperation(): Promise<void> {
    this.layoutTransition = false;
    await this.restartNoteQueriesUnlessMigrating();
    await this.writeStatusHeartbeat();
    void this.processQueue();
  }

  private async waitForMigrationWriters(
    queueRoot: string,
    outputFolder: string,
  ): Promise<void> {
    const deadline = Date.now() + 30000;
    while (await activeMigrationWriterCount(queueRoot)) {
      if (Date.now() >= deadline)
        throw new Error(
          "Timed out waiting for Zotero writers. The persistent migration lock remains active; retry recovery after the writer exits.",
        );
      await new Promise((resolve) => window.setTimeout(resolve, 100));
    }
    await this.assertQueueEmpty(queueRoot);
    this.assertNoMigrationEditors([`${outputFolder}/`]);
  }

  private migrationCallbacks(queueRoot: string, outputFolder: string) {
    return {
      beforeMutation: () =>
        this.waitForMigrationWriters(queueRoot, outputFolder),
      ensureTargetParent: async (target: string) => {
        await this.ensureFolder(path.posix.dirname(target));
        await this.assertVaultPathContained(target);
      },
      renameFolder: async (source: string, target: string) => {
        await this.assertVaultPathContained(source);
        await this.assertVaultPathContained(target);
        const folder = this.app.vault.getAbstractFileByPath(source);
        if (!(folder instanceof TFolder))
          throw new WriteConflictError(
            `Migration source folder is missing: ${source}`,
          );
        if (this.app.vault.getAbstractFileByPath(target))
          throw new WriteConflictError(
            `Migration target is occupied: ${target}`,
          );
        await this.app.fileManager.renameFile(folder, target);
      },
    };
  }

  private async rememberMigrationId(value: string): Promise<void> {
    this.settings.migrationTransactionId = value;
    await this.saveData(this.settings);
  }

  async executeLiteratureStorageMigration(
    reviewedPreview?: LiteratureMigrationPreview,
  ): Promise<void> {
    const currentPreview = await this.previewLiteratureStorageMigration();
    if (currentPreview.conflicts.length)
      throw new WriteConflictError(
        `Migration preview has conflicts: ${currentPreview.conflicts[0]}`,
      );
    if (
      reviewedPreview &&
      !sameLiteratureMigrationSnapshot(reviewedPreview, currentPreview)
    )
      throw new WriteConflictError(
        "Migration scope changed after review. Reopen the preview and confirm the new snapshot.",
      );
    const preview = reviewedPreview ?? currentPreview;
    if (preview.conflicts.length)
      throw new WriteConflictError(
        `Migration preview has conflicts: ${preview.conflicts[0]}`,
      );
    const paths = [
      ...preview.folders.map((folder) => folder.source),
      ...(preview.externalFiles ?? []).map((file) => file.path),
    ];
    this.assertNoMigrationEditors(paths);
    const operation = await this.beginLiteratureMigrationOperation();
    try {
      const result = await createLiteratureMigration({
        ...operation,
        vaultId: this.settings.vaultId,
        preview,
        onTransactionCreated: (id) => this.rememberMigrationId(id),
        ...this.migrationCallbacks(operation.queueRoot, operation.outputFolder),
      });
      await this.rememberMigrationId(result.transactionId);
      new Notice(
        `Migration ${result.phase}: ${result.folders} folders. Verified backup: ${result.backupDirectory}`,
        15000,
      );
    } catch (error) {
      const id = String(error).match(/Migration ([a-f0-9-]{36}) paused:/i)?.[1];
      if (id) await this.rememberMigrationId(id);
      throw error;
    } finally {
      await this.finishLiteratureMigrationOperation();
    }
  }

  async resumeLiteratureStorageMigration(): Promise<void> {
    const id = this.settings.migrationTransactionId.trim();
    if (!/^[a-f0-9-]{36}$/i.test(id))
      throw new Error("Enter a valid migration transaction ID first.");
    const operation = await this.beginLiteratureMigrationOperation(id);
    try {
      const result = await resumeLiteratureMigration(
        operation.queueRoot,
        id,
        this.migrationCallbacks(operation.queueRoot, operation.outputFolder),
      );
      new Notice(
        `Migration ${result.phase}: ${result.folders} folders. Backup: ${result.backupDirectory}`,
        15000,
      );
    } finally {
      await this.finishLiteratureMigrationOperation();
    }
  }

  async rollbackLiteratureStorageMigration(): Promise<void> {
    const id = this.settings.migrationTransactionId.trim();
    if (!/^[a-f0-9-]{36}$/i.test(id))
      throw new Error("Enter a valid migration transaction ID first.");
    const operation = await this.beginLiteratureMigrationOperation(id);
    try {
      const result = await rollbackLiteratureMigration(
        operation.queueRoot,
        id,
        this.migrationCallbacks(operation.queueRoot, operation.outputFolder),
      );
      new Notice(
        `Migration ${result.phase}: ${result.folders} folders restored. Backup retained at ${result.backupDirectory}`,
        15000,
      );
    } finally {
      await this.finishLiteratureMigrationOperation();
    }
  }

  private async configureGraphVisibility(): Promise<void> {
    if (!this.graphVisibility) return;
    const { failed } = await this.graphVisibility.apply(
      this.settings.hideZoteroNotesInGraph,
      this.settings.outputFolder || DEFAULT_SETTINGS.outputFolder,
    );
    if (failed > 0) {
      console.warn(
        `Zotero Bridge could not update ${failed} Obsidian graph filter(s).`,
      );
    }
  }

  private configureNoteQueries(): Promise<void> {
    this.noteQueryConfiguration = this.noteQueryConfiguration
      .catch(() => {})
      .then(async () => {
        await this.noteQueries?.stop();
        this.noteQueries = undefined;
        if (this.unloading || !this.settings.queueDirectory.trim()) return;
        if (
          await activeLiteratureMigration(
            path.resolve(this.settings.queueDirectory.trim()),
          )
        )
          return;
        const adapter = this.app.vault.adapter;
        if (!(adapter instanceof FileSystemAdapter)) return;
        const service = new NoteQueryService(
          {
            vaultRoot: adapter.getBasePath(),
            files: () => this.app.vault.getMarkdownFiles(),
            cache: (file) => this.app.metadataCache.getFileCache(file),
            resolve: (link, source) =>
              this.app.metadataCache.getFirstLinkpathDest(link, source),
            resolveHeading: (headings, fragment) => {
              const target = resolveSubpath({ headings }, `#${fragment}`);
              return target?.type === "heading"
                ? target.current.position.start.offset
                : null;
            },
            file: (value) => {
              const file = this.app.vault.getAbstractFileByPath(value);
              return file instanceof TFile ? file : null;
            },
          },
          {
            queueDirectory: this.settings.queueDirectory.trim(),
            vaultId: this.settings.vaultId,
            enabled: this.settings.notePreviewEnabled,
            readFolders: this.settings.noteReadFolders,
          },
        );
        this.noteQueries = service;
        try {
          await service.start();
        } catch {
          await service.stop();
          this.noteQueries = undefined;
          new Notice(
            "Linked-note reading could not start. Check the paired queue and read-folder settings.",
          );
        }
      });
    return this.noteQueryConfiguration;
  }

  async testVaultWriteAccess(): Promise<void> {
    const folder = normalizeVaultRelativePath(
      this.settings.outputFolder || DEFAULT_SETTINGS.outputFolder,
    );
    const relativePath = `${folder}/Zotero Bridge Write Check ${crypto.randomUUID()}.md`;
    const content = `Zotero Bridge write check ${new Date().toISOString()}`;
    let created: TFile | null = null;
    let phase = "prepare output folder";
    try {
      await this.ensureFolder(folder);
      phase = "validate target path";
      await this.assertVaultPathContained(relativePath);
      if (this.app.vault.getAbstractFileByPath(relativePath)) {
        throw new Error(
          "The temporary check path unexpectedly already exists.",
        );
      }
      phase = "create temporary note";
      created = await this.app.vault.create(relativePath, content);
      phase = "read back temporary note";
      if ((await this.app.vault.read(created)) !== content) {
        throw new Error("The temporary Vault write did not round-trip.");
      }
      phase = "remove temporary note";
      try {
        await this.app.vault.delete(created);
      } catch {
        const adapter = this.app.vault.adapter;
        if (await adapter.exists(relativePath)) {
          await adapter.remove(relativePath);
        }
      }
      if (await this.app.vault.adapter.exists(relativePath)) {
        throw new Error("The temporary check note could not be removed.");
      }
      created = null;
      this.lastVaultWriteCheck = {
        at: new Date().toISOString(),
        success: true,
      };
      new Notice("Vault write check passed; temporary file was removed.");
    } catch (error) {
      this.lastVaultWriteCheck = {
        at: new Date().toISOString(),
        success: false,
        errorType: error instanceof Error ? error.name : "Error",
      };
      const adapter = this.app.vault.adapter;
      if (await adapter.exists(relativePath).catch(() => false)) {
        await adapter.remove(relativePath).catch(() => {});
      }
      new Notice(`Vault write check failed during ${phase}: ${String(error)}`);
      throw error;
    } finally {
      await this.writeStatusHeartbeat();
    }
  }

  private lastVaultWriteCheck:
    | { at: string; success: boolean; errorType?: string }
    | undefined;

  private async writeStatusHeartbeat(): Promise<void> {
    const configured = this.settings.queueDirectory.trim();
    if (!configured || !path.isAbsolute(configured) || this.heartbeatWriting)
      return;
    const root = path.resolve(configured);
    const statusPath = path.join(root, "bridge-status.json");
    const temporaryPath = `${statusPath}.${crypto.randomUUID()}.tmp`;
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return;
    const vaultPath = adapter.getBasePath();
    let layout;
    let migration;
    try {
      [layout, migration] = await Promise.all([
        this.activeLiteratureLayout(),
        activeLiteratureMigration(root),
      ]);
    } catch {
      return;
    }
    const status = {
      schema: 1,
      protocolVersion: COMPANION_PROTOCOL_VERSION,
      vaultId: this.settings.vaultId,
      outputFolder: normalizeVaultRelativePath(
        this.settings.outputFolder || DEFAULT_SETTINGS.outputFolder,
      ),
      vaultPathHash: sha256(path.resolve(vaultPath)),
      lastSeenAt: new Date().toISOString(),
      lastVaultWriteCheck: this.lastVaultWriteCheck,
      collectionNavigation: {
        version: 1,
        enabled: this.settings.collectionNavigationEnabled,
        layoutGeneration: layout?.generation ?? 0,
      },
      literatureMigration: migration
        ? {
            active: true,
            transactionId: migration.transactionId,
            startedAt: migration.createdAt,
          }
        : { active: false },
    };
    this.heartbeatWriting = true;
    try {
      await this.assertQueueOutsideVaultRealPath(root);
      if (!(await fs.stat(root)).isDirectory()) return;
      await fs.writeFile(temporaryPath, JSON.stringify(status), {
        encoding: "utf8",
        mode: 0o600,
      });
      await fs.rename(temporaryPath, statusPath);
    } catch {
      await fs.rm(temporaryPath, { force: true }).catch(() => {});
    } finally {
      this.heartbeatWriting = false;
    }
  }

  private async assertQueueEmpty(queueDirectory: string): Promise<void> {
    for (const name of [
      "requests",
      "responses",
      "acks",
      "payloads",
      "navigation/requests",
      "navigation/responses",
      "navigation/acks",
      "note-query/requests",
    ]) {
      try {
        const entries = await fs.readdir(path.join(queueDirectory, name));
        if (entries.length > 0) {
          throw new Error(
            `Process and acknowledge all companion queue entries before changing the output layout; pending entries in ${name} also block migration.`,
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  private async queuePaths(): Promise<{
    requests: string;
    responses: string;
    acks: string;
    payloads: string;
  }> {
    const configured = this.settings.queueDirectory.trim();
    if (!configured || !path.isAbsolute(configured)) {
      throw new Error("Configure an absolute shared queue folder first.");
    }
    const root = path.resolve(configured);
    await this.assertQueueOutsideVaultRealPath(root);
    return {
      requests: path.join(root, "requests"),
      responses: path.join(root, "responses"),
      acks: path.join(root, "acks"),
      payloads: path.join(root, "payloads"),
    };
  }

  private async assertQueueOutsideVaultRealPath(
    queuePath: string,
  ): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return;
    await assertQueueOutsideVault(adapter.getBasePath(), queuePath);
  }

  private async assertVaultPathContained(relativePath: string): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return;
    try {
      await assertVaultPathContained(adapter.getBasePath(), relativePath);
    } catch (error) {
      throw new WriteConflictError(String(error));
    }
  }

  private async processQueue(): Promise<void> {
    if (this.processing || this.layoutTransition || this.unloading) return;
    const queueRetry = this.retryState.get("$queue");
    if (queueRetry && queueRetry.nextAttemptAt > Date.now()) {
      this.setStatus("Zotero Bridge: waiting to retry queue access");
      return;
    }
    this.processing = true;
    try {
      const directories = await this.queuePaths();
      await fs.mkdir(directories.requests, { recursive: true });
      await fs.mkdir(directories.responses, { recursive: true });
      await fs.mkdir(directories.acks, { recursive: true });
      await fs.mkdir(directories.payloads, { recursive: true });
      try {
        await this.claimQueueOwnership();
      } catch (error) {
        if (error instanceof QueueOwnershipError) {
          this.setStatus(
            "Zotero Bridge: queue owned by another instance",
            error.message,
          );
          return;
        }
        throw error;
      }
      this.retryState.delete("$queue");
      const migration = await activeLiteratureMigration(
        path.dirname(directories.requests),
      );
      if (migration) {
        if (this.settings.migrationTransactionId !== migration.transactionId) {
          await this.rememberMigrationId(migration.transactionId);
        }
        this.setStatus(
          "Zotero Bridge: literature migration recovery required",
          `Migration ${migration.transactionId} is active. Resume or roll it back in the plugin settings before processing queued writes.`,
        );
        return;
      }
      await this.processCollectionRequests(path.dirname(directories.requests));
      await this.collectAcknowledged(directories);
      const names = (await fs.readdir(directories.requests))
        .filter((name) => /^[0-9a-f-]{36}\.json$/i.test(name))
        .map(async (name) => {
          let createdAt = "";
          try {
            const request = JSON.parse(
              await fs.readFile(path.join(directories.requests, name), "utf8"),
            ) as Partial<CompanionWriteRequest>;
            if (typeof request.createdAt === "string") {
              createdAt = request.createdAt;
            }
          } catch {
            createdAt = "";
          }
          return { name, createdAt };
        });
      const orderedRequests = (await Promise.all(names)).sort(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.name.localeCompare(right.name),
      );
      for (const { name } of orderedRequests) {
        const requestId = name.slice(0, -5);
        const retry = this.retryState.get(requestId);
        if (retry && retry.nextAttemptAt > Date.now()) continue;
        const requestPath = path.join(directories.requests, name);
        const responsePath = path.join(directories.responses, name);
        const ackPath = path.join(directories.acks, name);
        if (await this.exists(ackPath)) {
          this.deferredRequests.delete(requestId);
          continue;
        }
        if (await this.exists(responsePath)) {
          this.deferredRequests.delete(requestId);
          continue;
        }
        let responseProtocolVersion: CompanionProtocolVersion =
          COMPANION_PROTOCOL_VERSION;
        try {
          const request = validateCompanionRequest(
            JSON.parse(await fs.readFile(requestPath, "utf8")),
            this.settings.outputFolder,
          );
          responseProtocolVersion = request.protocolVersion;
          if (request.requestId !== requestId) {
            throw new WriteConflictError("Request filename and ID differ.");
          }
          const result = await this.applyRequest(request);
          if (result === "deferred") {
            this.scheduleRetry(requestId);
            this.deferredRequests.add(requestId);
            continue;
          }
          const response: CompanionWriteResponse = {
            protocolVersion: responseProtocolVersion,
            requestId,
            status: "applied",
            revision: result,
            completedAt: new Date().toISOString(),
          };
          await this.writeReceipt(responsePath, response);
          this.retryState.delete(requestId);
          this.deferredRequests.delete(requestId);
        } catch (error) {
          if (error instanceof DeferredWriteError) {
            this.scheduleRetry(requestId);
            this.deferredRequests.add(requestId);
            continue;
          }
          if (isRetryableFileError(error)) {
            this.scheduleRetry(requestId);
            this.deferredRequests.delete(requestId);
            this.setStatus("Zotero Bridge: waiting to retry file access");
            continue;
          }
          const response: CompanionWriteResponse = {
            protocolVersion: responseProtocolVersion,
            requestId,
            status: "conflict",
            message: String(error),
            completedAt: new Date().toISOString(),
          };
          await this.writeReceipt(responsePath, response);
          this.retryState.delete(requestId);
          this.deferredRequests.delete(requestId);
        }
      }
      await this.refreshStatus(directories);
    } catch (error) {
      if (String(error).includes("Configure an absolute shared queue folder")) {
        this.status?.setText("Zotero Bridge: queue not configured");
        return;
      }
      if (isRetryableFileError(error)) {
        this.scheduleRetry("$queue");
        this.status?.setText("Zotero Bridge: waiting to retry queue access");
        return;
      }
      this.status?.setText("Zotero Bridge: queue error");
      new Notice(`Zotero Bridge queue error: ${String(error)}`);
    } finally {
      this.processing = false;
      if (this.unloading) await this.releaseQueueOwnership();
    }
  }

  private async processCollectionRequests(
    queueDirectory: string,
  ): Promise<void> {
    if (!this.settings.collectionNavigationEnabled || this.unloading) return;
    const retry = this.retryState.get("$navigation");
    if (retry && retry.nextAttemptAt > Date.now()) return;
    try {
      const layout = await this.activeLiteratureLayout();
      if (!layout) return;
      await processCollectionQueue(
        {
          queueDirectory,
          vaultId: this.settings.vaultId,
          outputFolder: this.settings.outputFolder,
          layoutGeneration: layout.generation,
        },
        {
          read: async (relativePath) => {
            await this.assertVaultPathContained(relativePath);
            const file = this.app.vault.getAbstractFileByPath(relativePath);
            if (file === null) return null;
            if (!(file instanceof TFile))
              throw new WriteConflictError("Collection path is not a file.");
            return this.app.vault.read(file);
          },
          replace: async (relativePath, expected, next) => {
            await this.assertVaultPathContained(relativePath);
            if (isInsideActiveEditor(this.app, relativePath)) return false;
            if (expected === null) {
              await this.ensureFolder(path.posix.dirname(relativePath));
              await this.assertVaultPathContained(relativePath);
              if (this.app.vault.getAbstractFileByPath(relativePath))
                return false;
              await this.app.vault.create(relativePath, next);
              return true;
            }
            const file = this.app.vault.getAbstractFileByPath(relativePath);
            if (!(file instanceof TFile)) return false;
            let applied = false;
            await this.app.vault.process(file, (current) => {
              if (
                current !== expected ||
                isInsideActiveEditor(this.app, relativePath)
              )
                return current;
              applied = true;
              return next;
            });
            return applied;
          },
        },
      );
      this.retryState.delete("$navigation");
    } catch {
      this.scheduleRetry("$navigation");
    }
  }

  private async claimQueueOwnership(): Promise<void> {
    const queueRoot = path.resolve(this.settings.queueDirectory);
    if (
      this.queueOwnership &&
      path.dirname(this.queueOwnership.lockPath) === queueRoot
    ) {
      return;
    }
    await this.releaseQueueOwnership();
    this.queueOwnership = await acquireQueueOwnership(
      queueRoot,
      this.settings.vaultId,
    );
  }

  private async releaseQueueOwnership(): Promise<void> {
    const ownership = this.queueOwnership;
    this.queueOwnership = null;
    if (ownership) await ownership.release();
  }

  private setStatus(message: string, detail = message): void {
    this.status?.setText(message);
    this.status?.setAttribute("title", detail);
    this.status?.setAttribute("aria-label", detail);
  }

  private async refreshStatus(
    directories: Awaited<ReturnType<typeof this.queuePaths>>,
  ): Promise<void> {
    const requestNames = (await fs.readdir(directories.requests)).filter(
      (name) => /^[0-9a-f-]{36}\.json$/i.test(name),
    );
    const responseNames = (await fs.readdir(directories.responses)).filter(
      (name) => /^[0-9a-f-]{36}\.json$/i.test(name),
    );
    const responseSet = new Set(responseNames);
    const pendingCount = requestNames.filter(
      (name) => !responseSet.has(name),
    ).length;
    const deferredCount = requestNames.filter((name) =>
      this.deferredRequests.has(name.slice(0, -5)),
    ).length;
    let conflictCount = 0;
    let conflictDetail = "";
    for (const name of responseNames) {
      try {
        const response = JSON.parse(
          await fs.readFile(path.join(directories.responses, name), "utf8"),
        ) as Partial<CompanionWriteResponse>;
        if (response.status === "conflict") {
          conflictCount += 1;
          conflictDetail ||=
            response.message || "A companion request conflicted.";
        }
      } catch {
        continue;
      }
    }
    if (conflictCount) {
      this.setStatus(
        `Zotero Bridge: conflict (${conflictCount})`,
        conflictDetail,
      );
    } else if (deferredCount) {
      this.setStatus(
        `Zotero Bridge: waiting for editor (${deferredCount})`,
        "Close the active Markdown note to let the pending source update continue.",
      );
    } else if (pendingCount > 0 && responseNames.length > 0) {
      this.setStatus(
        `Zotero Bridge: waiting (${pendingCount}), awaiting ACK (${responseNames.length})`,
      );
    } else if (responseNames.length > 0) {
      this.setStatus(
        `Zotero Bridge: awaiting Zotero acknowledgement (${responseNames.length})`,
      );
    } else if (pendingCount > 0) {
      this.setStatus(`Zotero Bridge: waiting (${pendingCount})`);
    } else {
      this.setStatus("Zotero Bridge: connected");
    }
  }

  private scheduleRetry(requestId: string): void {
    const attempts = (this.retryState.get(requestId)?.attempts ?? 0) + 1;
    this.retryState.set(requestId, {
      attempts,
      nextAttemptAt: Date.now() + retryDelayMs(attempts),
    });
  }

  private async applyRequest(
    request: CompanionWriteRequest,
  ): Promise<string | "deferred"> {
    try {
      assertCompanionVaultPairing(request.targetVaultId, this.settings.vaultId);
    } catch (error) {
      throw new WriteConflictError(String(error));
    }
    const relativePath = assertAllowedCompanionPath(
      request.relativePath,
      this.settings.outputFolder,
    );
    await this.assertVaultPathContained(relativePath);
    const marker = await this.activeLiteratureLayout();
    if (marker) {
      assertLiteratureWritePath(relativePath, marker);
      if (request.operation === "move")
        assertLiteratureWritePath(request.moveFromRelativePath, marker);
      if (
        request.operation !== "create-resource" &&
        request.recoveryRelativePath
      )
        assertLiteratureWritePath(request.recoveryRelativePath, marker);
    }
    if (request.operation === "create-resource") {
      return this.applyResourceRequest(request, relativePath);
    }

    const nextIdentity = writeIdentity(request.content);
    if (
      nextIdentity.cardId !== request.cardId ||
      nextIdentity.sourceId !== request.sourceId
    ) {
      throw new WriteConflictError(
        "Request content identity does not match its envelope.",
      );
    }
    if (request.operation === "move") {
      return this.applyMoveRequest(request, relativePath);
    }
    const existing = this.app.vault.getAbstractFileByPath(relativePath);
    if (request.operation === "create") {
      if (existing) {
        if (!(existing instanceof TFile)) {
          throw new WriteConflictError(
            "A folder already occupies the target path.",
          );
        }
        const current = await this.app.vault.read(existing);
        const identity = writeIdentity(current);
        if (
          identity.cardId !== request.cardId ||
          identity.sourceId !== request.sourceId ||
          current !== request.content
        ) {
          throw new WriteConflictError(
            "Target already exists with different content or identity.",
          );
        }
        return sha256(current);
      }
      await this.ensureFolder(path.posix.dirname(relativePath));
      await this.assertVaultPathContained(relativePath);
      const file = await this.app.vault.create(relativePath, request.content);
      return sha256(await this.app.vault.read(file));
    }

    if (!(existing instanceof TFile)) {
      throw new WriteConflictError("Target file is missing or is not a file.");
    }
    if (isInsideActiveEditor(this.app, relativePath)) {
      return "deferred";
    }

    const beforeWrite = await this.app.vault.read(existing);
    if (!existingMatchesRequest(beforeWrite, request)) {
      throw new WriteConflictError("Target identity changed.");
    }
    if (
      beforeWrite === request.content ||
      hasSameContentExceptUpdatedAt(beforeWrite, request.content)
    ) {
      return sha256(beforeWrite);
    }
    if (sha256(beforeWrite) !== request.baseRevision) {
      throw new WriteConflictError(
        "Base revision changed; user edits were preserved.",
      );
    }

    if (request.recoveryRelativePath && request.recoveryContent !== undefined) {
      const recoveryPath = assertAllowedCompanionPath(
        request.recoveryRelativePath,
        this.settings.outputFolder,
      );
      await this.assertVaultPathContained(recoveryPath);
      if (this.app.vault.getAbstractFileByPath(recoveryPath)) {
        const recoveryFile = this.app.vault.getAbstractFileByPath(recoveryPath);
        if (!(recoveryFile instanceof TFile)) {
          throw new WriteConflictError("Recovery path is not a file.");
        }
        if (
          (await this.app.vault.read(recoveryFile)) !== request.recoveryContent
        ) {
          throw new WriteConflictError(
            "Recovery file already contains different data.",
          );
        }
      } else {
        await this.ensureFolder(path.posix.dirname(recoveryPath));
        await this.assertVaultPathContained(recoveryPath);
        await this.app.vault.create(recoveryPath, request.recoveryContent);
      }
    }

    let newRevision = "";
    await this.app.vault.process(existing, (current) => {
      if (isInsideActiveEditor(this.app, relativePath)) {
        throw new DeferredWriteError("File became active in the editor.");
      }
      if (sha256(current) !== request.baseRevision) {
        throw new WriteConflictError(
          "Base revision changed; user edits were preserved.",
        );
      }
      if (!existingMatchesRequest(current, request)) {
        throw new WriteConflictError("Target identity changed.");
      }
      newRevision = sha256(request.content);
      return request.content;
    });
    if (!newRevision) return "deferred";
    return newRevision;
  }

  private async applyMoveRequest(
    request: Extract<CompanionWriteRequest, { operation: "move" }>,
    targetPath: string,
  ): Promise<string | "deferred"> {
    const sourcePath = assertAllowedCompanionPath(
      request.moveFromRelativePath || "",
      this.settings.outputFolder,
    );
    await this.assertVaultPathContained(sourcePath);
    await this.assertVaultPathContained(targetPath);
    if (isInsideActiveEditor(this.app, sourcePath)) return "deferred";

    const source = this.app.vault.getAbstractFileByPath(sourcePath);
    const target = this.app.vault.getAbstractFileByPath(targetPath);
    if (target) {
      if (source || !(target instanceof TFile)) {
        throw new WriteConflictError(
          "The rename destination already exists; neither file was changed.",
        );
      }
      if (isInsideActiveEditor(this.app, targetPath)) return "deferred";
      const movedContents = await this.app.vault.read(target);
      if (!existingMatchesRequest(movedContents, request)) {
        throw new WriteConflictError(
          "The rename destination has a different card identity.",
        );
      }
      return sha256(movedContents);
    }
    if (!(source instanceof TFile)) {
      throw new WriteConflictError("The source card to rename is missing.");
    }
    const current = await this.app.vault.read(source);
    if (!existingMatchesRequest(current, request)) {
      throw new WriteConflictError("Source card identity changed.");
    }
    if (
      current !== request.content ||
      sha256(current) !== request.baseRevision
    ) {
      throw new WriteConflictError(
        "Source card changed before rename; user edits were preserved.",
      );
    }

    await this.ensureFolder(path.posix.dirname(targetPath));
    await this.assertVaultPathContained(sourcePath);
    await this.assertVaultPathContained(targetPath);
    const latestSource = this.app.vault.getAbstractFileByPath(sourcePath);
    if (
      !(latestSource instanceof TFile) ||
      latestSource.path !== source.path ||
      this.app.vault.getAbstractFileByPath(targetPath)
    ) {
      throw new WriteConflictError("Vault paths changed before rename.");
    }
    await this.app.fileManager.renameFile(latestSource, targetPath);
    const moved = this.app.vault.getAbstractFileByPath(targetPath);
    if (!(moved instanceof TFile)) {
      throw new WriteConflictError("Renamed card is missing from the Vault.");
    }
    const movedContents = await this.app.vault.read(moved);
    if (
      movedContents !== current ||
      !existingMatchesRequest(movedContents, request)
    ) {
      throw new WriteConflictError(
        "Renamed card verification failed; the existing content was preserved.",
      );
    }
    return sha256(movedContents);
  }

  private async applyResourceRequest(
    request: Extract<CompanionWriteRequest, { operation: "create-resource" }>,
    relativePath: string,
  ): Promise<string> {
    const payloadPath = path.join(
      (await this.queuePaths()).payloads,
      `${request.requestId}.bin`,
    );
    const payload = await fs.readFile(payloadPath);
    if (
      payload.byteLength !== request.resourceSizeBytes ||
      payload.byteLength > MAX_COMPANION_RESOURCE_BYTES
    ) {
      throw new WriteConflictError("Image resource payload size is invalid.");
    }
    let format;
    try {
      format = detectImageFormat(
        new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength),
      );
      await assertImageDecodable(
        new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength),
        format,
        this.app.workspace.containerEl.ownerDocument.defaultView ?? undefined,
      );
    } catch (error) {
      throw new WriteConflictError(String(error));
    }
    const bytes = new Uint8Array(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength,
    );
    if (
      format.mimeType !== request.resourceMimeType ||
      !relativePath.endsWith(
        `-${request.resourceSha256}.${format.extension}`,
      ) ||
      sha256Bytes(bytes) !== request.resourceSha256
    ) {
      throw new WriteConflictError("Image resource content failed validation.");
    }

    const existing = this.app.vault.getAbstractFileByPath(relativePath);
    if (existing) {
      if (!(existing instanceof TFile)) {
        throw new WriteConflictError(
          "A folder occupies the image resource path.",
        );
      }
      const current = new Uint8Array(await this.app.vault.readBinary(existing));
      if (sha256Bytes(current) !== request.resourceSha256) {
        throw new WriteConflictError(
          "Image resource path already contains different data.",
        );
      }
      return request.resourceSha256;
    }

    await this.ensureFolder(path.posix.dirname(relativePath));
    await this.assertVaultPathContained(relativePath);
    const arrayBuffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    try {
      await this.app.vault.createBinary(relativePath, arrayBuffer);
    } catch (error) {
      const raced = this.app.vault.getAbstractFileByPath(relativePath);
      if (!(raced instanceof TFile)) throw error;
      const current = new Uint8Array(await this.app.vault.readBinary(raced));
      if (sha256Bytes(current) !== request.resourceSha256) throw error;
    }
    const written = this.app.vault.getAbstractFileByPath(relativePath);
    if (!(written instanceof TFile)) {
      throw new WriteConflictError(
        "Image resource was not created in the Vault.",
      );
    }
    const persisted = new Uint8Array(await this.app.vault.readBinary(written));
    if (sha256Bytes(persisted) !== request.resourceSha256) {
      throw new WriteConflictError(
        "Image resource verification failed after write.",
      );
    }
    return request.resourceSha256;
  }

  private async ensureFolder(folderPath: string): Promise<void> {
    if (!folderPath || folderPath === ".") return;
    const existing: TAbstractFile | null =
      this.app.vault.getAbstractFileByPath(folderPath);
    if (existing instanceof TFolder) return;
    if (existing)
      throw new WriteConflictError("A file blocks the target folder.");
    const parent = path.posix.dirname(folderPath);
    if (parent !== folderPath && parent !== ".")
      await this.ensureFolder(parent);
    await this.app.vault.createFolder(folderPath);
  }

  private async writeReceipt(
    responsePath: string,
    response: CompanionWriteResponse,
  ): Promise<void> {
    const temporary = `${responsePath}.${response.requestId}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(response), { flag: "w" });
    await fs.rename(temporary, responsePath);
  }

  private async collectAcknowledged(
    directories: Awaited<ReturnType<typeof this.queuePaths>>,
  ): Promise<void> {
    for (const name of await fs.readdir(directories.acks)) {
      if (!/^[0-9a-f-]{36}\.json$/i.test(name)) continue;
      const requestId = name.slice(0, -5);
      try {
        validateCompanionAck(
          JSON.parse(
            await fs.readFile(path.join(directories.acks, name), "utf8"),
          ),
          requestId,
        );
      } catch {
        continue;
      }
      this.deferredRequests.delete(requestId);
      await Promise.all([
        fs.rm(path.join(directories.requests, name), { force: true }),
        fs.rm(path.join(directories.responses, name), { force: true }),
        fs.rm(path.join(directories.acks, name), { force: true }),
        fs.rm(path.join(directories.payloads, `${requestId}.bin`), {
          force: true,
        }),
      ]);
    }
  }

  private async exists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }
}

class LiteratureMigrationReviewModal extends Modal {
  private running = false;

  constructor(
    app: App,
    private readonly preview: LiteratureMigrationPreview,
    private readonly migrate?: () => Promise<void>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText("Review literature migration");
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("p", {
      text: "This operation moves only the listed recognized literature folders. It creates and verifies a source backup outside the Vault before moving anything.",
    });
    contentEl.createEl("p", {
      text: `${this.preview.folders.length} folders · ${this.preview.folders.reduce((sum, folder) => sum + folder.files.length, 0)} files · ${formatBytes(this.preview.totalBytes)}. ${this.preview.externalFiles?.length ?? 0} external Markdown referrers are snapshotted for rollback but are not moved.`,
    });
    contentEl.createEl("p", {
      text: "The whole Vault, .obsidian configuration, and PDFs are not migrated. Any unrecognized file inside a candidate folder is a conflict and blocks execution.",
    });

    const folderList = contentEl.createEl("ul", {
      cls: "zob-migration-folder-list",
    });
    const appendPagedFiles = (
      details: HTMLDetailsElement,
      files: { path: string; size: number }[],
    ): void => {
      const list = details.createEl("ul");
      const pageSize = 200;
      let rendered = 0;
      let initialized = false;
      const more = details.createEl("button", { text: "Load first 200 files" });
      more.hidden = files.length <= pageSize;

      const appendPage = (): void => {
        const end = Math.min(rendered + pageSize, files.length);
        for (; rendered < end; rendered++) {
          const file = files[rendered];
          list.createEl("li", {
            text: `${file.path} · ${formatBytes(file.size)}`,
          });
        }
        more.hidden = rendered >= files.length;
        if (!more.hidden) {
          more.setText(
            `Load next ${Math.min(pageSize, files.length - rendered)} files (${rendered}/${files.length} shown)`,
          );
        }
      };

      details.addEventListener("toggle", () => {
        if (!details.open || initialized) return;
        initialized = true;
        appendPage();
      });
      more.addEventListener("click", appendPage);
    };

    for (const folder of this.preview.folders) {
      const item = folderList.createEl("li");
      item.createEl("strong", { text: folder.source });
      item.createEl("span", {
        text: ` → ${folder.target} · ${folder.files.length} files · ${formatBytes(folder.files.reduce((sum, file) => sum + file.size, 0))}`,
      });
      const details = item.createEl("details");
      details.createEl("summary", {
        text: `Inspect included files (${folder.files.length})`,
      });
      appendPagedFiles(details, folder.files);
    }

    const externalFiles = this.preview.externalFiles ?? [];
    if (externalFiles.length) {
      const details = contentEl.createEl("details");
      details.createEl("summary", {
        text: `External Markdown referrers backed up, not moved (${externalFiles.length})`,
      });
      appendPagedFiles(details, externalFiles);
    }

    if (this.preview.conflicts.length) {
      contentEl.createEl("h3", { text: "Conflicts: migration is blocked" });
      const conflicts = contentEl.createEl("ul");
      for (const conflict of this.preview.conflicts)
        conflicts.createEl("li", { text: conflict });
    }

    const footer = contentEl.createDiv({ cls: "modal-button-container" });
    const close = footer.createEl("button", { text: "Close" });
    close.addEventListener("click", () => this.close());
    if (this.migrate) {
      const migrate = footer.createEl("button", {
        text: "Confirm and migrate",
        cls: "mod-cta",
      });
      migrate.disabled =
        this.preview.conflicts.length > 0 || this.preview.folders.length === 0;
      migrate.addEventListener("click", async () => {
        if (this.running || migrate.disabled || !this.migrate) return;
        this.running = true;
        migrate.disabled = true;
        migrate.setText("Rechecking snapshot…");
        try {
          await this.migrate();
          this.close();
        } catch (error) {
          new Notice(String(error), 15000);
          this.running = false;
          migrate.disabled = false;
          migrate.setText("Confirm and migrate");
        }
      });
    }
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

class BridgeSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: ZoteroObsidianBridgePlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl)
      .setName("Vault pairing ID")
      .setDesc("Enter this ID in the Zotero companion settings.")
      .addText((text) =>
        text.setValue(this.plugin.settings.vaultId).setDisabled(true),
      );
    new Setting(containerEl)
      .setName("Local request queue folder")
      .setDesc(
        "Use the same absolute folder configured in Zotero. Change it only while Zotero uses direct mode.",
      )
      .addText((text) => {
        text
          .setPlaceholder(
            "/Users/name/Library/Application Support/Zotero Bridge Queue",
          )
          .setValue(this.plugin.settings.queueDirectory);
        this.commitOnBlur(text, "queueDirectory");
      });
    new Setting(containerEl)
      .setName("Allowed output folder")
      .setDesc("Only writes below this Vault-relative folder are accepted.")
      .addText((text) => {
        text.setValue(this.plugin.settings.outputFolder);
        this.commitOnBlur(text, "outputFolder");
      });
    new Setting(containerEl)
      .setName("Hide Zotero literature notes in graph")
      .setDesc(
        "Hide notes in the configured output folder from global and local graph views. This only changes graph filters; it does not modify notes, links, or sync data.",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.hideZoteroNotesInGraph)
          .onChange(async (value) => {
            const previous = this.plugin.settings.hideZoteroNotesInGraph;
            this.plugin.settings.hideZoteroNotesInGraph = value;
            try {
              await this.plugin.saveSettings();
            } catch (error) {
              this.plugin.settings.hideZoteroNotesInGraph = previous;
              new Notice(String(error));
              this.display();
            }
          }),
      );
    new Setting(containerEl)
      .setName("Collection navigation")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.collectionNavigationEnabled)
          .onChange(async (value) => {
            const previous = this.plugin.settings.collectionNavigationEnabled;
            this.plugin.settings.collectionNavigationEnabled = value;
            try {
              await this.plugin.saveSettings();
            } catch (error) {
              this.plugin.settings.collectionNavigationEnabled = previous;
              new Notice(String(error));
              this.display();
            }
          }),
      );
    new Setting(containerEl)
      .setName("Separated literature storage")
      .addButton((button) =>
        button.setButtonText("Initialize").onClick(async () => {
          try {
            await this.plugin.initializeLiteratureStorage();
            new Notice("Separated literature storage is ready.");
          } catch (error) {
            new Notice(String(error));
          }
        }),
      );
    new Setting(containerEl)
      .setName("Literature migration")
      .setDesc(
        "Preview, migrate, resume an interrupted transaction, or roll back only when the saved hashes still match. The source backup is retained outside the Vault in the shared queue folder.",
      )
      .addText((text) => {
        text
          .setPlaceholder("Migration transaction ID")
          .setValue(this.plugin.settings.migrationTransactionId);
        text.inputEl.addEventListener(
          "blur",
          () => void this.commitMigrationTransactionId(text.getValue()),
        );
      })
      .addButton((button) =>
        button.setButtonText("Preview").onClick(async () => {
          try {
            const preview =
              await this.plugin.previewLiteratureStorageMigration();
            new LiteratureMigrationReviewModal(this.app, preview).open();
          } catch (error) {
            new Notice(String(error));
          }
        }),
      )
      .addButton((button) =>
        button
          .setButtonText("Migrate")
          .setCta()
          .onClick(async () => {
            try {
              const preview =
                await this.plugin.previewLiteratureStorageMigration();
              new LiteratureMigrationReviewModal(this.app, preview, () =>
                this.plugin.executeLiteratureStorageMigration(preview),
              ).open();
            } catch (error) {
              new Notice(String(error), 15000);
            }
          }),
      )
      .addButton((button) =>
        button.setButtonText("Resume").onClick(async () => {
          const id = this.plugin.settings.migrationTransactionId.trim();
          if (
            !window.confirm(
              `Resume migration ${id || "(no transaction ID)"}? The plugin will verify the journal, backup, source/destination hashes, and then continue only unambiguous moves.`,
            )
          )
            return;
          try {
            await this.plugin.resumeLiteratureStorageMigration();
          } catch (error) {
            new Notice(String(error), 15000);
          }
        }),
      )
      .addButton((button) =>
        button.setButtonText("Rollback").onClick(async () => {
          const id = this.plugin.settings.migrationTransactionId.trim();
          if (
            !window.confirm(
              `Roll back migration ${id || "(no transaction ID)"}? Rollback stops on any unexpected or changed file and never overwrites it.`,
            )
          )
            return;
          try {
            await this.plugin.rollbackLiteratureStorageMigration();
          } catch (error) {
            new Notice(String(error), 15000);
          }
        }),
      );
    new Setting(containerEl)
      .setName("Vault access")
      .setDesc(
        "Create, read back, and remove a unique temporary Markdown file in the output folder.",
      )
      .addButton((button) =>
        button.setButtonText("Test Vault write access").onClick(async () => {
          try {
            await this.plugin.testVaultWriteAccess();
          } catch {
            // The Notice and heartbeat contain the actionable result.
          }
        }),
      );
    new Setting(containerEl)
      .setName("Read-only linked notes")
      .setDesc(
        "Allow the paired Zotero to search note names and aliases and read saved Markdown/images on request. This does not grant write access to knowledge notes.",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.notePreviewEnabled)
          .onChange(async (value) => {
            const previous = this.plugin.settings.notePreviewEnabled;
            this.plugin.settings.notePreviewEnabled = value;
            try {
              await this.plugin.saveSettings();
            } catch (error) {
              this.plugin.settings.notePreviewEnabled = previous;
              new Notice(String(error));
              this.display();
            }
          }),
      );
    new Setting(containerEl)
      .setName("Allowed read folders")
      .setDesc(
        "One Vault-relative folder per line. Empty allows non-hidden Vault folders; configuration, trash and recovery folders remain excluded. Include the annotation output folder for root-link context.",
      )
      .addTextArea((text) => {
        text.setValue(this.plugin.settings.noteReadFolders.join("\n"));
        text.inputEl.addEventListener("blur", async () => {
          const previous = this.plugin.settings.noteReadFolders;
          this.plugin.settings.noteReadFolders = text
            .getValue()
            .split("\n")
            .map((value) => value.trim())
            .filter(Boolean);
          try {
            await this.plugin.saveSettings();
          } catch (error) {
            this.plugin.settings.noteReadFolders = previous;
            new Notice(String(error));
            this.display();
          }
        });
      });
  }

  private commitOnBlur(
    text: import("obsidian").TextComponent,
    key: "queueDirectory" | "outputFolder",
  ): void {
    const commit = async (): Promise<void> => {
      const previous = this.plugin.settings[key];
      const next = text.getValue().trim();
      if (next === previous) return;
      this.plugin.settings[key] = next;
      try {
        await this.plugin.saveSettings();
      } catch (error) {
        this.plugin.settings[key] = previous;
        new Notice(String(error));
        this.display();
      }
    };

    text.inputEl.addEventListener("blur", () => void commit());
    text.inputEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter") text.inputEl.blur();
    });
  }

  private async commitMigrationTransactionId(value: string): Promise<void> {
    const previous = this.plugin.settings.migrationTransactionId;
    const next = value.trim();
    if (next === previous) return;
    this.plugin.settings.migrationTransactionId = next;
    try {
      await this.plugin.saveSettings();
    } catch (error) {
      this.plugin.settings.migrationTransactionId = previous;
      new Notice(String(error));
      this.display();
    }
  }
}
