import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import * as path from "node:path";
import { readFrontmatterValue } from "../../src/core/markdown.ts";
import { validateVaultRelativePath } from "../../src/core/models.ts";
import {
  COLLECTION_STORAGE_DIRECTORY,
  LEGACY_COLLECTION_STORAGE_DIRECTORY,
  LEGACY_PAPER_STORAGE_DIRECTORY,
  PAPER_STORAGE_DIRECTORY,
} from "../../src/core/layout-paths.ts";

export interface LiteratureMigrationHost {
  files(): { path: string; size: number }[];
  read(path: string): Promise<Uint8Array>;
  exists(path: string): boolean;
}

export interface LiteratureMigrationPreview {
  folders: {
    source: string;
    target: string;
    files: { path: string; size: number; sha256: string }[];
  }[];
  conflicts: string[];
  totalBytes: number;
  externalFiles?: { path: string; size: number; sha256: string }[];
}

const BRIDGE_RECOVERY_FILENAME =
  /^.+\.md\.\d{13}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.bak$/i;

function isBridgeRecoveryArtifact(
  directory: string,
  filePath: string,
): boolean {
  if (!filePath.startsWith(`${directory}/`)) return false;
  const relative = filePath.slice(directory.length + 1).split("/");
  const filename = relative.at(-1) ?? "";
  const parent = relative.slice(0, -1).join("/");
  return (
    [
      "Bridge Recovery",
      "Annotations/Bridge Recovery",
      "Notes/Bridge Recovery",
    ].includes(parent) && BRIDGE_RECOVERY_FILENAME.test(filename)
  );
}

