#!/usr/bin/env bun
import { resolve } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { runDoctor } from "./doctor.ts";
import { ZedwError } from "./errors.ts";
import { executeOpenPlan, receiptHasBlockingFailure } from "./executor.ts";
import { installDesktopEntries } from "./freedesktop.ts";

import { createOpenPlan, resolveRuntimeHost } from "./planner.ts";
import { cleanupRuntimeState } from "./retention.ts";
import {
  createSession,
  findReceipt,
  listRecentReceipts,
  listRecentSessions,
  loadSession,
  tryLoadSession,
} from "./sessions.ts";
import {
  compileRegistryFile,
  getBootstrapConfigPath,
  loadRegistry,
  resolveSotPath,
  writeBootstrapSot,
} from "./sot.ts";
import {
  confirmAction,
  pauseForInput,
  printUiHelp,
  promptForReceiptToken,
  promptForUiCommand,
  type TerminalUiCommand,
} from "./terminal-ui.ts";
import type { OpenPlanIr, OpenRequest, ReceiptIr, RegistryIr, SessionState } from "./types.ts";
import { installWindowsBridge } from "./windows.ts";
import { resolveZedCommand } from "./zed-cli.ts";

const VERSION = packageJson.version;
type UiAction = "cleanup" | "receipt" | "recent" | "retry" | "session";

interface CliOptions {
  confirm: boolean;
  desktopDirectory?: string;
  dryRun: boolean;

  hostId?: string;
  interactive: boolean;
  json: boolean;
  launcherCommand?: string;
  limit: number;
  maxAgeDays?: number;
  maxReceipts?: number;
  maxSessions?: number;
  outputDirectory?: string;
  positional: string[];
  sessionId?: string;
  showHidden: boolean;
  sot?: string;

  uiAction?: UiAction;
  yes: boolean;
  zedCommand?: string;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const [command = "help", ...rest] = options.positional;

  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }
  if (command === "version" || command === "--version" || command === "-v") {
    console.log(`zedw ${VERSION}`);
    return;
  }

  if (command === "config") {
    await runConfig(rest, options);
    return;
  }

  const sotPath = await resolveSotPath(options.sot ? { explicit: options.sot } : {});

  if (command === "receipt") {
    const receipt = await findReceipt(sotPath, rest[0] ?? "latest");
    printValue(options.json, receipt, () => printReceipt(receipt));
    return;
  }
  if (command === "cleanup") {
    if (options.interactive && !(await confirmAction("Remove old Zedw receipts and sessions?"))) {
      console.log("Cleanup cancelled.");
      return;
    }
    const result = await runCleanup(sotPath, options);
    printValue(options.json, result, () => printCleanup(result));
    return;
  }
  if (command === "sessions") {
    if ((rest[0] ?? "recent") !== "recent") {
      throw new ZedwError("UNKNOWN_SESSIONS_COMMAND", `Unknown sessions command: ${rest[0]}.`);
    }
    const recent = await listRecentSessions(sotPath, options.limit);
    printValue(options.json, recent, () => printSessions(recent));
    return;
  }
  if (command === "recent") {
    const recent = await listRecentReceipts(sotPath, options.limit);
    printValue(
      options.json,
      recent.map(({ path, receipt }) => ({ path, ...receipt })),
      () => printRecent(recent.map(({ receipt }) => receipt)),
    );
    return;
  }

  const registry = await loadRegistry(sotPath);

  if (command === "retry") {
    await runRetry(registry, rest[0], options);
    return;
  }

  switch (command) {
    case "install": {
      const target = rest[0] ?? "desktop";
      if (target === "windows") {
        const result = await installWindowsBridge(registry, {
          sotPath,
          ...(options.outputDirectory ? { outputDirectory: options.outputDirectory } : {}),
          ...(options.launcherCommand ? { launcherCommand: options.launcherCommand } : {}),
        });
        printValue(options.json, result, () => {
          console.log(`Windows bridge: ${result.outputDirectory}`);
          result.files.forEach((file) => console.log(`  ${file}`));
          console.log(`Run: powershell -ExecutionPolicy Bypass -File "${result.shortcutInstaller}"`);
        });
        return;
      }
      if (target !== "desktop" && target !== "presets") {
        throw new ZedwError("UNKNOWN_INSTALL_TARGET", `Unknown install target: ${target}.`);
      }
      const result = await installDesktopEntries(registry, {
        ...(options.desktopDirectory ? { desktopDirectory: options.desktopDirectory } : {}),
        ...(options.launcherCommand ? { launcherCommand: options.launcherCommand } : {}),
        includeMainEntry: target === "desktop",
        includePresetLaunchers: true,
        sotPath,
      });
      printValue(options.json, result, () => {
        console.log(`Desktop entries: ${result.desktopDirectory}`);
        for (const file of result.files) console.log(`  ${file}`);
        if (result.removedStaleFiles.length > 0) {
          console.log(`Removed stale entries: ${result.removedStaleFiles.length}`);
        }
      });
      return;
    }
    case "ui":
      await runTerminalUi(registry, options);
      return;
    case "compile": {
      const output = await compileRegistryFile(registry);
      printValue(options.json, { schema: "zedw.compile-result.v0", output }, () => {
        console.log(`Compiled registry: ${output}`);
      });
      return;
    }
    case "doctor": {
      const result = await runDoctor(registry, {
        ...(options.hostId ? { hostId: options.hostId } : {}),
        ...(options.zedCommand ? { zedCommand: options.zedCommand } : {}),
      });
      printDoctor(result, options.json);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    case "list":
      runList(registry, rest, options.json);
      return;
    case "plan":
    case "open": {
      const request = parseOpenRequest(rest);
      await runOpenRequest(registry, request, options, command === "plan");
      return;
    }
    default:
      throw new ZedwError("UNKNOWN_COMMAND", `Unknown command: ${command}. Run 'zedw help'.`);
  }
}

