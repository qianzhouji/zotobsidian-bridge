import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { isRetryableFileError } from "./retry-policy.ts";
import {
  applyCollectionPageRequest,
  validateCollectionPageRequest,
  validateCollectionPageResponse,
  type CollectionPageResponse,
} from "../../src/core/collection-protocol.ts";

export interface CollectionPageStore {
  read(relativePath: string): Promise<string | null>;
  replace(
    relativePath: string,
    expected: string | null,
    next: string,
  ): Promise<boolean>;
}

export interface CollectionQueueConfiguration {
  queueDirectory: string;
  vaultId: string;
  outputFolder: string;
  layoutGeneration: number;
}

async function ensureDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("Unsafe collection queue directory.");
}

async function readJSON(file: string): Promise<unknown> {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) {
    throw new Error("Unsafe or oversized collection queue file.");
  }
  const contents = await fs.readFile(file, "utf8");
  if (Buffer.byteLength(contents, "utf8") > 2 * 1024 * 1024)
    throw new Error("Collection queue file exceeds limit.");
  return JSON.parse(contents);
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function writeJSON(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(value), {
      flag: "wx",
      mode: 0o600,
    });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** Runs under the companion's existing queue ownership and serialized poll. */
export async function processCollectionQueue(
  configuration: CollectionQueueConfiguration,
  store: CollectionPageStore,
): Promise<{ applied: number; conflicts: number; deferred: number }> {
  const root = path.join(configuration.queueDirectory, "navigation");
  await ensureDirectory(root);
  for (const name of ["requests", "responses", "acks"])
    await ensureDirectory(path.join(root, name));
  const counts = { applied: 0, conflicts: 0, deferred: 0 };
  const allNames = new Set<string>();
  for (const directory of ["requests", "responses", "acks"]) {
    for (const name of await fs.readdir(path.join(root, directory)))
      allNames.add(name);
  }
  const names = [...allNames]
    .filter((name) => /^[0-9a-f-]{36}\.json$/i.test(name))
    .sort()
    .slice(0, 16);
  for (const name of names) {
    const requestId = name.slice(0, -5);
    const requestPath = path.join(root, "requests", name);
    const responsePath = path.join(root, "responses", name);
    const ackPath = path.join(root, "acks", name);
    const expected = { ...configuration, requestId };
    if (await exists(responsePath)) {
      const response = validateCollectionPageResponse(
        await readJSON(responsePath),
        expected,
      );
      if (await exists(ackPath)) {
        const ack = (await readJSON(ackPath)) as Record<string, unknown>;
        if (
          ack?.version !== 1 ||
          ack.requestId !== response.requestId ||
          ack.vaultId !== response.vaultId ||
          ack.layoutGeneration !== response.layoutGeneration
        ) {
          throw new Error("Collection acknowledgement identity changed.");
        }
        await fs.rm(requestPath, { force: true });
        await fs.rm(responsePath, { force: true });
        await fs.rm(ackPath, { force: true });
      }
      continue;
    }
    if (!(await exists(requestPath))) {
      if (await exists(ackPath)) {
        const ack = (await readJSON(ackPath)) as Record<string, unknown>;
        if (
          ack?.version !== 1 ||
          ack.requestId !== requestId ||
          ack.vaultId !== configuration.vaultId ||
          ack.layoutGeneration !== configuration.layoutGeneration
        ) {
          throw new Error(
            "Orphan collection acknowledgement identity changed.",
          );
        }
        await fs.rm(ackPath, { force: true });
      }
      continue;
    }
    let response: CollectionPageResponse;
    try {
      const request = validateCollectionPageRequest(
        await readJSON(requestPath),
        configuration,
      );
      if (request.requestId !== requestId)
        throw new Error("Collection request filename and ID differ.");
      const current = await store.read(request.relativePath);
      const next = applyCollectionPageRequest(current, request);
      if (
        next !== current &&
        !(await store.replace(request.relativePath, current, next))
      ) {
        counts.deferred++;
        continue;
      }
      response = {
        version: 1,
        requestId,
        vaultId: configuration.vaultId,
        layoutGeneration: configuration.layoutGeneration,
        status: "applied",
        revision: createHash("sha256").update(next, "utf8").digest("hex"),
      };
      counts.applied++;
    } catch (error) {
      if (isRetryableFileError(error)) {
        counts.deferred++;
        continue;
      }
      response = {
        version: 1,
        requestId,
        vaultId: configuration.vaultId,
        layoutGeneration: configuration.layoutGeneration,
        status: "conflict",
        message: (error instanceof Error
          ? error.message
          : "Collection request failed."
        ).slice(0, 4096),
      };
      counts.conflicts++;
    }
    await writeJSON(responsePath, response);
  }
  return counts;
}
