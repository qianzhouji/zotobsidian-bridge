import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  readCollectionPathRegistry,
  type CollectionPathRegistry,
} from "../../src/core/collection-path-registry.ts";

export interface CollectionPathRegistryContext {
  vaultId: string;
  outputFolder: string;
  layoutGeneration: number;
}

async function ensureSafeDirectory(
  directory: string,
  queueDirectory: string,
): Promise<void> {
  const boundary = path.resolve(queueDirectory);
  const boundaryStat = await fs.lstat(boundary);
  if (!boundaryStat.isDirectory() || boundaryStat.isSymbolicLink())
    throw new Error("Unsafe collection path registry directory.");
  const relative = path.relative(boundary, path.resolve(directory));
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("Collection registry path escapes its queue directory.");
  }
  let current = boundary;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error("Unsafe collection path registry directory.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await fs
        .mkdir(current)
        .catch(async (mkdirError: NodeJS.ErrnoException) => {
          if (mkdirError.code !== "EEXIST") throw mkdirError;
          const stat = await fs.lstat(current);
          if (!stat.isDirectory() || stat.isSymbolicLink())
            throw new Error("Unsafe collection path registry directory.");
        });
    }
  }
}

async function readRegistry(
  file: string,
  context: CollectionPathRegistryContext,
): Promise<CollectionPathRegistry> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024)
      throw new Error("Unsafe or oversized collection path registry.");
    const contents = await fs.readFile(file, "utf8");
    return readCollectionPathRegistry(JSON.parse(contents), context);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return readCollectionPathRegistry(
        { schema: 1, ...context, pages: {} },
        context,
      );
    }
    throw error;
  }
}

/** Persist a user-initiated category page move; Zotero validates it before rebinding. */
export async function publishCollectionPagePath(
  queueDirectory: string,
  context: CollectionPathRegistryContext,
  collectionId: string,
  relativePath: string,
): Promise<boolean> {
  const navigationDirectory = path.join(queueDirectory, "navigation");
  await ensureSafeDirectory(navigationDirectory, queueDirectory);
  const file = path.join(navigationDirectory, "paths.json");
  const registry = await readRegistry(file, context);
  if (registry.pages[collectionId] === relativePath) return false;
  const next = readCollectionPathRegistry(
    {
      ...registry,
      pages: { ...registry.pages, [collectionId]: relativePath },
    },
    context,
  );
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(next), {
      flag: "wx",
      mode: 0o600,
    });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return true;
}
