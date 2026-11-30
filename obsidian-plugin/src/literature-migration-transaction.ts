import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  LITERATURE_MIGRATION_LOCK_FILE,
  LITERATURE_MIGRATION_WRITERS_DIRECTORY,
  isLiteratureMigrationLockRecord,
  isLiteratureMigrationWriterRecord,
  type LiteratureMigrationLockRecord,
} from "../../src/core/literature-migration-lease.ts";
import {
  LITERATURE_LAYOUT_FILE,
  readLiteratureLayoutMarker,
} from "../../src/core/literature-layout.ts";
import { validateVaultRelativePath } from "../../src/core/models.ts";
import {
  COLLECTION_STORAGE_DIRECTORY,
  LEGACY_PAPER_STORAGE_DIRECTORY,
  PAPER_STORAGE_DIRECTORY,
} from "../../src/core/layout-paths.ts";
import {
  auditLiteratureMigrationFiles,
  type LiteratureMigrationPreview,
} from "./literature-migration.ts";
import {
  backupLiteratureSources,
  verifyLiteratureSourceBackup,
} from "./migration-source-backup.ts";
import { MigrationJournal } from "./migration-journal.ts";

interface MigrationPlan {
  schema: 1;
  transactionId: string;
  vaultId: string;
  outputFolder: string;
  vaultRoot: string;
  queueRoot: string;
  createdAt: string;
  preview: LiteratureMigrationPreview;
  previousLayoutMarker?: LayoutMarkerSnapshot | null;
}

interface LayoutMarkerSnapshot {
  contents: string;
  sha256: string;
}

interface PostFolderSnapshot {
  item: string;
  files: { path: string; size: number; sha256: string }[];
}

interface PostState {
  schema: 1;
  transactionId: string;
  folders: Record<string, PostFolderSnapshot>;
  externalReferences?: { path: string; size: number; sha256: string }[];
}

export interface MigrationTransactionResult {
  transactionId: string;
  phase: string;
  folders: number;
  backupDirectory: string;
}

export interface MigrationTransactionOptions {
  vaultRoot: string;
  queueRoot: string;
  vaultId: string;
  outputFolder: string;
  preview: LiteratureMigrationPreview;
  beforeMutation?(): Promise<void>;
  onTransactionCreated?(transactionId: string): Promise<void>;
  renameFolder(source: string, target: string): Promise<void>;
  ensureTargetParent(target: string): Promise<void>;
}

const MAX_PLAN_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 10000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;

