import assert from "node:assert/strict";
import console from "node:console";
import {
  createCollectionIndex,
  splitCollectionIndex,
  updateCollectionIndex,
} from "../src/core/collection-index.ts";

const original = createCollectionIndex("# 分类\n\n- [[A|论文 A]]\n");
assert.deepEqual(splitCollectionIndex(original), {
  prefix: "",
  managed: "# 分类\n\n- [[A|论文 A]]\n",
  suffix: "\n",
});
const edited = `用户前言\n${original}\n## 个人补充\n不要修改。\n`;
const updated = updateCollectionIndex(
  edited,
  "# 分类\n\n- [[A|论文 A]]\n",
  "# 分类\n\n- [[B|论文 B]]\n",
);
assert.match(updated, /^用户前言\n/);
assert.match(updated, /## 个人补充\n不要修改。\n$/);
assert.match(updated, /\[\[B\|论文 B\]\]/);
assert.throws(
  () => updateCollectionIndex(edited, "错误的基线\n", "新内容"),
  /changed/,
);
assert.throws(() => splitCollectionIndex("没有标记"), /missing or ambiguous/);
assert.throws(
  () => splitCollectionIndex(original + original),
  /missing or ambiguous/,
);
assert.throws(
  () => splitCollectionIndex(`\`\`\`md\n${original}\`\`\`\n`),
  /missing or ambiguous/,
);
assert.throws(() => splitCollectionIndex(`前缀${original}`), /separate lines/);
assert.throws(() => createCollectionIndex(original), /reserved marker/);
assert.equal(
  updateCollectionIndex(
    original,
    splitCollectionIndex(original).managed,
    splitCollectionIndex(original).managed,
  ),
  original,
);
console.log(
  "Collection index: guarded updates, user-content preservation, malformed blocks and idempotence passed.",
);
