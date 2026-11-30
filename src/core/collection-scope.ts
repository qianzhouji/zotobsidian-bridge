import { libraryIdentityKey } from "./models.ts";
import type { LibraryIdentity } from "./models.ts";

export interface CollectionNavigationScope {
  schema: 1;
  mode: "all" | "selected";
  libraries: string[];
}

export interface CollectionLibraryOption {
  key: string;
  label: string;
}

export function collectionLibraryOptions(
  libraries: readonly {
    libraryType: string;
    libraryTypeID: number;
    name: string;
  }[],
): CollectionLibraryOption[] {
  return libraries
    .filter(
      (library) =>
        (library.libraryType === "user" || library.libraryType === "group") &&
        Number.isSafeInteger(library.libraryTypeID) &&
        library.libraryTypeID >= 0,
    )
    .map((library) => ({
      key: `${library.libraryType}:${library.libraryTypeID}`,
      label: `${library.name} (${library.libraryType})`,
    }))
    .sort((left, right) =>
      left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
    );
}

const libraryKeyPattern = /^(user|group):\d+$/;

export function readCollectionNavigationScope(
  value: unknown,
): CollectionNavigationScope {
  if (value === undefined || value === null || value === "") {
    return { schema: 1, mode: "all", libraries: [] };
  }
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error("Invalid collection library scope settings.");
    }
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).schema !== 1
  ) {
    throw new Error("Invalid collection library scope settings.");
  }
  const scope = parsed as Record<string, unknown>;
  if (
    (scope.mode !== "all" && scope.mode !== "selected") ||
    !Array.isArray(scope.libraries) ||
    scope.libraries.length > 2000
  ) {
    throw new Error("Invalid collection library scope settings.");
  }
  const libraries = new Set<string>();
  for (const key of scope.libraries) {
    if (typeof key !== "string" || !libraryKeyPattern.test(key)) {
      throw new Error("Invalid library identity in collection scope.");
    }
    if (libraries.has(key))
      throw new Error("Duplicate library identity in collection scope.");
    libraries.add(key);
  }
  if (scope.mode === "all" && libraries.size > 0) {
    throw new Error("All-library scope cannot include a library list.");
  }
  return {
    schema: 1,
    mode: scope.mode,
    libraries: [...libraries].sort(),
  };
}

export function isLibraryInCollectionScope(
  scope: CollectionNavigationScope,
  identity: LibraryIdentity,
): boolean {
  if (scope.mode === "all") return true;
  return scope.libraries.includes(libraryIdentityKey(identity));
}
