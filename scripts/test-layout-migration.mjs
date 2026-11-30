import assert from "node:assert/strict";
import console from "node:console";
import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  auditLiteratureMigrationFiles,
  previewLiteratureMigration,
  sameLiteratureMigrationSnapshot,
} from "../obsidian-plugin/src/literature-migration.ts";
import {
  backupLiteratureSources,
  verifyLiteratureSourceBackup,
} from "../obsidian-plugin/src/migration-source-backup.ts";

const root = "Zotero Literature";
const clone = (value) => JSON.parse(JSON.stringify(value));
const folder = `${root}/Paper (user-0-PAPER1)`;
const paper =
  "---\ntype: zotero-paper\nbridge_source_id: user:0/paper/PAPER1\nbridge_paper_id: user:0/paper/PAPER1\nzotero_library: user:0\n---\nPaper\n";
const card = `---\ntype: zotero-annotation\nbridge_source_id: user:0/annotation/ANN1\nbridge_card_id: ${randomUUID()}\nzotero_library: user:0\nzotero_paper_key: PAPER1\n---\nPersonal text\n`;
const image = Buffer.from("isolated resource bytes");
const resourceHash = createHash("sha256").update(image).digest("hex");
const recoveryPaperPath = `${folder}/Bridge Recovery/Paper.md.1794305580542.${randomUUID()}.bak`;
const recoveryAnnotationPath = `${folder}/Annotations/Bridge Recovery/P01N01.md.1794305580542.${randomUUID()}.bak`;
const original = new Map([
  [`${folder}/Paper.md`, Buffer.from(paper)],
  [`${folder}/Annotations/P01N01.md`, Buffer.from(card)],
  [`${folder}/Annotations/assets/IMG-${resourceHash}.png`, image],
  [recoveryPaperPath, Buffer.from(paper)],
  [recoveryAnnotationPath, Buffer.from(card)],
]);
let files = new Map(original);
let occupied = new Set();
const host = {
  files: () =>
    [...files].map(([path, bytes]) => ({ path, size: bytes.byteLength })),
  read: async (path) => Buffer.from(files.get(path)),
  exists: (path) => occupied.has(path),
};
const clean = await previewLiteratureMigration(root, host);
assert.equal(sameLiteratureMigrationSnapshot(clean, clone(clean)), true);
assert.equal(
  sameLiteratureMigrationSnapshot(clean, {
    ...clone(clean),
    totalBytes: clean.totalBytes + 1,
  }),
  false,
  "migration confirmation is bound to the reviewed byte inventory",
);
assert.equal(
  sameLiteratureMigrationSnapshot(clean, {
    ...clone(clean),
    externalFiles: [{ path: "Outside.md", size: 0, sha256: "0".repeat(64) }],
  }),
  false,
  "migration confirmation is bound to external reference snapshots",
);
assert.equal(clean.folders.length, 1);
assert.equal(clean.folders[0].target, `${root}/Papers/Paper (user-0-PAPER1)`);
assert.equal(clean.folders[0].files.length, 5);
assert.equal(clean.conflicts.length, 0);
assert.equal(
  clean.totalBytes,
  [...files.values()].reduce((total, value) => total + value.byteLength, 0),
);
assert.deepEqual(files, original);