/** Stable equality for binding execution to the exact inventory the user reviewed. */
export function sameLiteratureMigrationSnapshot(
  left: LiteratureMigrationPreview,
  right: LiteratureMigrationPreview,
): boolean {
  const normalizeFiles = (
    files: { path: string; size: number; sha256: string }[],
  ) =>
    [...files]
      .map((file) => ({ ...file }))
      .sort((a, b) => a.path.localeCompare(b.path));
  const normalize = (preview: LiteratureMigrationPreview) => ({
    totalBytes: preview.totalBytes,
    folders: [...preview.folders]
      .map((folder) => ({
        source: folder.source,
        target: folder.target,
        files: normalizeFiles(folder.files),
      }))
      .sort((a, b) => a.source.localeCompare(b.source)),
    externalFiles: normalizeFiles(preview.externalFiles ?? []),
  });
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

/** Rechecks the on-disk inventory; this is not a lock or a migration executor. */
export async function auditLiteratureMigrationFiles(
  vaultRoot: string,
  preview: LiteratureMigrationPreview,
): Promise<string[]> {
  const conflicts: string[] = [];
  const base = await fs.realpath(vaultRoot);
  const safePath = async (relative: string, missingAllowed: boolean) => {
    if (validateVaultRelativePath(relative) !== relative)
      throw new Error("Unsafe migration path.");
    let current = base;
    for (const component of relative.split("/")) {
      current = path.join(current, component);
      const stat = await fs
        .lstat(current)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" && missingAllowed) return null;
          throw error;
        });
      if (!stat) return null;
      if (stat.isSymbolicLink())
        throw new Error(`Symbolic link in migration path: ${relative}`);
    }
    return current;
  };
  for (const folder of preview.folders) {
    try {
      const source = await safePath(folder.source, false);
      if (!source || !(await fs.lstat(source)).isDirectory())
        throw new Error(
          `Migration source is not a directory: ${folder.source}`,
        );
      if (await safePath(folder.target, true))
        conflicts.push(
          `Migration destination exists on disk: ${folder.target}`,
        );
      const expected = new Map(folder.files.map((file) => [file.path, file]));
      let count = 0;
      const walk = async (
        absolute: string,
        relative: string,
      ): Promise<void> => {
        for (const entry of await fs.readdir(absolute, {
          withFileTypes: true,
        })) {
          if (++count > 10000)
            throw new Error("Migration disk audit exceeds the entry limit.");
          const child = `${relative}/${entry.name}`;
          const file = path.join(absolute, entry.name);
          const stat = await fs.lstat(file);
          if (stat.isSymbolicLink()) {
            conflicts.push(`Symbolic link requires review: ${child}`);
          } else if (stat.isDirectory()) {
            await walk(file, child);
          } else if (!stat.isFile()) {
            conflicts.push(`Unsupported file requires review: ${child}`);
          } else {
            const snapshot = expected.get(child);
            if (!snapshot) {
              conflicts.push(`File missing from preview: ${child}`);
              continue;
            }
            expected.delete(child);
            if (
              stat.size !== snapshot.size ||
              stat.size > 32 * 1024 * 1024 ||
              stat.nlink !== 1
            ) {
              conflicts.push(
                `Migration file changed or has multiple links: ${child}`,
              );
              continue;
            }
            const handle = await fs.open(
              file,
              constants.O_RDONLY | constants.O_NOFOLLOW,
            );
            let digest: string;
            try {
              const opened = await handle.stat();
              if (
                opened.ino !== stat.ino ||
                opened.dev !== stat.dev ||
                opened.size !== stat.size
              )
                throw new Error(`Migration file changed: ${child}`);
              const buffer = Buffer.alloc(snapshot.size + 1);
              let offset = 0;
              while (offset < buffer.length) {
                const result = await handle.read(
                  buffer,
                  offset,
                  buffer.length - offset,
                  offset,
                );
                if (!result.bytesRead) break;
                offset += result.bytesRead;
              }
              const final = await handle.stat();
              if (
                offset !== snapshot.size ||
                final.size !== opened.size ||
                final.mtimeMs !== opened.mtimeMs
              )
                throw new Error(`Migration file changed: ${child}`);
              digest = createHash("sha256")
                .update(buffer.subarray(0, offset))
                .digest("hex");
            } finally {
              await handle.close();
            }
            if (digest !== snapshot.sha256)
              conflicts.push(`Migration file changed: ${child}`);
          }
        }
      };
      await walk(source, folder.source);
      for (const missing of expected.keys())
        conflicts.push(`Migration file disappeared: ${missing}`);
    } catch (error) {
      conflicts.push(
        `Cannot audit ${folder.source}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const movedRoots = preview.folders.map((folder) => folder.source);
  for (const file of preview.externalFiles ?? []) {
    try {
      if (
        validateVaultRelativePath(file.path) !== file.path ||
        !file.path.toLowerCase().endsWith(".md") ||
        movedRoots.some(
          (source) =>
            file.path === source || file.path.startsWith(`${source}/`),
        ) ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.size > 32 * 1024 * 1024 ||
        !/^[a-f0-9]{64}$/.test(file.sha256)
      ) {
        conflicts.push(`Invalid external reference snapshot: ${file.path}`);
        continue;
      }
      const absolute = await safePath(file.path, false);
      if (!absolute) throw new Error("File disappeared.");
      const info = await fs.lstat(absolute);
      if (!info.isFile() || info.size !== file.size || info.nlink !== 1)
        throw new Error("File type, size, or link count changed.");
      const handle = await fs.open(
        absolute,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const opened = await handle.stat();
        if (opened.ino !== info.ino || opened.dev !== info.dev)
          throw new Error("File identity changed.");
        const bytes = await handle.readFile();
        const final = await handle.stat();
        if (
          bytes.length !== file.size ||
          final.size !== opened.size ||
          final.mtimeMs !== opened.mtimeMs ||
          createHash("sha256").update(bytes).digest("hex") !== file.sha256
        )
          throw new Error("File content changed.");
      } finally {
        await handle.close();
      }
    } catch (error) {
      conflicts.push(
        `Cannot verify external reference ${file.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return conflicts;
}

/** Read-only discovery. Execution must revalidate the snapshot and obtain a quiescence lease. */
export async function previewLiteratureMigration(
  outputFolder: string,
  host: LiteratureMigrationHost,
): Promise<LiteratureMigrationPreview> {
  const root = validateVaultRelativePath(outputFolder);
  if (
    root
      .split("/")
      .some((part) =>
        [".obsidian", ".trash", ".git"].includes(part.toLowerCase()),
      )
  ) {
    throw new Error("Configuration directories cannot be migration roots.");
  }
  const output: LiteratureMigrationPreview = {
    folders: [],
    conflicts: [],
    totalBytes: 0,
  };
  const files = host
    .files()
    .filter(
      (file) =>
        file.path.startsWith(`${root}/`) &&
        !file.path.startsWith(`${root}/${PAPER_STORAGE_DIRECTORY}/`) &&
        !file.path.startsWith(`${root}/${COLLECTION_STORAGE_DIRECTORY}/`) &&
        !file.path.startsWith(
          `${root}/${LEGACY_COLLECTION_STORAGE_DIRECTORY}/`,
        ),
    );
  if (files.length > 10000)
    throw new Error("Migration preview exceeds the file limit.");
  const paths = new Set<string>();
  const sources = new Set<string>();
  const cardIds = new Set<string>();
  const groups = new Map<
    string,
    {
      identity: string;
      source: string;
      target: string;
      files: { path: string; size: number; sha256: string }[];
    }
  >();
  const fingerprints = new Map<
    string,
    { path: string; size: number; sha256: string }
  >();
  const managed = new Set<string>();
  let scannedBytes = 0;
  const read = async (file: { path: string; size: number }) => {
    if (
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > 32 * 1024 * 1024
    )
      throw new Error(
        "Migration file is invalid or exceeds the preview limit.",
      );
    const bytes = await host.read(file.path);
    if (bytes.byteLength !== file.size)
      throw new Error("A file changed during migration preview.");
    fingerprints.set(file.path, {
      path: file.path,
      size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    return bytes;
  };
  for (const file of files) {
    if (validateVaultRelativePath(file.path) !== file.path)
      throw new Error("Unsafe migration path.");
    const folded = file.path.normalize("NFC").toLowerCase();
    if (paths.has(folded))
      throw new Error("Migration paths collide after normalization.");
    paths.add(folded);
    if (!Number.isSafeInteger(file.size) || file.size < 0)
      throw new Error("Invalid migration file size.");
    scannedBytes += file.size;
    if (!Number.isSafeInteger(scannedBytes) || scannedBytes > 512 * 1024 * 1024)
      throw new Error("Migration preview exceeds the byte limit.");
    if (!file.path.toLowerCase().endsWith(".md")) continue;
    const contents = new TextDecoder("utf-8", { fatal: true }).decode(
      await read(file),
    );
    let sourceId: unknown;
    let type: unknown;
    try {
      sourceId = readFrontmatterValue(contents, "bridge_source_id");
      type = readFrontmatterValue(contents, "type");
    } catch {
      continue;
    }
    if (typeof sourceId !== "string") continue;
    const identity =
      /^(user|group|feed):\d+\/(paper|annotation|note)\/([A-Za-z0-9_-]+)$/.exec(
        sourceId,
      );
    if (!identity) continue;
    const library = sourceId.split("/")[0];
    if (readFrontmatterValue(contents, "zotero_library") !== library) {
      output.conflicts.push(`Source library identity differs: ${file.path}`);
      continue;
    }
    let directory: string;
    let paperIdentity: string;
    if (
      type === "zotero-paper" &&
      identity[2] === "paper" &&
      readFrontmatterValue(contents, "bridge_paper_id") === sourceId
    ) {
      directory = file.path.split("/").slice(0, -1).join("/");
      paperIdentity = sourceId;
    } else if (
      (type === "zotero-annotation" && identity[2] === "annotation") ||
      (type === "zotero-note" && identity[2] === "note")
    ) {
      const cardId = readFrontmatterValue(contents, "bridge_card_id");
      if (
        typeof cardId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          cardId,
        )
      )
        continue;
      if (cardIds.has(cardId))
        output.conflicts.push(`Duplicate card identity: ${file.path}`);
      cardIds.add(cardId);
      const parent = readFrontmatterValue(
        contents,
        type === "zotero-annotation"
          ? "zotero_paper_key"
          : "zotero_parent_item_key",
      );
      const parts = file.path.split("/");
      if (typeof parent === "string" && /^[A-Za-z0-9_-]+$/.test(parent)) {
        if (
          parts.at(-2) !==
          (type === "zotero-annotation" ? "Annotations" : "Notes")
        ) {
          output.conflicts.push(
            `Cannot infer literature directory: ${file.path}`,
          );
          continue;
        }
        directory = parts.slice(0, -2).join("/");
        paperIdentity = `${library}/paper/${parent}`;
      } else if (
        type === "zotero-note" &&
        (parent === null || parent === undefined)
      ) {
        directory = parts.slice(0, -1).join("/");
        paperIdentity = `${library}/standalone-notes`;
      } else continue;
    } else continue;
    if (directory === root || !directory.startsWith(`${root}/`)) {
      output.conflicts.push(
        `Managed note has no movable literature folder: ${file.path}`,
      );
      continue;
    }
    if (sources.has(sourceId))
      output.conflicts.push(`Duplicate source identity: ${file.path}`);
    sources.add(sourceId);
    const group = groups.get(directory);
    if (group && group.identity !== paperIdentity)
      output.conflicts.push(`Mixed paper identities: ${directory}`);
    const legacyPrefix = `${root}/${LEGACY_PAPER_STORAGE_DIRECTORY}/`;
    const relativeDirectory = directory.startsWith(legacyPrefix)
      ? directory.slice(legacyPrefix.length)
      : directory.slice(root.length + 1);
    if (!group)
      groups.set(directory, {
        identity: paperIdentity,
        source: directory,
        target: `${root}/${PAPER_STORAGE_DIRECTORY}/${relativeDirectory}`,
        files: [],
      });
    managed.add(file.path);
  }
  const directories = [...groups.keys()].sort();
  for (const directory of directories) {
    const group = groups.get(directory)!;
    if (
      directories.some(
        (other) => other !== directory && directory.startsWith(`${other}/`),
      )
    ) {
      output.conflicts.push(`Nested literature directories: ${directory}`);
    }
    if (host.exists(group.target))
      output.conflicts.push(`Migration destination exists: ${group.target}`);
    for (const file of files.filter((entry) =>
      entry.path.startsWith(`${directory}/`),
    )) {
      if (!managed.has(file.path)) {
        const resourceHash =
          /\/assets\/[^/]+-([0-9a-f]{64})\.(png|jpe?g|gif|webp|bmp)$/i.exec(
            file.path,
          );
        const recoveryArtifact = isBridgeRecoveryArtifact(directory, file.path);
        if (!resourceHash && !recoveryArtifact) {
          output.conflicts.push(`Unmanaged file requires review: ${file.path}`);
          continue;
        }
        if (!fingerprints.has(file.path)) await read(file);
        if (
          resourceHash &&
          fingerprints.get(file.path)!.sha256 !== resourceHash[1].toLowerCase()
        )
          output.conflicts.push(`Resource hash changed: ${file.path}`);
      }
      group.files.push(fingerprints.get(file.path)!);
    }
    output.folders.push({
      source: group.source,
      target: group.target,
      files: group.files,
    });
  }
  output.totalBytes = [
    ...new Map(
      output.folders
        .flatMap((folder) => folder.files)
        .map((file) => [file.path, file]),
    ).values(),
  ].reduce((total, file) => total + file.size, 0);
  return output;
}
