import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";

type EventKind =
  | "prepared"
  | "plan-item"
  | "backup-verified"
  | "move-intent"
  | "move-complete"
  | "move-cancel"
  | "verified"
  | "committed"
  | "rollback-started"
  | "restore-intent"
  | "restore-complete"
  | "restore-cancel"
  | "rolled-back";

interface JournalEvent {
  schema: 1;
  transactionId: string;
  sequence: number;
  previousHash: string | null;
  kind: EventKind;
  item: string | null;
  hash: string;
}

export interface MigrationJournalState {
  phase:
    | "new"
    | "prepared"
    | "moving"
    | "verified"
    | "committed"
    | "rolling-back"
    | "rolled-back";
  backupVerified: boolean;
  backupManifestHash: string | null;
  planned: string[];
  pendingMove: string | null;
  moved: string[];
  pendingRestore: string | null;
}

function digest(event: Omit<JournalEvent, "hash">): string {
  return createHash("sha256").update(JSON.stringify(event)).digest("hex");
}

function advance(
  state: MigrationJournalState,
  kind: EventKind,
  item: string | null,
): MigrationJournalState {
  const next = {
    ...state,
    planned: [...state.planned],
    moved: [...state.moved],
  };
  const needsItem = [
    "plan-item",
    "backup-verified",
    "move-intent",
    "move-complete",
    "move-cancel",
    "restore-intent",
    "restore-complete",
    "restore-cancel",
  ].includes(kind);
  if (
    needsItem
      ? typeof item !== "string" || !/^[a-f0-9]{64}$/.test(item)
      : item !== null
  )
    throw new Error("Invalid migration journal item.");
  switch (kind) {
    case "prepared":
      if (state.phase !== "new") break;
      next.phase = "prepared";
      return next;
    case "backup-verified":
      if (
        state.phase !== "prepared" ||
        state.backupVerified ||
        !state.planned.length
      )
        break;
      next.backupVerified = true;
      next.backupManifestHash = item;
      return next;
    case "plan-item":
      if (
        state.phase !== "prepared" ||
        state.backupVerified ||
        state.planned.includes(item!)
      )
        break;
      next.planned.push(item!);
      return next;
    case "move-intent":
      if (
        !state.backupVerified ||
        !["prepared", "moving"].includes(state.phase) ||
        state.pendingMove ||
        !state.planned.includes(item!) ||
        state.moved.includes(item!)
      )
        break;
      next.phase = "moving";
      next.pendingMove = item;
      return next;
    case "move-complete":
      if (state.phase !== "moving" || state.pendingMove !== item) break;
      next.pendingMove = null;
      next.moved.push(item!);
      return next;
    case "move-cancel":
      if (state.phase !== "moving" || state.pendingMove !== item) break;
      next.pendingMove = null;
      return next;
    case "verified":
      if (
        !state.backupVerified ||
        !["prepared", "moving"].includes(state.phase) ||
        state.pendingMove ||
        state.moved.length !== state.planned.length
      )
        break;
      next.phase = "verified";
      return next;
    case "committed":
      if (state.phase !== "verified") break;
      next.phase = "committed";
      return next;
    case "rollback-started":
      if (
        !["prepared", "moving", "verified", "committed"].includes(
          state.phase,
        ) ||
        state.pendingMove
      )
        break;
      next.phase = "rolling-back";
      return next;
    case "restore-intent":
      if (
        state.phase !== "rolling-back" ||
        state.pendingRestore ||
        !state.moved.includes(item!)
      )
        break;
      next.pendingRestore = item;
      return next;
    case "restore-complete":
      if (state.phase !== "rolling-back" || state.pendingRestore !== item)
        break;
      next.pendingRestore = null;
      next.moved = next.moved.filter((value) => value !== item);
      return next;
    case "restore-cancel":
      if (state.phase !== "rolling-back" || state.pendingRestore !== item)
        break;
      next.pendingRestore = null;
      return next;
    case "rolled-back":
      if (
        state.phase !== "rolling-back" ||
        state.pendingRestore ||
        state.moved.length
      )
        break;
      next.phase = "rolled-back";
      return next;
  }
  throw new Error(`Invalid migration journal transition: ${kind}.`);
}

const initialState = (): MigrationJournalState => ({
  phase: "new",
  backupVerified: false,
  backupManifestHash: null,
  planned: [],
  pendingMove: null,
  moved: [],
  pendingRestore: null,
});

