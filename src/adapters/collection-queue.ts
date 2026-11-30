import {
  validateCollectionPageRequest,
  validateCollectionPageResponse,
  type CollectionPageRequest,
  type CollectionPageResponse,
} from "../core/collection-protocol.ts";

const prefix = "extensions.zotero.zoteroobsidianbridge";

export interface CollectionNavigationTarget {
  vaultId: string;
  outputFolder: string;
  layoutGeneration: number;
}

function assertNoSymlinks(filePath: string): void {
  let cursor: string | null = filePath;
  while (cursor) {
    const file = Zotero.File.pathToFile(cursor);
    if (file.exists() && file.isSymlink())
      throw new Error("Collection queue cannot follow symbolic links.");
    const parent = PathUtils.parent(cursor);
    if (!parent || parent === cursor) break;
    cursor = parent;
  }
}

function queueRoot(): string {
  const value = Zotero.Prefs.get(`${prefix}.companionQueuePath`, true);
  if (typeof value !== "string" || !PathUtils.isAbsolute(value.trim())) {
    throw new Error("Configure an absolute companion queue first.");
  }
  const root = PathUtils.normalize(value.trim());
  assertNoSymlinks(root);
  return root;
}

async function writeNewJSON(filePath: string, value: unknown): Promise<void> {
  const parent = PathUtils.parent(filePath);
  if (!parent) throw new Error("Invalid collection queue path.");
  assertNoSymlinks(filePath);
  await IOUtils.makeDirectory(parent, {
    createAncestors: true,
    ignoreExisting: true,
  });
  assertNoSymlinks(filePath);
  const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    await IOUtils.writeUTF8(temporary, JSON.stringify(value), {
      mode: "create",
      flush: true,
    });
    await IOUtils.move(temporary, filePath, { noOverwrite: true });
  } finally {
    await IOUtils.remove(temporary, { ignoreAbsent: true });
  }
}

async function assertCapability(
  input: Omit<CollectionPageRequest, "version" | "requestId">,
): Promise<string> {
  const root = queueRoot();
  const mode = Zotero.Prefs.get(`${prefix}.writerMode`, true);
  if (mode !== "companion")
    throw new Error("Collection navigation requires companion mode.");
  const pairedVault = Zotero.Prefs.get(`${prefix}.companionVaultId`, true);
  const configuredOutput =
    Zotero.Prefs.get(`${prefix}.outputFolder`, true) || "Zotero Literature";
  if (
    input.vaultId !== pairedVault ||
    input.outputFolder !== configuredOutput
  ) {
    throw new Error(
      "Collection request differs from the configured Zotero pairing.",
    );
  }
  if (!(await collectionNavigationAvailable(input)))
    throw new Error(
      "Compatible collection navigation is not enabled in the paired Vault.",
    );
  return root;
}

export async function collectionNavigationAvailable(
  target: CollectionNavigationTarget,
): Promise<boolean> {
  if (
    Zotero.Prefs.get(`${prefix}.writerMode`, true) !== "companion" ||
    Zotero.Prefs.get(`${prefix}.companionVaultId`, true) !== target.vaultId ||
    (Zotero.Prefs.get(`${prefix}.outputFolder`, true) ||
      "Zotero Literature") !== target.outputFolder
  )
    return false;
  const root = queueRoot();
  const statusPath = PathUtils.join(root, "bridge-status.json");
  assertNoSymlinks(statusPath);
  if (!(await IOUtils.exists(statusPath))) return false;
  const statusFile = Zotero.File.pathToFile(statusPath);
  if (statusFile.isSymlink() || statusFile.fileSize > 2 * 1024 * 1024)
    throw new Error("Unsafe or oversized companion status file.");
  const status = (await IOUtils.readJSON(statusPath)) as Record<
    string,
    unknown
  >;
  const capability = status.collectionNavigation as
    | Record<string, unknown>
    | undefined;
  const lastSeen =
    typeof status.lastSeenAt === "string" ? Date.parse(status.lastSeenAt) : NaN;
  if (
    status.vaultId !== target.vaultId ||
    status.outputFolder !== target.outputFolder ||
    !Number.isFinite(lastSeen) ||
    Date.now() - lastSeen > 15000 ||
    lastSeen > Date.now() + 5000 ||
    capability?.version !== 1 ||
    capability.enabled !== true ||
    capability.layoutGeneration !== target.layoutGeneration
  )
    return false;
  return true;
}

