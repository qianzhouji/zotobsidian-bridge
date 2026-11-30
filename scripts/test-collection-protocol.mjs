import assert from "node:assert/strict";
import console from "node:console";
import {
  applyCollectionPageRequest,
  validateCollectionPageRequest,
} from "../src/core/collection-protocol.ts";
import { splitCollectionIndex } from "../src/core/collection-index.ts";

const vaultId = "a6fbaf65-5dcd-4374-9ba1-93a4f1c7d2f9";
const expected = {
  vaultId,
  outputFolder: "Zotero Literature",
  layoutGeneration: 1,
};
const request = {
  version: 1,
  requestId: "a6fbaf65-5dcd-4374-9ba1-93a4f1c7d2f9",
  ...expected,
  relativePath: "Zotero Literature/Collections/Library (user-1)/数学/Papers.md",
  collectionId: "user:1/collection/ABC123",
  baseManaged: null,
  managed: "# 数学\n- [[Papers/A/Paper|A]]\n",
};
const valid = validateCollectionPageRequest(request, expected);
const created = applyCollectionPageRequest(null, valid);
assert.match(
  created,
  /^<!-- zotero-obsidian-bridge:collection-id:user:1\/collection\/ABC123 -->/,
);
assert.equal(applyCollectionPageRequest(created, valid), created);
const withUserText = `${created}\n## 自己的内容\n保留。\n`;
const next = {
  ...valid,
  baseManaged: splitCollectionIndex(created).managed,
  managed: "# 数学\n- [[Papers/B/Paper|B]]\n",
};
const updated = applyCollectionPageRequest(withUserText, next);
assert.match(updated, /\[\[Papers\/B\/Paper\|B\]\]/);
assert.match(updated, /## 自己的内容\n保留。\n$/);
assert.equal(applyCollectionPageRequest(updated, next), updated);
assert.throws(
  () =>
    applyCollectionPageRequest(
      created.replace("论文", "other").replace("# 数学", "# 修改"),
      next,
    ),
  /changed/,
);
assert.throws(() => applyCollectionPageRequest(null, next), /missing/);
assert.throws(
  () =>
    applyCollectionPageRequest(created, {
      ...next,
      collectionId: "user:1/collection/OTHER",
    }),
  /identity/,
);
assert.throws(
  () => applyCollectionPageRequest(created, { ...valid, managed: "不同" }),
  /already exists/,
);
for (const invalid of [
  { ...request, vaultId: "b6fbaf65-5dcd-4374-9ba1-93a4f1c7d2f9" },
  { ...request, layoutGeneration: 2 },
  { ...request, collectionId: "user:1/annotation/ABC" },
  { ...request, relativePath: "Zotero Literature/Papers/A/Papers.md" },
  { ...request, relativePath: "Zotero Literature/Collections/../Papers.md" },
  { ...request, relativePath: "Zotero Literature/Collections/测试/other.md" },
  { ...request, managed: "中".repeat(90000) },
  { ...request, unexpected: true },
]) {
  assert.throws(() => validateCollectionPageRequest(invalid, expected));
}
const legacy = validateCollectionPageRequest(
  {
    ...request,
    relativePath: "Zotero Literature/分类/我的文库/数学/文献列表.md",
    managed: "# 数学\n- [[文献/A/Paper|A]]\n",
  },
  expected,
);
assert.equal(
  legacy.relativePath,
  "Zotero Literature/分类/我的文库/数学/文献列表.md",
  "legacy collection pages remain readable and writable",
);
console.log(
  "Collection protocol: identity, layout, path and size guards; create/update, replay and conflict protection passed.",
);
