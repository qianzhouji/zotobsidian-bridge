import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import {
  activeLiteratureMigration,
  activeMigrationWriterCount,
  createLiteratureMigration,
  rollbackLiteratureMigration,
  resumeLiteratureMigration,
} from "../obsidian-plugin/src/literature-migration-transaction.ts";
import { previewLiteratureMigration } from "../obsidian-plugin/src/literature-migration.ts";
import { LITERATURE_MIGRATION_WRITERS_DIRECTORY } from "../src/core/literature-migration-lease.ts";

const workspace = await fs.mkdtemp(
  path.join(os.tmpdir(), "bridge-migration-transaction-"),
);
const vaultRoot = path.join(workspace, "vault");
const queueRoot = path.join(workspace, "queue");
const vaultId = randomUUID();
const outputFolder = "Zotero Literature";
const source = `${outputFolder}/Paper (user-0-PAPER1)`;
const target = `${outputFolder}/Papers/Paper (user-0-PAPER1)`;
const markerPath = `${outputFolder}/.bridge-literature-layout.json`;
const legacyMarker = JSON.stringify({
  schema: 1,
  layout: "separated",
  literatureDirectory: "文献",
  vaultId,
  outputFolder,
  generation: 2,
  migrationId: randomUUID(),
});
const paperPath = `${source}/Paper.md`;
const cardPath = `${source}/Annotations/P01N01.md`;
const paper = Buffer.from(
  `---\ntype: zotero-paper\nbridge_source_id: user:0/paper/PAPER1\nbridge_paper_id: user:0/paper/PAPER1\nzotero_library: user:0\n---\nPaper title\n`,
);
const card = Buffer.from(
  `---\ntype: zotero-annotation\nbridge_source_id: user:0/annotation/ANN1\nbridge_card_id: ${randomUUID()}\nzotero_library: user:0\nzotero_paper_key: PAPER1\n---\nOriginal annotation\n`,
);
const original = new Map([
  [paperPath, paper],
  [cardPath, card],
]);

const writeRelative = async (root, relative, bytes) => {
  const filename = path.join(root, ...relative.split("/"));
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, bytes);
};
const renameFolder = async (from, to) => {
  const sourcePath = path.join(vaultRoot, ...from.split("/"));
  const targetPath = path.join(vaultRoot, ...to.split("/"));
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.rename(sourcePath, targetPath);
};
const optionsFor = (preview, overrides = {}) => ({
  vaultRoot,
  queueRoot,
  vaultId,
  outputFolder,
  preview,
  renameFolder,
  ensureTargetParent: async (relative) =>
    fs.mkdir(path.join(vaultRoot, ...relative.split("/").slice(0, -1)), {
      recursive: true,
    }),
  ...overrides,
});

