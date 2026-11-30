import assert from "node:assert/strict";
import console from "node:console";
import {
  collectionLibraryOptions,
  isLibraryInCollectionScope,
  readCollectionNavigationScope,
} from "../src/core/collection-scope.ts";

assert.deepEqual(
  collectionLibraryOptions([
    { libraryType: "user", libraryTypeID: 0, name: "My Library" },
    { libraryType: "group", libraryTypeID: 22, name: "Research" },
    { libraryType: "feed", libraryTypeID: 4, name: "Feed" },
    { libraryType: "group", libraryTypeID: -1, name: "Invalid" },
  ]),
  [
    { key: "group:22", label: "Research (group)" },
    { key: "user:0", label: "My Library (user)" },
  ],
);

const all = readCollectionNavigationScope(undefined);
assert.deepEqual(all, { schema: 1, mode: "all", libraries: [] });
assert.equal(
  isLibraryInCollectionScope(all, { type: "user", typeID: 0 }),
  true,
);

const selected = readCollectionNavigationScope(
  JSON.stringify({
    schema: 1,
    mode: "selected",
    libraries: ["group:22", "user:0"],
  }),
);
assert.deepEqual(selected.libraries, ["group:22", "user:0"]);
assert.equal(
  isLibraryInCollectionScope(selected, { type: "group", typeID: 22 }),
  true,
);
assert.equal(
  isLibraryInCollectionScope(selected, { type: "group", typeID: 23 }),
  false,
);

for (const invalid of [
  { schema: 1, mode: "all", libraries: ["user:0"] },
  { schema: 1, mode: "selected", libraries: ["user:0", "user:0"] },
  { schema: 1, mode: "selected", libraries: ["feed:2"] },
  { schema: 2, mode: "all", libraries: [] },
]) {
  assert.throws(() => readCollectionNavigationScope(invalid));
}

console.log(
  "Collection scope defaults, stable library selection and invalid-setting rejection passed.",
);