async function runTerminalUi(registry: RegistryIr, options: CliOptions): Promise<void> {
  let session = options.sessionId
    ? await loadSession(registry.source.sotPath, options.sessionId)
    : await createSession(registry.source.sotPath);
  let showHidden = options.showHidden;
  let initialAction = options.uiAction;

  for (;;) {
    let command: TerminalUiCommand;
    try {
      command = initialAction
        ? { kind: initialAction }
        : await promptForUiCommand(registry, { showHidden, session });
      initialAction = undefined;

      switch (command.kind) {
        case "quit":
          console.log("Closed Zed Workspaces.");
          return;
        case "toggle-hidden":
          showHidden = !showHidden;
          continue;
        case "help":
          printUiHelp();
          await pauseForInput();
          continue;
        case "session":
          printSession(session);
          await pauseForInput();
          continue;
        case "recent": {
          const rows = await listRecentReceipts(registry.source.sotPath, options.limit);
          printRecent(rows.map(({ receipt }) => receipt));
          await pauseForInput();
          continue;
        }
        case "receipt": {
          const rows = await listRecentReceipts(registry.source.sotPath, options.limit);
          const token = await promptForReceiptToken(rows.map(({ receipt }) => receipt));
          if (token) printReceipt(await findReceipt(registry.source.sotPath, token));
          await pauseForInput();
          continue;
        }
        case "retry":
          await runRetry(registry, undefined, {
            ...options,
            confirm: true,
            interactive: true,
          });
          process.exitCode = 0;
          await pauseForInput();
          continue;
        case "cleanup":
          if (await confirmAction("Remove old Zedw receipts and sessions?")) {
            printCleanup(await runCleanup(registry.source.sotPath, options, [session.id]));
          } else {
            console.log("Cleanup cancelled.");
          }
          await pauseForInput();
          continue;
        case "open":
          await runOpenRequest(registry, command.request, {
            ...options,
            confirm: true,
            sessionId: session.id,
          });
          process.exitCode = 0;
          session = await loadSession(registry.source.sotPath, session.id);
          await pauseForInput();
          continue;
      }
    } catch (error) {
      if (error instanceof ZedwError) {
        console.error(`\n[${error.code}] ${error.message}`);
        await pauseForInput();
        continue;
      }
      throw error;
    }
  }
}

