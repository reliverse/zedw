import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ZedwError } from "./errors.ts";
import type { OpenPlanIr, ReceiptIr, SessionState } from "./types.ts";
import { RECEIPT_SCHEMA, SESSION_SCHEMA } from "./types.ts";
import { isRecord } from "./util.ts";

const SAFE_STATE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function sessionsDir(sotPath: string): string { return join(sotPath, "sessions"); }
function receiptsDir(sotPath: string): string { return join(sotPath, "receipts"); }

export async function createSession(sotPath: string): Promise<SessionState> {
  const now = new Date().toISOString();
  const session: SessionState = {
    schema: SESSION_SCHEMA,
    id: randomUUID(),
    createdAt: now,
    updatedAt: now,
    confirmedProjectIds: [],
    unlockedHiddenProjectIds: [],
  };
  await saveSession(sotPath, session);
  return session;
}

export async function loadSession(sotPath: string, id: string): Promise<SessionState> {
  assertSafeStateId(id, "session");
  const filePath = join(sessionsDir(sotPath), `${id}.json`);
  try {
    return parseSession(JSON.parse(await readFile(filePath, "utf8")), filePath);
  } catch (error) {
    if (error instanceof ZedwError) throw error;
    throw new ZedwError("SESSION_NOT_FOUND", `Session not found: ${id}.`, { cause: error });
  }
}

export async function tryLoadSession(sotPath: string, id: string): Promise<SessionState | undefined> {
  try {
    return await loadSession(sotPath, id);
  } catch (error) {
    if (
      error instanceof ZedwError &&
      ["SESSION_NOT_FOUND", "INVALID_SESSION", "INVALID_RUNTIME_STATE"].includes(error.code)
    ) {
      return undefined;
    }
    throw error;
  }
}

export async function saveSession(sotPath: string, session: SessionState): Promise<void> {
  assertSafeStateId(session.id, "session");
  session.updatedAt = new Date().toISOString();
  await writeJsonAtomic(join(sessionsDir(sotPath), `${session.id}.json`), session);
}

export function createReceipt(plan: OpenPlanIr, sessionId: string): ReceiptIr {
  assertSafeStateId(sessionId, "session");
  return {
    schema: RECEIPT_SCHEMA,
    id: randomUUID(),
    sessionId,
    startedAt: new Date().toISOString(),
    status: "running",
    request: plan.request,
    host: plan.host,
    operations: plan.skipped.map((entry) => ({
      projectId: entry.projectId,
      projectLabel: entry.projectLabel,
      status: "skipped",
      failure: entry.failure,
    })),
  };
}

export async function saveReceipt(sotPath: string, receipt: ReceiptIr): Promise<string> {
  assertSafeStateId(receipt.id, "receipt");
  const filePath = join(
    receiptsDir(sotPath),
    `${receipt.startedAt.replaceAll(":", "-")}_${receipt.id}.json`,
  );
  await writeJsonAtomic(filePath, receipt);
  return filePath;
}

export async function listRecentReceipts(
  sotPath: string,
  limit = 10,
): Promise<Array<{ path: string; receipt: ReceiptIr }>> {
  assertPositiveInteger(limit, "limit");
  const all = await listAllReceipts(sotPath);
  return all.slice(0, limit);
}

export async function listAllReceipts(
  sotPath: string,
): Promise<Array<{ path: string; receipt: ReceiptIr }>> {
  await mkdir(receiptsDir(sotPath), { recursive: true });
  const names = (await readdir(receiptsDir(sotPath)))
    .filter((name) => name.endsWith(".json"));
  const rows: Array<{ path: string; receipt: ReceiptIr }> = [];
  for (const name of names) {
    const filePath = join(receiptsDir(sotPath), name);
    try {
      const receipt = parseReceipt(JSON.parse(await readFile(filePath, "utf8")), filePath);
      rows.push({ path: filePath, receipt });
    } catch {
      // Corrupt runtime state should not make healthy receipts unreachable.
    }
  }
  return rows.sort((left, right) =>
    right.receipt.startedAt.localeCompare(left.receipt.startedAt) ||
    right.receipt.id.localeCompare(left.receipt.id)
  );
}

