import {
  LITERATURE_MIGRATION_LOCK_FILE,
  LITERATURE_MIGRATION_WRITERS_DIRECTORY,
  isLiteratureMigrationWriterRecord,
} from "../core/literature-migration-lease.ts";
import { configuredCompanionQueuePath } from "./companion-queue.ts";

/** The caller must keep this lease until its Vault/queue write has settled. */
export async function acquireMigrationWriterLease(): Promise<
  () => Promise<void>
> {
  const queueRoot = configuredCompanionQueuePath();
  if (!queueRoot) return async () => {};

  const lockPath = PathUtils.join(queueRoot, LITERATURE_MIGRATION_LOCK_FILE);
  if (await IOUtils.exists(lockPath))
    throw new Error(
      "The paired Vault is locked for a literature-layout migration; retry after it finishes.",
    );

  const directory = PathUtils.join(
    queueRoot,
    LITERATURE_MIGRATION_WRITERS_DIRECTORY,
  );
  await IOUtils.makeDirectory(directory, {
    createAncestors: true,
    ignoreExisting: true,
  });
  const token = crypto.randomUUID();
  const tokenPath = PathUtils.join(directory, `${token}.json`);
  let acquired = false;
  try {
    await IOUtils.writeUTF8(
      tokenPath,
      JSON.stringify({
        schema: 1,
        token,
        pid: Services.appinfo.processID,
        host: Services.env.get("HOSTNAME") || null,
        startedAt: new Date().toISOString(),
      }),
      { mode: "create", flush: true },
    );
    acquired = true;
    if (await IOUtils.exists(lockPath))
      throw new Error(
        "The paired Vault is locked for a literature-layout migration; retry after it finishes.",
      );
  } catch (error) {
    if (acquired) await IOUtils.remove(tokenPath, { ignoreAbsent: true });
    throw error;
  }

  return async () => {
    const value = await IOUtils.readJSON(tokenPath).catch(() => null);
    if (!isLiteratureMigrationWriterRecord(value) || value.token !== token)
      throw new Error("Migration write lease changed; refusing to release it.");
    await IOUtils.remove(tokenPath, { ignoreAbsent: false });
  };
}