function hash(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function itemId(source: string): string {
  return hash(source);
}

function isUUID(value: string): boolean {
  return /^[a-f0-9-]{36}$/i.test(value);
}

function transactionDirectory(queueRoot: string, id: string): string {
  if (!isUUID(id)) throw new Error("Invalid migration transaction ID.");
  return path.join(queueRoot, "literature-migrations", id);
}

function lockPath(queueRoot: string): string {
  return path.join(queueRoot, LITERATURE_MIGRATION_LOCK_FILE);
}

function writerDirectory(queueRoot: string): string {
  return path.join(queueRoot, LITERATURE_MIGRATION_WRITERS_DIRECTORY);
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function ensureSafeDirectory(directory: string): Promise<void> {
  const resolved = path.resolve(directory);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep)) {
    if (!part) continue;
    current = path.join(current, part);
    try {
      const info = await fs.lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new Error(`Unsafe migration directory: ${current}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await fs.mkdir(current, { mode: 0o700 });
      await syncDirectory(path.dirname(current));
    }
  }
}

async function assertSafeDirectory(directory: string): Promise<void> {
  const resolved = path.resolve(directory);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep)) {
    if (!part) continue;
    current = path.join(current, part);
    const info = await fs.lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error(`Unsafe migration directory: ${current}`);
  }
}

function validatePreview(
  outputFolder: string,
  preview: LiteratureMigrationPreview,
): void {
  if (
    !preview ||
    preview.conflicts.length ||
    !preview.folders.length ||
    preview.folders.length > 10000 ||
    !Number.isSafeInteger(preview.totalBytes) ||
    preview.totalBytes < 0 ||
    preview.totalBytes > 512 * 1024 * 1024
  )
    throw new Error("Migration preview is empty, conflicting, or oversized.");
  const sources = new Set<string>();
  const targets = new Set<string>();
  let count = 0;
  let total = 0;
  for (const folder of preview.folders) {
    if (
      validateVaultRelativePath(folder.source) !== folder.source ||
      validateVaultRelativePath(folder.target) !== folder.target ||
      sources.has(folder.source.normalize("NFC").toLowerCase()) ||
      targets.has(folder.target.normalize("NFC").toLowerCase()) ||
      !folder.source.startsWith(`${outputFolder}/`) ||
      folder.source.startsWith(`${outputFolder}/${PAPER_STORAGE_DIRECTORY}/`) ||
      folder.source.startsWith(
        `${outputFolder}/${COLLECTION_STORAGE_DIRECTORY}/`,
      ) ||
      folder.target !==
        `${outputFolder}/${PAPER_STORAGE_DIRECTORY}/${folder.source.startsWith(`${outputFolder}/${LEGACY_PAPER_STORAGE_DIRECTORY}/`) ? folder.source.slice(`${outputFolder}/${LEGACY_PAPER_STORAGE_DIRECTORY}/`.length) : folder.source.slice(outputFolder.length + 1)}` ||
      !folder.files.length
    )
      throw new Error("Invalid migration folder plan.");
    sources.add(folder.source.normalize("NFC").toLowerCase());
    targets.add(folder.target.normalize("NFC").toLowerCase());
    const local = new Set<string>();
    for (const file of folder.files) {
      count++;
      total += file.size;
      if (
        count > MAX_FILES ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.size > MAX_FILE_BYTES ||
        !/^[a-f0-9]{64}$/.test(file.sha256) ||
        validateVaultRelativePath(file.path) !== file.path ||
        !file.path.startsWith(`${folder.source}/`) ||
        local.has(file.path.normalize("NFC").toLowerCase())
      )
        throw new Error("Invalid or duplicate migration file snapshot.");
      local.add(file.path.normalize("NFC").toLowerCase());
    }
  }
  const externalPaths = new Set<string>();
  let externalBytes = 0;
  const externalFiles = preview.externalFiles ?? [];
  if (externalFiles.length > MAX_FILES)
    throw new Error("Too many external-reference snapshots.");
  for (const file of externalFiles) {
    const folded = file.path.normalize("NFC").toLowerCase();
    if (
      validateVaultRelativePath(file.path) !== file.path ||
      !file.path.toLowerCase().endsWith(".md") ||
      sourcesHasPath(sources, file.path) ||
      externalPaths.has(folded) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > MAX_FILE_BYTES ||
      !/^[a-f0-9]{64}$/.test(file.sha256)
    )
      throw new Error("Invalid external-reference migration snapshot.");
    externalPaths.add(folded);
    externalBytes += file.size;
  }
  if (total !== preview.totalBytes || total + externalBytes > 512 * 1024 * 1024)
    throw new Error("Migration byte count differs from its file inventory.");
  for (const source of sources) {
    for (const other of sources) {
      if (source !== other && source.startsWith(`${other}/`))
        throw new Error("Nested migration sources are not supported.");
    }
  }
}

function sourcesHasPath(sources: Set<string>, candidate: string): boolean {
  const folded = candidate.normalize("NFC").toLowerCase();
  for (const source of sources) {
    if (folded === source || folded.startsWith(`${source}/`)) return true;
  }
  return false;
}

async function writeExclusiveJSON(file: string, value: unknown): Promise<void> {
  const handle = await fs.open(file, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value), "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(path.dirname(file));
}

async function writeAtomicJSON(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value), "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(temporary, file);
    await syncDirectory(path.dirname(file));
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

async function readLayoutMarkerSnapshot(
  vaultRoot: string,
  outputFolder: string,
  vaultId: string,
): Promise<LayoutMarkerSnapshot | null> {
  if (validateVaultRelativePath(outputFolder) !== outputFolder)
    throw new Error("Unsafe literature layout marker path.");
  const filename = path.join(vaultRoot, outputFolder, LITERATURE_LAYOUT_FILE);
  const info = await fs
    .lstat(filename)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  if (!info) return null;
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    info.size > 16384
  )
    throw new Error("Unsafe literature layout marker.");
  const handle = await fs.open(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const opened = await handle.stat();
    if (
      opened.ino !== info.ino ||
      opened.dev !== info.dev ||
      opened.nlink !== 1
    )
      throw new Error("Literature layout marker changed while opening.");
    const bytes = await handle.readFile();
    const final = await handle.stat();
    if (
      bytes.length !== info.size ||
      final.ino !== opened.ino ||
      final.dev !== opened.dev ||
      final.size !== opened.size ||
      final.mtimeMs !== opened.mtimeMs
    )
      throw new Error("Literature layout marker changed while reading.");
    const contents = bytes.toString("utf8");
    readLiteratureLayoutMarker(JSON.parse(contents), {
      vaultId,
      outputFolder,
    });
    return { contents, sha256: hash(bytes) };
  } finally {
    await handle.close();
  }
}

async function validatePlan(plan: MigrationPlan): Promise<void> {
  if (
    plan.schema !== 1 ||
    !isUUID(plan.transactionId) ||
    !isUUID(plan.vaultId) ||
    validateVaultRelativePath(plan.outputFolder) !== plan.outputFolder ||
    !path.isAbsolute(plan.vaultRoot) ||
    !path.isAbsolute(plan.queueRoot) ||
    Number.isNaN(Date.parse(plan.createdAt))
  )
    throw new Error("Invalid literature migration plan.");
  validatePreview(plan.outputFolder, plan.preview);
  const previous = plan.previousLayoutMarker;
  if (previous !== undefined && previous !== null) {
    if (
      typeof previous.contents !== "string" ||
      Buffer.byteLength(previous.contents) > 16384 ||
      !/^[a-f0-9]{64}$/.test(previous.sha256) ||
      hash(previous.contents) !== previous.sha256
    )
      throw new Error("Invalid previous literature layout marker snapshot.");
    const marker = readLiteratureLayoutMarker(JSON.parse(previous.contents), {
      vaultId: plan.vaultId,
      outputFolder: plan.outputFolder,
    });
    if (
      marker.generation !== 2 ||
      marker.literatureDirectory !== LEGACY_PAPER_STORAGE_DIRECTORY
    )
      throw new Error("Only the legacy generation-2 layout can be upgraded.");
  }
  const vaultRoot = await fs.realpath(plan.vaultRoot);
  const queueRoot = await fs.realpath(plan.queueRoot);
  if (vaultRoot !== plan.vaultRoot || queueRoot !== plan.queueRoot)
    throw new Error("Migration Vault or queue path changed since planning.");
}

async function readPlan(
  directory: string,
  expectedId: string,
): Promise<MigrationPlan> {
  const filename = path.join(directory, "plan.json");
  const info = await fs.lstat(filename);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    info.size > MAX_PLAN_BYTES
  )
    throw new Error("Unsafe or oversized migration plan.");
  const plan = JSON.parse(await fs.readFile(filename, "utf8")) as MigrationPlan;
  if (plan.transactionId !== expectedId)
    throw new Error("Migration plan transaction identity changed.");
  await validatePlan(plan);
  return plan;
}

async function acquirePersistentLock(
  queueRoot: string,
  record: LiteratureMigrationLockRecord,
  recovery: boolean,
): Promise<void> {
  const filename = lockPath(queueRoot);
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(record), "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close();
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await fs.link(temporary, filename);
    await syncDirectory(queueRoot);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
  if (!recovery) throw new Error("Another literature migration is active.");
  const info = await fs.lstat(filename);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    info.size > 4096
  )
    throw new Error("Unsafe literature migration lock; writes remain blocked.");
  const existing = JSON.parse(await fs.readFile(filename, "utf8"));
  if (
    !isLiteratureMigrationLockRecord(existing) ||
    existing.transactionId !== record.transactionId ||
    existing.vaultId !== record.vaultId ||
    existing.planHash !== record.planHash
  )
    throw new Error("Migration lock belongs to a different transaction.");
}

async function releasePersistentLock(
  queueRoot: string,
  expected: LiteratureMigrationLockRecord,
): Promise<void> {
  const filename = lockPath(queueRoot);
  const info = await fs.lstat(filename);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    info.size > 4096
  )
    throw new Error("Unsafe literature migration lock; leaving it in place.");
  const actual = JSON.parse(await fs.readFile(filename, "utf8"));
  if (
    !isLiteratureMigrationLockRecord(actual) ||
    actual.transactionId !== expected.transactionId ||
    actual.planHash !== expected.planHash
  )
    throw new Error("Migration lock changed; refusing to release it.");
  await fs.unlink(filename);
  await syncDirectory(queueRoot);
}

export async function activeLiteratureMigration(
  queueRoot: string,
): Promise<LiteratureMigrationLockRecord | null> {
  const filename = lockPath(queueRoot);
  try {
    const info = await fs.lstat(filename);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.size > 4096
    )
      throw new Error(
        "Unsafe literature migration lock; writes remain blocked.",
      );
    const value = JSON.parse(await fs.readFile(filename, "utf8"));
    if (!isLiteratureMigrationLockRecord(value))
      throw new Error(
        "Invalid literature migration lock; writes remain blocked.",
      );
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function activeMigrationWriterCount(
  queueRoot: string,
): Promise<number> {
  const directory = writerDirectory(queueRoot);
  const entries = await fs
    .readdir(directory)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
  let count = 0;
  const localHost = os.hostname();
  for (const name of entries) {
    const filename = path.join(directory, name);
    const info = await fs.lstat(filename);
    if (
      !/^[a-f0-9-]{36}\.json$/i.test(name) ||
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.size > 4096
    )
      throw new Error("Unexpected writer lease entry; migration is blocked.");
    const value = JSON.parse(await fs.readFile(filename, "utf8"));
    if (!isLiteratureMigrationWriterRecord(value))
      throw new Error("Invalid writer lease; migration is blocked.");
    if (value.host && value.host === localHost) {
      try {
        process.kill(value.pid, 0);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ESRCH") {
          const latest = await fs.lstat(filename);
          const latestValue = JSON.parse(await fs.readFile(filename, "utf8"));
          if (
            latest.dev === info.dev &&
            latest.ino === info.ino &&
            latest.isFile() &&
            !latest.isSymbolicLink() &&
            latest.nlink === 1 &&
            isLiteratureMigrationWriterRecord(latestValue) &&
            latestValue.token === value.token &&
            latestValue.pid === value.pid &&
            latestValue.host === value.host
          ) {
            try {
              process.kill(value.pid, 0);
            } catch (confirmError) {
              if ((confirmError as NodeJS.ErrnoException).code === "ESRCH") {
                await fs.unlink(filename);
                await syncDirectory(directory);
                continue;
              }
            }
          }
        }
      }
    }
    count++;
  }
  return count;
}

async function safePath(
  root: string,
  relative: string,
): Promise<string | null> {
  if (validateVaultRelativePath(relative) !== relative)
    throw new Error("Unsafe migration path.");
  let current = root;
  for (const component of relative.split("/")) {
    current = path.join(current, component);
    try {
      const info = await fs.lstat(current);
      if (info.isSymbolicLink())
        throw new Error(`Symbolic link in migration path: ${relative}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  return current;
}

async function verifyFolder(
  vaultRoot: string,
  folderPath: string,
  expected: { path: string; size: number; sha256: string }[],
): Promise<"missing" | "empty" | "matches" | "conflict"> {
  let absolute: string | null;
  try {
    absolute = await safePath(vaultRoot, folderPath);
  } catch {
    return "conflict";
  }
  if (!absolute) return "missing";
  const rootInfo = await fs.lstat(absolute);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return "conflict";
  const expectedByPath = new Map<string, { size: number; sha256: string }>();
  for (const file of expected) {
    const prefix = `${folderPath}/`;
    if (!file.path.startsWith(prefix)) return "conflict";
    expectedByPath.set(file.path.slice(prefix.length), file);
  }
  let fileCount = 0;
  let conflict = false;
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const filename = path.join(directory, entry.name);
      const info = await fs.lstat(filename);
      if (info.isSymbolicLink()) {
        conflict = true;
      } else if (info.isDirectory()) {
        await walk(filename, relative);
      } else if (!info.isFile() || info.nlink !== 1) {
        conflict = true;
      } else {
        fileCount++;
        const snapshot = expectedByPath.get(relative);
        if (
          !snapshot ||
          info.size !== snapshot.size ||
          info.size > MAX_FILE_BYTES
        ) {
          conflict = true;
          continue;
        }
        expectedByPath.delete(relative);
        const handle = await fs.open(
          filename,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        try {
          const opened = await handle.stat();
          if (
            opened.ino !== info.ino ||
            opened.dev !== info.dev ||
            opened.size !== info.size
          ) {
            conflict = true;
            continue;
          }
          const bytes = Buffer.alloc(snapshot.size + 1);
          let offset = 0;
          while (offset < bytes.length) {
            const result = await handle.read(
              bytes,
              offset,
              bytes.length - offset,
              offset,
            );
            if (!result.bytesRead) break;
            offset += result.bytesRead;
          }
          const final = await handle.stat();
          if (
            offset !== snapshot.size ||
            final.size !== opened.size ||
            final.mtimeMs !== opened.mtimeMs ||
            hash(bytes.subarray(0, offset)) !== snapshot.sha256
          )
            conflict = true;
        } finally {
          await handle.close();
        }
      }
    }
  };
  await walk(absolute, "");
  if (!fileCount && !expected.length) return "empty";
  if (conflict || expectedByPath.size) return "conflict";
  return "matches";
}

function mappedFiles(
  folder: LiteratureMigrationPreview["folders"][number],
): { path: string; size: number; sha256: string }[] {
  return folder.files.map((file) => ({
    ...file,
    path: `${folder.target}/${file.path.slice(folder.source.length + 1)}`,
  }));
}

async function captureFolder(
  vaultRoot: string,
  folderPath: string,
  item: string,
): Promise<PostFolderSnapshot> {
  const absolute = await safePath(vaultRoot, folderPath);
  if (!absolute) throw new Error(`Migrated folder disappeared: ${folderPath}`);
  const files: PostFolderSnapshot["files"] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const filename = path.join(directory, entry.name);
      const info = await fs.lstat(filename);
      if (info.isSymbolicLink())
        throw new Error(`Symlink after migration: ${relative}`);
      if (info.isDirectory()) {
        await walk(filename, relative);
      } else if (
        info.isFile() &&
        info.nlink === 1 &&
        info.size <= MAX_FILE_BYTES
      ) {
        const handle = await fs.open(
          filename,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        try {
          const bytes = await handle.readFile();
          const final = await handle.stat();
          if (
            bytes.length !== info.size ||
            final.ino !== info.ino ||
            final.mtimeMs !== info.mtimeMs
          )
            throw new Error(
              `File changed while recording migration: ${relative}`,
            );
          files.push({
            path: `${folderPath}/${relative}`,
            size: bytes.length,
            sha256: hash(bytes),
          });
        } finally {
          await handle.close();
        }
      } else {
        throw new Error(`Unsupported post-migration entry: ${relative}`);
      }
      if (files.length > MAX_FILES)
        throw new Error("Migration folder file limit exceeded.");
    }
  };
  await walk(absolute, "");
  if (!files.length)
    throw new Error(`Migrated folder became empty: ${folderPath}`);
  files.sort((left, right) => left.path.localeCompare(right.path));
  return { item, files };
}

async function captureExternalReferences(
  plan: MigrationPlan,
): Promise<{ path: string; size: number; sha256: string }[]> {
  const result: { path: string; size: number; sha256: string }[] = [];
  for (const expected of plan.preview.externalFiles ?? []) {
    const absolute = await safePath(plan.vaultRoot, expected.path);
    if (!absolute)
      throw new Error(`External reference disappeared: ${expected.path}`);
    const info = await fs.lstat(absolute);
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_FILE_BYTES)
      throw new Error(`Unsafe external reference: ${expected.path}`);
    const handle = await fs.open(
      absolute,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const opened = await handle.stat();
      if (opened.ino !== info.ino || opened.dev !== info.dev)
        throw new Error(`External reference changed: ${expected.path}`);
      const bytes = await handle.readFile();
      const final = await handle.stat();
      if (
        bytes.length !== info.size ||
        final.size !== opened.size ||
        final.mtimeMs !== opened.mtimeMs
      )
        throw new Error(`External reference changed: ${expected.path}`);
      result.push({
        path: expected.path,
        size: bytes.length,
        sha256: hash(bytes),
      });
    } finally {
      await handle.close();
    }
  }
  return result;
}

