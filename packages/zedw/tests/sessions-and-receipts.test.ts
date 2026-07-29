import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeOpenPlan, receiptHasBlockingFailure } from "../src/executor.ts";
import { createSession, findReceipt, listRecentReceipts, loadSession } from "../src/sessions.ts";
import type { OpenPlanIr, ReceiptIr } from "../src/types.ts";
import { OPEN_PLAN_SCHEMA } from "../src/types.ts";

function plan(commands: Array<{ id: string; command: string; level?: "normal" | "careful" | "danger" }>): OpenPlanIr {
  return {
    schema: OPEN_PLAN_SCHEMA,
    request: { kind: "selection", tokens: commands.map((entry) => entry.id) },
    host: { id: "test", platform: "linux", hostname: "test" },
    operations: commands.map((entry) => ({
      projectId: entry.id,
      projectLabel: entry.id,
      provider: "zed-cli",
      behavior: "new-window",
      target: "/tmp",
      argv: [entry.command],
      guard: {
        confirmation: entry.level === "careful" ? "once-per-session" : entry.level === "danger" ? { kind: "typed-project-id" } : "none",
        level: entry.level ?? "normal",
        required: entry.level !== undefined,
      },
    })),
    skipped: [],
  };
}

describe("sessions and receipts", () => {
  test("stores partial structured failures and recent receipts", async () => {
    const sot = await mkdtemp(join(tmpdir(), "zedw-receipt-"));
    try {
      const session = await createSession(sot);
      const receipt = await executeOpenPlan(plan([{ id: "ok", command: "/bin/true" }, { id: "bad", command: "/bin/false" }]), { delayMs: 0, session, sotPath: sot });
      expect(receipt.schema).toBe("zedw.receipt.v0");
      expect(receipt.status).toBe("partial");
      expect(receiptHasBlockingFailure(receipt)).toBe(true);
      expect(receipt.operations[1]?.failure?.code).toBe("PROCESS_EXIT_NONZERO");
      expect((await listRecentReceipts(sot, 1))[0]?.receipt.id).toBe(receipt.id);
      expect((await findReceipt(sot, "latest")).id).toBe(receipt.id);
    } finally { await rm(sot, { recursive: true, force: true }); }
  });

  test("persists careful confirmation and hidden unlock per session", async () => {
    const sot = await mkdtemp(join(tmpdir(), "zedw-session-"));
    try {
      const session = await createSession(sot);
      const first = await executeOpenPlan(plan([{ id: "secret", command: "/bin/true", level: "careful" }]), { assumeYes: true, delayMs: 0, session, sotPath: sot, hiddenProjectIds: new Set(["secret"]) });
      expect(first.status).toBe("succeeded");
      const stored = await loadSession(sot, session.id);
      expect(stored.confirmedProjectIds).toContain("secret");
      expect(stored.unlockedHiddenProjectIds).toContain("secret");
      const second = await executeOpenPlan(plan([{ id: "secret", command: "/bin/true", level: "careful" }]), { delayMs: 0, session: stored, sotPath: sot, hiddenProjectIds: new Set(["secret"]) });
      expect(second.status).toBe("succeeded");
    } finally { await rm(sot, { recursive: true, force: true }); }
  });

  test("captures spawn failures without losing the receipt", async () => {
    const sot = await mkdtemp(join(tmpdir(), "zedw-spawn-"));
    try {
      const session = await createSession(sot);
      const receipt = await executeOpenPlan(plan([{ id: "missing", command: "/definitely/missing/zedw-command" }]), { delayMs: 0, session, sotPath: sot });
      expect(receipt.status).toBe("failed");
      expect(receipt.operations[0]?.failure?.code).toBe("PROCESS_SPAWN_FAILED");
    } finally { await rm(sot, { recursive: true, force: true }); }
  });
  test("turns a host-unavailable plan into a structured failed receipt", async () => {
    const sot = await mkdtemp(join(tmpdir(), "zedw-skipped-plan-"));
    try {
      const session = await createSession(sot);
      const skippedPlan: OpenPlanIr = {
        schema: OPEN_PLAN_SCHEMA,
        request: { kind: "selection", tokens: ["windows-only"] },
        host: { id: "linux", platform: "linux", hostname: "linux" },
        operations: [],
        skipped: [{
          projectId: "windows-only",
          projectLabel: "Windows Only",
          failure: { code: "NO_LOCATION_FOR_HOST", message: "Unavailable on Linux." },
        }],
      };
      const receipt = await executeOpenPlan(skippedPlan, { delayMs: 0, session, sotPath: sot });
      expect(receipt.status).toBe("failed");
      expect(receiptHasBlockingFailure(receipt)).toBe(true);
      expect(receipt.operations[0]).toMatchObject({
        projectId: "windows-only",
        status: "skipped",
        failure: { code: "NO_LOCATION_FOR_HOST" },
      });
    } finally {
      await rm(sot, { recursive: true, force: true });
    }
  });


  test("treats an expected host-only skip as a non-blocking partial open", () => {
    const receipt: ReceiptIr = {
      schema: "zedw.receipt.v0",
      id: "receipt-host-skip",
      sessionId: "session-host-skip",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      status: "partial",
      request: { kind: "preset", id: "full" },
      host: { id: "linux-mint", platform: "linux", hostname: "mint" },
      operations: [
        { projectId: "api", projectLabel: "API", status: "opened", exitCode: 0 },
        {
          projectId: "windows-tooling",
          projectLabel: "Windows Tooling",
          status: "skipped",
          failure: { code: "NO_LOCATION_FOR_HOST", message: "Windows-only project." },
        },
      ],
    };
    expect(receiptHasBlockingFailure(receipt)).toBe(false);
  });

});
