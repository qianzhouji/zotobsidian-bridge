import { validateVaultRelativePath } from "./models.ts";
import { isCollectionPagePath } from "./layout-paths.ts";

export interface CollectionPathRegistry {
  schema: 1;
  vaultId: string;
  outputFolder: string;
  layoutGeneration: number;
  pages: Record<string, string>;
}

const collectionIdPattern =
  /^(user|group):\d+\/(collection\/[A-Za-z0-9_-]+|unfiled)$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readCollectionPathRegistry(
  value: unknown,
  expected: Pick<
    CollectionPathRegistry,
    "vaultId" | "outputFolder" | "layoutGeneration"
  >,
): CollectionPathRegistry {
  if (
    !isRecord(value) ||
    value.schema !== 1 ||
    value.vaultId !== expected.vaultId ||
    value.outputFolder !== expected.outputFolder ||
    value.layoutGeneration !== expected.layoutGeneration ||
    !isRecord(value.pages) ||
    Object.keys(value.pages).length > 10000
  ) {
    throw new Error("Invalid or mismatched collection path registry.");
  }
  const paths = new Set<string>();
  const pages: Record<string, string> = {};
  for (const [id, candidate] of Object.entries(value.pages)) {
    if (
      !collectionIdPattern.test(id) ||
      typeof candidate !== "string" ||
      candidate.length > 4096
    ) {
      throw new Error("Invalid collection page path registry entry.");
    }
    const path = validateVaultRelativePath(candidate);
    if (
      path !== candidate ||
      !isCollectionPagePath(path, expected.outputFolder)
    ) {
      throw new Error(
        "Registered collection page is outside navigation storage.",
      );
    }
    const folded = path.normalize("NFC").toLowerCase();
    if (paths.has(folded))
      throw new Error("Collection path registry contains duplicate paths.");
    paths.add(folded);
    pages[id] = path;
  }
  if (
    !uuidPattern.test(expected.vaultId) ||
    validateVaultRelativePath(expected.outputFolder) !==
      expected.outputFolder ||
    !Number.isSafeInteger(expected.layoutGeneration) ||
    expected.layoutGeneration < 1
  ) {
    throw new Error("Invalid collection path registry context.");
  }
  return { schema: 1, ...expected, pages };
}

export function collectionPageIdentity(markdown: string): string | null {
  const matches = [
    ...markdown.matchAll(
      /^<!-- zotero-obsidian-bridge:collection-id:([^\r\n]+) -->\r?$/gm,
    ),
  ];
  if (matches.length !== 1 || !collectionIdPattern.test(matches[0][1]))
    return null;
  return matches[0][1];
}
