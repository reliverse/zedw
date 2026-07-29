import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSotPath, writeBootstrapSot } from "../src/sot.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    ),
  );
});

async function temporaryRoot(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "zedw-sot-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("SOT resolution", () => {
  test("explicit --sot equivalent wins over environment", async () => {
    const root = await temporaryRoot();
    const explicit = join(root, "explicit");
    const environment = join(root, "environment");
    const resolved = await resolveSotPath({
      cwd: root,
      explicit,
      env: { ...process.env, ZEDW_SOT: environment },
    });
    expect(resolved).toBe(explicit);
  });

  test("reads and writes the user bootstrap config", async () => {
    const root = await temporaryRoot();
    const configHome = join(root, "config");
    const sot = join(root, "reliverse", ".private", "zedw");
    await mkdir(sot, { recursive: true });
    const env = { ...process.env, XDG_CONFIG_HOME: configHome };

    const configPath = await writeBootstrapSot(sot, env);
    expect(configPath).toBe(join(configHome, "zedw", "config.json"));
    expect(await resolveSotPath({ cwd: root, env })).toBe(sot);
  });

  test("discovers the repository .private/zedw upward", async () => {
    const root = await temporaryRoot();
    const sot = join(root, ".private", "zedw");
    const nested = join(root, "packages", "zedw", "src");
    await mkdir(sot, { recursive: true });
    await mkdir(nested, { recursive: true });
    await Bun.write(join(sot, "zedw.ts"), "export default {};\n");

    expect(await resolveSotPath({ cwd: nested, env: {} })).toBe(sot);
  });
});
