import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { ZedwError } from "./errors.ts";
import type {
  OpenRequest,
  ProjectDefinition,
  ReceiptIr,
  RegistryIr,
  SessionState,
} from "./types.ts";

export interface TerminalUiOptions {
  showHidden?: boolean;
  session?: SessionState;
}

export type TerminalUiCommand =
  | { kind: "cleanup" }
  | { kind: "help" }
  | { kind: "open"; request: OpenRequest }
  | { kind: "quit" }
  | { kind: "receipt" }
  | { kind: "recent" }
  | { kind: "retry" }
  | { kind: "session" }
  | { kind: "toggle-hidden" };

export async function promptForUiCommand(
  registry: RegistryIr,
  options: TerminalUiOptions = {},
): Promise<TerminalUiCommand> {
  assertInteractiveTerminal();
  const unlocked = new Set(options.session?.unlockedHiddenProjectIds ?? []);
  const projects = registry.projects.filter((project) =>
    options.showHidden ||
    project.guard?.visibility !== "hidden" ||
    unlocked.has(project.id)
  );

  console.log("\nZed Workspaces");
  if (options.session) console.log(`Session: ${options.session.id}`);
  console.log(`Hidden projects: ${options.showHidden ? "shown" : "hidden"}`);
  console.log("\nProjects");
  for (const project of projects) console.log(formatProject(project, unlocked));
  if (projects.length === 0) console.log("  No visible projects.");

  console.log("\nPresets");
  for (const preset of registry.presets) {
    const label = preset.label ?? preset.id;
    const count = preset.projects.includes("*") ? registry.projects.length : preset.projects.length;
    console.log(`  @${preset.id.padEnd(12)} ${label} (${count} project${count === 1 ? "" : "s"})`);
  }

  console.log("\nEnter ids/keys, @preset, or a command:");
  console.log("  :recent  :receipt  :retry  :hidden  :session  :cleanup  :help  :quit");
  const input = (await promptLine("> ")).trim();
  if (input === "" || input === ":quit" || input === ":q") return { kind: "quit" };

  const actions: Record<string, TerminalUiCommand["kind"]> = {
    ":cleanup": "cleanup",
    ":help": "help",
    ":hidden": "toggle-hidden",
    ":receipt": "receipt",
    ":recent": "recent",
    ":retry": "retry",
    ":session": "session",
  };
  const action = actions[input];
  if (action) return { kind: action } as TerminalUiCommand;
  if (input.startsWith(":")) {
    throw new ZedwError("UNKNOWN_UI_COMMAND", `Unknown UI command: ${input}.`);
  }
  if (input.startsWith("@")) {
    const id = input.slice(1).trim();
    if (!id || /\s/u.test(id)) {
      throw new ZedwError(
        "INVALID_UI_SELECTION",
        "A preset selection must be a single @preset token.",
      );
    }
    return { kind: "open", request: { kind: "preset", id } };
  }
  return {
    kind: "open",
    request: { kind: "selection", tokens: input.split(/[\s,]+/u).filter(Boolean) },
  };
}

export async function promptForReceiptToken(
  rows: ReceiptIr[],
  label = "Choose receipt number/id (empty cancels): ",
): Promise<string | undefined> {
  assertInteractiveTerminal();
  if (rows.length === 0) {
    console.log("No matching receipts.");
    return undefined;
  }
  console.log("\nRecent receipts");
  rows.forEach((row, index) => {
    const failed = row.operations.filter((entry) => entry.status === "failed").length;
    const skipped = row.operations.filter((entry) => entry.status === "skipped").length;
    console.log(
      `  ${String(index + 1).padStart(2)}  ${row.status.padEnd(9)} ` +
      `${formatTimestamp(row.startedAt)}  failed=${failed} skipped=${skipped}  ${row.id}`,
    );
  });
  const answer = (await promptLine(label)).trim();
  if (!answer) return undefined;
  const index = Number(answer);
  return Number.isInteger(index) && index >= 1 && index <= rows.length
    ? rows[index - 1]?.id
    : answer;
}

export async function confirmAction(question: string): Promise<boolean> {
  assertInteractiveTerminal();
  return /^(?:y|yes)$/iu.test((await promptLine(`${question} [y/N] `)).trim());
}

export async function pauseForInput(): Promise<void> {
  if (!stdin.isTTY || !stdout.isTTY) return;
  await promptLine("Press Enter to continue...");
}

export function printUiHelp(): void {
  console.log(`\nUI commands\n  :recent   show recent open receipts\n  :receipt  inspect one receipt\n  :retry    retry failed projects from a receipt\n  :hidden   show or hide hidden projects\n  :session  show current session state\n  :cleanup  remove old runtime state\n  :quit     close the picker\n\nSelections\n  1 2 9             project keys\n  api web           project ids\n  @main             preset\n`);
}

function formatProject(project: ProjectDefinition, unlocked: Set<string>): string {
  const key = project.key === undefined ? "-" : String(project.key);
  const level = project.guard?.level ?? "normal";
  const hidden = project.guard?.visibility === "hidden"
    ? unlocked.has(project.id) ? ", unlocked" : ", hidden"
    : "";
  return `  ${key.padStart(2)}  ${project.id.padEnd(14)} ${project.label} [${level}${hidden}]`;
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function assertInteractiveTerminal(): void {
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new ZedwError("INTERACTIVE_TERMINAL_REQUIRED", "This command requires an interactive terminal.");
  }
}

async function promptLine(label: string): Promise<string> {
  const readline = createInterface({ input: stdin, output: stdout });
  try {
    return await readline.question(label);
  } finally {
    readline.close();
  }
}
