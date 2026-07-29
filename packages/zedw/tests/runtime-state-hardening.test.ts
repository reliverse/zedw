import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupRuntimeState } from "../src/retention.ts";
import {
  createSession,
  findReceipt,
  listAllReceipts,
  loadSession,
  saveReceipt,
  tryLoadSession,
} from "../src/sessions.ts";
import type { ReceiptIr } from "../src/types.ts";

function receipt(id: string, sessionId: string, startedAt: string): ReceiptIr {
  return {
    schema: "zedw.receipt.v0",
    id,
    sessionId,
    startedAt,
    finishedAt: startedAt,
    status: "failed",
    request: { kind: "selection", tokens: ["x"] },
    host: { id: "test", platform: "linux", hostname: "test" },
    operations: [
      {
        projectId: "x",
        projectLabel: "X",
        status: "failed",
        failure: { code: "TEST", message: "failed" },
      },
    ],
  };
}

describe("runtime state hardening", () => {
  test("finds receipts across large receipt directories", async () => {
    const sot = await mkdtemp(join(tmpdir(), "zedw-many-receipts-"));
    try {
      for (let index = 0; index < 105; index += 1) {
        const id = `receipt-${String(index).padStart(3, "0")}`;
        await saveReceipt(sot, receipt(id, "session-1", new Date(1_700_000_000_000 + index * 1000).toISOString()));
      }
      expect((await findReceipt(sot, "receipt-000")).id).toBe("receipt-000");
      expect(await listAllReceipts(sot)).toHaveLength(105);
    } finally {
      await rm(sot, { recursive: true, force: true });
    }
  });

  test("preserves sessions referenced by retained receipts", async () => {
    const sot = await mkdtemp(join(tmpdir(), "zedw-retention-links-"));
    try {
      const linked = await createSession(sot);
      const unlinked = await createSession(sot);
      await saveReceipt(sot, receipt("receipt-linked", linked.id, new Date().toISOString()));
      const old = new Date(1_000);
      await utimes(join(sot, "sessions", `${linked.id}.json`), old, old);
      await utimes(join(sot, "sessions", `${unlinked.id}.json`), old, old);

      const result = await cleanupRuntimeState(sot, {
        maxReceipts: 10,
        maxSessions: 0,
        maxAgeDays: 99999,
      });
      expect(result.preservedReferencedSessions).toContain(linked.id);
      expect(await loadSession(sot, linked.id)).toBeDefined();
      expect(result.removedSessions.some((path) => path.endsWith(`${unlinked.id}.json`))).toBe(true);
    } finally {
      await rm(sot, { recursive: true, force: true });
    }
  });

  test("keeps an explicitly active session during aggressive cleanup", async () => {
    const sot = await mkdtemp(join(tmpdir(), "zedw-active-session-"));
    try {
      const active = await createSession(sot);
      const other = await createSession(sot);
      const old = new Date(1_000);
      await utimes(join(sot, "sessions", `${active.id}.json`), old, old);
      await utimes(join(sot, "sessions", `${other.id}.json`), old, old);

      const result = await cleanupRuntimeState(
        sot,
        { maxReceipts: 0, maxSessions: 0, maxAgeDays: 0 },
        [active.id],
      );
      expect(result.preservedReferencedSessions).toContain(active.id);
      expect(await loadSession(sot, active.id)).toBeDefined();
      expect(result.removedSessions.some((path) => path.endsWith(`${other.id}.json`))).toBe(true);
    } finally {
      await rm(sot, { recursive: true, force: true });
    }
  });

  test("ignores a semantically corrupt receipt while keeping healthy history usable", async () => {
    const sot = await mkdtemp(join(tmpdir(), "zedw-invalid-receipt-"));
    try {
      await mkdir(join(sot, "receipts"), { recursive: true });
      const invalid = receipt("invalid", "session-1", new Date().toISOString()) as unknown as Record<string, unknown>;
      invalid.operations = [{ projectId: "x", status: "exploded" }];
      await writeFile(join(sot, "receipts", "invalid.json"), JSON.stringify(invalid));
      await saveReceipt(sot, receipt("healthy", "session-1", new Date().toISOString()));
      expect((await findReceipt(sot, "latest")).id).toBe("healthy");
      expect(await listAllReceipts(sot)).toHaveLength(1);
    } finally {
      await rm(sot, { recursive: true, force: true });
    }
  });

  test("ignores a corrupt receipt while keeping healthy history usable", async () => {
    const sot = await mkdtemp(join(tmpdir(), "zedw-corrupt-state-"));
    try {
      await mkdir(join(sot, "receipts"), { recursive: true });
      await writeFile(join(sot, "receipts", "broken.json"), "{not-json");
      await saveReceipt(sot, receipt("healthy", "session-1", new Date().toISOString()));
      expect((await findReceipt(sot, "latest")).id).toBe("healthy");
      expect(await readFile(join(sot, "receipts", "broken.json"), "utf8")).toBe("{not-json");
    } finally {
      await rm(sot, { recursive: true, force: true });
    }
  });

  test("treats a corrupt prior session as unavailable for retry recovery", async () => {
    const sot = await mkdtemp(join(tmpdir(), "zedw-corrupt-session-"));
    try {
      await mkdir(join(sot, "sessions"), { recursive: true });
      await writeFile(join(sot, "sessions", "broken-session.json"), "{not-json");
      expect(await tryLoadSession(sot, "broken-session")).toBeUndefined();
    } finally {
      await rm(sot, { recursive: true, force: true });
    }
  });

  test("rejects path-like session ids", async () => {
    const sot = await mkdtemp(join(tmpdir(), "zedw-session-id-"));
    try {
      await expect(loadSession(sot, "../../escape")).rejects.toMatchObject({ code: "INVALID_STATE_ID" });
    } finally {
      await rm(sot, { recursive: true, force: true });
    }
  });
});
