import { validateVaultRelativePath } from "./models.ts";
import { isCollectionPagePath } from "./layout-paths.ts";
import {
  createCollectionIndex,
  splitCollectionIndex,
  updateCollectionIndex,
} from "./collection-index.ts";

export interface CollectionPageRequest {
  version: 1;
  requestId: string;
  vaultId: string;
  outputFolder: string;
  relativePath: string;
  collectionId: string;
  layoutGeneration: number;
  baseManaged: string | null;
  managed: string;
}

export type CollectionPageResponse = {
  version: 1;
  requestId: string;
  vaultId: string;
  layoutGeneration: number;
} & (
  | { status: "applied"; revision: string }
  | { status: "conflict"; message: string }
);

export function validateCollectionPageResponse(
  value: unknown,
  request: Pick<
    CollectionPageRequest,
    "requestId" | "vaultId" | "layoutGeneration"
  >,
): CollectionPageResponse {
  if (!value || typeof value !== "object")
    throw new Error("Invalid collection response.");
  const response = value as Record<string, unknown>;
  if (
    response.version !== 1 ||
    response.requestId !== request.requestId ||
    response.vaultId !== request.vaultId ||
    response.layoutGeneration !== request.layoutGeneration ||
    !(
      (response.status === "applied" &&
        typeof response.revision === "string" &&
        /^[0-9a-f]{64}$/i.test(response.revision)) ||
      (response.status === "conflict" &&
        typeof response.message === "string" &&
        response.message.length > 0 &&
        response.message.length <= 4096)
    )
  )
    throw new Error("Collection response identity or result is invalid.");
  return response as CollectionPageResponse;
}

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const identity = /^(user|group):\d+\/(collection\/[A-Za-z0-9_-]+|unfiled)$/;
const maxContentBytes = 256 * 1024;
const encoder = new TextEncoder();

export function validateCollectionPageRequest(
  value: unknown,
  expected: { vaultId: string; outputFolder: string; layoutGeneration: number },
): CollectionPageRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Collection request is not an object.");
  }
  const request = value as Record<string, unknown>;
  const keys = [
    "version",
    "requestId",
    "vaultId",
    "outputFolder",
    "relativePath",
    "collectionId",
    "layoutGeneration",
    "baseManaged",
    "managed",
  ];
  if (Object.keys(request).some((key) => !keys.includes(key))) {
    throw new Error("Collection request contains unknown fields.");
  }
  if (
    request.version !== 1 ||
    typeof request.requestId !== "string" ||
    !uuid.test(request.requestId) ||
    typeof request.vaultId !== "string" ||
    !uuid.test(request.vaultId) ||
    request.vaultId !== expected.vaultId ||
    typeof request.outputFolder !== "string" ||
    request.outputFolder !== expected.outputFolder ||
    !Number.isSafeInteger(request.layoutGeneration) ||
    (request.layoutGeneration as number) < 1 ||
    request.layoutGeneration !== expected.layoutGeneration ||
    typeof request.collectionId !== "string" ||
    request.collectionId.length > 256 ||
    !identity.test(request.collectionId) ||
    typeof request.relativePath !== "string" ||
    encoder.encode(request.relativePath).length > 4096 ||
    typeof request.outputFolder !== "string" ||
    encoder.encode(request.outputFolder).length > 4096 ||
    typeof request.managed !== "string" ||
    encoder.encode(request.managed).length > maxContentBytes ||
    !(
      request.baseManaged === null ||
      (typeof request.baseManaged === "string" &&
        encoder.encode(request.baseManaged).length <= maxContentBytes)
    )
  ) {
    throw new Error(
      "Collection request is malformed or targets a different layout.",
    );
  }
  const root = validateVaultRelativePath(request.outputFolder);
  const path = validateVaultRelativePath(request.relativePath);
  if (
    root !== request.outputFolder ||
    path !== request.relativePath ||
    !isCollectionPagePath(path, root)
  ) {
    throw new Error(
      "Collection page path is outside the navigation directory.",
    );
  }
  createCollectionIndex(request.managed);
  return request as unknown as CollectionPageRequest;
}

/** Pure operation; callers must additionally enforce real-path and atomic-write checks. */
export function applyCollectionPageRequest(
  current: string | null,
  request: CollectionPageRequest,
): string {
  const marker = `<!-- zotero-obsidian-bridge:collection-id:${request.collectionId} -->\n`;
  const desired = marker + createCollectionIndex(request.managed);
  if (current === null) {
    if (request.baseManaged !== null)
      throw new Error("Collection page is missing.");
    return desired;
  }
  if (!current.startsWith(marker))
    throw new Error("Collection page identity changed.");
  const parts = splitCollectionIndex(current);
  const desiredManaged = splitCollectionIndex(desired).managed;
  if (parts.managed === desiredManaged) return current;
  if (request.baseManaged === null)
    throw new Error("Collection target already exists.");
  return updateCollectionIndex(current, request.baseManaged, request.managed);
}