async function runRetry(
  registry: RegistryIr,
  requestedToken: string | undefined,
  options: CliOptions,
): Promise<void> {
  let token = requestedToken ?? "latest";
  if (options.interactive) {
    const recent = await listRecentReceipts(registry.source.sotPath, options.limit);
    const retryable = recent
      .map(({ receipt }) => receipt)
      .filter((receipt) => receipt.operations.some((entry) => entry.status === "failed"));
    token = (await promptForReceiptToken(retryable, "Retry number/id (empty cancels): ")) ?? "";
    if (!token) return;
  }
  const sourceReceipt = await findReceipt(registry.source.sotPath, token);
  const failedIds = sourceReceipt.operations
    .filter((entry) => entry.status === "failed")
    .map((entry) => entry.projectId);
  if (failedIds.length === 0) {
    throw new ZedwError("NOTHING_TO_RETRY", `Receipt ${sourceReceipt.id} has no failed operations.`);
  }

  if (!options.sessionId) {
    const sourceSession = await tryLoadSession(registry.source.sotPath, sourceReceipt.sessionId);
    options.sessionId = sourceSession?.id ?? (await createSession(registry.source.sotPath)).id;
    if (!sourceSession && !options.json) {
      console.log(`Receipt session is unavailable; continuing in new session ${options.sessionId}.`);
    }
  }
  await runOpenRequest(registry, { kind: "selection", tokens: failedIds }, options);
}

async function runOpenRequest(
  registry: RegistryIr,
  request: OpenRequest,
  options: CliOptions,
  planOnly = false,
): Promise<ReceiptIr | undefined> {
  const runtimeHost = resolveRuntimeHost(
    registry.hosts,
    options.hostId ? { hostId: options.hostId } : {},
  );
  const resolvedZed = await resolveZedCommand({
    ...(options.zedCommand ? { explicit: options.zedCommand } : {}),
    ...(runtimeHost.zedCommand ?? registry.defaults.zedCommand
      ? { configured: runtimeHost.zedCommand ?? registry.defaults.zedCommand }
      : {}),
    platform: runtimeHost.platform === "windows" ? "win32" : runtimeHost.platform,
  });
  const plan = createOpenPlan(registry, request, {
    ...(options.hostId ? { hostId: options.hostId } : {}),
    zedCommand: resolvedZed.executablePath ?? resolvedZed.command,
  });
  if (planOnly || options.dryRun) {
    printValue(options.json, plan, () => printPlan(plan));
    return undefined;
  }

  const preset = request.kind === "preset"
    ? registry.presets.find((entry) => entry.id === request.id)
    : undefined;
  const session = options.sessionId
    ? await loadSession(registry.source.sotPath, options.sessionId)
    : await createSession(registry.source.sotPath);
  const hiddenProjectIds = new Set(
    registry.projects
      .filter((entry) => entry.guard?.visibility === "hidden")
      .map((entry) => entry.id),
  );
  const receipt = await executeOpenPlan(plan, {
    assumeYes: options.yes || !options.confirm,
    delayMs: preset?.open?.delayMs ?? registry.defaults.launchDelayMs,
    session,
    sotPath: registry.source.sotPath,
    hiddenProjectIds,
  });
  printValue(options.json, receipt, () => printReceipt(receipt, true));
  if (receiptHasBlockingFailure(receipt)) process.exitCode = 1;
  return receipt;
}