async function verifyExternalReferences(
  plan: MigrationPlan,
  expected: { path: string; size: number; sha256: string }[],
): Promise<boolean> {
  if (expected.length !== (plan.preview.externalFiles ?? []).length)
    return false;
  const current = await captureExternalReferences(plan).catch(() => null);
  if (!current) return false;
  const expectedByPath = new Map(expected.map((file) => [file.path, file]));
  return current.every((file) => {
    const snapshot = expectedByPath.get(file.path);
    return (
      snapshot !== undefined &&
      snapshot.size === file.size &&
      snapshot.sha256 === file.sha256
    );
  });
}

async function writePostState(
  directory: string,
  transactionId: string,
  snapshot: PostFolderSnapshot,
  externalReferences?: { path: string; size: number; sha256: string }[],
): Promise<void> {
  const filename = path.join(directory, "post-state.json");
  let state: PostState = { schema: 1, transactionId, folders: {} };
  try {
    const raw = await fs.readFile(filename, "utf8");
    const parsed = JSON.parse(raw) as PostState;
    if (
      parsed.schema !== 1 ||
      parsed.transactionId !== transactionId ||
      !parsed.folders ||
      typeof parsed.folders !== "object"
    )
      throw new Error("Invalid post-migration state.");
    state = parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  state.folders[snapshot.item] = snapshot;
  if (externalReferences) state.externalReferences = externalReferences;
  await writeAtomicJSON(filename, state);
}

async function readPostState(
  directory: string,
  transactionId: string,
): Promise<PostState> {
  const filename = path.join(directory, "post-state.json");
  try {
    const info = await fs.lstat(filename);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.size > MAX_PLAN_BYTES
    )
      throw new Error("Unsafe post-migration state.");
    const state = JSON.parse(await fs.readFile(filename, "utf8")) as PostState;
    if (
      state.schema !== 1 ||
      state.transactionId !== transactionId ||
      !state.folders ||
      typeof state.folders !== "object"
    )
      throw new Error("Invalid post-migration state.");
    return state;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { schema: 1, transactionId, folders: {} };
    throw error;
  }
}

