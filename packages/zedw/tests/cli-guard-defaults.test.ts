import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listRecentReceipts, loadSession } from "../src/sessions.ts";

const temporaryDirectories: string[] = [];

interface CliResult {
  exitCode: number;
  stderr: string;
  stdout: string;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

async function createSot(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "zedw-cli-guards-"));
  temporaryDirectories.push(directory);
  const sotPath = join(directory, ".private", "zedw");
  await mkdir(join(sotPath, "hosts"), { recursive: true });
  await mkdir(join(sotPath, "projects"), { recursive: true });
  await mkdir(join(sotPath, "presets"), { recursive: true });

  await Bun.write(
    join(sotPath, "zedw.ts"),
    `import { defineZedw } from "@reliverse/zedw";\n\nexport default defineZedw({\n  schema: "zedw.config.v0",\n  defaults: { launchDelayMs: 0, openBehavior: "new-window" },\n});\n`,
  );
  await Bun.write(
    join(sotPath, "hosts", "linux.ts"),
    `import { defineHost } from "@reliverse/zedw";\n\nexport default defineHost({ id: "linux", platform: "linux" });\n`,
  );
  await Bun.write(
    join(sotPath, "projects", "guarded.ts"),
    `import { defineProject, uriLocation } from "@reliverse/zedw";\n\nexport default defineProject({\n  id: "guarded",\n  label: "Guarded",\n  locations: [uriLocation({ uri: "file:///tmp/guarded" })],\n  guard: { level: "careful", visibility: "hidden" },\n});\n`,
  );
  await Bun.write(
    join(sotPath, "presets", "main.ts"),
    `import { definePreset } from "@reliverse/zedw";\n\nexport default definePreset({ id: "main", projects: ["guarded"] });\n`,
  );

  return sotPath;
}

async function runCli(sotPath: string, ...args: string[]): Promise<CliResult> {
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      resolve(import.meta.dir, "../src/cli.ts"),
      ...args,
      "--sot",
      sotPath,
      "--host",
      "linux",
      "--zed-command",
      "/bin/true",
    ],
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(sotPath, "xdg-config"),
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe("CLI guard defaults", () => {
  test("direct CLI open approves careful and hidden guards by default", async () => {
    const sotPath = await createSot();
    const result = await runCli(sotPath, "open", "guarded");

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("SUCCEEDED");
    expect(result.stdout).not.toContain("Type guarded to continue");

    const recentReceipts = await listRecentReceipts(sotPath, 1);
    const latestReceipt = recentReceipts[0]?.receipt;
    expect(latestReceipt).toBeDefined();

    const session = await loadSession(sotPath, latestReceipt!.sessionId);
    expect(session.confirmedProjectIds).toContain("guarded");
    expect(session.unlockedHiddenProjectIds).toContain("guarded");
  });

  test("--confirm restores interactive guard prompts for CLI", async () => {
    const sotPath = await createSot();
    const result = await runCli(sotPath, "open", "guarded", "--confirm");

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("CANCELLED");
    expect(result.stdout).toContain("CONFIRMATION_REQUIRED");
  });
});
