import assert from "node:assert/strict";
import console from "node:console";
import { readCollectionSourceSnapshot } from "../src/core/collection-source-snapshot.ts";

const context = {
  vaultId: "7f28a631-109c-4d45-9db2-e6cb777c02ae",
  outputFolder: "Zotero Literature",
  layoutGeneration: 1,
};
const valid = {
  schema: 1,
  ...context,
  collections: [
    {
      library: { type: "user", typeID: 0 },
      key: "ROOT",
      name: "Root",
      parentKey: null,
    },
    {
      library: { type: "user", typeID: 0 },
      key: "CHILD",
      name: "Child",
      parentKey: "ROOT",
    },
  ],
  papers: [
    {
      library: { type: "user", typeID: 0 },
      key: "PAPER1",
      title: "Paper",
      paperPath: "Zotero Literature/Papers/Paper (user-0-PAPER1)/Paper.md",
      collectionKeys: ["CHILD"],
    },
  ],
};
assert.deepEqual(readCollectionSourceSnapshot(valid, context), valid);
assert.doesNotThrow(
  () =>
    readCollectionSourceSnapshot(
      {
        ...valid,
        papers: [
          {
            ...valid.papers[0],
            paperPath: "Zotero Literature/文献/Paper (user-0-PAPER1)/Paper.md",
          },
        ],
      },
      context,
    ),
  "legacy paper paths remain accepted for existing Vaults",
);
assert.throws(
  () =>
    readCollectionSourceSnapshot(
      { ...valid, vaultId: "291ee0a9-654b-43de-a107-8f579d65c02b" },
      context,
    ),
  /mismatched/,
);
assert.throws(
  () =>
    readCollectionSourceSnapshot(
      {
        ...valid,
        papers: [{ ...valid.papers[0], collectionKeys: ["MISSING"] }],
      },
      context,
    ),
  /uncached collection/,
);
assert.throws(
  () =>
    readCollectionSourceSnapshot(
      {
        ...valid,
        papers: [valid.papers[0], { ...valid.papers[0], key: "PAPER2" }],
      },
      context,
    ),
  /Duplicate paper/,
);

console.log(
  "Collection source snapshot context, path, hierarchy and membership validation passed.",
);