async function verifyPostFolder(
  vaultRoot: string,
  planFolder: LiteratureMigrationPreview["folders"][number],
  snapshot: PostFolderSnapshot | undefined,
): Promise<boolean> {
  if (!snapshot || snapshot.item !== itemId(planFolder.source)) return false;
  const expectedPathSet = new Set(snapshot.files.map((file) => file.path));
  const expectedCount = planFolder.files.length;
  if (expectedPathSet.size !== expectedCount) return false;
  return (
    (await verifyFolder(vaultRoot, planFolder.target, snapshot.files)) ===
    "matches"
  );
}

async function prepareParents(
  vaultRoot: string,
  folder: string,
): Promise<void> {
  const absolute = await safePath(vaultRoot, folder);
  if (absolute) {
    const info = await fs.lstat(absolute);
    if (!info.isDirectory())
      throw new Error(`Migration parent is not a directory: ${folder}`);
    return;
  }
  await ensureSafeDirectory(path.join(vaultRoot, ...folder.split("/")));
}

async function writeLayoutMarker(plan: MigrationPlan): Promise<void> {
  const markerPath = path.join(
    plan.vaultRoot,
    plan.outputFolder,
    LITERATURE_LAYOUT_FILE,
  );
  const marker = {
    schema: 1,
    layout: "separated",
    literatureDirectory: PAPER_STORAGE_DIRECTORY,
    vaultId: plan.vaultId,
    outputFolder: plan.outputFolder,
    generation: 2,
    migrationId: plan.transactionId,
  };
  const contents = JSON.stringify(marker);
  const expected = plan.previousLayoutMarker ?? null;
  const existing = await readLayoutMarkerSnapshot(
    plan.vaultRoot,
    plan.outputFolder,
    plan.vaultId,
  );
  if (existing?.contents === contents) return;
  if (
    (expected === null && existing !== null) ||
    (expected !== null &&
      (existing === null ||
        existing.sha256 !== expected.sha256 ||
        existing.contents !== expected.contents))
  )
    throw new Error(
      "Literature layout marker changed after migration planning.",
    );

  const temporary = `${markerPath}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    const latest = await readLayoutMarkerSnapshot(
      plan.vaultRoot,
      plan.outputFolder,
      plan.vaultId,
    );
    if (
      (expected === null && latest !== null) ||
      (expected !== null &&
        (latest === null || latest.sha256 !== expected.sha256))
    )
      throw new Error("Literature layout marker changed before activation.");
    if (expected === null) await fs.link(temporary, markerPath);
    else await fs.rename(temporary, markerPath);
    await syncDirectory(path.dirname(markerPath));
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
  const committed = await readLayoutMarkerSnapshot(
    plan.vaultRoot,
    plan.outputFolder,
    plan.vaultId,
  );
  if (committed?.contents !== contents)
    throw new Error("English literature layout marker verification failed.");
}

async function restoreLayoutMarker(plan: MigrationPlan): Promise<void> {
  const markerPath = path.join(
    plan.vaultRoot,
    plan.outputFolder,
    LITERATURE_LAYOUT_FILE,
  );
  const previous = plan.previousLayoutMarker ?? null;
  const current = await readLayoutMarkerSnapshot(
    plan.vaultRoot,
    plan.outputFolder,
    plan.vaultId,
  );
  if (previous && current?.contents === previous.contents) return;
  if (!current) {
    if (previous === null) return;
    throw new Error(
      "Previous literature layout marker disappeared; rollback refused.",
    );
  }
  const currentMarker = readLiteratureLayoutMarker(
    JSON.parse(current.contents),
    { vaultId: plan.vaultId, outputFolder: plan.outputFolder },
  );
  if (
    currentMarker.generation !== 2 ||
    currentMarker.literatureDirectory !== PAPER_STORAGE_DIRECTORY ||
    currentMarker.migrationId !== plan.transactionId
  )
    throw new Error("Literature layout marker changed; rollback refused.");
  if (previous === null) {
    const latest = await readLayoutMarkerSnapshot(
      plan.vaultRoot,
      plan.outputFolder,
      plan.vaultId,
    );
    if (latest?.sha256 !== current.sha256)
      throw new Error("Literature layout marker changed before rollback.");
    await fs.unlink(markerPath);
    await syncDirectory(path.dirname(markerPath));
    return;
  }

  const temporary = `${markerPath}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(previous.contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    const latest = await readLayoutMarkerSnapshot(
      plan.vaultRoot,
      plan.outputFolder,
      plan.vaultId,
    );
    if (latest?.sha256 !== current.sha256)
      throw new Error("Literature layout marker changed before restoration.");
    await fs.rename(temporary, markerPath);
    await syncDirectory(path.dirname(markerPath));
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
  const restored = await readLayoutMarkerSnapshot(
    plan.vaultRoot,
    plan.outputFolder,
    plan.vaultId,
  );
  if (restored?.contents !== previous.contents)
    throw new Error("Previous literature layout marker restoration failed.");
}

async function performRename(
  plan: MigrationPlan,
  source: string,
  target: string,
  renameFolder: MigrationTransactionOptions["renameFolder"],
  ensureTargetParent: MigrationTransactionOptions["ensureTargetParent"],
  expectedExternalReferences: { path: string; size: number; sha256: string }[],
): Promise<void> {
  if (!(await verifyExternalReferences(plan, expectedExternalReferences)))
    throw new Error("An external Markdown reference changed before migration.");
  const sourceState = await verifyFolder(
    plan.vaultRoot,
    source,
    plan.preview.folders.find((folder) => folder.source === source)!.files,
  );
  if (sourceState !== "matches")
    throw new Error(`Source changed before migration: ${source}`);
  const targetState = await verifyFolder(plan.vaultRoot, target, []);
  if (targetState !== "missing")
    throw new Error(`Migration destination is occupied: ${target}`);
  await ensureTargetParent(target);
  await renameFolder(source, target);
  const snapshot = await captureFolder(plan.vaultRoot, target, itemId(source));
  const external = await captureExternalReferences(plan);
  await writePostState(
    transactionDirectory(plan.queueRoot, plan.transactionId),
    plan.transactionId,
    snapshot,
    external,
  );
}

async function reconcilePendingMove(
  plan: MigrationPlan,
  journal: MigrationJournal,
  options: MigrationTransactionOptions,
): Promise<void> {
  const state = journal.snapshot();
  const source = state.pendingMove;
  if (!source) return;
  const folder = plan.preview.folders.find(
    (entry) => itemId(entry.source) === source,
  );
  if (!folder)
    throw new Error("Pending migration item is missing from its plan.");
  const sourceState = await verifyFolder(
    plan.vaultRoot,
    folder.source,
    folder.files,
  );
  const targetState = await verifyFolder(
    plan.vaultRoot,
    folder.target,
    mappedFiles(folder),
  );
  if (sourceState === "matches" && targetState === "missing") {
    await journal.append("move-cancel", source);
    return;
  }
  if (sourceState === "matches" && targetState === "empty") {
    const post = await readPostState(
      transactionDirectory(plan.queueRoot, plan.transactionId),
      plan.transactionId,
    );
    const previousReferences =
      post.externalReferences ?? plan.preview.externalFiles ?? [];
    if (!(await verifyExternalReferences(plan, previousReferences)))
      throw new Error("External Markdown changed before an interrupted move.");
    await options.renameFolder(folder.source, folder.target);
    const snapshot = await captureFolder(plan.vaultRoot, folder.target, source);
    const external = await captureExternalReferences(plan);
    await writePostState(
      transactionDirectory(plan.queueRoot, plan.transactionId),
      plan.transactionId,
      snapshot,
      external,
    );
    await journal.append("move-complete", source);
    return;
  }
  if (sourceState === "missing" && targetState === "matches") {
    const post = await readPostState(
      transactionDirectory(plan.queueRoot, plan.transactionId),
      plan.transactionId,
    );
    const previousReferences =
      post.externalReferences ?? plan.preview.externalFiles ?? [];
    if (!(await verifyExternalReferences(plan, previousReferences)))
      throw new Error(
        "External Markdown changed during an interrupted move; manual review is required.",
      );
    const snapshot = await captureFolder(plan.vaultRoot, folder.target, source);
    const external = await captureExternalReferences(plan);
    await writePostState(
      transactionDirectory(plan.queueRoot, plan.transactionId),
      plan.transactionId,
      snapshot,
      external,
    );
    await journal.append("move-complete", source);
    return;
  }
  throw new Error(`Ambiguous interrupted migration move: ${folder.source}`);
}

async function ensureBackup(
  plan: MigrationPlan,
  journal: MigrationJournal,
): Promise<void> {
  let state = journal.snapshot();
  if (state.backupVerified) {
    if (!state.backupManifestHash)
      throw new Error("Missing backup manifest hash.");
    await verifyLiteratureSourceBackup(
      path.join(
        transactionDirectory(plan.queueRoot, plan.transactionId),
        "source-backup",
      ),
      state.backupManifestHash,
    );
    return;
  }
  if (state.phase !== "prepared")
    throw new Error("Migration backup is not verified.");
  const conflicts = await auditLiteratureMigrationFiles(
    plan.vaultRoot,
    plan.preview,
  );
  if (conflicts.length)
    throw new Error(`Migration source changed: ${conflicts[0]}`);
  const backup = await backupLiteratureSources(
    plan.vaultRoot,
    transactionDirectory(plan.queueRoot, plan.transactionId),
    plan.preview,
    "source-backup",
  );
  await journal.append("backup-verified", backup.manifestHash);
  state = journal.snapshot();
}

async function openTransaction(
  queueRoot: string,
  id: string,
): Promise<{
  directory: string;
  plan: MigrationPlan;
  journal: MigrationJournal;
  lock: LiteratureMigrationLockRecord;
}> {
  const canonicalQueueRoot = await fs.realpath(queueRoot);
  const directory = transactionDirectory(canonicalQueueRoot, id);
  await assertSafeDirectory(path.dirname(directory));
  const directoryStat = await fs.lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink())
    throw new Error("Unsafe literature migration transaction directory.");
  const plan = await readPlan(directory, id);
  if (path.resolve(plan.queueRoot) !== canonicalQueueRoot)
    throw new Error("Migration queue path changed.");
  const planBytes = await fs.readFile(path.join(directory, "plan.json"));
  const lock: LiteratureMigrationLockRecord = {
    schema: 1,
    transactionId: id,
    vaultId: plan.vaultId,
    planHash: hash(planBytes),
    ownerPid: process.pid,
    createdAt: new Date().toISOString(),
  };
  await acquirePersistentLock(canonicalQueueRoot, lock, true);
  const journal = await MigrationJournal.open(
    path.join(directory, "journal"),
    id,
  );
  return { directory, plan, journal, lock };
}

