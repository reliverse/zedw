import { readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { ZedwError } from "./errors.ts";
import type { ReceiptIr } from "./types.ts";

export interface RetentionPolicy {
  maxReceipts: number;
  maxSessions: number;
  maxAgeDays: number;
}

export interface CleanupResult {
  schema: "zedw.cleanup-result.v0";
  policy: RetentionPolicy;
  removedReceipts: string[];
  removedSessions: string[];
  preservedReferencedSessions: string[];
}

const DEFAULT_POLICY: RetentionPolicy = {
  maxReceipts: 100,
  maxSessions: 50,
  maxAgeDays: 30,
};

export async function cleanupRuntimeState(
  sotPath: string,
  policy: Partial<RetentionPolicy> = {},
  preserveSessionIds: Iterable<string> = [],
): Promise<CleanupResult> {
  const resolved = normalizePolicy({ ...DEFAULT_POLICY, ...policy });
  const receiptsDirectory = join(sotPath, "receipts");
  const sessionsDirectory = join(sotPath, "sessions");
  const { removed: removedReceipts } = await cleanupDir(
    receiptsDirectory,
    resolved.maxReceipts,
    resolved.maxAgeDays,
  );
  const protectedSessionIds = await readReferencedSessionIds(receiptsDirectory);
  for (const sessionId of preserveSessionIds) protectedSessionIds.add(sessionId);
  const { removed: removedSessions, preserved } = await cleanupDir(
    sessionsDirectory,
    resolved.maxSessions,
    resolved.maxAgeDays,
    protectedSessionIds,
  );

  return {
    schema: "zedw.cleanup-result.v0",
    policy: resolved,
    removedReceipts,
    removedSessions,
    preservedReferencedSessions: preserved,
  };
}

function normalizePolicy(policy: RetentionPolicy): RetentionPolicy {
  for (const [name, value] of Object.entries(policy)) {
    if (!Number.isInteger(value) || value < 0) {
      throw new ZedwError("INVALID_RETENTION_POLICY", `${name} must be a non-negative integer.`);
    }
  }
  return policy;
}

async function cleanupDir(
  directory: string,
  keep: number,
  maxAgeDays: number,
  protectedIds: Set<string> = new Set(),
): Promise<{ removed: string[]; preserved: string[] }> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map(async (entry) => {
        const path = join(directory, entry.name);
        const info = await stat(path);
        const metadata = await readStateMetadata(path);
        return {
          path,
          id: metadata.id,
          timestampMs: metadata.timestampMs ?? info.mtimeMs,
        };
      }),
  );
  files.sort((left, right) => right.timestampMs - left.timestampMs);
  const cutoff = Date.now() - maxAgeDays * 86_400_000;
  const removed: string[] = [];
  const preserved: string[] = [];
  let unprotectedKept = 0;

  for (const entry of files) {
    if (entry.id && protectedIds.has(entry.id)) {
      preserved.push(entry.id);
      continue;
    }
    const overCount = unprotectedKept >= keep;
    const tooOld = entry.timestampMs < cutoff;
    if (overCount || tooOld) {
      await rm(entry.path, { force: true });
      removed.push(entry.path);
    } else {
      unprotectedKept += 1;
    }
  }

  return { removed, preserved };
}

async function readReferencedSessionIds(directory: string): Promise<Set<string>> {
  const names = await readdir(directory).catch(() => [] as string[]);
  const ids = new Set<string>();
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    try {
      const value = JSON.parse(await readFile(join(directory, name), "utf8")) as Partial<ReceiptIr>;
      if (typeof value.sessionId === "string") ids.add(value.sessionId);
    } catch {
      // Corrupt receipts are handled by normal state inspection and do not protect a session.
    }
  }
  return ids;
}

async function readStateMetadata(filePath: string): Promise<{
  id?: string;
  timestampMs?: number;
}> {
  try {
    const value = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
    const timestamp = typeof value.updatedAt === "string"
      ? value.updatedAt
      : typeof value.startedAt === "string"
        ? value.startedAt
        : undefined;
    return {
      ...(typeof value.id === "string" ? { id: value.id } : {}),
      ...(typeof timestamp === "string" && !Number.isNaN(Date.parse(timestamp))
        ? { timestampMs: Date.parse(timestamp) }
        : {}),
    };
  } catch {
    return {};
  }
}