async function runCleanup(
  sotPath: string,
  options: CliOptions,
  preserveSessionIds: Iterable<string> = [],
) {
  return cleanupRuntimeState(sotPath, {
    ...(options.maxReceipts === undefined ? {} : { maxReceipts: options.maxReceipts }),
    ...(options.maxSessions === undefined ? {} : { maxSessions: options.maxSessions }),
    ...(options.maxAgeDays === undefined ? {} : { maxAgeDays: options.maxAgeDays }),
  }, preserveSessionIds);
}



async function runConfig(rest: string[], options: CliOptions): Promise<void> {
  const subcommand = rest[0] ?? "show";
  if (subcommand === "show") {
    const sot = await resolveSotPath(options.sot ? { explicit: options.sot } : {});
    printValue(options.json, {
      schema: "zedw.config-resolution.v0",
      sot,
      bootstrapConfig: getBootstrapConfigPath(),
      precedence: ["--sot", "ZEDW_SOT", "bootstrap config", "upward discovery", "<cwd>/.private/zedw"],
    }, () => {
      console.log(`SOT: ${sot}`);
      console.log(`Bootstrap config: ${getBootstrapConfigPath()}`);
    });
    return;
  }
  if (subcommand === "set-sot") {
    const target = rest[1];
    if (!target) throw new ZedwError("MISSING_SOT", "Use 'zedw config set-sot <path>'.");
    const configPath = await writeBootstrapSot(target);
    printValue(options.json, {
      schema: "zedw.config-write-result.v0",
      configPath,
      sot: resolve(target),
    }, () => console.log(`Saved SOT ${resolve(target)} to ${configPath}`));
    return;
  }
  throw new ZedwError("UNKNOWN_CONFIG_COMMAND", `Unknown config command: ${subcommand}.`);
}

function runList(registry: RegistryIr, rest: string[], json: boolean): void {
  const kind = rest[0] ?? "projects";
  if (kind === "projects") {
    const rows = registry.projects.map((project) => ({
      id: project.id,
      key: project.key ?? null,
      label: project.label,
      guard: project.guard ?? {},
      locations: project.locations,
    }));
    printValue(json, rows, () => {
      for (const project of registry.projects) {
        const key = project.key === undefined ? "-" : String(project.key);
        const level = project.guard?.level ?? "normal";
        const hidden = project.guard?.visibility === "hidden" ? ", hidden" : "";
        console.log(`${key.padStart(2)}  ${project.id.padEnd(14)} ${project.label} [${level}${hidden}]`);
      }
    });
    return;
  }
  if (kind === "presets") {
    printValue(json, registry.presets, () => {
      for (const preset of registry.presets) {
        console.log(`${preset.id.padEnd(12)} ${(preset.label ?? preset.id).padEnd(14)} ${preset.projects.join(", ")}`);
      }
    });
    return;
  }
  throw new ZedwError("UNKNOWN_LIST_KIND", `Unknown list kind: ${kind}.`);
}