async function finishMoves(
  plan: MigrationPlan,
  journal: MigrationJournal,
  options: MigrationTransactionOptions,
): Promise<void> {
  await reconcilePendingMove(plan, journal, options);
  let state = journal.snapshot();
  if (state.phase === "committed") return;
  if (state.phase === "rolling-back" || state.phase === "rolled-back")
    throw new Error(
      "This migration transaction is rolling back or already rolled back.",
    );
  await ensureBackup(plan, journal);
  state = journal.snapshot();
  for (const folder of plan.preview.folders) {
    const item = itemId(folder.source);
    if (state.moved.includes(item)) {
      const post = await readPostState(
        transactionDirectory(plan.queueRoot, plan.transactionId),
        plan.transactionId,
      );
      if (!(await verifyPostFolder(plan.vaultRoot, folder, post.folders[item])))
        throw new Error(
          `Migrated folder changed after commit: ${folder.target}`,
        );
      if (
        (plan.preview.externalFiles?.length ?? 0) > 0 &&
        (!post.externalReferences ||
          !(await verifyExternalReferences(plan, post.externalReferences)))
      )
        throw new Error("External Markdown changed during migration.");
      continue;
    }
    const post = await readPostState(
      transactionDirectory(plan.queueRoot, plan.transactionId),
      plan.transactionId,
    );
    await journal.append("move-intent", item);
    await performRename(
      plan,
      folder.source,
      folder.target,
      options.renameFolder,
      options.ensureTargetParent,
      post.externalReferences ?? plan.preview.externalFiles ?? [],
    );
    await journal.append("move-complete", item);
    state = journal.snapshot();
  }
  state = journal.snapshot();
  if (state.phase !== "verified") await journal.append("verified");
  const finalPost = await readPostState(
    transactionDirectory(plan.queueRoot, plan.transactionId),
    plan.transactionId,
  );
  if (
    (plan.preview.externalFiles?.length ?? 0) > 0 &&
    (!finalPost.externalReferences ||
      !(await verifyExternalReferences(plan, finalPost.externalReferences)))
  )
    throw new Error("External Markdown reference verification failed.");
  await writeLayoutMarker(plan);
  await journal.append("committed");
}

