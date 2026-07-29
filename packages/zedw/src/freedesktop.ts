import { chmod, mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { PresetDefinition, RegistryIr } from "./types.ts";
import { writeJson } from "./util.ts";

export interface DesktopInstallOptions {
  desktopDirectory?: string;
  launcherCommand?: string;
  includeMainEntry?: boolean;
  includePresetLaunchers?: boolean;
  sotPath: string;
  runtime?: {
    bunExecutable: string;
    cliEntry: string;
  };
}

export interface DesktopInstallResult {
  schema: "zedw.desktop-install-result.v0";
  desktopDirectory: string;
  launcherCommand: string;
  files: string[];
  removedStaleFiles: string[];
  manifest: string;
}

export function resolveApplicationsDirectory(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const dataHome = env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
  return join(dataHome, "applications");
}

export async function installDesktopEntries(
  registry: RegistryIr,
  options: DesktopInstallOptions,
): Promise<DesktopInstallResult> {
  const desktopDirectory = resolve(
    options.desktopDirectory ?? resolveApplicationsDirectory(),
  );
  await mkdir(desktopDirectory, { recursive: true });
  const launcherCommand = options.launcherCommand ?? await materializePosixLauncher(
    options.sotPath,
    options.runtime ?? {
      bunExecutable: process.execPath,
      cliEntry: fileURLToPath(new URL("./cli.ts", import.meta.url)),
    },
  );

  const files: string[] = [];
  if (options.includeMainEntry ?? true) {
    const appPath = join(desktopDirectory, "org.reliverse.zedw.desktop");
    await writeDesktopFile(appPath, renderMainDesktopEntry(launcherCommand, options.sotPath));
    files.push(appPath);
  }

  if (options.includePresetLaunchers ?? true) {
    for (const preset of registry.presets) {
      const presetPath = join(
        desktopDirectory,
        `org.reliverse.zedw.preset-${sanitizeId(preset.id)}.desktop`,
      );
      await writeDesktopFile(
        presetPath,
        renderPresetDesktopEntry(preset, launcherCommand, options.sotPath),
      );
      files.push(presetPath);
    }
  }

  const manifest = join(options.sotPath, "generated", "desktop-install.json");
  const removedStaleFiles = await removeStaleDesktopFiles(manifest, desktopDirectory, files);
  await writeJson(manifest, {
    schema: "zedw.desktop-install-manifest.v0",
    desktopDirectory,
    launcherCommand,
    files,
  });

  return {
    schema: "zedw.desktop-install-result.v0",
    desktopDirectory,
    launcherCommand,
    files,
    removedStaleFiles,
    manifest,
  };
}

export function renderMainDesktopEntry(
  launcherCommand: string,
  sotPath: string,
): string {
  return renderDesktopEntry({
    name: "Zed Workspaces",
    comment: "Choose and open development workspaces in Zed",
    exec: [launcherCommand, "ui", "--sot", sotPath],
    terminal: true,
    categories: ["Development", "Utility"],
    actions: [
      {
        id: "Recent",
        name: "Recent opens",
        exec: [launcherCommand, "ui", "--action", "recent", "--sot", sotPath],
      },
      {
        id: "Retry",
        name: "Retry failed opens",
        exec: [launcherCommand, "ui", "--action", "retry", "--sot", sotPath],
      },
      {
        id: "Cleanup",
        name: "Clean old state",
        exec: [launcherCommand, "ui", "--action", "cleanup", "--sot", sotPath],
      },
    ],
  });
}

export function renderPresetDesktopEntry(
  preset: PresetDefinition,
  launcherCommand: string,
  sotPath: string,
): string {
  const label = preset.label ?? preset.id;
  return renderDesktopEntry({
    name: `Zed Workspaces: ${label}`,
    comment: `Open the ${label} workspace preset in Zed`,
    exec: [launcherCommand, "open", "preset", preset.id, "--sot", sotPath],
    terminal: false,
    categories: ["Development"],
  });
}

interface DesktopEntryInput {
  name: string;
  comment: string;
  exec: string[];
  terminal: boolean;
  categories: string[];
  actions?: Array<{ id: string; name: string; exec: string[] }>;
}

function renderDesktopEntry(input: DesktopEntryInput): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${escapeDesktopValue(input.name)}`,
    `Comment=${escapeDesktopValue(input.comment)}`,
    `Exec=${input.exec.map(quoteExecArgument).join(" ")}`,
    "Icon=zed",
    `Terminal=${input.terminal ? "true" : "false"}`,
    `Categories=${input.categories.join(";")};`,
    "StartupNotify=true",
    ...(input.actions?.length
      ? [`Actions=${input.actions.map((action) => action.id).join(";")};`, "", ...input.actions.flatMap(renderAction)]
      : []),
    "",
  ].join("\n");
}

async function materializePosixLauncher(
  sotPath: string,
  runtime: { bunExecutable: string; cliEntry: string },
): Promise<string> {
  const launcherPath = join(sotPath, "generated", "bin", "zedw");
  await mkdir(dirname(launcherPath), { recursive: true });
  const source = `#!/usr/bin/env sh\nexec ${quoteShell(runtime.bunExecutable)} ${quoteShell(runtime.cliEntry)} "$@"\n`;
  await Bun.write(launcherPath, source);
  await chmod(launcherPath, 0o755);
  return launcherPath;
}

async function removeStaleDesktopFiles(
  manifestPath: string,
  desktopDirectory: string,
  currentFiles: string[],
): Promise<string[]> {
  let manifestFiles: string[] = [];
  try {
    const value = JSON.parse(await readFile(manifestPath, "utf8")) as { files?: unknown };
    if (Array.isArray(value.files)) {
      manifestFiles = value.files.filter((entry): entry is string => typeof entry === "string");
    }
  } catch {
    return [];
  }

  const current = new Set(currentFiles.map((file) => resolve(file)));
  const directoryPrefix = `${resolve(desktopDirectory)}${sep}`;
  const stale = manifestFiles
    .map((file) => resolve(file))
    .filter((file) =>
      file.startsWith(directoryPrefix) &&
      basename(file).startsWith("org.reliverse.zedw") &&
      !current.has(file)
    );
  await Promise.all(stale.map((file) => rm(file, { force: true })));
  return stale;
}

async function writeDesktopFile(filePath: string, content: string): Promise<void> {
  await Bun.write(filePath, content);
  await chmod(filePath, 0o755);
}

function quoteExecArgument(value: string): string {
  const escaped = value.replaceAll("%", "%%");
  if (/^[A-Za-z0-9_./:@+-]+$/u.test(escaped)) return escaped;
  return `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function quoteShell(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function escapeDesktopValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\n");
}

function sanitizeId(value: string): string {
  return value.toLowerCase().replaceAll(/[^a-z0-9-]+/gu, "-");
}

function renderAction(action: { id: string; name: string; exec: string[] }): string[] {
  return [
    `[Desktop Action ${action.id}]`,
    `Name=${escapeDesktopValue(action.name)}`,
    `Exec=${action.exec.map(quoteExecArgument).join(" ")}`,
    "",
  ];
}
