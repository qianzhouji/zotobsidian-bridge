import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import * as path from "node:path";
import { validateVaultRelativePath } from "../../src/core/models.ts";
import {
  auditLiteratureMigrationFiles,
  type LiteratureMigrationPreview,
} from "./literature-migration.ts";

/** Snapshot of recognized source files only, not a complete Vault backup. */
export async function backupLiteratureSources(
  vaultRoot: string,
  backupParent: string,
  preview: LiteratureMigrationPreview,
  directoryName?: string,
): Promise<{ directory: string; manifestHash: string }> {
  if (preview.conflicts.length || !preview.folders.length)
    throw new Error(
      "Cannot back up an empty or conflicting migration preview.",
    );
  const root = await fs.realpath(vaultRoot);
  const parent = await fs.realpath(backupParent);
  if (parent === root || parent.startsWith(`${root}${path.sep}`))
    throw new Error("The backup parent must be outside the Vault.");
  const files = preview.folders.flatMap((folder) =>
    folder.files.map((file) => ({ ...file, source: folder.source })),
  );
  const references = (preview.externalFiles ?? []).map((file) => ({
    ...file,
    source: file.path,
  }));
  if (!files.length || files.length > 10000)
    throw new Error("Invalid source backup file count.");
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const file of files) {
    const folded = file.path.normalize("NFC").toLowerCase();
    if (
      validateVaultRelativePath(file.path) !== file.path ||
      validateVaultRelativePath(file.source) !== file.source ||
      !file.path.startsWith(`${file.source}/`) ||
      seen.has(folded) ||
      !/^[a-f0-9]{64}$/.test(file.sha256) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > 32 * 1024 * 1024
    )
      throw new Error("Invalid source backup manifest.");
    seen.add(folded);
    totalBytes += file.size;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > 512 * 1024 * 1024)
      throw new Error("Source backup exceeds the byte limit.");
  }
  for (const file of references) {
    const folded = file.path.normalize("NFC").toLowerCase();
    if (
      validateVaultRelativePath(file.path) !== file.path ||
      !file.path.toLowerCase().endsWith(".md") ||
      seen.has(folded) ||
      !/^[a-f0-9]{64}$/.test(file.sha256) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > 32 * 1024 * 1024
    )
      throw new Error("Invalid external-reference backup manifest.");
    seen.add(folded);
    totalBytes += file.size;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > 512 * 1024 * 1024)
      throw new Error("Migration backup exceeds the byte limit.");
  }
  const before = await auditLiteratureMigrationFiles(root, preview);
  if (before.length)
    throw new Error(`Migration snapshot changed: ${before[0]}`);
  if (
    directoryName !== undefined &&
    (!/^[a-zA-Z0-9-]{1,80}$/.test(directoryName) ||
      directoryName === "." ||
      directoryName === "..")
  )
    throw new Error("Invalid source backup directory name.");
  const directory = path.join(
    parent,
    directoryName ?? `bridge-source-backup-${randomUUID()}`,
  );
  const existing = await fs
    .lstat(directory)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink())
      throw new Error("Unsafe existing source-backup destination.");
    const manifestPath = path.join(directory, "manifest.json");
    const manifest = await fs.readFile(manifestPath, "utf8");
    const manifestHash = createHash("sha256").update(manifest).digest("hex");
    await verifyLiteratureSourceBackup(directory, manifestHash);
    const parsed = JSON.parse(manifest) as {
      files?: { path: string; size: number; sha256: string }[];
      references?: { path: string; size: number; sha256: string }[];
    };
    const sort = (items: { path: string; size: number; sha256: string }[]) =>
      items
        .map(({ path, size, sha256 }) => `${path}\0${size}\0${sha256}`)
        .sort();
    const expectedFiles = files.map(({ path, size, sha256 }) => ({
      path,
      size,
      sha256,
    }));
    if (
      JSON.stringify(sort(parsed.files ?? [])) !==
        JSON.stringify(sort(expectedFiles)) ||
      JSON.stringify(sort(parsed.references ?? [])) !==
        JSON.stringify(sort(references))
    )
      throw new Error(
        "Existing source backup does not match this migration plan.",
      );
    return { directory, manifestHash };
  }
  const temporaryDirectory = path.join(
    parent,
    `.${path.basename(directory)}.partial-${randomUUID()}`,
  );
  await fs.mkdir(temporaryDirectory, { mode: 0o700 });
  const workDirectory = temporaryDirectory;
  const directories = new Set<string>([workDirectory]);
  const copy = async (
    file: { path: string; size: number; sha256: string },
    area: "files" | "references",
  ) => {
    const absolute = path.join(root, ...file.path.split("/"));
    const real = await fs.realpath(absolute);
    if (!real.startsWith(`${root}${path.sep}`))
      throw new Error(`Backup source escaped Vault: ${file.path}`);
    const handle = await fs.open(
      absolute,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    let bytes: Buffer;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== file.size)
        throw new Error(`Backup source changed: ${file.path}`);
      const bounded = Buffer.alloc(file.size + 1);
      let offset = 0;
      while (offset < bounded.length) {
        const result = await handle.read(
          bounded,
          offset,
          bounded.length - offset,
          offset,
        );
        if (!result.bytesRead) break;
        offset += result.bytesRead;
      }
      bytes = bounded.subarray(0, offset);
      const after = await handle.stat();
      if (
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs ||
        after.ino !== stat.ino
      )
        throw new Error(`Backup source changed: ${file.path}`);
    } finally {
      await handle.close();
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== file.size || sha256 !== file.sha256)
      throw new Error(`Backup source hash changed: ${file.path}`);
    const target = path.join(workDirectory, area, ...file.path.split("/"));
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    for (
      let current = path.dirname(target);
      current !== workDirectory;
      current = path.dirname(current)
    )
      directories.add(current);
    const output = await fs.open(target, "wx", 0o600);
    try {
      await output.writeFile(bytes);
      await output.sync();
    } finally {
      await output.close();
    }
    if (
      createHash("sha256")
        .update(await fs.readFile(target))
        .digest("hex") !== sha256
    )
      throw new Error(`Backup verification failed: ${file.path}`);
    return { path: file.path, size: file.size, sha256 };
  };
  const entries = [];
  for (const file of files.sort((a, b) => a.path.localeCompare(b.path)))
    entries.push(await copy(file, "files"));
  const referenceEntries = [];
  for (const file of references.sort((a, b) => a.path.localeCompare(b.path)))
    referenceEntries.push(await copy(file, "references"));
  const after = await auditLiteratureMigrationFiles(root, preview);
  if (after.length)
    throw new Error(`Migration snapshot changed during backup: ${after[0]}`);
  const manifest = JSON.stringify({
    schema: 1,
    scope: "recognized-literature-sources",
    files: entries,
    references: referenceEntries,
  });
  const handle = await fs.open(
    path.join(workDirectory, "manifest.json"),
    "wx",
    0o600,
  );
  try {
    await handle.writeFile(manifest, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  for (const name of [...directories].sort((a, b) => b.length - a.length)) {
    const dir = await fs.open(name, "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }
  const parentHandle = await fs.open(parent, "r");
  try {
    await parentHandle.sync();
  } finally {
    await parentHandle.close();
  }
  const manifestHash = createHash("sha256").update(manifest).digest("hex");
  await verifyLiteratureSourceBackup(workDirectory, manifestHash);
  const destinationCheck = await fs
    .lstat(directory)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  if (destinationCheck)
    throw new Error(
      "Source-backup destination appeared during snapshot creation.",
    );
  await fs.rename(workDirectory, directory);
  const parentSync = await fs.open(parent, "r");
  try {
    await parentSync.sync();
  } finally {
    await parentSync.close();
  }
  return { directory, manifestHash };
}

/** Verify an existing snapshot before any recovery; unknown contents fail closed. */
export async function verifyLiteratureSourceBackup(
  directory: string,
  manifestHash: string,
): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(manifestHash))
    throw new Error("Invalid backup manifest hash.");
  const rootStat = await fs.lstat(directory);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
    throw new Error("Unsafe backup directory.");
  const rootEntries = (await fs.readdir(directory)).sort();
  if (
    !rootEntries.includes("files") ||
    !rootEntries.includes("manifest.json") ||
    rootEntries.some(
      (entry) => !["files", "manifest.json", "references"].includes(entry),
    )
  )
    throw new Error("Unexpected backup contents.");
  const manifestPath = path.join(directory, "manifest.json");
  const stat = await fs.lstat(manifestPath);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    stat.size > 4 * 1024 * 1024
  )
    throw new Error("Unsafe backup manifest.");
  const manifest = await fs.readFile(manifestPath, "utf8");
  if (createHash("sha256").update(manifest).digest("hex") !== manifestHash)
    throw new Error("Backup manifest hash mismatch.");
  const value: unknown = JSON.parse(manifest);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid backup manifest.");
  const parsed = value as {
    schema?: unknown;
    scope?: unknown;
    files?: unknown;
    references?: unknown;
  };
  if (
    parsed.schema !== 1 ||
    parsed.scope !== "recognized-literature-sources" ||
    !Array.isArray(parsed.files) ||
    !parsed.files.length ||
    parsed.files.length > 10000
  )
    throw new Error("Invalid backup manifest.");
  if (parsed.references !== undefined && !Array.isArray(parsed.references))
    throw new Error("Invalid external-reference backup manifest.");
  const expected = new Map<string, { size: number; sha256: string }>();
  const expectedReferences = new Map<
    string,
    { size: number; sha256: string }
  >();
  const foldedPaths = new Set<string>();
  let totalBytes = 0;
  for (const entry of parsed.files) {
    const folded =
      typeof entry?.path === "string"
        ? entry.path.normalize("NFC").toLowerCase()
        : "";
    if (
      !entry ||
      typeof entry.path !== "string" ||
      validateVaultRelativePath(entry.path) !== entry.path ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      entry.size > 32 * 1024 * 1024 ||
      typeof entry.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      foldedPaths.has(folded)
    )
      throw new Error("Invalid backup manifest entry.");
    expected.set(entry.path, { size: entry.size, sha256: entry.sha256 });
    foldedPaths.add(folded);
    totalBytes += entry.size;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > 512 * 1024 * 1024)
      throw new Error("Backup exceeds the byte limit.");
  }
  for (const entry of (parsed.references ?? []) as {
    path?: unknown;
    size?: unknown;
    sha256?: unknown;
  }[]) {
    const folded =
      typeof entry?.path === "string"
        ? entry.path.normalize("NFC").toLowerCase()
        : "";
    if (
      !entry ||
      typeof entry.path !== "string" ||
      validateVaultRelativePath(entry.path) !== entry.path ||
      !entry.path.toLowerCase().endsWith(".md") ||
      typeof entry.size !== "number" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      entry.size > 32 * 1024 * 1024 ||
      typeof entry.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      foldedPaths.has(folded)
    )
      throw new Error("Invalid external-reference backup entry.");
    expectedReferences.set(entry.path, {
      size: entry.size as number,
      sha256: entry.sha256,
    });
    foldedPaths.add(folded);
    totalBytes += entry.size as number;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > 512 * 1024 * 1024)
      throw new Error("Backup exceeds the byte limit.");
  }
  let count = 0;
  const walk = async (
    absolute: string,
    relative: string,
    inventory: Map<string, { size: number; sha256: string }>,
  ): Promise<void> => {
    const info = await fs.lstat(absolute);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error(`Unsafe backup directory: ${relative}`);
    for (const entry of await fs.readdir(absolute, { withFileTypes: true })) {
      if (++count > 20000) throw new Error("Backup inventory limit exceeded.");
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      const target = path.join(absolute, entry.name);
      const fileInfo = await fs.lstat(target);
      if (fileInfo.isSymbolicLink())
        throw new Error(`Unsafe backup link: ${child}`);
      if (fileInfo.isDirectory()) {
        await walk(target, child, inventory);
        continue;
      }
      const expectedFile = inventory.get(child);
      if (
        !fileInfo.isFile() ||
        fileInfo.nlink !== 1 ||
        !expectedFile ||
        fileInfo.size !== expectedFile.size
      )
        throw new Error(`Unexpected or changed backup file: ${child}`);
      const handle = await fs.open(
        target,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        const opened = await handle.stat();
        if (
          opened.ino !== fileInfo.ino ||
          opened.dev !== fileInfo.dev ||
          opened.size !== expectedFile.size
        )
          throw new Error(`Backup file changed: ${child}`);
        const buffer = Buffer.alloc(expectedFile.size + 1);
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
          offset !== expectedFile.size ||
          final.size !== opened.size ||
          final.mtimeMs !== opened.mtimeMs ||
          createHash("sha256")
            .update(buffer.subarray(0, offset))
            .digest("hex") !== expectedFile.sha256
        )
          throw new Error(`Backup hash mismatch: ${child}`);
      } finally {
        await handle.close();
      }
      inventory.delete(child);
    }
  };
  await walk(path.join(directory, "files"), "", expected);
  if (expected.size) throw new Error("Backup files are missing.");
  if (expectedReferences.size) {
    if (!rootEntries.includes("references"))
      throw new Error("External-reference backups are missing.");
    await walk(path.join(directory, "references"), "", expectedReferences);
  } else if (rootEntries.includes("references")) {
    throw new Error("Unexpected external-reference backup directory.");
  }
}
