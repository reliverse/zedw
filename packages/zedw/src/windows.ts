import { mkdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PresetDefinition, RegistryIr } from "./types.ts";
import { writeJson } from "./util.ts";

export interface WindowsInstallOptions {
  outputDirectory?: string;
  launcherCommand?: string;
  sotPath: string;
  runtime?: {
    bunExecutable: string;
    cliEntry: string;
  };
}

export interface WindowsInstallResult {
  schema: "zedw.windows-install-result.v0";
  outputDirectory: string;
  launcherCommand: string;
  files: string[];
  manifest: string;
  shortcutInstaller: string;
}

export async function installWindowsBridge(
  registry: RegistryIr,
  options: WindowsInstallOptions,
): Promise<WindowsInstallResult> {
  const outputDirectory = resolve(
    options.outputDirectory ?? join(options.sotPath, "generated", "windows"),
  );
  await mkdir(outputDirectory, { recursive: true });
  const files: string[] = [];
  const launcherCommand = options.launcherCommand ?? join(outputDirectory, "zedw.cmd");

  if (!options.launcherCommand) {
    const runtime = options.runtime ?? {
      bunExecutable: "bun",
      cliEntry: fileURLToPath(new URL("./cli.ts", import.meta.url)),
    };
    const relativeCliEntry = relative(outputDirectory, runtime.cliEntry).replaceAll("/", "\\");
    const cliEntry = `%~dp0${relativeCliEntry}`;
    await Bun.write(launcherCommand, renderCmdLauncher(runtime.bunExecutable, cliEntry));
    files.push(launcherCommand);
  }

  const vbsPath = join(outputDirectory, "zedw.vbs");
  await Bun.write(vbsPath, renderVbsLauncher(launcherCommand, options.sotPath));
  files.push(vbsPath);

  const shortcutInstaller = join(outputDirectory, "install-shortcuts.ps1");
  await Bun.write(
    shortcutInstaller,
    renderShortcutInstaller(registry.presets, launcherCommand, options.sotPath),
  );
  files.push(shortcutInstaller);

  const manifest = join(outputDirectory, "windows-install.json");
  const manifestFiles = [...files, manifest];
  await writeJson(manifest, {
    schema: "zedw.windows-install-manifest.v0",
    files: manifestFiles,
    launcherCommand,
    sotPath: options.sotPath,
  });
  files.push(manifest);

  return {
    schema: "zedw.windows-install-result.v0",
    outputDirectory,
    launcherCommand,
    files,
    manifest,
    shortcutInstaller,
  };
}

export function renderCmdLauncher(bunExecutable: string, cliEntry: string): string {
  return `@echo off\r\n${quoteCmdExecutable(bunExecutable)} ${quoteWindowsArgument(cliEntry)} %*\r\n`;
}

export function renderVbsLauncher(command: string, sotPath: string): string {
  const commandLine = `${quoteWindowsArgument(command)} ui --sot ${quoteWindowsArgument(sotPath)}`;
  return [
    "Option Explicit",
    "Dim shell, commandLine",
    "Set shell = CreateObject(\"WScript.Shell\")",
    `commandLine = ${quoteVbs(commandLine)}`,
    "shell.Run commandLine, 0, False",
    "",
  ].join("\r\n");
}

export function renderShortcutInstaller(
  presets: PresetDefinition[],
  command: string,
  sotPath: string,
): string {
  const entries = [
    { name: "Zed Workspaces", arguments: `ui --sot ${quoteWindowsArgument(sotPath)}` },
    ...presets.map((preset) => ({
      name: `Zed Workspaces - ${sanitizeShortcutName(preset.label ?? preset.id)}`,
      arguments: `open preset ${quoteWindowsArgument(preset.id)} --sot ${quoteWindowsArgument(sotPath)}`,
    })),
  ];
  const rows = entries.map((entry) =>
    `  @{ Name = ${psQuote(entry.name)}; Arguments = ${psQuote(entry.arguments)} }`
  ).join(",\r\n");
  const workingDirectory = dirname(dirname(sotPath));

  return [
    '$ErrorActionPreference = "Stop"',
    '$desktop = [Environment]::GetFolderPath("Desktop")',
    '$shell = New-Object -ComObject WScript.Shell',
    `$target = ${psQuote(command)}`,
    `if (-not (Test-Path -LiteralPath $target)) {`,
    `  $resolved = Get-Command $target -ErrorAction SilentlyContinue`,
    `  if ($null -eq $resolved) { throw "Zedw launcher not found: $target" }`,
    `  $target = $resolved.Source`,
    `}`,
    "$entries = @(",
    rows,
    ")",
    "foreach ($entry in $entries) {",
    '  $shortcut = $shell.CreateShortcut((Join-Path $desktop ($entry.Name + ".lnk")))',
    "  $shortcut.TargetPath = $target",
    "  $shortcut.Arguments = $entry.Arguments",
    `  $shortcut.WorkingDirectory = ${psQuote(workingDirectory)}`,
    "  $shortcut.Save()",
    "}",
    'Write-Host ("Installed {0} Zedw shortcut(s) on {1}" -f $entries.Count, $desktop)',
    "",
  ].join("\r\n");
}

function quoteWindowsArgument(value: string): string {
  if (value !== "" && !/[\s"]/u.test(value)) return value;
  let output = '"';
  let backslashes = 0;
  for (const character of value) {
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    if (character === '"') {
      output += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
      continue;
    }
    output += "\\".repeat(backslashes) + character;
    backslashes = 0;
  }
  return `${output}${"\\".repeat(backslashes * 2)}"`;
}

function quoteCmdExecutable(value: string): string {
  return quoteWindowsArgument(value);
}

function sanitizeShortcutName(value: string): string {
  const sanitized = value.replace(/[<>:"/\\|?*]/gu, "-").trim();
  return sanitized || "Preset";
}

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function quoteVbs(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
