import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderMainDesktopEntry } from "../src/freedesktop.ts";
import { cleanupRuntimeState } from "../src/retention.ts";
import { resolveSotPath } from "../src/sot.ts";
import type { RegistryIr } from "../src/types.ts";
import {
  installWindowsBridge,
  renderCmdLauncher,
  renderShortcutInstaller,
  renderVbsLauncher,
} from "../src/windows.ts";

const temp = () => join(tmpdir(), `zedw-runtime-${crypto.randomUUID()}`);

function registry(sotPath: string): RegistryIr {
  return {
    schema: "zedw.registry-ir.v0",
    source: { sotPath },
    defaults: { launchDelayMs: 0, openBehavior: "new-window" },
    hosts: [],
    roots: [],
    projects: [],
    presets: [{ id: "main", label: "Main: Safe/Dev", projects: [] }],
  };
}

describe("runtime and platform behavior", () => {
  test("defaults to cwd/.private/zedw", async () => {
    const cwd = temp();
    await mkdir(cwd, { recursive: true });
    try {
      expect(await resolveSotPath({ cwd, env: {} })).toBe(join(cwd, ".private", "zedw"));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("Cinnamon actions stay inside the terminal UI instead of flashing output", () => {
    const entry = renderMainDesktopEntry("zedw", "/repo/.private/zedw");
    expect(entry).toContain("Actions=Recent;Retry;Cleanup;");
    expect(entry).toContain("ui --action retry");
    expect(entry).not.toContain("Terminal=true\n\n[Desktop Action");
  });

  test("Windows bridge quotes paths and writes the command launcher", async () => {
    const root = await mkdtemp(join(tmpdir(), "zedw-windows-"));
    try {
      const sotPath = join(root, "repo with spaces", ".private", "zedw");
      const outputDirectory = join(sotPath, "generated", "windows");
      const cliEntry = join(root, "repo with spaces", "packages", "zedw", "src", "cli.ts");
      const result = await installWindowsBridge(registry(sotPath), {
        outputDirectory,
        runtime: { bunExecutable: "bun", cliEntry },
        sotPath,
      });
      expect(await Bun.file(join(outputDirectory, "zedw.cmd")).exists()).toBe(true);
      expect(await readFile(join(outputDirectory, "zedw.vbs"), "utf8")).toContain('""');
      expect(await readFile(result.shortcutInstaller, "utf8")).toContain("Main- Safe-Dev");
      expect(result.files).toContain(result.manifest);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("Windows renderers preserve argument boundaries", () => {
    expect(renderCmdLauncher("C:\\Program Files\\Bun\\bun.exe", "%~dp0..\\cli.ts")).toContain(
      '"C:\\Program Files\\Bun\\bun.exe"',
    );
    expect(renderVbsLauncher("C:\\Tools\\zedw.cmd", "C:\\Repo Space\\.private\\zedw")).toContain(
      '""C:\\Repo Space\\.private\\zedw""',
    );
    const script = renderShortcutInstaller(
      [{ id: "main", label: "Main", projects: [] }],
      "C:\\Tools\\zedw.cmd",
      "C:\\Repo Space\\.private\\zedw",
    );
    expect(script).toContain('open preset main --sot "C:\\Repo Space\\.private\\zedw"');
    expect(script).not.toContain("zed-workspaces.ps1");
  });

  test("retention removes over-limit runtime files", async () => {
    const sot = temp();
    const dir = join(sot, "receipts");
    await mkdir(dir, { recursive: true });
    try {
      for (let index = 0; index < 3; index += 1) {
        const path = join(dir, `${index}.json`);
        await writeFile(path, "{}");
        await utimes(path, new Date(1000 + index * 1000), new Date(1000 + index * 1000));
      }
      const result = await cleanupRuntimeState(sot, {
        maxReceipts: 1,
        maxSessions: 1,
        maxAgeDays: 99999,
      });
      expect(result.removedReceipts).toHaveLength(2);
    } finally {
      await rm(sot, { recursive: true, force: true });
    }
  });
});
