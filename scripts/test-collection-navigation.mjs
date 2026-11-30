import assert from "node:assert/strict";
import console from "node:console";
import { createHash, randomUUID } from "node:crypto";
import { buildCollectionNavigation } from "../src/core/library-layout.ts";
import { generateCollectionPages } from "../src/core/collection-pages.ts";
import {
  synchronizeCollectionPages,
  readCollectionCheckpoint,
} from "../src/core/collection-sync.ts";
import { applyCollectionPageRequest } from "../src/core/collection-protocol.ts";

const context = {
  vaultId: randomUUID(),
  outputFolder: "Zotero Literature",
  layoutGeneration: 1,
};
const library = { type: "user", typeID: 1 };
const paperPath = `${context.outputFolder}/Papers/Alpha/Paper.md`;
const navigation = buildCollectionNavigation(
  context.outputFolder,
  [
    { library, key: "A", name: "数学", parentKey: null },
    { library, key: "B", name: "物理", parentKey: null },
  ],
  [
    {
      library,
      key: "PAPER1",
      title: "Alpha <img> [[not a link]]",
      paperPath,
      collectionKeys: ["A", "B"],
    },
  ],
  { complete: true },
);
const generated = generateCollectionPages(context.outputFolder, navigation);
assert.equal(generated.length, 2);
assert.deepEqual(
  generated.map((page) => page.relativePath.split("/").slice(-2)),
  [
    ["数学", "Papers.md"],
    ["物理", "Papers.md"],
  ],
);
for (const page of generated) {
  assert.match(page.managed, /Alpha\/Paper\.md\)/);
  assert.doesNotMatch(page.managed, /<img>|\[\[not a link\]\]/);
  assert.doesNotMatch(page.relativePath, /\/Library \(| \([A-Z0-9_-]+\)\//);
}
const paths = Object.fromEntries(
  generated.map((page) => [page.collectionId, page.relativePath]),
);
assert.deepEqual(
  generateCollectionPages(context.outputFolder, navigation, paths),
  generated,
);
const legacyPath = `${context.outputFolder}/Collections/Library (user-1)/数学 (A)/Papers.md`;
assert.equal(
  generateCollectionPages(context.outputFolder, navigation, {
    [generated[0].collectionId]: legacyPath,
  }).find((page) => page.collectionId === generated[0].collectionId)
    .relativePath,
  legacyPath,
  "Previously registered paths are preserved until an explicit migration",
);

const secondLibrary = { type: "user", typeID: 2 };
const collisionNavigation = buildCollectionNavigation(
  context.outputFolder,
  [
    { library, key: "ROOT", name: "Root", parentKey: null },
    { library, key: "CHILD_A", name: "Nested", parentKey: "ROOT" },
    { library, key: "CHILD_B", name: "Nested", parentKey: "ROOT" },
    { library, key: "SAME", name: "Same", parentKey: null },
    { library, key: "UNCAT", name: "Uncategorized", parentKey: null },
    { library: secondLibrary, key: "SAME", name: "Same", parentKey: null },
  ],
  [
    {
      library,
      key: "PAPER_A",
      title: "A",
      paperPath: `${context.outputFolder}/Papers/A/Paper.md`,
      collectionKeys: ["ROOT", "CHILD_A"],
    },
    {
      library,
      key: "PAPER_B",
      title: "B",
      paperPath: `${context.outputFolder}/Papers/B/Paper.md`,
      collectionKeys: ["ROOT", "CHILD_B"],
    },
    {
      library,
      key: "PAPER_C",
      title: "C",
      paperPath: `${context.outputFolder}/Papers/C/Paper.md`,
      collectionKeys: ["SAME"],
    },
    {
      library,
      key: "PAPER_D",
      title: "D",
      paperPath: `${context.outputFolder}/Papers/D/Paper.md`,
      collectionKeys: ["UNCAT"],
    },
    {
      library: secondLibrary,
      key: "PAPER_E",
      title: "E",
      paperPath: `${context.outputFolder}/Papers/E/Paper.md`,
      collectionKeys: ["SAME"],
    },
    {
      library,
      key: "PAPER_F",
      title: "F",
      paperPath: `${context.outputFolder}/Papers/F/Paper.md`,
      collectionKeys: [],
    },
  ],
  { complete: true },
);
const collisionPages = generateCollectionPages(
  context.outputFolder,
  collisionNavigation,
);
const collisionPaths = Object.fromEntries(
  collisionPages.map((page) => [page.collectionId, page.relativePath]),
);
assert.equal(
  collisionPaths["user:1/collection/SAME"],
  `${context.outputFolder}/Collections/Same/Papers.md`,
);
assert.equal(
  collisionPaths["user:2/collection/SAME"],
  `${context.outputFolder}/Collections/Same - 2/Papers.md`,
);
assert.equal(
  collisionPaths["user:1/collection/CHILD_A"],
  `${context.outputFolder}/Collections/Root/Nested/Papers.md`,
);
assert.equal(
  collisionPaths["user:1/collection/CHILD_B"],
  `${context.outputFolder}/Collections/Root/Nested - 2/Papers.md`,
);
assert.equal(
  collisionPaths["user:1/unfiled"],
  `${context.outputFolder}/Collections/Uncategorized/Papers.md`,
);
assert.equal(
  collisionPaths["user:1/collection/UNCAT"],
  `${context.outputFolder}/Collections/Uncategorized - 2/Papers.md`,
);
assert.equal(
  new Set(Object.values(collisionPaths).map((path) => path.toLowerCase())).size,
  collisionPages.length,
);

let durable = null;
let failSave = () => false;
let writes = 0;
const requests = new Map();
const responses = new Map();
const files = new Map();
const io = {
  load: async () => globalThis.structuredClone(durable),
  save: async (state) => {
    readCollectionCheckpoint(state, context);
    if (failSave(state)) {
      failSave = () => false;
      throw new Error("injected checkpoint failure");
    }
    durable = globalThis.structuredClone(state);
  },
  prepare: async (input) => ({ version: 1, requestId: randomUUID(), ...input }),
  enqueue: async (request) => {
    if (requests.has(request.requestId))
      assert.deepEqual(requests.get(request.requestId), request);
    requests.set(request.requestId, globalThis.structuredClone(request));
  },
  receipt: async (request) =>
    globalThis.structuredClone(responses.get(request.requestId) ?? null),
  acknowledge: async (request, response) => {
    const job = durable.pending.find(
      (candidate) => candidate.request.requestId === request.requestId,
    );
    assert.deepEqual(
      job.response,
      response,
      "Receipt must be durable before ACK",
    );
    if (response.status === "applied")
      assert.equal(
        durable.pages[request.collectionId].relativePath,
        request.relativePath,
      );
    requests.delete(request.requestId);
    responses.delete(request.requestId);
  },
  requestExists: async (request) => requests.has(request.requestId),
};
function worker() {
  for (const request of requests.values()) {
    if (responses.has(request.requestId)) continue;
    const base = {
      version: 1,
      requestId: request.requestId,
      vaultId: request.vaultId,
      layoutGeneration: request.layoutGeneration,
    };
    try {
      const previous = files.get(request.relativePath) ?? null;
      const next = applyCollectionPageRequest(previous, request);
      if (next !== previous) {
        files.set(request.relativePath, next);
        writes++;
      }
      responses.set(request.requestId, {
        ...base,
        status: "applied",
        revision: createHash("sha256").update(next).digest("hex"),
      });
    } catch (error) {
      responses.set(request.requestId, {
        ...base,
        status: "conflict",
        message: error.message,
      });
    }
  }
}

failSave = (state) => state.pending.length > 0;
await assert.rejects(
  synchronizeCollectionPages(context, generated, io),
  /injected/,
);
assert.equal(requests.size, 0, "No send before pending state is saved");
await synchronizeCollectionPages(context, null, io);
assert.equal(requests.size, 2);
worker();
failSave = (state) => Object.keys(state.pages).length > 0;
await assert.rejects(synchronizeCollectionPages(context, null, io), /injected/);
assert.equal(requests.size, 2, "No ACK before result checkpoint is saved");
await synchronizeCollectionPages(context, null, io);
assert.equal(requests.size, 0);
assert.equal(durable.pending.length, 0);
assert.equal(Object.keys(durable.pages).length, 2);
const unchangedWrites = writes;
await synchronizeCollectionPages(context, generated, io);
assert.equal(writes, unchangedWrites);
assert.equal(requests.size, 0);

const revised = generated.map((page, index) =>
  index ? page : { ...page, managed: `${page.managed}\nUpdated\n` },
);
await synchronizeCollectionPages(context, revised, io);
worker();
failSave = (state) => state.pending.length === 0;
await assert.rejects(synchronizeCollectionPages(context, null, io), /injected/);
assert.equal(
  requests.size,
  0,
  "Simulate companion cleanup before local final checkpoint",
);
assert.equal(durable.pending.length, 1);
const beforeRecoveryWrites = writes;
await synchronizeCollectionPages(context, null, io);
assert.equal(durable.pending.length, 0);
assert.equal(writes, beforeRecoveryWrites);

const batch = Array.from({ length: 20 }, (_, index) => ({
  collectionId: `user:1/collection/BATCH${index}`,
  relativePath: `${context.outputFolder}/Collections/Batch${index}/Papers.md`,
  managed: `# Batch ${index}\n`,
}));
await synchronizeCollectionPages(context, batch, io);
for (let round = 0; round < 8; round++) {
  assert.ok(durable.pending.length <= 8);
  worker();
  await synchronizeCollectionPages(context, null, io);
}
assert.equal(requests.size, 0);
assert.equal(durable.pending.length, 0);
for (const page of batch) assert.ok(durable.pages[page.collectionId]);
assert.throws(
  () =>
    readCollectionCheckpoint({ ...durable, vaultId: randomUUID() }, context),
  /Invalid/,
);
await assert.rejects(
  synchronizeCollectionPages(context, [batch[0], batch[0]], io),
  /Duplicate/,
);
console.log(
  "Collection navigation: safe shared targets, durable-before-send/result-before-ACK ordering, two crash windows, no-op rebuild and restartable bounded batches passed.",
);
