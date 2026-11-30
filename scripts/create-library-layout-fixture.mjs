import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import console from "node:console";
import { promises as fs } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  assignLiteratureDirectory,
  buildCollectionNavigation,
  layoutPaperId,
} from "../src/core/library-layout.ts";
import { PAPER_STORAGE_DIRECTORY } from "../src/core/layout-paths.ts";
import { generateCollectionPages } from "../src/core/collection-pages.ts";

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const outputFolder = "Zotero Literature";
const vaultId = "a6fbaf65-5dcd-4374-9ba1-93a4f1c7d2f9";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l5sAAAAASUVORK5CYII=",
  "base64",
);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const user = { type: "user", typeID: 0 };
const group = { type: "group", typeID: 77 };

const collections = [
  { library: user, key: "BRAIN", name: "Brain Network", parentKey: null },
  { library: user, key: "METHODS", name: "Methods", parentKey: "BRAIN" },
  { library: user, key: "MATH", name: "Mathematics", parentKey: null },
  { library: group, key: "MATH", name: "Mathematics", parentKey: null },
];
const papers = [
  {
    library: user,
    key: "PAPER1",
    title: "Synthetic multi-category paper",
    collectionKeys: ["METHODS", "MATH"],
  },
  {
    library: user,
    key: "UNFILED1",
    title: "Synthetic unfiled paper",
    collectionKeys: [],
  },
  {
    library: group,
    key: "PAPER1",
    title: "Synthetic multi-category paper",
    collectionKeys: ["MATH"],
  },
];
const cardIds = new Map([
  ["user:PAPER1:annotation", "0b3c59c3-b659-49fa-8b9a-a7f78e6ca5f4"],
  ["user:UNFILED1:annotation", "173af513-66e5-42ed-b351-e28d9c23a812"],
  ["group:PAPER1:annotation", "57f10d24-7d2e-48f1-98de-38c3e7f8aa01"],
  ["user:PAPER1:note", "6e3c9ca1-9110-421a-882b-19e996b775f7"],
  ["user:UNFILED1:note", "6c8a452c-0048-4984-9b08-ecb955aa851f"],
  ["group:PAPER1:note", "cd5c3fbe-e68b-4055-b53f-9a5a1feff891"],
]);

function addText(files, relativePath, content) {
  files.set(relativePath, Buffer.from(content, "utf8"));
}

function paperMarkdown(paper) {
  const id = layoutPaperId(paper.library, paper.key);
  return `---\ntype: zotero-paper\nbridge_schema: 1\nbridge_paper_id: ${id}\nbridge_source_id: ${id}\nzotero_library: ${paper.library.type}:${paper.library.typeID}\nzotero_item_key: ${paper.key}\nzotero_title: ${JSON.stringify(paper.title)}\n---\n# ${paper.title}\n\nSynthetic literature-layout acceptance fixture.\n`;
}

function annotationMarkdown(paper, resourceName) {
  const library = `${paper.library.type}:${paper.library.typeID}`;
  const sourceId = `${library}/annotation/ANN-${paper.library.type}-${paper.key}`;
  const cardId = cardIds.get(`${paper.library.type}:${paper.key}:annotation`);
  if (!cardId) throw new Error(`Missing annotation fixture ID: ${sourceId}`);
  return `---\ntype: zotero-annotation\nbridge_schema: 1\nbridge_card_id: ${cardId}\nbridge_source_id: ${sourceId}\nzotero_library: ${library}\nzotero_paper_key: ${paper.key}\nzotero_annotation_key: ANN-${paper.key}\nzotero_page_index: 0\n---\n\n## My notes\n\nSynthetic user text must survive layout operations.\n\n![Synthetic image](assets/${resourceName})\n`;
}

