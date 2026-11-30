import assert from "node:assert/strict";
import console from "node:console";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  buildLibraryLayoutFixtureFiles,
  createLibraryLayoutFixture,
} from "./create-library-layout-fixture.mjs";
import { readCollectionSourceSnapshot } from "../src/core/collection-source-snapshot.ts";
import { previewLiteratureMigration } from "../obsidian-plugin/src/literature-migration.ts";

const files = buildLibraryLayoutFixtureFiles();
const manifest = JSON.parse(files.get("manifest.json").toString("utf8"));
assert.equal(manifest.fixture, "zotobsidian-bridge-library-layout");
assert.equal(manifest.counts.collections, 4);
assert.equal(manifest.counts.papers, 3);
assert.equal(manifest.counts.categoryPages, 5);
assert.equal(manifest.files.length, files.size - 1);
for (const entry of manifest.files) {
  const bytes = files.get(entry.path);
  assert.ok(bytes, `manifest entry exists: ${entry.path}`);
  assert.equal(bytes.byteLength, entry.size);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256);
}

const snapshot = JSON.parse(
  files.get("source/collection-source.json").toString("utf8"),
);
assert.equal(
  readCollectionSourceSnapshot(snapshot, {
    vaultId: manifest.vaultId,
    outputFolder: manifest.outputFolder,
    layoutGeneration: 1,
  }).papers.length,
  3,
);
assert.ok(
  files.has("new-layout/Zotero Literature/.bridge-literature-layout.json"),
);
assert.ok(
  !files.has("legacy-layout/Zotero Literature/.bridge-literature-layout.json"),
);
assert.ok(![...files.keys()].some((name) => name.endsWith(".pdf")));

const legacyPrefix = "legacy-layout/";
const legacyFiles = new Map(
  [...files]
    .filter(([name]) => name.startsWith(legacyPrefix))
    .map(([name, bytes]) => [name.slice(legacyPrefix.length), bytes]),
);
const migrationHost = {
  files: () =>
    [...legacyFiles].map(([path, bytes]) => ({ path, size: bytes.byteLength })),
  read: async (name) => {
    const bytes = legacyFiles.get(name);
    assert.ok(bytes, `legacy file is present: ${name}`);
    return Buffer.from(bytes);
  },
  exists: (name) => legacyFiles.has(name),
};
const preview = await previewLiteratureMigration(
  manifest.outputFolder,
  migrationHost,
);
assert.equal(preview.conflicts.length, 0, preview.conflicts.join("\n"));
assert.equal(preview.folders.length, 3);
assert.ok(
  preview.folders.every((folder) =>
    folder.target.startsWith("Zotero Literature/Papers/"),
  ),
);
assert.ok(legacyFiles.has("External/Unrelated note.md"));

const generatedDirectory = await createLibraryLayoutFixture();
try {
  const diskManifest = JSON.parse(
    await fs.readFile(path.join(generatedDirectory, "manifest.json"), "utf8"),
  );
  assert.equal(diskManifest.fixture, manifest.fixture);
  const actualFiles = [];
  const visit = async (directory, relative = "") => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const childPath = path.join(directory, entry.name);
      const stat = await fs.lstat(childPath);
      assert.ok(
        !stat.isSymbolicLink(),
        `no symlink in fixture: ${childRelative}`,
      );
      if (entry.isDirectory()) await visit(childPath, childRelative);
      else {
        assert.ok(entry.isFile(), `regular fixture file: ${childRelative}`);
        actualFiles.push(childRelative);
      }
    }
  };
  await visit(generatedDirectory);
  assert.equal(actualFiles.length, diskManifest.files.length + 1);
  for (const entry of diskManifest.files) {
    const bytes = await fs.readFile(path.join(generatedDirectory, entry.path));
    assert.equal(bytes.byteLength, entry.size);
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      entry.sha256,
    );
  }
} finally {
  await fs.rm(generatedDirectory, { recursive: true, force: true });
}
console.log(
  "Library layout fixture: checksummed in-memory and on-disk new/legacy Vaults, safe generated tree, complete source snapshot, category projection, resource/card coverage and read-only migration preview passed.",
);