/**
 * Append-only checksummed journal. The caller must establish exclusive ownership,
 * verify backup and filesystem state, and reconcile interrupted intents before
 * recording completion or cancellation. Hashes detect corruption, not tampering.
 */
export class MigrationJournal {
  private readonly directory: string;
  private readonly transactionId: string;
  private events: JournalEvent[];
  private state: MigrationJournalState;

  private constructor(
    directory: string,
    transactionId: string,
    events: JournalEvent[],
    state: MigrationJournalState,
  ) {
    this.directory = directory;
    this.transactionId = transactionId;
    this.events = events;
    this.state = state;
  }

  static async create(
    directory: string,
    transactionId: string,
  ): Promise<MigrationJournal> {
    if (!/^[a-f0-9-]{36}$/.test(transactionId))
      throw new Error("Invalid migration transaction ID.");
    await fs.mkdir(directory, { mode: 0o700 });
    const parent = await fs.open(path.dirname(directory), "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
    const journal = new MigrationJournal(
      directory,
      transactionId,
      [],
      initialState(),
    );
    await journal.append("prepared");
    return journal;
  }

  static async open(
    directory: string,
    transactionId: string,
  ): Promise<MigrationJournal> {
    if (!/^[a-f0-9-]{36}$/.test(transactionId))
      throw new Error("Invalid migration transaction ID.");
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error("Unsafe migration journal directory.");
    const directoryEntries = await fs.readdir(directory);
    const names = directoryEntries
      .filter((name) => /^[0-9]{8}\.json$/.test(name))
      .sort();
    if (!names.length || names.length > 100000)
      throw new Error("Missing or oversized migration journal.");
    const events: JournalEvent[] = [];
    let state = initialState();
    for (const [index, name] of names.entries()) {
      if (name !== `${String(index).padStart(8, "0")}.json`)
        throw new Error("Migration journal sequence gap.");
      const filename = path.join(directory, name);
      const info = await fs.lstat(filename);
      let pendingTemporaryLink = false;
      if (info.nlink === 2) {
        for (const temporary of directoryEntries.filter((entry) =>
          /^\.[a-f0-9-]{36}\.tmp$/.test(entry),
        )) {
          const candidate = await fs.lstat(path.join(directory, temporary));
          if (
            candidate.isFile() &&
            !candidate.isSymbolicLink() &&
            candidate.dev === info.dev &&
            candidate.ino === info.ino
          )
            pendingTemporaryLink = true;
        }
      }
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        (info.nlink !== 1 && !pendingTemporaryLink) ||
        info.size > 16384
      )
        throw new Error("Unsafe migration journal event.");
      const raw = JSON.parse(
        await fs.readFile(filename, "utf8"),
      ) as JournalEvent;
      const { hash, ...body } = raw;
      if (
        Object.keys(raw).sort().join(",") !==
          "hash,item,kind,previousHash,schema,sequence,transactionId" ||
        body.schema !== 1 ||
        body.transactionId !== transactionId ||
        body.sequence !== index ||
        body.previousHash !== (events.at(-1)?.hash ?? null) ||
        typeof hash !== "string" ||
        digest(body) !== hash
      )
        throw new Error("Migration journal integrity check failed.");
      state = advance(state, body.kind, body.item);
      events.push(raw);
    }
    return new MigrationJournal(directory, transactionId, events, state);
  }

  snapshot(): MigrationJournalState {
    return {
      ...this.state,
      planned: [...this.state.planned],
      moved: [...this.state.moved],
    };
  }

  async append(kind: EventKind, item: string | null = null): Promise<void> {
    const next = advance(this.state, kind, item);
    const sequence = this.events.length;
    const body = {
      schema: 1 as const,
      transactionId: this.transactionId,
      sequence,
      previousHash: this.events.at(-1)?.hash ?? null,
      kind,
      item,
    };
    const event = { ...body, hash: digest(body) };
    const temporary = path.join(this.directory, `.${randomUUID()}.tmp`);
    const destination = path.join(
      this.directory,
      `${String(sequence).padStart(8, "0")}.json`,
    );
    const file = await fs.open(temporary, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(event));
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await fs.link(temporary, destination);
      await fs.unlink(temporary);
      const dir = await fs.open(this.directory, "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } catch (error) {
      await fs.unlink(temporary).catch(() => {});
      throw error;
    }
    this.events.push(event);
    this.state = next;
  }
}