function parseOpenRequest(rest: string[]): OpenRequest {
  if (rest[0] === "preset") {
    const presetId = rest[1];
    if (!presetId) throw new ZedwError("MISSING_PRESET", "Pass a preset id after 'preset'.");
    return { kind: "preset", id: presetId };
  }
  const tokens = rest.flatMap((entry) => entry.split(/[\s,]+/u)).filter(Boolean);
  return { kind: "selection", tokens };
}

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    confirm: false,
    dryRun: false,

    interactive: false,
    json: false,
    limit: 10,
    positional: [],
    showHidden: false,
    yes: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) continue;
    if (arg === "--") {
      options.positional.push(...args.slice(index + 1));
      break;
    }
    if (!arg.startsWith("--") || arg === "--help" || arg === "--version") {
      options.positional.push(arg);
      continue;
    }
    const [name, inlineValue] = splitFlag(arg);
    const takeValue = (): string => {
      const value = inlineValue ?? args[index + 1];
      if (!value || (inlineValue === undefined && value.startsWith("--"))) {
        throw new ZedwError("MISSING_FLAG_VALUE", `${name} requires a value.`);
      }
      if (inlineValue === undefined) index += 1;
      return value;
    };
    switch (name) {
      case "--action":
        options.uiAction = parseUiAction(takeValue());
        break;
      case "--confirm": options.confirm = true; break;
      case "--desktop-dir": options.desktopDirectory = takeValue(); break;
      case "--dry-run": options.dryRun = true; break;

      case "--host": options.hostId = takeValue(); break;
      case "--interactive": options.interactive = true; break;
      case "--json": options.json = true; break;
      case "--launcher-command": options.launcherCommand = takeValue(); break;
      case "--limit": options.limit = parseInteger(takeValue(), "--limit", 1); break;
      case "--max-age-days": options.maxAgeDays = parseInteger(takeValue(), "--max-age-days", 0); break;
      case "--max-receipts": options.maxReceipts = parseInteger(takeValue(), "--max-receipts", 0); break;
      case "--max-sessions": options.maxSessions = parseInteger(takeValue(), "--max-sessions", 0); break;
      case "--output-dir": options.outputDirectory = takeValue(); break;
      case "--session": options.sessionId = takeValue(); break;
      case "--show-hidden": options.showHidden = true; break;
      case "--sot":
      case "--home": options.sot = takeValue(); break;

      case "--yes": options.yes = true; break;
      case "--zed-command": options.zedCommand = takeValue(); break;
      default: throw new ZedwError("UNKNOWN_FLAG", `Unknown flag: ${name}.`);
    }
  }
  return options;
}

function splitFlag(value: string): [string, string | undefined] {
  const separator = value.indexOf("=");
  return separator === -1
    ? [value, undefined]
    : [value.slice(0, separator), value.slice(separator + 1)];
}

function parseInteger(value: string, label: string, minimum: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum) {
    throw new ZedwError("INVALID_FLAG_VALUE", `${label} must be an integer >= ${minimum}.`);
  }
  return parsed;
}

function parseUiAction(value: string): UiAction {
  if (["cleanup", "receipt", "recent", "retry", "session"].includes(value)) {
    return value as UiAction;
  }
  throw new ZedwError("INVALID_UI_ACTION", `Unknown UI action: ${value}.`);
}

function printDoctor(result: Awaited<ReturnType<typeof runDoctor>>, json: boolean): void {
  printValue(json, result, () => {
    for (const check of result.checks) {
      console.log(`${check.ok ? "PASS" : "FAIL"} ${check.name}: ${check.message}`);
    }
  });
}

function printPlan(plan: OpenPlanIr): void {
  console.log(`Host: ${plan.host.id} (${plan.host.platform})`);
  console.log(`Open: ${plan.operations.length}; unavailable: ${plan.skipped.length}`);
  for (const operation of plan.operations) {
    console.log(`  OPEN  ${operation.projectId.padEnd(14)} ${operation.target}`);
  }
  for (const skipped of plan.skipped) {
    console.log(`  SKIP  ${skipped.projectId.padEnd(14)} ${skipped.failure.message}`);
  }
}

function printReceipt(receipt: ReceiptIr, compact = false): void {
  const duration = receipt.finishedAt
    ? Math.max(0, Date.parse(receipt.finishedAt) - Date.parse(receipt.startedAt))
    : undefined;
  console.log(`${receipt.status.toUpperCase()} receipt=${receipt.id}`);
  console.log(`Session: ${receipt.sessionId}`);
  if (!compact) {
    console.log(`Host: ${receipt.host.id} (${receipt.host.platform})`);
    console.log(`Started: ${receipt.startedAt}`);
    if (receipt.finishedAt) console.log(`Finished: ${receipt.finishedAt}${duration === undefined ? "" : ` (${duration} ms)`}`);
  }
  for (const operation of receipt.operations) {
    const exit = operation.exitCode === undefined ? "" : ` exit=${operation.exitCode}`;
    const failure = operation.failure
      ? ` ${operation.failure.code}: ${operation.failure.message}`
      : "";
    console.log(`  ${operation.status.padEnd(7)} ${operation.projectId}${exit}${failure}`);
  }
  if (receipt.failure) console.log(`  ${receipt.failure.code}: ${receipt.failure.message}`);
}