export async function findReceipt(sotPath: string, token = "latest"): Promise<ReceiptIr> {
  const all = await listAllReceipts(sotPath);
  const found = token === "latest"
    ? all[0]
    : all.find(({ receipt }) => receipt.id === token || receipt.sessionId === token);
  if (!found) throw new ZedwError("RECEIPT_NOT_FOUND", `Receipt not found: ${token}.`);
  return found.receipt;
}

export async function listRecentSessions(sotPath: string, limit = 10): Promise<SessionState[]> {
  assertPositiveInteger(limit, "limit");
  await mkdir(sessionsDir(sotPath), { recursive: true });
  const names = (await readdir(sessionsDir(sotPath))).filter((name) => name.endsWith(".json"));
  const sessions: SessionState[] = [];
  for (const name of names) {
    const filePath = join(sessionsDir(sotPath), name);
    try {
      sessions.push(parseSession(JSON.parse(await readFile(filePath, "utf8")), filePath));
    } catch {
      // Keep listing useful even if one local state file was interrupted or edited.
    }
  }
  return sessions
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, limit);
}

export async function countCorruptRuntimeFiles(sotPath: string): Promise<{
  corruptReceipts: number;
  corruptSessions: number;
}> {
  return {
    corruptReceipts: await countCorrupt(receiptsDir(sotPath), parseReceipt),
    corruptSessions: await countCorrupt(sessionsDir(sotPath), parseSession),
  };
}

function parseSession(value: unknown, source: string): SessionState {
  if (!isRecord(value) || value.schema !== SESSION_SCHEMA) {
    throw new ZedwError("INVALID_SESSION", `${source} is not a ${SESSION_SCHEMA} document.`);
  }
  const id = requireSafeString(value.id, `${source}.id`);
  const createdAt = requireDateString(value.createdAt, `${source}.createdAt`);
  const updatedAt = requireDateString(value.updatedAt, `${source}.updatedAt`);
  return {
    schema: SESSION_SCHEMA,
    id,
    createdAt,
    updatedAt,
    confirmedProjectIds: requireStringArray(value.confirmedProjectIds, `${source}.confirmedProjectIds`),
    unlockedHiddenProjectIds: requireStringArray(
      value.unlockedHiddenProjectIds,
      `${source}.unlockedHiddenProjectIds`,
    ),
  };
}

function parseReceipt(value: unknown, source: string): ReceiptIr {
  if (!isRecord(value) || value.schema !== RECEIPT_SCHEMA) {
    throw new ZedwError("INVALID_RECEIPT", `${source} is not a ${RECEIPT_SCHEMA} document.`);
  }
  const id = requireSafeString(value.id, `${source}.id`);
  const sessionId = requireSafeString(value.sessionId, `${source}.sessionId`);
  const startedAt = requireDateString(value.startedAt, `${source}.startedAt`);
  const finishedAt = value.finishedAt === undefined
    ? undefined
    : requireDateString(value.finishedAt, `${source}.finishedAt`);
  const status = requireEnum(
    value.status,
    ["cancelled", "failed", "partial", "running", "succeeded"] as const,
    `${source}.status`,
  );
  const request = parseOpenRequest(value.request, `${source}.request`);
  const host = parseRuntimeHost(value.host, `${source}.host`);
  if (!Array.isArray(value.operations)) {
    throw new ZedwError("INVALID_RECEIPT", `${source}.operations must be an array.`);
  }
  const operations = value.operations.map((operation, index) =>
    parseReceiptOperation(operation, `${source}.operations[${index}]`)
  );
  const failure = value.failure === undefined
    ? undefined
    : parseFailure(value.failure, `${source}.failure`);

  return {
    schema: RECEIPT_SCHEMA,
    id,
    sessionId,
    startedAt,
    ...(finishedAt ? { finishedAt } : {}),
    status,
    request,
    host,
    operations,
    ...(failure ? { failure } : {}),
  };
}

function parseOpenRequest(value: unknown, source: string): ReceiptIr["request"] {
  if (!isRecord(value)) {
    throw new ZedwError("INVALID_RECEIPT", `${source} must be an object.`);
  }
  if (value.kind === "preset") {
    return { kind: "preset", id: requireSafeString(value.id, `${source}.id`) };
  }
  if (value.kind === "selection") {
    return {
      kind: "selection",
      tokens: requireStringArray(value.tokens, `${source}.tokens`),
    };
  }
  throw new ZedwError("INVALID_RECEIPT", `${source}.kind is invalid.`);
}

