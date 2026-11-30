import assert from "node:assert/strict";
import console from "node:console";
import {
  readLiteratureLayoutMarker,
  assertLiteratureWritePath,
} from "../src/core/literature-layout.ts";
import {
  buildCollectionNavigation,
  assignLiteratureDirectory,
  layoutCollectionId,
  layoutPaperId,
} from "../src/core/library-layout.ts";

const user = { type: "user", typeID: 1 };
const group = { type: "group", typeID: 2 };
const root = "Zotero Literature";
const marker = {
  schema: 1,
  layout: "separated",
  vaultId: "a6fbaf65-5dcd-4374-9ba1-93a4f1c7d2f9",
  outputFolder: root,
  generation: 1,
};
assert.deepEqual(readLiteratureLayoutMarker(marker, marker), {
  ...marker,
  literatureDirectory: "文献",
});
const englishMarker = { ...marker, literatureDirectory: "Papers" };
assert.deepEqual(
  readLiteratureLayoutMarker(englishMarker, marker),
  englishMarker,
);
assert.doesNotThrow(() =>
  assertLiteratureWritePath(`${root}/文献/Paper/Annotations/P01N01.md`, marker),
);
assert.doesNotThrow(() =>
  assertLiteratureWritePath(
    `${root}/Papers/Paper/Annotations/P01N01.md`,
    marker,
  ),
);
assert.throws(
  () => assertLiteratureWritePath(`${root}/Legacy/P01N01.md`, marker),
  /literature directory/,
);
const migratedMarker = {
  ...marker,
  generation: 2,
  migrationId: "b6fbaf65-5dcd-4374-9ba1-93a4f1c7d2f9",
};
assert.deepEqual(readLiteratureLayoutMarker(migratedMarker, marker), {
  ...migratedMarker,
  literatureDirectory: "文献",
});
assert.throws(
  () => readLiteratureLayoutMarker({ ...marker, generation: 2 }, marker),
  /incompatible/,
);
assert.throws(
  () =>
    readLiteratureLayoutMarker(
      { ...marker, literatureDirectory: "Library" },
      marker,
    ),
  /incompatible/,
);
assert.throws(
  () =>
    readLiteratureLayoutMarker(
      { ...marker, vaultId: "b6fbaf65-5dcd-4374-9ba1-93a4f1c7d2f9" },
      marker,
    ),
  /different Vault/,
);
const collections = [
  { library: user, key: "A", name: "科学", parentKey: null },
  { library: user, key: "B", name: "数学", parentKey: "A" },
  { library: user, key: "C", name: "物理", parentKey: null },
  { library: user, key: "EMPTY", name: "空分类", parentKey: null },
  { library: group, key: "B", name: "数学", parentKey: null },
];
const papers = [
  {
    library: user,
    key: "PAPER1",
    title: "Alpha",
    paperPath: `${root}/Papers/Alpha (user-1-PAPER1)/Paper.md`,
    collectionKeys: ["B", "C", "B"],
  },
  {
    library: user,
    key: "PAPER2",
    title: "Unfiled",
    paperPath: `${root}/Papers/Unfiled (user-1-PAPER2)/Paper.md`,
    collectionKeys: [],
  },
  {
    library: group,
    key: "PAPER1",
    title: "Alpha",
    paperPath: `${root}/Papers/Alpha (group-2-PAPER1)/Paper.md`,
    collectionKeys: ["B"],
  },
];

const build = (cs = collections, ps = papers) =>
  buildCollectionNavigation(root, cs, ps, { complete: true });
const result = build();
assert.equal(result.pages.length, 4);
const page = (library, key) =>
  result.pages.find((item) => item.id === layoutCollectionId(library, key));
assert.deepEqual(page(user, "A").childIds, [layoutCollectionId(user, "B")]);
assert.deepEqual(page(user, "A").papers, []);
assert.deepEqual(page(user, "B").papers, [papers[0]]);
assert.deepEqual(page(user, "C").papers, [papers[0]]);
assert.deepEqual(page(group, "B").papers, [papers[2]]);
assert.deepEqual(result.unfiled, [
  { libraryId: "user:1", papers: [papers[1]] },
]);
assert.notEqual(layoutPaperId(user, "PAPER1"), layoutPaperId(group, "PAPER1"));
assert.deepEqual(
  result,
  build([...collections].reverse(), [...papers].reverse()),
);
assert.throws(
  () =>
    buildCollectionNavigation(root, collections, papers, { complete: false }),
  /incomplete/,
);
assert.throws(
  () => build([...collections, collections[0]]),
  /Duplicate collection/,
);
assert.throws(
  () => build(collections, [...papers, papers[0]]),
  /Duplicate paper/,
);
assert.throws(
  () => build(collections, [{ ...papers[0], collectionKeys: ["MISSING"] }]),
  /Missing collection/,
);
assert.throws(
  () => build([{ library: user, key: "A", name: "A", parentKey: "B" }], []),
  /Missing parent/,
);
assert.throws(
  () =>
    build(
      [
        { library: user, key: "A", name: "A", parentKey: "B" },
        { library: user, key: "B", name: "B", parentKey: "A" },
      ],
      [],
    ),
  /cycle/,
);
assert.throws(
  () =>
    build(collections, [{ ...papers[0], paperPath: `${root}/分类/Paper.md` }]),
  /outside/,
);
assert.throws(
  () =>
    build(collections, [
      { ...papers[0], paperPath: `${root}/Papers/../Paper.md` },
    ]),
  /segments/,
);
assert.throws(
  () => build(collections, [{ ...papers[0], key: "../bad" }]),
  /Invalid/,
);
assert.throws(
  () =>
    build(collections, [
      papers[0],
      {
        ...papers[1],
        paperPath: `${root}/Papers/alpha (user-1-paper1)/paper.md`,
      },
    ]),
  /Duplicate paper/,
);
const registry = {
  schema: 1,
  vaultId: "a6fbaf65-5dcd-4374-9ba1-93a4f1c7d2f9",
  outputFolder: root,
  directories: {},
};
const assignment = assignLiteratureDirectory(registry, papers[0], []);
assert.equal(assignment.directory, `${root}/Papers/Alpha (user-1-PAPER1)`);
assert.deepEqual(registry.directories, {});
assert.equal(
  assignLiteratureDirectory(
    assignment.registry,
    { ...papers[0], title: "New title" },
    [],
  ).directory,
  assignment.directory,
);
assert.throws(
  () =>
    assignLiteratureDirectory(registry, papers[0], [
      assignment.directory.toLowerCase(),
    ]),
  /occupied/,
);
assert.throws(
  () =>
    assignLiteratureDirectory({ ...registry, vaultId: "bad" }, papers[0], []),
  /identity/,
);
assert.throws(
  () =>
    assignLiteratureDirectory(
      {
        ...registry,
        directories: {
          [layoutPaperId(user, "PAPER1")]: `${root}/Collections/not-paper`,
        },
      },
      papers[0],
      [],
    ),
  /Invalid registered/,
);
console.log(
  "Library layout: stable identities, hierarchy, multiple memberships, unfiled, deterministic projection and invalid snapshots passed.",
);