export async function prepareCollectionPage(
  input: Omit<CollectionPageRequest, "version" | "requestId">,
): Promise<CollectionPageRequest> {
  await assertCapability(input);
  return validateCollectionPageRequest(
    { ...input, version: 1, requestId: crypto.randomUUID() },
    input,
  );
}

export async function enqueueCollectionPage(
  request: CollectionPageRequest,
): Promise<void> {
  validateCollectionPageRequest(request, request);
  const root = await assertCapability(request);
  const directory = PathUtils.join(root, "navigation");
  for (const part of [directory, PathUtils.join(directory, "requests")]) {
    if (await IOUtils.exists(part)) {
      const file = Zotero.File.pathToFile(part);
      if (file.isSymlink() || !file.isDirectory())
        throw new Error("Unsafe collection queue directory.");
    }
  }
  const target = PathUtils.join(
    directory,
    "requests",
    `${request.requestId}.json`,
  );
  assertNoSymlinks(target);
  if (await IOUtils.exists(target)) {
    const existing = validateCollectionPageRequest(
      await IOUtils.readJSON(target),
      request,
    );
    if (
      Object.entries(request).some(
        ([key, value]) =>
          existing[key as keyof CollectionPageRequest] !== value,
      )
    ) {
      throw new Error("Collection request ID already has different content.");
    }
    return;
  }
  await writeNewJSON(target, request);
}

export async function submitCollectionPage(
  input: Omit<CollectionPageRequest, "version" | "requestId">,
): Promise<CollectionPageRequest> {
  const request = await prepareCollectionPage(input);
  await enqueueCollectionPage(request);
  return request;
}

export async function collectionPageRequestExists(
  request: CollectionPageRequest,
): Promise<boolean> {
  validateCollectionPageRequest(request, request);
  const target = PathUtils.join(
    queueRoot(),
    "navigation",
    "requests",
    `${request.requestId}.json`,
  );
  assertNoSymlinks(target);
  return IOUtils.exists(target);
}

export async function collectCollectionPageResponse(
  request: CollectionPageRequest,
): Promise<CollectionPageResponse | null> {
  const vaultId = Zotero.Prefs.get(`${prefix}.companionVaultId`, true);
  const outputFolder =
    Zotero.Prefs.get(`${prefix}.outputFolder`, true) || "Zotero Literature";
  validateCollectionPageRequest(request, {
    vaultId: String(vaultId),
    outputFolder: String(outputFolder),
    layoutGeneration: request.layoutGeneration,
  });
  const root = PathUtils.join(queueRoot(), "navigation");
  const responsePath = PathUtils.join(
    root,
    "responses",
    `${request.requestId}.json`,
  );
  assertNoSymlinks(responsePath);
  if (!(await IOUtils.exists(responsePath))) return null;
  const file = Zotero.File.pathToFile(responsePath);
  if (file.isSymlink() || file.fileSize > 2 * 1024 * 1024)
    throw new Error("Unsafe collection response.");
  return validateCollectionPageResponse(
    await IOUtils.readJSON(responsePath),
    request,
  );
}

/** Call only after the caller durably commits its layout/navigation checkpoint. */
export async function acknowledgeCollectionPageResponse(
  request: CollectionPageRequest,
  response: CollectionPageResponse,
): Promise<void> {
  validateCollectionPageResponse(response, request);
  const latest = await collectCollectionPageResponse(request);
  if (
    !latest ||
    latest.status !== response.status ||
    (latest.status === "applied" &&
      response.status === "applied" &&
      latest.revision !== response.revision) ||
    (latest.status === "conflict" &&
      response.status === "conflict" &&
      latest.message !== response.message)
  ) {
    throw new Error("Collection receipt changed before acknowledgement.");
  }
  const root = PathUtils.join(queueRoot(), "navigation");
  const ackPath = PathUtils.join(root, "acks", `${request.requestId}.json`);
  assertNoSymlinks(ackPath);
  const ack = {
    version: 1,
    requestId: request.requestId,
    vaultId: request.vaultId,
    layoutGeneration: request.layoutGeneration,
  };
  if (await IOUtils.exists(ackPath)) {
    const existing = await IOUtils.readJSON(ackPath);
    if (
      existing.version !== ack.version ||
      existing.requestId !== ack.requestId ||
      existing.vaultId !== ack.vaultId ||
      existing.layoutGeneration !== ack.layoutGeneration
    ) {
      throw new Error("Collection acknowledgement identity changed.");
    }
  } else {
    await writeNewJSON(ackPath, ack);
  }
}