files.set(`${folder}/Private.md`, Buffer.from("User-owned text"));
assert.match(
  (await previewLiteratureMigration(root, host)).conflicts.join("\n"),
  /Unmanaged file/,
);
files = new Map(original);
files.set(
  `${folder}/Bridge Recovery/Paper.md.not-a-generated-backup.bak`,
  Buffer.from("unrecognized backup"),
);
assert.match(
  (await previewLiteratureMigration(root, host)).conflicts.join("\n"),
  /Unmanaged file/,
);
files = new Map(original);
files.set(`${folder}/Annotations/Copy.md`, Buffer.from(card));
assert.match(
  (await previewLiteratureMigration(root, host)).conflicts.join("\n"),
  /Duplicate card|Duplicate source/,
);
files = new Map(original);
occupied.add(`${root}/Papers/Paper (user-0-PAPER1)`);
assert.match(
  (await previewLiteratureMigration(root, host)).conflicts.join("\n"),
  /destination exists/,
);
occupied = new Set();
files = new Map(original);
files.set(`${folder}/Annotations/assets/IMG-${"0".repeat(64)}.png`, image);
assert.match(
  (await previewLiteratureMigration(root, host)).conflicts.join("\n"),
  /Resource hash changed/,
);
files = new Map(original);
files.set(
  `${folder}/Nested/Paper.md`,
  Buffer.from(paper.replaceAll("PAPER1", "PAPER2")),
);
assert.match(
  (await previewLiteratureMigration(root, host)).conflicts.join("\n"),
  /Nested literature/,
);
files = new Map(original);
files.set(`${root}/../Escape.md`, Buffer.from(paper));
await assert.rejects(previewLiteratureMigration(root, host), /segments/);
await assert.rejects(
  previewLiteratureMigration(".obsidian", host),
  /Configuration directories/,
);
const diskVault = await fs.mkdtemp(
  path.join(os.tmpdir(), "bridge-migration-audit-"),
);
const backupParent = await fs.mkdtemp(
  path.join(os.tmpdir(), "bridge-migration-backups-"),
);
try {
  for (const [relative, bytes] of original) {
    const absolute = path.join(diskVault, ...relative.split("/"));
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, bytes);
  }
  assert.deepEqual(await auditLiteratureMigrationFiles(diskVault, clean), []);
  await assert.rejects(
    backupLiteratureSources(diskVault, diskVault, clean),
    /outside the Vault/,
  );
  const backup = await backupLiteratureSources(diskVault, backupParent, clean);
  const manifest = await fs.readFile(
    path.join(backup.directory, "manifest.json"),
    "utf8",
  );
  assert.equal(
    createHash("sha256").update(manifest).digest("hex"),
    backup.manifestHash,
  );
  assert.equal(JSON.parse(manifest).scope, "recognized-literature-sources");
  await verifyLiteratureSourceBackup(backup.directory, backup.manifestHash);
  for (const [relative, bytes] of original)
    assert.deepEqual(
      await fs.readFile(
        path.join(backup.directory, "files", ...relative.split("/")),
      ),
      bytes,
    );
  const backupFile = path.join(
    backup.directory,
    "files",
    ...`${folder}/Paper.md`.split("/"),
  );
  const saved = await fs.readFile(backupFile);
  const corrupted = Buffer.from(saved);
  corrupted[0] ^= 1;
  await fs.writeFile(backupFile, corrupted);
  await assert.rejects(
    verifyLiteratureSourceBackup(backup.directory, backup.manifestHash),
    /hash mismatch/,
  );
  await fs.writeFile(backupFile, saved);
  await fs.unlink(backupFile);
  await assert.rejects(
    verifyLiteratureSourceBackup(backup.directory, backup.manifestHash),
    /missing/,
  );
  await fs.writeFile(backupFile, saved);
  await fs.writeFile(path.join(backup.directory, "extra"), "user data");
  await assert.rejects(
    verifyLiteratureSourceBackup(backup.directory, backup.manifestHash),
    /Unexpected backup contents/,
  );
  await fs.unlink(path.join(backup.directory, "extra"));
  const source = path.join(diskVault, ...folder.split("/"));
  await fs.writeFile(path.join(source, ".hidden-user-file"), "private");
  assert.match(
    (await auditLiteratureMigrationFiles(diskVault, clean)).join("\n"),
    /missing from preview.*hidden-user-file/,
  );
  await fs.unlink(path.join(source, ".hidden-user-file"));
  await fs.symlink(os.tmpdir(), path.join(source, "external-link"));
  assert.match(
    (await auditLiteratureMigrationFiles(diskVault, clean)).join("\n"),
    /Symbolic link/,
  );
  await fs.unlink(path.join(source, "external-link"));
  const paperFile = path.join(source, "Paper.md");
  const changed = Buffer.from(original.get(`${folder}/Paper.md`));
  changed[changed.length - 2] ^= 1;
  await fs.writeFile(paperFile, changed);
  assert.match(
    (await auditLiteratureMigrationFiles(diskVault, clean)).join("\n"),
    /Migration file changed/,
  );
  await assert.rejects(
    backupLiteratureSources(diskVault, backupParent, clean),
    /snapshot changed/,
  );
  await fs.writeFile(paperFile, original.get(`${folder}/Paper.md`));
  await fs.mkdir(path.join(diskVault, ...clean.folders[0].target.split("/")), {
    recursive: true,
  });
  assert.match(
    (await auditLiteratureMigrationFiles(diskVault, clean)).join("\n"),
    /destination exists on disk/,
  );
} finally {
  await fs.rm(diskVault, { recursive: true, force: true });
  await fs.rm(backupParent, { recursive: true, force: true });
}
console.log(
  "Literature migration: preview and isolated source-backup verification passed; no cross-process lease, move executor or rollback was exercised.",
);