async function reconcilePendingRestore(
  plan: MigrationPlan,
  journal: MigrationJournal,
  options: Pick<
    MigrationTransactionOptions,
    "renameFolder" | "ensureTargetParent"
  >,
): Promise<void> {
  const state = journal.snapshot();
  const item = state.pendingRestore;
  if (!item) return;
  const folder = plan.preview.folders.find(
    (entry) => itemId(entry.source) === item,
  );
  const post = await readPostState(
    transactionDirectory(plan.queueRoot, plan.transactionId),
    plan.transactionId,
  );
  const postFolder = post.folders[item];
  if (!folder || !postFolder)
    throw new Error(
      "Pending rollback state is incomplete; manual review is required.",
    );
  const sourceState = await verifyFolder(
    plan.vaultRoot,
    folder.source,
    folder.files,
  );
  const sourceOccupancy = await verifyFolder(plan.vaultRoot, folder.source, []);
  const targetState = await verifyFolder(
    plan.vaultRoot,
    folder.target,
    postFolder.files,
  );
  if (sourceState === "matches" && targetState === "missing") {
    if (
      !(await verifyExternalReferences(plan, plan.preview.externalFiles ?? []))
    )
      throw new Error(
        "External Markdown changed during rollback; manual review is required.",
      );
    await journal.append("restore-complete", item);
    return;
  }
  if (
    (sourceState === "missing" || sourceOccupancy === "empty") &&
    targetState === "matches"
  ) {
    const expectedExternal =
      post.externalReferences ?? plan.preview.externalFiles ?? [];
    if (!(await verifyExternalReferences(plan, expectedExternal)))
      throw new Error("External Markdown changed before interrupted rollback.");
    await options.ensureTargetParent(folder.source);
    await options.renameFolder(folder.target, folder.source);
    if (
      (await verifyFolder(plan.vaultRoot, folder.source, folder.files)) !==
      "matches"
    )
      throw new Error(
        `Interrupted rollback could not restore ${folder.source}.`,
      );
    if (
      !(await verifyExternalReferences(plan, plan.preview.externalFiles ?? []))
    )
      throw new Error(
        "External Markdown after interrupted rollback needs manual review.",
      );
    await writePostState(
      transactionDirectory(plan.queueRoot, plan.transactionId),
      plan.transactionId,
      await captureFolder(plan.vaultRoot, folder.source, item),
      await captureExternalReferences(plan),
    );
    await journal.append("restore-complete", item);
    return;
  }
  throw new Error(`Ambiguous interrupted rollback: ${folder.source}`);
}

