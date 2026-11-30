export const LITERATURE_MIGRATION_LOCK_FILE =
  ".zotobsidian-literature-migration-lock.json";
export const LITERATURE_MIGRATION_WRITERS_DIRECTORY =
  ".zotobsidian-literature-writers";

export interface LiteratureMigrationLockRecord {
  schema: 1;
  transactionId: string;
  vaultId: string;
  planHash: string;
  ownerPid: number;
  createdAt: string;
}

export interface LiteratureMigrationWriterRecord {
  schema: 1;
  token: string;
  pid: number;
  host: string | null;
  startedAt: string;
}

export function isLiteratureMigrationLockRecord(
  value: unknown,
): value is LiteratureMigrationLockRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<LiteratureMigrationLockRecord>;
  return (
    record.schema === 1 &&
    typeof record.transactionId === "string" &&
    /^[a-f0-9-]{36}$/i.test(record.transactionId) &&
    typeof record.vaultId === "string" &&
    /^[a-f0-9-]{36}$/i.test(record.vaultId) &&
    typeof record.planHash === "string" &&
    /^[a-f0-9]{64}$/.test(record.planHash) &&
    Number.isSafeInteger(record.ownerPid) &&
    (record.ownerPid ?? 0) > 0 &&
    typeof record.createdAt === "string" &&
    !Number.isNaN(Date.parse(record.createdAt))
  );
}

export function isLiteratureMigrationWriterRecord(
  value: unknown,
): value is LiteratureMigrationWriterRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<LiteratureMigrationWriterRecord>;
  return (
    record.schema === 1 &&
    typeof record.token === "string" &&
    /^[a-f0-9-]{36}$/i.test(record.token) &&
    Number.isSafeInteger(record.pid) &&
    (record.pid ?? 0) > 0 &&
    (record.host === null || typeof record.host === "string") &&
    typeof record.startedAt === "string" &&
    !Number.isNaN(Date.parse(record.startedAt))
  );
}
