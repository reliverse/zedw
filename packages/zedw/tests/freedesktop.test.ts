import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  installDesktopEntries,
  renderMainDesktopEntry,
  renderPresetDesktopEntry,
} from "../src/freedesktop.ts";
import type { RegistryIr } from "../src/types.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

function registry(sotPath: string): RegistryIr {
  return {
    schema: "zedw.registry-ir.v0",
    source: { sotPath },
    defaults: { launchDelayMs: 1000, openBehavior: "new-window" },
    hosts: [],
    roots: [],
    projects: [],
    presets: [
      { id: "main", label: "Main", projects: ["api", "web"] },
      { id: "core", label: "Core", projects: ["api"] },
    ],
  };
}

describe("Freedesktop integration", () => {
  test("renders a terminal launcher for the interactive picker", () => {
    const output = renderMainDesktopEntry(
      "zedw",
      "/home/user/dev/example/.private/zedw",
    );
    expect(output).toContain("Name=Zed Workspaces");
    expect(output).toContain(
      "Exec=zedw ui --sot /home/user/dev/example/.private/zedw",
    );
    expect(output).toContain("Terminal=true");
  });

  test("escapes percent field codes in desktop Exec arguments", () => {
    const output = renderMainDesktopEntry("/opt/zed%w/zedw", "/tmp/100% ready/zedw");
    expect(output).toContain("/opt/zed%%w/zedw");
    expect(output).toContain("/tmp/100%% ready/zedw");
  });

  test("renders non-terminal preset launchers", () => {
    const output = renderPresetDesktopEntry(
      { id: "main", label: "Main", projects: ["api"] },
      "zedw",
      "/tmp/zedw sot",
    );
    expect(output).toContain('Exec=zedw open preset main --sot "/tmp/zedw sot"');
    expect(output).toContain("Terminal=false");
  });

  test("installs only preset entries for the presets target", async () => {
    const root = await mkdtemp(join(tmpdir(), "zedw-desktop-"));
    temporaryDirectories.push(root);
    const sotPath = join(root, ".private", "zedw");
    const desktopDirectory = join(root, "applications");
    const result = await installDesktopEntries(registry(sotPath), {
      desktopDirectory,
      includeMainEntry: false,
      includePresetLaunchers: true,
      launcherCommand: "/opt/zedw/bin/zedw",
      sotPath,
    });

    expect(result.files).toHaveLength(2);
    expect(result.files.some((file) => file.endsWith("org.reliverse.zedw.desktop"))).toBe(false);
    const mainPreset = join(desktopDirectory, "org.reliverse.zedw.preset-main.desktop");
    expect(await Bun.file(mainPreset).exists()).toBe(true);
    expect((await stat(mainPreset)).mode & 0o111).not.toBe(0);
    expect(await readFile(result.manifest, "utf8")).toContain(
      "zedw.desktop-install-manifest.v0",
    );
  });

  test("materializes a working launcher and removes stale preset entries", async () => {
    const root = await mkdtemp(join(tmpdir(), "zedw-desktop-wrapper-"));
    temporaryDirectories.push(root);
    const sotPath = join(root, ".private", "zedw");
    const desktopDirectory = join(root, "applications");
    const cliEntry = join(root, "packages", "zedw", "src", "cli.ts");
    await mkdir(join(root, "packages", "zedw", "src"), { recursive: true });
    await writeFile(cliEntry, "console.log('zedw');\n");

    const first = await installDesktopEntries(registry(sotPath), {
      desktopDirectory,
      includeMainEntry: true,
      includePresetLaunchers: true,
      runtime: { bunExecutable: "/opt/bun path/bun", cliEntry },
      sotPath,
    });
    expect(first.launcherCommand).toBe(join(sotPath, "generated", "bin", "zedw"));
    expect(await readFile(first.launcherCommand, "utf8")).toContain(
      "exec '/opt/bun path/bun'",
    );

    const reduced = registry(sotPath);
    reduced.presets = [reduced.presets[0]!];
    const second = await installDesktopEntries(reduced, {
      desktopDirectory,
      includeMainEntry: true,
      includePresetLaunchers: true,
      runtime: { bunExecutable: "/opt/bun path/bun", cliEntry },
      sotPath,
    });
    expect(
      second.removedStaleFiles.some((file) => file.endsWith("preset-core.desktop")),
    ).toBe(true);
    expect(
      await Bun.file(
        join(desktopDirectory, "org.reliverse.zedw.preset-core.desktop"),
      ).exists(),
    ).toBe(false);
  });
});
