import assert from "node:assert/strict";
import console from "node:console";
import { promises as fs, existsSync, lstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import process from "node:process";
import path from "node:path";
import vm from "node:vm";
import { setTimeout, clearTimeout } from "node:timers";
import { build } from "esbuild";
import { processCollectionQueue } from "../obsidian-plugin/src/collection-queue.ts";
import { publishCollectionPagePath } from "../obsidian-plugin/src/collection-path-registry.ts";

const temporary = await fs.realpath(
  await fs.mkdtemp(path.join(os.tmpdir(), "zob-collection-service-")),
);
try {
  const vault = path.join(temporary, "vault");
  const queueDirectory = path.join(temporary, "queue");
  const outputFolder = "Zotero Literature";
  const vaultId = randomUUID();
  await fs.mkdir(vault);
  await fs.mkdir(queueDirectory);
  const paperPath = `${outputFolder}/Papers/Alpha/Paper.md`;
  const paperContents =
    "---\ntype: zotero-paper\nbridge_paper_id: user:0/paper/PAPER1\nbridge_source_id: user:0/paper/PAPER1\nzotero_library: user:0\nzotero_item_key: PAPER1\n---\n# Alpha\n";
  await fs.mkdir(path.dirname(path.join(vault, paperPath)), {
    recursive: true,
  });
  await fs.writeFile(path.join(vault, paperPath), paperContents);
  await fs.writeFile(
    path.join(vault, outputFolder, ".bridge-literature-layout.json"),
    JSON.stringify({
      schema: 1,
      layout: "separated",
      vaultId,
      outputFolder,
      generation: 1,
      literatureDirectory: "Papers",
    }),
  );
  const prefs = new Map([
    ["vaultPath", vault],
    ["outputFolder", outputFolder],
    ["companionVaultId", vaultId],
    ["companionQueuePath", queueDirectory],
    ["writerMode", "companion"],
  ]);
  const collections = [
    { id: 10, libraryID: 1, key: "MATH", name: "数学", parentID: false },
    { id: 11, libraryID: 1, key: "PHYSICS", name: "物理", parentID: false },
  ];
  let membership = [10, 11];
  let paperTitle = "Alpha";
  let sourceAvailable = true;
  let paperReadCount = 0;
  let fullPaperScanCount = 0;
  const notifierItems = new Map();
  const sourcePaper = {
    id: 1,
    libraryID: 1,
    key: "PAPER1",
    deleted: false,
    isRegularItem: () => true,
    getField: () => paperTitle,
    getCollections: () => membership,
  };
  notifierItems.set(1, sourcePaper);
  const host = {
    vault,
    indexPath: path.join(temporary, "data", "storage", "bridge", "cards.json"),
    paperFiles: [paperPath],
    findPapers: () => {
      fullPaperScanCount++;
      return host.paperFiles;
    },
    preference: (name) => prefs.get(name) ?? "",
    identity: () => ({ type: "user", typeID: 0 }),
    read: (relative) => {
      if (relative === paperPath) paperReadCount++;
      return fs.readFile(path.join(vault, relative), "utf8").catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
    },
  };
  const compiled = await build({
    entryPoints: ["src/services/collection-navigation.ts"],
    bundle: true,
    write: false,
    format: "iife",
    globalName: "navigation",
    platform: "browser",
    plugins: [
      {
        name: "isolated-service-host",
        setup(builder) {
          builder.onResolve({ filter: /annotation-card\.ts$/ }, () => ({
            path: "annotation-host",
            namespace: "fixture",
          }));
          builder.onResolve({ filter: /vault-storage\.ts$/ }, () => ({
            path: "vault-host",
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => ({
            contents:
              args.path === "annotation-host"
                ? `export const getIndexPath=()=>host.indexPath; export const getLibraryIdentity=(id)=>host.identity(id); export const getOutputFolder=()=>host.preference("outputFolder"); export const getPreference=(name)=>host.preference(name); export const getVaultPath=()=>host.vault; export const validateVault=async()=>{};`
                : `export const findMarkdownByFrontmatter=async()=>host.findPapers(); export const readVaultFile=async(_,relative)=>host.read(relative);`,
            loader: "js",
          }));
        },
      },
    ],
  });
  const runtime = vm.createContext({
    host,
    crypto: globalThis.crypto,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    setTimeout,
    clearTimeout,
    Services: {
      appinfo: { processID: process.pid },
      env: { get: (name) => (name === "HOSTNAME" ? os.hostname() : null) },
    },
    PathUtils: {
      isAbsolute: path.isAbsolute,
      normalize: path.normalize,
      parent: path.dirname,
      join: path.join,
    },
    Zotero: {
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
      Libraries: { getAll: () => [{ libraryID: 1, libraryType: "user" }] },
      Collections: {
        get: (id) => collections.find((entry) => entry.id === id),
        getByLibrary: () => collections,
      },
      Items: {
        getAsync: async (id) => notifierItems.get(Number(id)) ?? null,
        getByLibraryAndKeyAsync: async () =>
          sourceAvailable ? sourcePaper : null,
      },
    },
    IOUtils: {
      exists: async (file) => existsSync(file),
      readJSON: async (file) => JSON.parse(await fs.readFile(file, "utf8")),
      makeDirectory: (dir) => fs.mkdir(dir, { recursive: true }),
      writeUTF8: (file, value) => fs.writeFile(file, value, { flag: "wx" }),
      writeJSON: async (file, value, options) => {
        await fs.writeFile(options.tmpPath, JSON.stringify(value));
        await fs.rename(options.tmpPath, file);
      },
      move: async (source, target) => {
        await fs.link(source, target);
        await fs.unlink(source);
      },
      remove: (file) => fs.rm(file, { force: true }),
    },
  });
  vm.runInContext(compiled.outputFiles[0].text, runtime);
  await runtime.navigation.reconcileCollectionNavigation();
  assert.equal(fullPaperScanCount, 0, "offline startup must not scan or write");
  assert.equal(existsSync(path.join(queueDirectory, "navigation")), false);
  await fs.writeFile(
    path.join(queueDirectory, "bridge-status.json"),
    JSON.stringify({
      vaultId,
      outputFolder,
      lastSeenAt: new Date().toISOString(),
      collectionNavigation: { version: 1, enabled: true, layoutGeneration: 1 },
    }),
  );
  const store = {
    read: (relative) =>
      fs.readFile(path.join(vault, relative), "utf8").catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }),
    replace: async (relative, expected, next) => {
      if ((await store.read(relative)) !== expected) return false;
      const file = path.join(vault, relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, next);
      return true;
    },
  };
  const originalIndexPath = host.indexPath;
  host.indexPath = path.join(temporary, "empty", "bridge", "cards.json");
  host.paperFiles = [];
  await runtime.navigation.reconcileCollectionNavigation();
  assert.equal(
    fullPaperScanCount,
    1,
    "empty Vault is scanned on first startup",
  );
  await runtime.navigation.reconcileCollectionNavigation();
  assert.equal(
    fullPaperScanCount,
    1,
    "empty Vault must not be scanned repeatedly",
  );
  host.indexPath = originalIndexPath;
  host.paperFiles = [paperPath];
  fullPaperScanCount = 0;
  await runtime.navigation.reconcileCollectionNavigation();
  assert.equal(fullPaperScanCount, 1, "first online reconciliation scans once");
  assert.equal(
    (await fs.readdir(path.join(queueDirectory, "navigation", "requests")))
      .length,
    2,
    "bootstrap must enqueue both collection pages",
  );
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  await runtime.navigation.reconcileCollectionNavigation();
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  const stateFiles = await fs.readdir(path.dirname(host.indexPath));
  const checkpointFile = path.join(
    path.dirname(host.indexPath),
    stateFiles.find(
      (name) => name.endsWith(".json") && !name.endsWith(".source.json"),
    ),
  );
  const checkpoint = JSON.parse(await fs.readFile(checkpointFile, "utf8"));
  assert.equal(checkpoint.pending.length, 0);
  assert.equal(Object.keys(checkpoint.pages).length, 2);
  assert.ok(
    existsSync(`${checkpointFile}.source.json`),
    "a validated source snapshot should be persisted after full reconciliation",
  );
  await runtime.navigation.reconcileCollectionNavigation();
  assert.equal(fullPaperScanCount, 1, "settled reconciliation must not rescan");
  const sourceSnapshot = `${checkpointFile}.source.json`;
  const previousCheckpoint = await fs.readFile(checkpointFile, "utf8");
  await fs.unlink(sourceSnapshot);
  host.paperFiles = [];
  await assert.rejects(
    runtime.navigation.reconcileCollectionNavigation(),
    /No synchronized papers were found/,
  );
  assert.equal(await fs.readFile(checkpointFile, "utf8"), previousCheckpoint);
  assert.equal(existsSync(sourceSnapshot), false);
  host.paperFiles = [paperPath];
  await runtime.navigation.reconcileCollectionNavigation();
  assert.ok(
    existsSync(sourceSnapshot),
    "retry must rebuild the source snapshot",
  );
  paperReadCount = 0;
  notifierItems.set(99, { isRegularItem: () => false });
  await runtime.navigation.notifyCollectionNavigationItemChange(
    "modify",
    "item",
    [99],
    null,
  );
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(
    paperReadCount,
    0,
    "annotation edits must not trigger a full collection snapshot",
  );
  notifierItems.set(1, { isRegularItem: () => true });
  notifierItems.set(1, sourcePaper);
  const scansBeforeModify = fullPaperScanCount;
  paperTitle = "Alpha Revised";
  membership = [10];
  await runtime.navigation.notifyCollectionNavigationItemChange(
    "modify",
    "item",
    [1],
    null,
  );
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(
    fullPaperScanCount,
    scansBeforeModify,
    "a cached regular-paper modification must avoid scanning all synchronized papers",
  );
  let incrementallyUpdated = JSON.parse(
    await fs.readFile(checkpointFile, "utf8"),
  );
  assert.match(
    incrementallyUpdated.planned.find(
      (page) => page.collectionId === "user:0/collection/MATH",
    ).managed,
    /Alpha Revised/,
  );
  assert.match(
    incrementallyUpdated.planned.find(
      (page) => page.collectionId === "user:0/collection/PHYSICS",
    ).managed,
    /not currently indexed/i,
    "incremental membership changes should retire the removed membership",
  );
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  await runtime.navigation.reconcileCollectionNavigation();
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  const sourceSnapshotPath = `${checkpointFile}.source.json`;
  const staleSourceSnapshot = JSON.parse(
    await fs.readFile(sourceSnapshotPath, "utf8"),
  );
  staleSourceSnapshot.papers[0].title = "Stale cached title";
  await fs.writeFile(sourceSnapshotPath, JSON.stringify(staleSourceSnapshot));
  const scansBeforeStaleCacheFallback = fullPaperScanCount;
  paperTitle = "Alpha Cache Recovery";
  await runtime.navigation.notifyCollectionNavigationItemChange(
    "modify",
    "item",
    [1],
    null,
  );
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.ok(
    fullPaperScanCount > scansBeforeStaleCacheFallback,
    "a source cache that disagrees with the durable projection must fall back to a full snapshot",
  );
  incrementallyUpdated = JSON.parse(await fs.readFile(checkpointFile, "utf8"));
  assert.match(
    incrementallyUpdated.planned.find(
      (page) => page.collectionId === "user:0/collection/MATH",
    ).managed,
    /Alpha Cache Recovery/,
  );
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  await runtime.navigation.reconcileCollectionNavigation();
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  paperTitle = "Alpha";
  membership = [10, 11];
  const scansBeforeFullRefresh = fullPaperScanCount;
  runtime.navigation.notifyCollectionNavigationChange();
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.ok(
    fullPaperScanCount > scansBeforeFullRefresh,
    "explicit/full invalidation should perform a complete synchronized-paper scan",
  );
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  await runtime.navigation.reconcileCollectionNavigation();
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  paperReadCount = 0;
  await runtime.navigation.notifyCollectionNavigationItemChange(
    "delete",
    "item",
    [99],
    [{ isRegularItem: () => false }],
  );
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(
    paperReadCount,
    0,
    "deleting an annotation must not trigger a collection snapshot",
  );
  await runtime.navigation.notifyCollectionNavigationItemChange(
    "delete",
    "item",
    [1],
    [{ isRegularItem: () => true }],
  );
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.ok(
    paperReadCount > 0,
    "deleting a regular literature item must trigger collection reconciliation",
  );
  const before = new Map();
  for (const page of Object.values(checkpoint.pages)) {
    const contents = await store.read(page.relativePath);
    assert.match(contents, /Alpha/);
    assert.match(contents, /Alpha\/Paper\.md/);
    before.set(page.relativePath, contents);
  }
  const mathId = "user:0/collection/MATH";
  const initialMathPath = checkpoint.pages[mathId].relativePath;
  const physicsId = "user:0/collection/PHYSICS";
  const previousPhysicsPath = checkpoint.pages[physicsId].relativePath;
  const movedPhysicsPath = `${outputFolder}/分类/手动重排/物理/文献列表.md`;
  await fs.mkdir(path.dirname(path.join(vault, movedPhysicsPath)), {
    recursive: true,
  });
  await fs.rename(
    path.join(vault, previousPhysicsPath),
    path.join(vault, movedPhysicsPath),
  );
  assert.equal(
    await publishCollectionPagePath(
      queueDirectory,
      { vaultId, outputFolder, layoutGeneration: 1 },
      physicsId,
      movedPhysicsPath,
    ),
    true,
  );
  const rebound = await runtime.navigation.refreshCollectionNavigation();
  assert.equal(
    rebound.pending,
    1,
    "moving a page to a deeper path must enqueue its rewritten relative paper links",
  );
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  const settledRebound = await runtime.navigation.refreshCollectionNavigation();
  assert.equal(settledRebound.pending, 0);
  const reboundState = JSON.parse(await fs.readFile(checkpointFile, "utf8"));
  assert.equal(reboundState.pages[physicsId].relativePath, movedPhysicsPath);
  assert.equal(await store.read(previousPhysicsPath), null);
  assert.match(await store.read(movedPhysicsPath), /Alpha/);
  assert.equal(
    reboundState.planned.filter((page) => page.collectionId === physicsId)
      .length,
    1,
    "path rebinding must not duplicate the stable collection page identity",
  );
  const mathContents = await store.read(initialMathPath);
  const mathWithPersonalText = `${mathContents}\n## Personal section\nKeep this text.\n`;
  assert.equal(
    await store.replace(initialMathPath, mathContents, mathWithPersonalText),
    true,
  );

  collections[0].name = "数学基础";
  membership = [11];
  runtime.navigation.notifyCollectionNavigationChange();
  collections[0].name = "数学与统计";
  runtime.navigation.notifyCollectionNavigationChange();
  await new Promise((resolve) => setTimeout(resolve, 700));
  let autoState = JSON.parse(await fs.readFile(checkpointFile, "utf8"));
  const retiredMathPage = autoState.planned.find(
    (page) => page.collectionId === mathId,
  );
  assert.equal(retiredMathPage.relativePath, initialMathPath);
  assert.match(retiredMathPage.managed, /not currently indexed/i);
  assert.doesNotMatch(
    retiredMathPage.managed,
    /Alpha/,
    "membership removal must update generated collection pages",
  );
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  await runtime.navigation.reconcileCollectionNavigation();
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  autoState = JSON.parse(await fs.readFile(checkpointFile, "utf8"));
  assert.equal(autoState.pending.length, 0);
  const mathPage = autoState.pages["user:0/collection/MATH"];
  const retiredMathContents = await store.read(mathPage.relativePath);
  assert.match(retiredMathContents, /not currently indexed/i);
  assert.match(retiredMathContents, /Keep this text/);
  assert.doesNotMatch(retiredMathContents, /Alpha/);

  membership = [10];
  runtime.navigation.notifyCollectionNavigationChange();
  await new Promise((resolve) => setTimeout(resolve, 700));
  autoState = JSON.parse(await fs.readFile(checkpointFile, "utf8"));
  assert.match(
    autoState.planned.find((page) => page.collectionId === mathId).managed,
    /数学与统计/,
  );
  assert.equal(
    autoState.planned.find((page) => page.collectionId === mathId).relativePath,
    initialMathPath,
    "reactivated categories reuse the previously registered page path",
  );
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  await runtime.navigation.reconcileCollectionNavigation();
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  const restoredMathContents = await store.read(initialMathPath);
  assert.match(restoredMathContents, /数学与统计/);
  assert.match(restoredMathContents, /Alpha/);
  assert.match(restoredMathContents, /Keep this text/);

  prefs.set(
    "collectionNavigationScope",
    JSON.stringify({ schema: 1, mode: "selected", libraries: ["user:999"] }),
  );
  await runtime.navigation.refreshCollectionNavigation();
  let scopedState = JSON.parse(await fs.readFile(checkpointFile, "utf8"));
  assert.ok(
    scopedState.planned.every((page) =>
      /not currently indexed/i.test(page.managed),
    ),
    "a selected-library scope must exclude papers from unselected libraries without deleting their files",
  );
  assert.equal(await store.read(paperPath), paperContents);
  prefs.delete("collectionNavigationScope");
  await runtime.navigation.refreshCollectionNavigation();
  scopedState = JSON.parse(await fs.readFile(checkpointFile, "utf8"));
  assert.ok(
    scopedState.planned.some((page) => /Alpha/.test(page.managed)),
    "removing the explicit scope must preserve the legacy all-library default",
  );
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  await runtime.navigation.reconcileCollectionNavigation();
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );

  membership = [11];
  collections.splice(0, 1);
  runtime.navigation.notifyCollectionNavigationChange();
  await new Promise((resolve) => setTimeout(resolve, 700));
  autoState = JSON.parse(await fs.readFile(checkpointFile, "utf8"));
  assert.match(
    autoState.planned.find((page) => page.collectionId === mathId).managed,
    /not currently indexed/i,
    "deleted categories leave a non-destructive retained page",
  );
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  await runtime.navigation.reconcileCollectionNavigation();
  await processCollectionQueue(
    { queueDirectory, vaultId, outputFolder, layoutGeneration: 1 },
    store,
  );
  assert.match(await store.read(initialMathPath), /Keep this text/);

  before.clear();
  for (const page of Object.values(autoState.pages))
    before.set(page.relativePath, await store.read(page.relativePath));

  const repeated = await runtime.navigation.refreshCollectionNavigation();
  assert.equal(repeated.pending, 0);
  assert.equal(
    await fs.readFile(path.join(vault, paperPath), "utf8"),
    paperContents,
  );
  host.paperFiles.push(`${outputFolder}/Legacy/Paper.md`);
  await assert.rejects(
    runtime.navigation.refreshCollectionNavigation(),
    /Legacy/,
  );
  host.paperFiles.pop();
  sourceAvailable = false;
  await assert.rejects(
    runtime.navigation.refreshCollectionNavigation(),
    /unavailable/,
  );
  for (const [relative, contents] of before)
    assert.equal(await store.read(relative), contents);
  console.log(
    "Collection service: selected-library filtering/default compatibility, filtered Zotero notifier events, incremental paper modification, cache-mismatch fallback, moved category path rebinding, retained pages, user-text preservation, no-op rebuild, legacy refusal and source failure preservation passed.",
  );
} finally {
  await fs.rm(temporary, { recursive: true, force: true });
}
