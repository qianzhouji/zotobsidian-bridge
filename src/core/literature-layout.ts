import { validateVaultRelativePath } from "./models.ts";
import {
  LEGACY_PAPER_STORAGE_DIRECTORY,
  PAPER_STORAGE_DIRECTORY,
} from "./layout-paths.ts";
import type { LiteratureDirectoryName } from "./layout-paths.ts";

export const LITERATURE_LAYOUT_FILE = ".bridge-literature-layout.json";

export interface LiteratureLayoutMarker {
  schema: 1;
  layout: "separated";
  vaultId: string;
  outputFolder: string;
  literatureDirectory: LiteratureDirectoryName;
  generation: number;
  migrationId?: string;
}

export function readLiteratureLayoutMarker(
  value: unknown,
  expected: { vaultId: string; outputFolder: string },
): LiteratureLayoutMarker {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid literature layout marker.");
  const marker = value as Partial<LiteratureLayoutMarker>;
  const literatureDirectory =
    marker.literatureDirectory ?? LEGACY_PAPER_STORAGE_DIRECTORY;
  if (
    marker.schema !== 1 ||
    marker.layout !== "separated" ||
    typeof marker.vaultId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      marker.vaultId,
    ) ||
    marker.vaultId !== expected.vaultId ||
    marker.outputFolder !== expected.outputFolder ||
    (literatureDirectory !== PAPER_STORAGE_DIRECTORY &&
      literatureDirectory !== LEGACY_PAPER_STORAGE_DIRECTORY) ||
    validateVaultRelativePath(marker.outputFolder) !== marker.outputFolder ||
    !Number.isSafeInteger(marker.generation) ||
    ![1, 2].includes(marker.generation ?? 0) ||
    (marker.generation === 1 && marker.migrationId !== undefined) ||
    (marker.generation === 2 &&
      (typeof marker.migrationId !== "string" ||
        !/^[a-f0-9-]{36}$/i.test(marker.migrationId)))
  ) {
    throw new Error(
      "Literature layout is incompatible or belongs to a different Vault.",
    );
  }
  return { ...marker, literatureDirectory } as LiteratureLayoutMarker;
}

export function assertLiteratureWritePath(
  relativePath: string,
  marker: LiteratureLayoutMarker,
): void {
  const path = validateVaultRelativePath(relativePath);
  const acceptedRoots = [
    `${marker.outputFolder}/${PAPER_STORAGE_DIRECTORY}/`,
    `${marker.outputFolder}/${LEGACY_PAPER_STORAGE_DIRECTORY}/`,
  ];
  if (
    path !== relativePath ||
    !acceptedRoots.some((root) => path.startsWith(root))
  ) {
    throw new Error(
      "Separated-layout writes must stay inside the literature directory.",
    );
  }
}
