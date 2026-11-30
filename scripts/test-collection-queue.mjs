import assert from "node:assert/strict";
import console from "node:console";
import crypto from "node:crypto";
import { promises as fs, existsSync, lstatSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { processCollectionQueue } from "../obsidian-plugin/src/collection-queue.ts";
import {
  submitCollectionPage,
  collectCollectionPageResponse,
  acknowledgeCollectionPageResponse,
} from "../src/adapters/collection-queue.ts";
import { splitCollectionIndex } from "../src/core/collection-index.ts";

const temporary = await fs.realpath(
  await fs.mkdtemp(path.join(os.tmpdir(), "zob-collection-queue-")),
);
try {
  const queueDirectory = path.join(temporary, "queue");
  const vault = path.join(temporary, "vault");
  await fs.mkdir(queueDirectory);
  await fs.mkdir(vault);
  const config = {
    queueDirectory,
    vaultId: crypto.randomUUID(),
    outputFolder: "Zotero Literature",
    layoutGeneration: 1,
  };
  const prefs = new Map([
    ["companionQueuePath", queueDirectory],
    ["writerMode", "companion"],
    ["companionVaultId", config.vaultId],
    ["outputFolder", config.outputFolder],
  ]);
  globalThis.PathUtils = {
    isAbsolute: path.isAbsolute,
    normalize: path.normalize,
    join: path.join,
    parent: path.dirname,
  };
  globalThis.Zotero = {
    Prefs: {
      get: (key) =>
        prefs.get(key.replace("extensions.zotero.zoteroobsidianbridge.", "")),
    },
    File: {
      pathToFile: (file) => ({
        exists: () => existsSync(file),
        isSymlink: () => lstatSync(file).isSymbolicLink(),
        isDirectory: () => lstatSync(file).isDirectory(),
        get fileSize() {
          return lstatSync(file).size;
        },
      }),
    },
  };
  globalThis.IOUtils = {
    exists: async (file) => existsSync(file),
    readJSON: async (file) => JSON.parse(await fs.readFile(file, "utf8")),
    makeDirectory: (dir) => fs.mkdir(dir, { recursive: true }),
    writeUTF8: (file, value) => fs.writeFile(file, value, { flag: "wx" }),
    move: async (source, target) => {
      await fs.link(source, target);
      await fs.unlink(source);
    },
    remove: (file) => fs.rm(file, { force: true }),
  };
  await fs.writeFile(
    path.join(queueDirectory, "bridge-status.json"),
    JSON.stringify({
      vaultId: config.vaultId,
      outputFolder: config.outputFolder,
      lastSeenAt: new Date().toISOString(),
      collectionNavigation: { version: 1, enabled: true, layoutGeneration: 1 },
    }),
  );
  let active = false;
  const store = {
    read: async (relative) =>
      fs.readFile(path.join(vault, relative), "utf8").catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }),
    replace: async (relative, expected, next) => {
      if (active) return false;
      const file = path.join(vault, relative);
      if ((await store.read(relative)) !== expected) return false;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, next);
      return true;
    },
  };
  const input = {
    vaultId: config.vaultId,
    outputFolder: config.outputFolder,
    layoutGeneration: 1,
    relativePath:
      "Zotero Literature/Collections/Library (user-1)/数学/Papers.md",
    collectionId: "user:1/collection/ABC123",
    baseManaged: null,
    managed: "# 数学\n- [[Papers/Alpha/Paper|Alpha]]\n",
  };
  const first = await submitCollectionPage(input);
  assert.deepEqual(await processCollectionQueue(config, store), {
    applied: 1,
    conflicts: 0,
    deferred: 0,
  });
  const firstContents = await store.read(input.relativePath);
  assert.match(firstContents, /Alpha/);
  // Simulate loss of a receipt after the Vault write, before acknowledgement.
  await fs.unlink(
    path.join(
      queueDirectory,
      "navigation",
      "responses",
      `${first.requestId}.json`,
    ),
  );
  assert.equal((await processCollectionQueue(config, store)).applied, 1);
  assert.equal(await store.read(input.relativePath), firstContents);
  const firstResponse = await collectCollectionPageResponse(first);
  assert.equal(firstResponse.status, "applied");
  await processCollectionQueue(config, store);
  assert.equal(
    (await fs.readdir(path.join(queueDirectory, "navigation", "requests")))
      .length,
    1,
  );
  await acknowledgeCollectionPageResponse(first, firstResponse);
  await processCollectionQueue(config, store);
  assert.deepEqual(
    await fs.readdir(path.join(queueDirectory, "navigation", "requests")),
    [],
  );
  const baseManaged = splitCollectionIndex(firstContents).managed;
  await fs.appendFile(
    path.join(vault, input.relativePath),
    "\n## User notes\nKeep me.\n",
  );
  const second = await submitCollectionPage({
    ...input,
    baseManaged,
    managed: "# 数学\n- [[Papers/Beta/Paper|Beta]]\n",
  });
  active = true;
  assert.equal((await processCollectionQueue(config, store)).deferred, 1);
  assert.equal(await collectCollectionPageResponse(second), null);
  active = false;
  assert.equal((await processCollectionQueue(config, store)).applied, 1);
  const secondResponse = await collectCollectionPageResponse(second);
  assert.equal(secondResponse.status, "applied");
  await acknowledgeCollectionPageResponse(second, secondResponse);
  await processCollectionQueue(config, store);
  const secondContents = await store.read(input.relativePath);
  assert.match(secondContents, /Beta/);
  assert.match(secondContents, /User notes\nKeep me./);
  const stale = await submitCollectionPage({
    ...input,
    baseManaged,
    managed: "# Stale request\n",
  });
  assert.equal((await processCollectionQueue(config, store)).conflicts, 1);
  const conflictResponse = await collectCollectionPageResponse(stale);
  assert.equal(conflictResponse.status, "conflict");
  await acknowledgeCollectionPageResponse(stale, conflictResponse);
  assert.equal(await store.read(input.relativePath), secondContents);
  await processCollectionQueue(config, store);
  for (const name of ["requests", "responses", "acks"])
    assert.deepEqual(
      await fs.readdir(path.join(queueDirectory, "navigation", name)),
      [],
    );
  await assert.rejects(
    submitCollectionPage({ ...input, layoutGeneration: 2 }),
    /not enabled/,
  );
  prefs.set("writerMode", "direct");
  await assert.rejects(submitCollectionPage(input), /companion mode/);
  prefs.set("writerMode", "companion");
  await fs.rm(path.join(queueDirectory, "navigation"), { recursive: true });
  const outside = path.join(temporary, "outside");
  await fs.mkdir(outside);
  await fs.symlink(outside, path.join(queueDirectory, "navigation"));
  await assert.rejects(processCollectionQueue(config, store), /Unsafe/);
  await assert.rejects(submitCollectionPage(input), /Unsafe/);
  assert.deepEqual(await fs.readdir(outside), []);
  console.log(
    "Collection queue: Zotero adapter to companion filesystem round trip, receipts/ACK cleanup, replay, active-editor deferral, user notes, stale base, mode/capability gates and symlink rejection passed.",
  );
} finally {
  await fs.rm(temporary, { recursive: true, force: true });
}