function printRecent(receipts: ReceiptIr[]): void {
  if (receipts.length === 0) {
    console.log("No receipts yet.");
    return;
  }
  for (const receipt of receipts) {
    const opened = receipt.operations.filter((entry) => entry.status === "opened").length;
    const failed = receipt.operations.filter((entry) => entry.status === "failed").length;
    const skipped = receipt.operations.filter((entry) => entry.status === "skipped").length;
    console.log(
      `${receipt.status.padEnd(9)} ${receipt.startedAt} ` +
      `opened=${opened} failed=${failed} skipped=${skipped}  ${receipt.id}`,
    );
  }
}

function printSessions(sessions: SessionState[]): void {
  if (sessions.length === 0) {
    console.log("No sessions yet.");
    return;
  }
  for (const session of sessions) printSession(session);
}

function printSession(session: SessionState): void {
  console.log(`${session.id} updated=${session.updatedAt}`);
  console.log(`  confirmed: ${session.confirmedProjectIds.join(", ") || "none"}`);
  console.log(`  unlocked:  ${session.unlockedHiddenProjectIds.join(", ") || "none"}`);
}

function printCleanup(result: Awaited<ReturnType<typeof cleanupRuntimeState>>): void {
  console.log(
    `Removed ${result.removedReceipts.length} receipt(s) and ${result.removedSessions.length} session(s).`,
  );
  if (result.preservedReferencedSessions.length > 0) {
    console.log(`Preserved ${result.preservedReferencedSessions.length} session(s) referenced by retained receipts.`);
  }
}

function printValue(valueAsJson: boolean, value: unknown, textPrinter?: () => void): void {
  if (valueAsJson || !textPrinter) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  textPrinter();
}

function printHelp(): void {
  console.log(`zedw ${VERSION} - Zed Workspaces

Usage:
  zedw list [projects|presets] [--json]
  zedw plan <id|key|@preset...> [--host <id>] [--json]
  zedw plan preset <id> [--json]
  zedw open <id|key|@preset...> [--dry-run] [--confirm] [--yes]
  zedw open preset <id> [--dry-run] [--confirm] [--yes] [--session <id>]
  zedw retry [latest|receipt-id|session-id] [--interactive] [--confirm] [--yes]
  zedw recent [--limit <n>] [--json]
  zedw receipt [latest|receipt-id|session-id] [--json]
  zedw sessions recent [--limit <n>] [--json]
  zedw cleanup [--interactive] [--max-receipts 100] [--max-sessions 50] [--max-age-days 30]
  zedw ui [--show-hidden] [--session <id>] [--action recent|receipt|retry|session|cleanup]
  zedw install desktop [--desktop-dir <path>] [--launcher-command <path>]
  zedw install presets [--desktop-dir <path>] [--launcher-command <path>]
  zedw install windows [--output-dir <path>] [--launcher-command <path>]
  zedw compile [--json]
  zedw doctor [--json]

  zedw config show [--json]
  zedw config set-sot <path>

Guard confirmation:
  CLI open/retry approves guards by default. Pass --confirm to ask interactively.
  Terminal UI asks by default. --yes always bypasses prompts.

SOT precedence:
  --sot / --home > ZEDW_SOT > user bootstrap config > upward .private/zedw discovery > <cwd>/.private/zedw
`);
}

main().catch((error: unknown) => {
  if (error instanceof ZedwError) {
    console.error(`zedw [${error.code}]: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  console.error(error);
  process.exitCode = 1;
});
