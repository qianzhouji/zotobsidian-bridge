import {
  validateCollectionPageRequest,
  validateCollectionPageResponse,
  type CollectionPageRequest,
  type CollectionPageResponse,
} from "./collection-protocol.ts";
import {
  createCollectionIndex,
  splitCollectionIndex,
} from "./collection-index.ts";
import type { GeneratedCollectionPage } from "./collection-pages.ts";

export interface CollectionSyncContext {
  vaultId: string;
  outputFolder: string;
  layoutGeneration: number;
}

export interface CollectionSyncCheckpoint extends CollectionSyncContext {
  schema: 1;
  pages: Record<string, { relativePath: string; managed: string }>;
  pending: {
    request: CollectionPageRequest;
    response?: CollectionPageResponse;
  }[];
  conflicts: Record<string, string>;
  planned: GeneratedCollectionPage[];
}

export interface CollectionSyncAdapters {
  load(): Promise<unknown>;
  save(state: CollectionSyncCheckpoint): Promise<void>;
  prepare(
    input: Omit<CollectionPageRequest, "version" | "requestId">,
  ): Promise<CollectionPageRequest>;
  enqueue(request: CollectionPageRequest): Promise<void>;
  receipt(
    request: CollectionPageRequest,
  ): Promise<CollectionPageResponse | null>;
  acknowledge(
    request: CollectionPageRequest,
    response: CollectionPageResponse,
  ): Promise<void>;
  requestExists(request: CollectionPageRequest): Promise<boolean>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readCollectionCheckpoint(
  value: unknown,
  context: CollectionSyncContext,
): CollectionSyncCheckpoint {
  if (value === null || value === undefined) {
    return {
      schema: 1,
      ...context,
      pages: {},
      pending: [],
      conflicts: {},
      planned: [],
    };
  }
  if (
    !record(value) ||
    value.schema !== 1 ||
    value.vaultId !== context.vaultId ||
    value.outputFolder !== context.outputFolder ||
    value.layoutGeneration !== context.layoutGeneration ||
    !record(value.pages) ||
    !Array.isArray(value.pending) ||
    !record(value.conflicts) ||
    Object.keys(value.pages).length > 10000 ||
    value.pending.length > 32 ||
    !Array.isArray(value.planned) ||
    value.planned.length > 10000
  )
    throw new Error("Invalid collection checkpoint; no state was reset.");
  const paths = new Set<string>();
  for (const [id, page] of Object.entries(value.pages)) {
    if (!record(page)) throw new Error("Invalid collection checkpoint page.");
    const validated = validateCollectionPageRequest(
      {
        version: 1,
        requestId: "00000000-0000-4000-8000-000000000000",
        ...context,
        collectionId: id,
        relativePath: page.relativePath,
        managed: page.managed,
        baseManaged: null,
      },
      context,
    );
    const folded = validated.relativePath.normalize("NFC").toLowerCase();
    if (paths.has(folded))
      throw new Error("Duplicate collection checkpoint path.");
    paths.add(folded);
  }
  const pendingIds = new Set<string>();
  const requestIds = new Set<string>();
  const pendingPaths = new Map<string, string>();
  for (const pending of value.pending) {
    if (!record(pending)) throw new Error("Invalid collection pending entry.");
    const request = validateCollectionPageRequest(pending.request, context);
    if (
      pendingIds.has(request.collectionId) ||
      requestIds.has(request.requestId)
    )
      throw new Error("Duplicate pending collection identity.");
    pendingIds.add(request.collectionId);
    requestIds.add(request.requestId);
    const folded = request.relativePath.normalize("NFC").toLowerCase();
    if (pendingPaths.has(folded))
      throw new Error("Duplicate pending collection path.");
    pendingPaths.set(folded, request.collectionId);
    const registered = value.pages[request.collectionId];
    if (
      registered &&
      (registered as Record<string, unknown>).relativePath !==
        request.relativePath
    ) {
      throw new Error("Pending collection path differs from registration.");
    }
    if (!registered && paths.has(folded))
      throw new Error("Pending collection path belongs to another page.");
    if (pending.response !== undefined) {
      const response = validateCollectionPageResponse(
        pending.response,
        request,
      );
      if (
        response.status === "applied" &&
        (!record(registered) ||
          registered.managed !==
            splitCollectionIndex(createCollectionIndex(request.managed))
              .managed)
      ) {
        throw new Error(
          "Applied collection checkpoint has no matching registration.",
        );
      }
      if (
        response.status === "conflict" &&
        value.conflicts[request.collectionId] !== response.message
      ) {
        throw new Error("Conflict checkpoint is inconsistent.");
      }
    } else if (
      (record(registered) ? registered.managed : null) !== request.baseManaged
    ) {
      throw new Error("Pending collection baseline differs from registration.");
    }
  }
  for (const [id, message] of Object.entries(value.conflicts)) {
    if (
      !/^(user|group):\d+\/(collection\/[A-Za-z0-9_-]+|unfiled)$/.test(id) ||
      typeof message !== "string" ||
      message.length > 4096
    ) {
      throw new Error("Invalid collection checkpoint conflict.");
    }
  }
  const plannedIds = new Set<string>();
  const plannedPaths = new Set<string>();
  let bytes = 0;
  for (const page of value.planned) {
    if (!record(page)) throw new Error("Invalid collection plan entry.");
    const validated = validateCollectionPageRequest(
      {
        version: 1,
        requestId: "00000000-0000-4000-8000-000000000000",
        ...context,
        collectionId: page.collectionId,
        relativePath: page.relativePath,
        managed: page.managed,
        baseManaged: null,
      },
      context,
    );
    const folded = validated.relativePath.normalize("NFC").toLowerCase();
    if (plannedIds.has(validated.collectionId) || plannedPaths.has(folded))
      throw new Error("Duplicate checkpoint plan entry.");
    plannedIds.add(validated.collectionId);
    plannedPaths.add(folded);
    bytes += new TextEncoder().encode(validated.managed).length;
    if (bytes > 8 * 1024 * 1024)
      throw new Error("Collection checkpoint plan exceeds the size limit.");
  }
  return value as unknown as CollectionSyncCheckpoint;
}

/** Caller serializes runs. Each request is saved before send; result before ACK. */
export async function synchronizeCollectionPages(
  context: CollectionSyncContext,
  pages: readonly GeneratedCollectionPage[] | null,
  adapters: CollectionSyncAdapters,
  authorizedRelocations: ReadonlyMap<string, string> = new Map(),
): Promise<CollectionSyncCheckpoint> {
  const state = readCollectionCheckpoint(await adapters.load(), context);
  const planned = pages ?? state.planned;
  if (planned.length > 10000)
    throw new Error("Too many generated collection pages.");
  const desired = new Map<string, GeneratedCollectionPage>();
  const desiredPaths = new Set<string>();
  const registrationOwners = new Map(
    Object.entries(state.pages).map(([id, page]) => [
      page.relativePath.normalize("NFC").toLowerCase(),
      id,
    ]),
  );
  let plannedBytes = 0;
  for (const page of planned) {
    validateCollectionPageRequest(
      {
        version: 1,
        requestId: "00000000-0000-4000-8000-000000000000",
        ...context,
        collectionId: page.collectionId,
        relativePath: page.relativePath,
        managed: page.managed,
        baseManaged: null,
      },
      context,
    );
    const folded = page.relativePath.normalize("NFC").toLowerCase();
    if (desired.has(page.collectionId) || desiredPaths.has(folded))
      throw new Error("Duplicate generated collection page.");
    const registered = state.pages[page.collectionId];
    const relocationAuthorized =
      authorizedRelocations.get(page.collectionId) === page.relativePath;
    if (
      registered &&
      registered.relativePath !== page.relativePath &&
      !relocationAuthorized
    ) {
      throw new Error("Collection relocation requires a separate transaction.");
    }
    const owner = registrationOwners.get(folded);
    if (owner && owner !== page.collectionId)
      throw new Error(
        "Generated collection path belongs to another registration.",
      );
    const pendingOwner = state.pending.find(
      (job) =>
        job.request.relativePath.normalize("NFC").toLowerCase() === folded &&
        job.request.collectionId !== page.collectionId,
    );
    if (pendingOwner)
      throw new Error("Collection path is occupied by a pending request.");
    desired.set(page.collectionId, page);
    desiredPaths.add(folded);
    plannedBytes += new TextEncoder().encode(page.managed).length;
    if (plannedBytes > 8 * 1024 * 1024)
      throw new Error("Collection plan exceeds the size limit.");
  }
  if (
    pages !== null &&
    (pages.length !== state.planned.length ||
      pages.some((page, index) => {
        const previous = state.planned[index];
        return (
          !previous ||
          previous.collectionId !== page.collectionId ||
          previous.relativePath !== page.relativePath ||
          previous.managed !== page.managed
        );
      }))
  ) {
    state.planned = pages.map((page) => ({ ...page }));
    await adapters.save(state);
  }
  for (const job of [...state.pending]) {
    if (!job.response) {
      let response = await adapters.receipt(job.request);
      if (!response) {
        await adapters.enqueue(job.request);
        response = await adapters.receipt(job.request);
      }
      if (!response) continue;
      job.response = validateCollectionPageResponse(response, job.request);
      if (job.response.status === "applied") {
        state.pages[job.request.collectionId] = {
          relativePath: job.request.relativePath,
          managed: splitCollectionIndex(
            createCollectionIndex(job.request.managed),
          ).managed,
        };
      } else {
        state.conflicts[job.request.collectionId] = job.response.message;
      }
      await adapters.save(state);
    }
    const liveReceipt = await adapters.receipt(job.request);
    if (liveReceipt) {
      const checked = validateCollectionPageResponse(liveReceipt, job.request);
      if (
        checked.status !== job.response.status ||
        (checked.status === "applied" &&
          job.response.status === "applied" &&
          checked.revision !== job.response.revision) ||
        (checked.status === "conflict" &&
          job.response.status === "conflict" &&
          checked.message !== job.response.message)
      ) {
        throw new Error(
          "Collection receipt differs from committed checkpoint.",
        );
      }
      await adapters.acknowledge(job.request, checked);
    } else if (await adapters.requestExists(job.request)) {
      continue;
    }
    state.pending = state.pending.filter(
      (candidate) => candidate.request.requestId !== job.request.requestId,
    );
    await adapters.save(state);
  }
  for (const page of state.planned) {
    const previous = state.pages[page.collectionId];
    if (!previous || previous.relativePath === page.relativePath) continue;
    if (authorizedRelocations.get(page.collectionId) !== page.relativePath)
      throw new Error("Collection relocation requires a verified path move.");
    if (
      state.pending.some(
        (job) => job.request.collectionId === page.collectionId,
      )
    )
      continue;
    state.pages[page.collectionId] = {
      ...previous,
      relativePath: page.relativePath,
    };
    delete state.conflicts[page.collectionId];
    await adapters.save(state);
  }
  for (const page of state.planned) {
    if (state.pending.length >= 8) break;
    if (
      Object.hasOwn(state.conflicts, page.collectionId) ||
      state.pending.some(
        (job) => job.request.collectionId === page.collectionId,
      )
    )
      continue;
    const previous = state.pages[page.collectionId];
    if (previous && previous.relativePath !== page.relativePath) {
      if (authorizedRelocations.get(page.collectionId) !== page.relativePath)
        throw new Error("Collection relocation requires a verified path move.");
      continue;
    }
    const normalized = splitCollectionIndex(
      createCollectionIndex(page.managed),
    ).managed;
    if (previous?.managed === normalized) continue;
    const request = await adapters.prepare({
      ...context,
      collectionId: page.collectionId,
      relativePath: page.relativePath,
      managed: normalized,
      baseManaged: previous?.managed ?? null,
    });
    validateCollectionPageRequest(request, context);
    if (
      request.collectionId !== page.collectionId ||
      request.relativePath !== page.relativePath ||
      request.managed !== normalized ||
      request.baseManaged !== (previous?.managed ?? null)
    ) {
      throw new Error(
        "Prepared collection request differs from planned content.",
      );
    }
    state.pending.push({ request });
    await adapters.save(state);
    await adapters.enqueue(request);
  }
  return state;
}