async function performRollback(
  directory: string,
  plan: MigrationPlan,
  journal: MigrationJournal,
  options: Pick<
    MigrationTransactionOptions,
    "renameFolder" | "ensureTargetParent"
  >,
): Promise<void> {
  await reconcileBeforeRollback(plan, journal, options);
  let state = journal.snapshot();
  if (state.phase === "rolled-back") return;
  if (state.phase !== "rolling-back") await journal.append("rollback-started");
  await reconcilePendingRestore(plan, journal, options);
  state = journal.snapshot();
  if (state.backupVerified) {
    if (!state.backupManifestHash)
      throw new Error("Missing backup manifest hash.");
    await verifyLiteratureSourceBackup(
      path.join(directory, "source-backup"),
      state.backupManifestHash,
    );
  }

  let post = await readPostState(directory, plan.transactionId);
  for (const item of state.moved) {
    const folder = plan.preview.folders.find(
      (entry) => itemId(entry.source) === item,
    );
    if (
      !folder ||
      !(await verifyPostFolder(plan.vaultRoot, folder, post.folders[item]))
    )
      throw new Error(
        "A migrated card changed after the transaction; safe rollback refused.",
      );
    const sourceState = await verifyFolder(plan.vaultRoot, folder.source, []);
    if (sourceState !== "missing" && sourceState !== "empty")
      throw new Error(`Rollback source path is occupied: ${folder.source}`);
  }
  if ((plan.preview.externalFiles?.length ?? 0) > 0) {
    if (
      !post.externalReferences ||
      !(await verifyExternalReferences(plan, post.externalReferences))
    )
      throw new Error(
        "An external Markdown file changed; safe rollback refused.",
      );
  }

  const markerPath = path.join(
    plan.vaultRoot,
    plan.outputFolder,
    LITERATURE_LAYOUT_FILE,
  );
  const activeMarker = await readLayoutMarkerSnapshot(
    plan.vaultRoot,
    plan.outputFolder,
    plan.vaultId,
  );
  const previousMarker = plan.previousLayoutMarker ?? null;
  if (activeMarker && activeMarker.contents !== previousMarker?.contents) {
    const marker = readLiteratureLayoutMarker(
      JSON.parse(activeMarker.contents),
      { vaultId: plan.vaultId, outputFolder: plan.outputFolder },
    );
    if (
      marker.generation !== 2 ||
      marker.literatureDirectory !== PAPER_STORAGE_DIRECTORY ||
      marker.migrationId !== plan.transactionId
    )
      throw new Error("Literature layout marker changed; rollback refused.");
  }
  if (!activeMarker && previousMarker)
    throw new Error(
      "Previous literature layout marker disappeared; rollback refused.",
    );

  for (const item of [...state.moved].reverse()) {
    const folder = plan.preview.folders.find(
      (entry) => itemId(entry.source) === item,
    );
    if (!folder) throw new Error("Rollback item is missing from its plan.");
    post = await readPostState(directory, plan.transactionId);
    if (!(await verifyPostFolder(plan.vaultRoot, folder, post.folders[item])))
      throw new Error(
        `Migrated folder changed; rollback stopped: ${folder.target}`,
      );
    if (
      post.externalReferences &&
      !(await verifyExternalReferences(plan, post.externalReferences))
    )
      throw new Error(
        "External Markdown changed before rollback; no overwrite was attempted.",
      );
    await journal.append("restore-intent", item);
    await options.ensureTargetParent(folder.source);
    await options.renameFolder(folder.target, folder.source);
    if (
      (await verifyFolder(plan.vaultRoot, folder.source, folder.files)) !==
      "matches"
    )
      throw new Error(`Restored source verification failed: ${folder.source}`);
    const external = await captureExternalReferences(plan);
    await writePostState(
      directory,
      plan.transactionId,
      await captureFolder(plan.vaultRoot, folder.source, item),
      external,
    );
    if (
      (plan.preview.externalFiles?.length ?? 0) > 0 &&
      !(await verifyExternalReferences(plan, plan.preview.externalFiles ?? []))
    )
      throw new Error(
        "External references were not restored to their original snapshot.",
      );
    await journal.append("restore-complete", item);
  }
  if (!(await verifyExternalReferences(plan, plan.preview.externalFiles ?? [])))
    throw new Error("External references differ from their original snapshot.");
  await restoreLayoutMarker(plan);
  await journal.append("rolled-back");
}

export async function createLiteratureMigration(
  options: MigrationTransactionOptions,
): Promise<MigrationTransactionResult> {
  if (
    validateVaultRelativePath(options.outputFolder) !== options.outputFolder ||
    !isUUID(options.vaultId)
  )
    throw new Error("Invalid literature migration target.");
  validatePreview(options.outputFolder, options.preview);
  const vaultRoot = await fs.realpath(options.vaultRoot);
  const queueRoot = await fs.realpath(options.queueRoot);
  if (
    vaultRoot === queueRoot ||
    vaultRoot.startsWith(`${queueRoot}${path.sep}`) ||
    queueRoot.startsWith(`${vaultRoot}${path.sep}`)
  )
    throw new Error(
      "The Vault and companion queue must be separate directories.",
    );
  const previousLayoutMarker = await readLayoutMarkerSnapshot(
    vaultRoot,
    options.outputFolder,
    options.vaultId,
  );
  if (previousLayoutMarker) {
    const previousMarker = readLiteratureLayoutMarker(
      JSON.parse(previousLayoutMarker.contents),
      { vaultId: options.vaultId, outputFolder: options.outputFolder },
    );
    if (
      previousMarker.generation !== 2 ||
      previousMarker.literatureDirectory !== LEGACY_PAPER_STORAGE_DIRECTORY
    )
      throw new Error(
        "Migration only supports the active generation-2 Chinese literature layout.",
      );
  }
  const transactionId = randomUUID();
  const directory = transactionDirectory(queueRoot, transactionId);
  await ensureSafeDirectory(path.dirname(directory));
  await fs.mkdir(directory, { mode: 0o700 });
  await syncDirectory(path.dirname(directory));
  const plan: MigrationPlan = {
    schema: 1,
    transactionId,
    vaultId: options.vaultId,
    outputFolder: options.outputFolder,
    vaultRoot,
    queueRoot,
    createdAt: new Date().toISOString(),
    preview: options.preview,
    previousLayoutMarker,
  };
  await validatePlan(plan);
  const planBytes = JSON.stringify(plan);
  if (Buffer.byteLength(planBytes) > MAX_PLAN_BYTES)
    throw new Error("Migration plan exceeds the size limit.");
  await writeExclusiveJSON(path.join(directory, "plan.json"), plan);
  const lock: LiteratureMigrationLockRecord = {
    schema: 1,
    transactionId,
    vaultId: plan.vaultId,
    planHash: hash(planBytes),
    ownerPid: process.pid,
    createdAt: plan.createdAt,
  };
  const journal = await MigrationJournal.create(
    path.join(directory, "journal"),
    transactionId,
  );
  for (const folder of plan.preview.folders)
    await journal.append("plan-item", itemId(folder.source));
  try {
    await acquirePersistentLock(queueRoot, lock, false);
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    await syncDirectory(path.dirname(directory));
    throw error;
  }
  try {
    await options.onTransactionCreated?.(transactionId);
    await options.beforeMutation?.();
    const conflicts = await auditLiteratureMigrationFiles(
      vaultRoot,
      plan.preview,
    );
    if (conflicts.length)
      throw new Error(`Migration preflight changed: ${conflicts[0]}`);
    await ensureBackup(plan, journal);
    await finishMoves(plan, journal, options);
    await releasePersistentLock(queueRoot, lock);
  } catch (error) {
    const state = journal.snapshot();
    if (!state.pendingMove && state.moved.length === 0)
      await releasePersistentLock(queueRoot, lock).catch(() => {});
    throw new Error(`Migration ${transactionId} paused: ${String(error)}`);
  }
  return {
    transactionId,
    phase: journal.snapshot().phase,
    folders: plan.preview.folders.length,
    backupDirectory: path.join(directory, "source-backup"),
  };
}

