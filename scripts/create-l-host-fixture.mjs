import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { stdout } from "node:process";

const root = path.resolve(".scaffold");
const test = path.join(root, `l-host-${randomUUID()}`);
const profile = path.join(test, "profile");
const data = path.join(test, "data");
const vault = path.join(test, "vault");
const queue = path.join(test, "queue");
const vaultId = randomUUID();
await mkdir(test, { recursive: false });
await cp(path.join(root, "c-profile"), profile, {
  recursive: true,
  filter: (source) =>
    ![".parentlock", "user.js"].includes(path.basename(source)),
});
await cp(path.join(root, "c-data"), data, { recursive: true });
await mkdir(queue);
await mkdir(path.join(vault, ".obsidian", "plugins", "zotero-card-bridge"), {
  recursive: true,
});
const paper = "ZotObsidian Bridge C0 Reader Fixture (user-0-A3DDKUFD)";
await mkdir(path.join(vault, "Zotero Literature", "Papers"), {
  recursive: true,
});
await cp(
  path.join(root, "c-vault", "Zotero Literature", paper),
  path.join(vault, "Zotero Literature", "Papers", paper),
  { recursive: true },
);
await writeFile(
  path.join(vault, "Zotero Literature", ".bridge-literature-layout.json"),
  JSON.stringify({
    schema: 1,
    layout: "separated",
    vaultId,
    outputFolder: "Zotero Literature",
    generation: 1,
    literatureDirectory: "Papers",
  }),
);
const plugin = path.join(vault, ".obsidian", "plugins", "zotero-card-bridge");
const built = path.join(root, "obsidian-plugin");
for (const name of ["main.js", "manifest.json"])
  await cp(path.join(built, name), path.join(plugin, name));
await writeFile(
  path.join(plugin, "data.json"),
  JSON.stringify({
    queueDirectory: queue,
    outputFolder: "Zotero Literature",
    vaultId,
    notePreviewEnabled: false,
    noteReadFolders: [],
    collectionNavigationEnabled: true,
  }),
);
await writeFile(
  path.join(vault, ".obsidian", "community-plugins.json"),
  JSON.stringify(["zotero-card-bridge"]),
);
const prefsPath = path.join(profile, "prefs.js");
let prefs = await readFile(prefsPath, "utf8");
const settings = {
  "extensions.zotero.dataDir": data,
  "extensions.zotero.zoteroobsidianbridge.vaultPath": vault,
  "extensions.zotero.zoteroobsidianbridge.companionQueuePath": queue,
  "extensions.zotero.zoteroobsidianbridge.companionVaultId": vaultId,
  "extensions.zotero.zoteroobsidianbridge.writerMode": "companion",
  "extensions.zotero.sync.autoSync": false,
};
for (const [key, value] of Object.entries(settings)) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  prefs = prefs.replace(
    new RegExp(`^user_pref\\("${escaped}",.*\\);\\s*$`, "gm"),
    "",
  );
  prefs += `\nuser_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`;
}
await writeFile(prefsPath, `${prefs}\n`);
await cp(
  path.join(root, "build", "zotero-obsidian-bridge.xpi"),
  path.join(profile, "extensions", "zotobsidian-bridge@qianzhouji.xpi"),
);
stdout.write(
  `${JSON.stringify({ test, profile, data, vault, queue, vaultId })}\n`,
);