function parseRuntimeHost(value: unknown, source: string): ReceiptIr["host"] {
  if (!isRecord(value)) {
    throw new ZedwError("INVALID_RECEIPT", `${source} must be an object.`);
  }
  const platform = requireEnum(
    value.platform,
    ["darwin", "linux", "windows"] as const,
    `${source}.platform`,
  );
  return {
    id: requireSafeString(value.id, `${source}.id`),
    platform,
    hostname: requireNonEmptyRuntimeString(value.hostname, `${source}.hostname`),
    ...(value.zedCommand === undefined
      ? {}
      : { zedCommand: requireNonEmptyRuntimeString(value.zedCommand, `${source}.zedCommand`) }),
  };
}

function parseReceiptOperation(
  value: unknown,
  source: string,
): ReceiptIr["operations"][number] {
  if (!isRecord(value)) {
    throw new ZedwError("INVALID_RECEIPT", `${source} must be an object.`);
  }
  const exitCode = value.exitCode;
  if (exitCode !== undefined && !Number.isInteger(exitCode)) {
    throw new ZedwError("INVALID_RECEIPT", `${source}.exitCode must be an integer.`);
  }
  const failure = value.failure === undefined
    ? undefined
    : parseFailure(value.failure, `${source}.failure`);
  return {
    projectId: requireSafeString(value.projectId, `${source}.projectId`),
    projectLabel: requireNonEmptyRuntimeString(value.projectLabel, `${source}.projectLabel`),
    status: requireEnum(
      value.status,
      ["failed", "opened", "skipped"] as const,
      `${source}.status`,
    ),
    ...(exitCode === undefined ? {} : { exitCode: Number(exitCode) }),
    ...(failure ? { failure } : {}),
  };
}

function parseFailure(value: unknown, source: string): NonNullable<ReceiptIr["failure"]> {
  if (!isRecord(value)) {
    throw new ZedwError("INVALID_RECEIPT", `${source} must be an object.`);
  }
  const command = value.command === undefined
    ? undefined
    : requireStringArray(value.command, `${source}.command`);
  return {
    code: requireNonEmptyRuntimeString(value.code, `${source}.code`),
    message: requireNonEmptyRuntimeString(value.message, `${source}.message`),
    ...(command ? { command } : {}),
  };
}

function requireEnum<const Values extends readonly string[]>(
  value: unknown,
  values: Values,
  label: string,
): Values[number] {
  if (typeof value !== "string" || !values.includes(value)) {
    throw new ZedwError("INVALID_RUNTIME_STATE", `${label} is invalid.`);
  }
  return value as Values[number];
}

function requireNonEmptyRuntimeString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ZedwError("INVALID_RUNTIME_STATE", `${label} must be a non-empty string.`);
  }
  return value;
}

function requireSafeString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new ZedwError("INVALID_RUNTIME_STATE", `${label} must be a string.`);
  assertSafeStateId(value, label);
  return value;
}

function requireDateString(value: unknown, label: string): string {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new ZedwError("INVALID_RUNTIME_STATE", `${label} must be an ISO date string.`);
  }
  return value;
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new ZedwError("INVALID_RUNTIME_STATE", `${label} must be an array of strings.`);
  }
  return [...new Set(value)];
}

function assertSafeStateId(value: string, label: string): void {
  if (!SAFE_STATE_ID.test(value) || basename(value) !== value) {
    throw new ZedwError("INVALID_STATE_ID", `Invalid ${label} id: ${value}.`);
  }
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new ZedwError("INVALID_NUMBER", `${label} must be a positive integer.`);
  }
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
    await rename(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function countCorrupt<T>(
  directory: string,
  parser: (value: unknown, source: string) => T,
): Promise<number> {
  const names = await readdir(directory).catch(() => [] as string[]);
  let corrupt = 0;
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    const filePath = join(directory, name);
    try {
      parser(JSON.parse(await readFile(filePath, "utf8")), filePath);
    } catch {
      corrupt += 1;
    }
  }
  return corrupt;
}