export async function resumeLiteratureMigration(
  queueRoot: string,
  transactionId: string,
  options: Pick<
    MigrationTransactionOptions,
    "renameFolder" | "ensureTargetParent" | "beforeMutation"
  >,
): Promise<MigrationTransactionResult> {
  const { directory, plan, journal, lock } = await openTransaction(
    queueRoot,
    transactionId,
  );
  const state = journal.snapshot();
  if (state.phase === "committed" || state.phase === "rolled-back") {
    await releasePersistentLock(queueRoot, lock);
    return {
      transactionId,
      phase: state.phase,
      folders: plan.preview.folders.length,
      backupDirectory: path.join(directory, "source-backup"),
    };
  }
  if (state.phase === "rolling-back") {
    await options.beforeMutation?.();
    await performRollback(directory, plan, journal, options);
    await releasePersistentLock(queueRoot, lock);
    return {
      transactionId,
      phase: journal.snapshot().phase,
      folders: plan.preview.folders.length,
      backupDirectory: path.join(directory, "source-backup"),
    };
  }
  await options.beforeMutation?.();
  await finishMoves(plan, journal, {
    vaultRoot: plan.vaultRoot,
    queueRoot: plan.queueRoot,
    vaultId: plan.vaultId,
    outputFolder: plan.outputFolder,
    preview: plan.preview,
    ...options,
  });
  await releasePersistentLock(queueRoot, lock);
  return {
    transactionId,
    phase: journal.snapshot().phase,
    folders: plan.preview.folders.length,
    backupDirectory: path.join(directory, "source-backup"),
  };
}

async function reconcileBeforeRollback(
  plan: MigrationPlan,
  journal: MigrationJournal,
  options: Pick<
    MigrationTransactionOptions,
    "renameFolder" | "ensureTargetParent"
  >,
): Promise<void> {
  const state = journal.snapshot();
  if (!state.pendingMove) return;
  const source = state.pendingMove;
  const folder = plan.preview.folders.find(
    (entry) => itemId(entry.source) === source,
  );
  if (!folder)
    throw new Error("Pending migration item is missing from its plan.");
  const sourceState = await verifyFolder(
    plan.vaultRoot,
    folder.source,
    folder.files,
  );
  const targetState = await verifyFolder(
    plan.vaultRoot,
    folder.target,
    mappedFiles(folder),
  );
  if (sourceState === "matches" && targetState === "missing") {
    await journal.append("move-cancel", source);
    return;
  }
  if (sourceState === "missing" && targetState === "matches") {
    const existingPost = await readPostState(
      transactionDirectory(plan.queueRoot, plan.transactionId),
      plan.transactionId,
    );
    const expectedReferences =
      existingPost.externalReferences ?? plan.preview.externalFiles ?? [];
    if (!(await verifyExternalReferences(plan, expectedReferences)))
      throw new Error(
        "External Markdown changed during an interrupted move; manual review is required.",
      );
    const post = await captureFolder(plan.vaultRoot, folder.target, source);
    const external = await captureExternalReferences(plan);
    await writePostState(
      transactionDirectory(plan.queueRoot, plan.transactionId),
      plan.transactionId,
      post,
      external,
    );
    await journal.append("move-complete", source);
    return;
  }
  if (sourceState === "matches" && targetState === "empty") {
    const postState = await readPostState(
      transactionDirectory(plan.queueRoot, plan.transactionId),
      plan.transactionId,
    );
    const expectedReferences =
      postState.externalReferences ?? plan.preview.externalFiles ?? [];
    if (!(await verifyExternalReferences(plan, expectedReferences)))
      throw new Error(
        "External Markdown changed before interrupted migration recovery.",
      );
    const emptyTarget = await safePath(plan.vaultRoot, folder.target);
    if (emptyTarget) await fs.rmdir(emptyTarget);
    await options.renameFolder(folder.source, folder.target);
    const post = await captureFolder(plan.vaultRoot, folder.target, source);
    const external = await captureExternalReferences(plan);
    await writePostState(
      transactionDirectory(plan.queueRoot, plan.transactionId),
      plan.transactionId,
      post,
      external,
    );
    await journal.append("move-complete", source);
    return;
  }
  throw new Error(`Ambiguous interrupted migration move: ${folder.source}`);
}

export async function rollbackLiteratureMigration(
  queueRoot: string,
  transactionId: string,
  options: Pick<
    MigrationTransactionOptions,
    "renameFolder" | "ensureTargetParent" | "beforeMutation"
  >,
): Promise<MigrationTransactionResult> {
  const { directory, plan, journal, lock } = await openTransaction(
    queueRoot,
    transactionId,
  );
  if (journal.snapshot().phase !== "rolled-back")
    await options.beforeMutation?.();
  await performRollback(directory, plan, journal, options);
  await releasePersistentLock(queueRoot, lock);
  return {
    transactionId,
    phase: journal.snapshot().phase,
    folders: plan.preview.folders.length,
    backupDirectory: path.join(directory, "source-backup"),
  };
}
