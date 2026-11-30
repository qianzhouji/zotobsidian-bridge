import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import console from "node:console";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MigrationJournal } from "../obsidian-plugin/src/migration-journal.ts";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-journal-"));
try {
  const id = randomUUID();
  const dir = path.join(root, id);
  let journal = await MigrationJournal.create(dir, id);
  const first = "a".repeat(64);
  const second = "b".repeat(64);
  const backup = "c".repeat(64);
  await assert.rejects(journal.append("move-intent", first), /transition/);
  await journal.append("plan-item", first);
  await journal.append("plan-item", second);
  await journal.append("backup-verified", backup);
  await journal.append("move-intent", first);
  journal = await MigrationJournal.open(dir, id);
  assert.equal(journal.snapshot().pendingMove, first);
  await assert.rejects(journal.append("rollback-started"), /transition/);
  await journal.append("move-cancel", first);
  await journal.append("move-intent", first);
  await journal.append("move-complete", first);
  await assert.rejects(journal.append("verified"), /transition/);
  await journal.append("move-intent", second);
  await journal.append("move-complete", second);
  await journal.append("verified");
  await journal.append("committed");
  await journal.append("rollback-started");
  await journal.append("restore-intent", second);
  journal = await MigrationJournal.open(dir, id);
  assert.equal(journal.snapshot().pendingRestore, second);
  await assert.rejects(journal.append("restore-complete", first), /transition/);
  await journal.append("restore-cancel", second);
  await journal.append("restore-intent", second);
  await journal.append("restore-complete", second);
  await journal.append("restore-intent", first);
  await journal.append("restore-complete", first);
  await journal.append("rolled-back");
  assert.equal(
    (await MigrationJournal.open(dir, id)).snapshot().phase,
    "rolled-back",
  );
  await assert.rejects(journal.append("committed"), /transition/);
  const event = path.join(dir, "00000003.json");
  const temporary = path.join(dir, `.${randomUUID()}.tmp`);
  await fs.link(event, temporary);
  assert.equal(
    (await MigrationJournal.open(dir, id)).snapshot().phase,
    "rolled-back",
  );
  await fs.unlink(temporary);
  const unexpectedLink = path.join(root, "unexpected-link");
  await fs.link(event, unexpectedLink);
  await assert.rejects(
    MigrationJournal.open(dir, id),
    /Unsafe migration journal event/,
  );
  await fs.unlink(unexpectedLink);
  const contents = await fs.readFile(event, "utf8");
  await fs.writeFile(
    event,
    contents.replace("backup-verified", "backup-forged"),
  );
  await assert.rejects(MigrationJournal.open(dir, id), /integrity/);
  await fs.writeFile(event, contents);
  await fs.unlink(path.join(dir, "00000002.json"));
  await assert.rejects(MigrationJournal.open(dir, id), /sequence gap/);
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
console.log(
  "Migration journal tests passed: durable replay, intent interruption, guarded transitions, tampering and missing events. No file migration was executed.",
);