export function buildLibraryLayoutFixtureFiles() {
  const files = new Map();
  const registry = {
    schema: 1,
    vaultId,
    outputFolder,
    directories: {},
  };
  const locatedPapers = papers.map((paper) => {
    const assigned = assignLiteratureDirectory(registry, paper, []);
    Object.assign(registry, assigned.registry);
    return {
      ...paper,
      paperPath: `${assigned.directory}/Paper.md`,
      directory: assigned.directory,
    };
  });
  const source = {
    schema: 1,
    vaultId,
    outputFolder,
    layoutGeneration: 1,
    collections,
    papers: locatedPapers.map(
      ({ library, key, title, paperPath, collectionKeys }) => ({
        library,
        key,
        title,
        paperPath,
        collectionKeys,
      }),
    ),
  };
  const navigation = buildCollectionNavigation(
    outputFolder,
    collections,
    source.papers,
    { complete: true },
  );
  const categoryPages = generateCollectionPages(outputFolder, navigation);
  const marker = {
    schema: 1,
    layout: "separated",
    literatureDirectory: PAPER_STORAGE_DIRECTORY,
    vaultId,
    outputFolder,
    generation: 1,
  };
  addText(
    files,
    `new-layout/${outputFolder}/.bridge-literature-layout.json`,
    `${JSON.stringify(marker, null, 2)}\n`,
  );
  addText(
    files,
    "source/collection-source.json",
    `${JSON.stringify(source, null, 2)}\n`,
  );
  addText(
    files,
    "source/literature-directory-registry.json",
    `${JSON.stringify(registry, null, 2)}\n`,
  );
  addText(
    files,
    "README.md",
    "# L-series synthetic fixture\n\nThis directory is generated test data only. It contains no user notes, PDFs, account identifiers, or secrets. `new-layout/` and `legacy-layout/` are separate Vault roots; do not open both as one Vault.\n\n- `source/collection-source.json`: complete synthetic user/group collection snapshot.\n- `new-layout/`: explicitly initialized separated layout with category pages.\n- `legacy-layout/`: pre-migration literature folders and an unrelated note for migration safety checks.\n- `manifest.json`: SHA-256 inventory of generated files (excluding itself).\n",
  );

  const resourceName = `IMG-${sha256(png)}.png`;
  for (const paper of locatedPapers) {
    const newDirectory = `new-layout/${paper.directory}`;
    const oldDirectory = `legacy-layout/${paper.directory.replace(`${outputFolder}/${PAPER_STORAGE_DIRECTORY}/`, `${outputFolder}/`)}`;
    for (const [prefix, directory] of [
      ["new-layout", newDirectory],
      ["legacy-layout", oldDirectory],
    ]) {
      addText(files, `${directory}/Paper.md`, paperMarkdown(paper));
      addText(
        files,
        `${directory}/Annotations/P01N01.md`,
        annotationMarkdown(paper, resourceName),
      );
      files.set(`${directory}/Annotations/assets/${resourceName}`, png);
      if (prefix === "legacy-layout") {
        addText(
          files,
          `${directory}/Notes/Fixture note.md`,
          `---\ntype: zotero-note\nbridge_card_id: ${cardIds.get(`${paper.library.type}:${paper.key}:note`)}\nbridge_source_id: ${paper.library.type}:${paper.library.typeID}/note/NOTE-${paper.key}\nzotero_library: ${paper.library.type}:${paper.library.typeID}\nzotero_parent_item_key: ${paper.key}\n---\nSynthetic native note.\n`,
        );
      }
    }
  }

  for (const page of categoryPages) {
    const pagePath = `new-layout/${page.relativePath}`;
    addText(
      files,
      pagePath,
      `<!-- zotero-obsidian-bridge:collection-id:${page.collectionId} -->\n${page.managed}`,
    );
  }
  addText(
    files,
    "legacy-layout/External/Unrelated note.md",
    "# Unrelated user note\n\nThis note must remain outside the migration source inventory.\n",
  );

  const manifestEntries = [...files]
    .map(([relativePath, bytes]) => ({
      path: relativePath,
      size: bytes.byteLength,
      sha256: sha256(bytes),
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
  addText(
    files,
    "manifest.json",
    `${JSON.stringify(
      {
        fixture: "zotobsidian-bridge-library-layout",
        schema: 1,
        vaultId,
        outputFolder,
        counts: {
          collections: collections.length,
          papers: papers.length,
          categoryPages: categoryPages.length,
          annotations: papers.length,
          legacyNativeNotes: papers.length,
        },
        files: manifestEntries,
      },
      null,
      2,
    )}\n`,
  );
  return files;
}

async function ensureSafeParent(directory) {
  const scaffold = path.join(projectRoot, ".scaffold");
  const scaffoldStat = await fs.lstat(scaffold);
  if (!scaffoldStat.isDirectory() || scaffoldStat.isSymbolicLink()) {
    throw new Error("The project .scaffold path must be a real directory.");
  }
  const parent = path.join(scaffold, "l-fixtures");
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const parentStat = await fs.lstat(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new Error("The L fixture output directory is unsafe.");
  }
  if (path.dirname(directory) !== parent) {
    throw new Error(
      "Fixture output must be a direct child of .scaffold/l-fixtures.",
    );
  }
}

export async function createLibraryLayoutFixture() {
  const parent = path.join(projectRoot, ".scaffold", "l-fixtures");
  const directory = path.join(parent, `fixture-${Date.now()}-${randomUUID()}`);
  await ensureSafeParent(directory);
  await fs.mkdir(directory, { mode: 0o700 });
  try {
    for (const [relativePath, bytes] of buildLibraryLayoutFixtureFiles()) {
      const destination = path.join(directory, ...relativePath.split("/"));
      await fs.mkdir(path.dirname(destination), {
        recursive: true,
        mode: 0o700,
      });
      await fs.writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
    }
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
  return directory;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const directory = await createLibraryLayoutFixture();
    console.log(`Generated synthetic L fixture at ${directory}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
