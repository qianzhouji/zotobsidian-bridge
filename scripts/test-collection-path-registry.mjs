import assert from "node:assert/strict";
import console from "node:console";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { publishCollectionPagePath } from "../obsidian-plugin/src/collection-path-registry.ts";
import { readCollectionPathRegistry } from "../src/core/collection-path-registry.ts";

const temporary = await fs.mkdtemp(
  path.join(os.tmpdir(), "zob-collection-paths-"),
);
try {
  const context = {
    vaultId: "7f28a631-109c-4d45-9db2-e6cb777c02ae",
    outputFolder: "Zotero Literature",
    layoutGeneration: 1,
  };
  const queue = path.join(temporary, "queue");
  await fs.mkdir(queue);
  assert.equal(
    await publishCollectionPagePath(
      queue,
      context,
      "user:0/collection/MATH",
      "Zotero Literature/Collections/Library (user-0)/自定义数学/Papers.md",
    ),
    true,
  );
  const registryPath = path.join(queue, "navigation", "paths.json");
  const registry = JSON.parse(await fs.readFile(registryPath, "utf8"));
  assert.equal(
    registry.pages["user:0/collection/MATH"],
    "Zotero Literature/Collections/Library (user-0)/自定义数学/Papers.md",
  );
  assert.equal(
    readCollectionPathRegistry(registry, context).pages[
      "user:0/collection/MATH"
    ],
    "Zotero Literature/Collections/Library (user-0)/自定义数学/Papers.md",
  );
  assert.throws(
    () =>
      readCollectionPathRegistry(
        {
          ...registry,
          pages: {
            ...registry.pages,
            "user:0/collection/PHYSICS":
              registry.pages["user:0/collection/MATH"],
          },
        },
        context,
      ),
    /duplicate paths/,
  );
  assert.equal(
    readCollectionPathRegistry(
      {
        ...registry,
        pages: {
          "user:0/collection/MATH": "Zotero Literature/分类/旧数学/文献列表.md",
        },
      },
      context,
    ).pages["user:0/collection/MATH"],
    "Zotero Literature/分类/旧数学/文献列表.md",
    "legacy registry paths remain readable",
  );
  assert.equal(
    await publishCollectionPagePath(
      queue,
      context,
      "user:0/collection/LEGACY",
      "Zotero Literature/分类/旧数学/文献列表.md",
    ),
    true,
    "legacy registry paths remain accepted",
  );

  const outside = path.join(temporary, "outside");
  const aliasedQueue = path.join(temporary, "aliased-queue");
  await fs.mkdir(outside);
  await fs.symlink(outside, aliasedQueue, "dir");
  await assert.rejects(
    publishCollectionPagePath(
      aliasedQueue,
      context,
      "user:0/collection/PHYSICS",
      "Zotero Literature/Collections/Library (user-0)/物理/Papers.md",
    ),
    /Unsafe collection path registry directory/,
  );
  assert.deepEqual(await fs.readdir(outside), []);
  console.log(
    "Collection path registration, duplicate-path and symlink-parent safety passed.",
  );
} finally {
  await fs.rm(temporary, { recursive: true, force: true });
}