try {
  await fs.mkdir(vaultRoot, { recursive: true });
  await fs.mkdir(queueRoot, { recursive: true });
  await writeRelative(vaultRoot, markerPath, Buffer.from(legacyMarker));
  for (const [relative, bytes] of original)
    await writeRelative(vaultRoot, relative, bytes);

  const preview = await previewLiteratureMigration(outputFolder, {
    files: () =>
      [...original].map(([filePath, bytes]) => ({
        path: filePath,
        size: bytes.length,
      })),
    read: async (filePath) => original.get(filePath),
    exists: () => false,
  });
  assert.equal(preview.conflicts.length, 0);
  assert.equal(preview.folders.length, 1);
  assert.equal(preview.folders[0].target, target);

  const writerDirectory = path.join(
    queueRoot,
    LITERATURE_MIGRATION_WRITERS_DIRECTORY,
  );
  await fs.mkdir(writerDirectory, { recursive: true });
  const staleToken = randomUUID();
  const stalePath = path.join(writerDirectory, `${staleToken}.json`);
  let missingPid = 1_000_000_000;
  while (true) {
    try {
      process.kill(missingPid, 0);
      missingPid++;
    } catch (error) {
      if (error.code === "ESRCH") break;
      throw error;
    }
  }
  await fs.writeFile(
    stalePath,
    JSON.stringify({
      schema: 1,
      token: staleToken,
      pid: missingPid,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  assert.equal(await activeMigrationWriterCount(queueRoot), 0);
  await assert.rejects(fs.lstat(stalePath), { code: "ENOENT" });

  const remoteToken = randomUUID();
  const remotePath = path.join(writerDirectory, `${remoteToken}.json`);
  await fs.writeFile(
    remotePath,
    JSON.stringify({
      schema: 1,
      token: remoteToken,
      pid: process.pid,
      host: `${os.hostname()}-other-host`,
      startedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  assert.equal(await activeMigrationWriterCount(queueRoot), 1);
  await fs.unlink(remotePath);

  const liveToken = randomUUID();
  const livePath = path.join(writerDirectory, `${liveToken}.json`);
  await fs.writeFile(
    livePath,
    JSON.stringify({
      schema: 1,
      token: liveToken,
      pid: process.pid,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );

  let transactionId;
  let observedLockedWriter = false;
  const releaseWriter = setTimeout(() => {
    void fs.unlink(livePath);
  }, 80);
  const interruptedOptions = optionsFor(preview, {
    onTransactionCreated: async (id) => {
      transactionId = id;
      const transactionRoot = path.join(queueRoot, "literature-migrations", id);
      const partial = path.join(
        transactionRoot,
        ".source-backup.partial-simulated-crash",
      );
      await fs.mkdir(partial);
      await fs.writeFile(path.join(partial, "partial.txt"), "incomplete");
    },
    beforeMutation: async () => {
      assert.ok(await activeLiteratureMigration(queueRoot));
      assert.equal(await activeMigrationWriterCount(queueRoot), 1);
      observedLockedWriter = true;
      const deadline = Date.now() + 3000;
      while (await activeMigrationWriterCount(queueRoot)) {
        if (Date.now() > deadline)
          throw new Error("Writer lease did not drain.");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(await activeMigrationWriterCount(queueRoot), 0);
    },
    renameFolder: async (from, to) => {
      await renameFolder(from, to);
      throw new Error("simulated interruption after atomic folder rename");
    },
  });

  try {
    await assert.rejects(
      createLiteratureMigration(interruptedOptions),
      /paused: Error: simulated interruption/,
    );
  } finally {
    clearTimeout(releaseWriter);
    await fs.unlink(livePath).catch(() => {});
  }
  assert.ok(observedLockedWriter);
  assert.ok(transactionId);
  assert.equal(
    (await activeLiteratureMigration(queueRoot)).transactionId,
    transactionId,
  );
  assert.equal(
    await fs.readFile(
      path.join(vaultRoot, ...`${target}/Paper.md`.split("/")),
      "utf8",
    ),
    paper.toString(),
  );
  await assert.rejects(fs.lstat(path.join(vaultRoot, ...source.split("/"))), {
    code: "ENOENT",
  });
  const backupPath = path.join(
    queueRoot,
    "literature-migrations",
    transactionId,
    "source-backup",
  );
  assert.equal(
    await fs.readFile(
      path.join(backupPath, "files", ...paperPath.split("/")),
      "utf8",
    ),
    paper.toString(),
  );

  const recoveryOptions = optionsFor(preview, {
    beforeMutation: async () => {
      assert.equal(await activeMigrationWriterCount(queueRoot), 0);
    },
  });
  const resumed = await resumeLiteratureMigration(
    queueRoot,
    transactionId,
    recoveryOptions,
  );
  assert.equal(resumed.phase, "committed");
  assert.equal(await activeLiteratureMigration(queueRoot), null);
  const migratedMarker = JSON.parse(
    await fs.readFile(path.join(vaultRoot, ...markerPath.split("/")), "utf8"),
  );
  assert.equal(migratedMarker.literatureDirectory, "Papers");
  assert.equal(migratedMarker.generation, 2);
  assert.equal(migratedMarker.migrationId, transactionId);

  const migratedCardPath = path.join(
    vaultRoot,
    ...`${target}/Annotations/P01N01.md`.split("/"),
  );
  await fs.appendFile(migratedCardPath, "User edit after migration\n");
  await assert.rejects(
    rollbackLiteratureMigration(queueRoot, transactionId, recoveryOptions),
    /safe rollback refused|changed; rollback stopped/i,
  );
  assert.match(
    await fs.readFile(migratedCardPath, "utf8"),
    /User edit after migration/,
  );
  assert.equal(
    (await activeLiteratureMigration(queueRoot)).transactionId,
    transactionId,
  );

  await fs.writeFile(migratedCardPath, card);
  let interruptedRestore = false;
  const rollbackInterruptionOptions = optionsFor(preview, {
    renameFolder: async (from, to) => {
      await renameFolder(from, to);
      if (!interruptedRestore) {
        interruptedRestore = true;
        throw new Error("simulated interruption after rollback rename");
      }
    },
  });
  await assert.rejects(
    resumeLiteratureMigration(
      queueRoot,
      transactionId,
      rollbackInterruptionOptions,
    ),
    /simulated interruption after rollback rename/,
  );
  assert.equal(interruptedRestore, true);
  assert.equal(
    (await activeLiteratureMigration(queueRoot)).transactionId,
    transactionId,
  );
  assert.equal(
    await fs.readFile(
      path.join(vaultRoot, ...`${source}/Annotations/P01N01.md`.split("/")),
      "utf8",
    ),
    card.toString(),
  );

  const rolledBack = await resumeLiteratureMigration(
    queueRoot,
    transactionId,
    recoveryOptions,
  );
  assert.equal(rolledBack.phase, "rolled-back");
  assert.equal(await activeLiteratureMigration(queueRoot), null);
  for (const [relative, bytes] of original)
    assert.deepEqual(
      await fs.readFile(path.join(vaultRoot, ...relative.split("/"))),
      bytes,
    );
  assert.equal(
    await fs.readFile(path.join(vaultRoot, ...markerPath.split("/")), "utf8"),
    legacyMarker,
  );
  assert.equal(
    await fs.stat(backupPath).then((stat) => stat.isDirectory()),
    true,
  );

  await fs.unlink(path.join(vaultRoot, ...markerPath.split("/")));
  const freshLayoutMigration = await createLiteratureMigration(
    optionsFor(preview),
  );
  assert.equal(freshLayoutMigration.phase, "committed");
  const freshMarker = JSON.parse(
    await fs.readFile(path.join(vaultRoot, ...markerPath.split("/")), "utf8"),
  );
  assert.equal(freshMarker.literatureDirectory, "Papers");
  await rollbackLiteratureMigration(
    queueRoot,
    freshLayoutMigration.transactionId,
    recoveryOptions,
  );
  await assert.rejects(
    fs.lstat(path.join(vaultRoot, ...markerPath.split("/"))),
    { code: "ENOENT" },
  );
  const transactionDirectory = path.join(queueRoot, "literature-migrations");
  const redirectedTransactions = path.join(workspace, "redirected-txns");
  await fs.rename(transactionDirectory, redirectedTransactions);
  await fs.symlink(redirectedTransactions, transactionDirectory);
  await assert.rejects(
    resumeLiteratureMigration(queueRoot, transactionId, recoveryOptions),
    /Unsafe migration directory/,
  );
  await fs.unlink(transactionDirectory);
  await fs.rename(redirectedTransactions, transactionDirectory);
} finally {
  await fs.rm(workspace, { recursive: true, force: true });
}

console.log(
  "Migration transaction tests passed: cross-process writer drain, stale same-host lease recovery, atomic backup publication, interrupted move and rollback recovery, and conflict-safe rollback. Temporary Vault only.",
);
