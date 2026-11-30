import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const LEGACY_PROCESS_START_TOLERANCE_MS = 1_500;

export interface ProcessIdentity {
  startedAt: number;
  executable: string;
}

export type ProcessIdentityInspector = (
  pid: number,
) => Promise<ProcessIdentity | null>;

interface OwnershipRecord {
  ownerToken: string;
  pid: number;
  vaultId: string;
  acquiredAt: string;
  processStartedAt?: number;
  processExecutable?: string;
}

export class QueueOwnershipError extends Error {}

export interface QueueOwnership {
  lockPath: string;
  ownerToken: string;
  release(): Promise<void>;
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function inspectProcessIdentity(
  pid: number,
): Promise<ProcessIdentity | null> {
  try {
    if (process.platform === "win32") {
      const command = [
        "$ErrorActionPreference='Stop'",
        `$p=Get-Process -Id ${pid}`,
        "[Console]::Out.WriteLine($p.StartTime.ToUniversalTime().ToString('o'))",
        "[Console]::Out.WriteLine($p.Path)",
      ].join("; ");
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", command],
        { windowsHide: true },
      );
      const [startedAtText, ...executableLines] = stdout.trim().split(/\r?\n/);
      const startedAt = Date.parse(startedAtText ?? "");
      const executable = executableLines.join("\n").trim();
      return Number.isFinite(startedAt) && executable
        ? { startedAt, executable }
        : null;
    }

    const { stdout } = await execFileAsync(
      "ps",
      ["-p", String(pid), "-o", "lstart=", "-o", "comm="],
      { env: { ...process.env, LC_ALL: "C" } },
    );
    const parts = stdout.trim().split(/\s+/);
    const startedAt = Date.parse(parts.slice(0, 5).join(" "));
    const executable = parts.slice(5).join(" ").trim();
    return parts.length >= 6 && Number.isFinite(startedAt) && executable
      ? { startedAt, executable }
      : null;
  } catch {
    return null;
  }
}

function normalizeExecutable(executable: string): string {
  const normalized = path.normalize(executable.trim());
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isObsidianExecutable(executable: string): boolean {
  const basename = path
    .basename(executable.trim())
    .replace(/\.exe$/i, "")
    .toLowerCase();
  return (
    basename === "obsidian" || /^obsidian helper(?: \(.+\))?$/.test(basename)
  );
}

async function safelyInspectProcess(
  pid: number,
  inspector: ProcessIdentityInspector,
): Promise<ProcessIdentity | null> {
  try {
    return await inspector(pid);
  } catch {
    return null;
  }
}

async function ownershipProcessIsAlive(
  record: OwnershipRecord,
  inspector: ProcessIdentityInspector,
): Promise<boolean> {
  if (!processIsAlive(record.pid)) return false;

  const identity = await safelyInspectProcess(record.pid, inspector);
  if (!identity) return true;

  if (record.processStartedAt !== undefined) {
    return (
      identity.startedAt === record.processStartedAt &&
      normalizeExecutable(identity.executable) ===
        normalizeExecutable(record.processExecutable ?? "")
    );
  }

  // Older locks only have a PID. A process started after the lock was
  // acquired cannot be its owner, even if the OS has reused that PID.
  if (!isObsidianExecutable(identity.executable)) return false;
  const acquiredAt = Date.parse(record.acquiredAt);
  if (!Number.isFinite(acquiredAt)) return true;
  return identity.startedAt <= acquiredAt + LEGACY_PROCESS_START_TOLERANCE_MS;
}

async function readOwnership(lockPath: string): Promise<OwnershipRecord> {
  let value: unknown;
  try {
    value = JSON.parse(await fs.readFile(lockPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    throw new QueueOwnershipError(
      `Cannot verify companion queue ownership (${String(error)}).`,
    );
  }
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as OwnershipRecord).ownerToken !== "string" ||
    !Number.isSafeInteger((value as OwnershipRecord).pid) ||
    (value as OwnershipRecord).pid <= 0 ||
    typeof (value as OwnershipRecord).vaultId !== "string" ||
    typeof (value as OwnershipRecord).acquiredAt !== "string" ||
    !Number.isFinite(
      Date.parse((value as OwnershipRecord).acquiredAt) as number,
    )
  ) {
    throw new QueueOwnershipError(
      "The companion queue has an unreadable owner lock; resolve it before processing requests.",
    );
  }
  const record = value as OwnershipRecord;
  const hasProcessStartedAt = record.processStartedAt !== undefined;
  const hasProcessExecutable = record.processExecutable !== undefined;
  if (
    hasProcessStartedAt !== hasProcessExecutable ||
    (hasProcessStartedAt &&
      (!Number.isFinite(record.processStartedAt) ||
        typeof record.processExecutable !== "string" ||
        !record.processExecutable.trim()))
  ) {
    throw new QueueOwnershipError(
      "The companion queue has an unreadable owner lock; resolve it before processing requests.",
    );
  }
  return record;
}

async function createOwnership(
  lockPath: string,
  record: OwnershipRecord,
): Promise<QueueOwnership> {
  let handle;
  try {
    handle = await fs.open(lockPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new QueueOwnershipError(
        "The companion queue is owned by another Obsidian instance.",
      );
    }
    throw error;
  }
  try {
    await handle.writeFile(JSON.stringify(record));
  } catch (error) {
    await handle.close();
    await fs.rm(lockPath, { force: true });
    throw error;
  }
  await handle.close();
  return {
    lockPath,
    ownerToken: record.ownerToken,
    async release() {
      try {
        const current = await readOwnership(lockPath);
        if (current.ownerToken === record.ownerToken) {
          await fs.rm(lockPath, { force: true });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
  };
}

export async function acquireQueueOwnership(
  queueRoot: string,
  vaultId: string,
  inspector: ProcessIdentityInspector = inspectProcessIdentity,
): Promise<QueueOwnership> {
  const root = path.resolve(queueRoot);
  await fs.mkdir(root, { recursive: true });
  const lockPath = path.join(root, ".zotero-obsidian-bridge-owner.json");
  const currentIdentity = await safelyInspectProcess(process.pid, inspector);
  const record: OwnershipRecord = {
    ownerToken: randomUUID(),
    pid: process.pid,
    vaultId,
    acquiredAt: new Date().toISOString(),
    ...(currentIdentity
      ? {
          processStartedAt: currentIdentity.startedAt,
          processExecutable: currentIdentity.executable,
        }
      : {}),
  };

  try {
    return await createOwnership(lockPath, record);
  } catch (error) {
    if (!(error instanceof QueueOwnershipError)) throw error;
  }

  const previous = await readOwnership(lockPath);
  if (await ownershipProcessIsAlive(previous, inspector)) {
    throw new QueueOwnershipError(
      `The companion queue is owned by Obsidian process ${previous.pid}.`,
    );
  }

  const reclaimPath = `${lockPath}.reclaim`;
  let reclaimHandle;
  try {
    reclaimHandle = await fs.open(reclaimPath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new QueueOwnershipError(
        "A stale companion queue lock is being recovered by another instance.",
      );
    }
    throw error;
  }

  try {
    const current = await readOwnership(lockPath);
    if (await ownershipProcessIsAlive(current, inspector)) {
      throw new QueueOwnershipError(
        `The companion queue is owned by Obsidian process ${current.pid}.`,
      );
    }
    await fs.rm(lockPath, { force: true });
    return await createOwnership(lockPath, record);
  } finally {
    await reclaimHandle.close();
    await fs.rm(reclaimPath, { force: true });
  }
}
