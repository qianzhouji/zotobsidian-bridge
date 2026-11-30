export const PAPER_STORAGE_DIRECTORY = "Papers";
export const LEGACY_PAPER_STORAGE_DIRECTORY = "文献";
export const COLLECTION_STORAGE_DIRECTORY = "Collections";
export const LEGACY_COLLECTION_STORAGE_DIRECTORY = "分类";
export const COLLECTION_INDEX_FILENAME = "Papers.md";
export const LEGACY_COLLECTION_INDEX_FILENAME = "文献列表.md";
export const UNCATEGORIZED_DIRECTORY = "Uncategorized";
export const LIBRARY_DIRECTORY_PREFIX = "Library";

export type LiteratureDirectoryName =
  | typeof PAPER_STORAGE_DIRECTORY
  | typeof LEGACY_PAPER_STORAGE_DIRECTORY;

export function collectionPageFilename(path: string): string {
  return path.split("/").at(-1) ?? "";
}

export function isCollectionPagePath(
  path: string,
  outputFolder: string,
): boolean {
  const prefix = `${outputFolder}/`;
  if (!path.startsWith(prefix)) return false;
  const relative = path.slice(`${outputFolder}/`.length);
  const [directory, ...rest] = relative.split("/");
  const filename = collectionPageFilename(path);
  return (
    rest.length >= 2 &&
    ((directory === COLLECTION_STORAGE_DIRECTORY &&
      filename === COLLECTION_INDEX_FILENAME) ||
      (directory === LEGACY_COLLECTION_STORAGE_DIRECTORY &&
        filename === LEGACY_COLLECTION_INDEX_FILENAME))
  );
}
