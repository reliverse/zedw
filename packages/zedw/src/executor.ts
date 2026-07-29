import { createInterface } from "node:readline/promises";
import { ZedwError } from "./errors.ts";
import { createReceipt, saveReceipt, saveSession } from "./sessions.ts";
import type { OpenOperation, OpenPlanIr, ReceiptIr, SessionState } from "./types.ts";

export interface ExecuteOptions {
  assumeYes?: boolean;
  delayMs: number;
  session: SessionState;
  sotPath: string;
  hiddenProjectIds?: Set<string>;
}

export async function executeOpenPlan(
  plan: OpenPlanIr,
  options: ExecuteOptions,
): Promise<ReceiptIr> {
  const receipt = createReceipt(plan, options.session.id);
  try {
    await confirmGuards(plan.operations, options);
    for (const [index, operation] of plan.operations.entries()) {
      try {
        const child = Bun.spawn({
          cmd: operation.argv,
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        });
        const exitCode = await child.exited;
        receipt.operations.push({
          projectId: operation.projectId,
          projectLabel: operation.projectLabel,
          exitCode,
          status: exitCode === 0 ? "opened" : "failed",
          ...(exitCode === 0
            ? {}
            : {
                failure: {
                  code: "PROCESS_EXIT_NONZERO",
                  message: `Command exited with code ${exitCode}.`,
                  command: operation.argv,
                },
              }),
        });
      } catch (error) {
        receipt.operations.push({
          projectId: operation.projectId,
          projectLabel: operation.projectLabel,
          status: "failed",
          failure: {
            code: "PROCESS_SPAWN_FAILED",
            message: error instanceof Error ? error.message : String(error),
            command: operation.argv,
          },
        });
      }
      if (index < plan.operations.length - 1 && options.delayMs > 0) {
        await Bun.sleep(options.delayMs);
      }
    }
    receipt.status = calculateReceiptStatus(receipt);
  } catch (error) {
    const failure = {
      code: error instanceof ZedwError ? error.code : "EXECUTION_CANCELLED",
      message: error instanceof Error ? error.message : String(error),
    };
    receipt.status = "cancelled";
    receipt.failure = failure;
    const completedIds = new Set(receipt.operations.map((entry) => entry.projectId));
    for (const operation of plan.operations) {
      if (completedIds.has(operation.projectId)) continue;
      receipt.operations.push({
        projectId: operation.projectId,
        projectLabel: operation.projectLabel,
        status: "skipped",
        failure: { code: "GUARD_CANCELLED", message: failure.message },
      });
    }
  }
  receipt.finishedAt = new Date().toISOString();
  await saveSession(options.sotPath, options.session);
  await saveReceipt(options.sotPath, receipt);
  return receipt;
}

export function receiptHasBlockingFailure(receipt: ReceiptIr): boolean {
  if (receipt.status === "failed" || receipt.status === "cancelled") return true;
  return receipt.operations.some((operation) =>
    operation.status === "failed" ||
    (operation.status === "skipped" && operation.failure?.code !== "NO_LOCATION_FOR_HOST")
  );
}

function calculateReceiptStatus(receipt: ReceiptIr): ReceiptIr["status"] {
  const opened = receipt.operations.filter((entry) => entry.status === "opened").length;
  const failedOrSkipped = receipt.operations.length - opened;
  if (failedOrSkipped === 0 && opened > 0) return "succeeded";
  if (opened === 0) return "failed";
  return "partial";
}

async function confirmGuards(
  operations: OpenOperation[],
  options: ExecuteOptions,
): Promise<void> {
  const hidden = options.hiddenProjectIds ?? new Set<string>();
  const checks = operations.map((operation) => ({
    operation,
    hiddenLocked:
      hidden.has(operation.projectId) &&
      !options.session.unlockedHiddenProjectIds.includes(operation.projectId),
    guardNeeded: needsGuardConfirmation(operation, options.session),
  })).filter((entry) => entry.hiddenLocked || entry.guardNeeded);

  if (checks.length === 0) return;
  if (options.assumeYes) {
    for (const check of checks) acknowledge(check.operation, check.hiddenLocked, options.session);
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new ZedwError(
      "CONFIRMATION_REQUIRED",
      "Guard confirmation requires an interactive terminal. Remove --confirm or pass --yes.",
    );
  }

  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const check of checks) {
      const operation = check.operation;
      const typed =
        check.hiddenLocked ||
        operation.guard.level === "danger" ||
        typeof operation.guard.confirmation === "object";
      if (typed) {
        const answer = await prompt.question(
          `${operation.guard.level.toUpperCase()} ${operation.projectLabel} (${operation.projectId})\n` +
          `Type ${operation.projectId} to continue: `,
        );
        if (answer.trim() !== operation.projectId) {
          throw new ZedwError(
            "CONFIRMATION_REJECTED",
            `Opening ${operation.projectId} was cancelled.`,
          );
        }
      } else {
        const answer = await prompt.question(
          `Open careful project ${operation.projectLabel} (${operation.projectId})? [y/N] `,
        );
        if (!/^(?:y|yes)$/iu.test(answer.trim())) {
          throw new ZedwError(
            "CONFIRMATION_REJECTED",
            `Opening ${operation.projectId} was cancelled.`,
          );
        }
      }
      acknowledge(operation, check.hiddenLocked, options.session);
    }
  } finally {
    prompt.close();
  }
}

function needsGuardConfirmation(operation: OpenOperation, session: SessionState): boolean {
  if (operation.guard.confirmation === "none") return false;
  if (operation.guard.confirmation === "once-per-session") {
    return !session.confirmedProjectIds.includes(operation.projectId);
  }
  return true;
}

function acknowledge(
  operation: OpenOperation,
  hiddenLocked: boolean,
  session: SessionState,
): void {
  if (
    operation.guard.confirmation === "once-per-session" &&
    !session.confirmedProjectIds.includes(operation.projectId)
  ) {
    session.confirmedProjectIds.push(operation.projectId);
  }
  if (hiddenLocked && !session.unlockedHiddenProjectIds.includes(operation.projectId)) {
    session.unlockedHiddenProjectIds.push(operation.projectId);
  }
}
