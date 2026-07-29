import { createOpenPlan, resolveRuntimeHost } from "./planner.ts";
import { countCorruptRuntimeFiles } from "./sessions.ts";
import type { DoctorCheck, DoctorResult, RegistryIr } from "./types.ts";
import { resolveZedCommand } from "./zed-cli.ts";

export interface DoctorOptions {
  hostId?: string;
  zedCommand?: string;
}

export async function runDoctor(
  registry: RegistryIr,
  options: DoctorOptions = {},
): Promise<DoctorResult> {
  const checks: DoctorCheck[] = [];
  add(checks, "sot.loaded", true, registry.source.sotPath);
  add(checks, "projects.count", registry.projects.length > 0, `${registry.projects.length} project(s)`);
  add(checks, "presets.count", registry.presets.length > 0, `${registry.presets.length} preset(s)`);

  let configuredCommand = registry.defaults.zedCommand;
  let runtimePlatform: NodeJS.Platform | undefined;
  let runtimeHostId: string | undefined;
  try {
    const host = resolveRuntimeHost(registry.hosts, options.hostId ? { hostId: options.hostId } : {});
    runtimeHostId = host.id;
    configuredCommand = options.zedCommand ?? host.zedCommand ?? configuredCommand;
    runtimePlatform = host.platform === "windows" ? "win32" : host.platform;
    add(checks, "host.resolve", true, `${host.id} (${host.platform})`);
  } catch (error) {
    add(checks, "host.resolve", false, error instanceof Error ? error.message : String(error));
  }

  const resolvedCommand = await resolveZedCommand({
    ...(configuredCommand ? { configured: configuredCommand } : {}),
    ...(options.zedCommand ? { explicit: options.zedCommand } : {}),
    ...(runtimePlatform ? { platform: runtimePlatform } : {}),
  });
  add(
    checks,
    "zed.command",
    resolvedCommand.executablePath !== undefined,
    resolvedCommand.executablePath ??
      `${resolvedCommand.command} was not found; checked configured command and platform candidates`,
  );

  if (runtimeHostId) {
    const unavailable: string[] = [];
    for (const project of registry.projects) {
      const plan = createOpenPlan(
        registry,
        { kind: "selection", tokens: [project.id] },
        { hostId: runtimeHostId, zedCommand: resolvedCommand.command },
      );
      if (plan.skipped.length > 0) unavailable.push(project.id);
    }
    add(
      checks,
      "projects.available",
      true,
      unavailable.length === 0
        ? "all projects are available on this host"
        : `${registry.projects.length - unavailable.length}/${registry.projects.length} available; host-scoped: ${unavailable.join(", ")}`,
    );
  }

  const corrupt = await countCorruptRuntimeFiles(registry.source.sotPath);
  add(
    checks,
    "runtime-state.valid",
    corrupt.corruptReceipts === 0 && corrupt.corruptSessions === 0,
    corrupt.corruptReceipts === 0 && corrupt.corruptSessions === 0
      ? "receipt and session files are valid"
      : `corrupt receipts=${corrupt.corruptReceipts} sessions=${corrupt.corruptSessions}`,
  );

  return {
    schema: "zedw.doctor.v0",
    ok: checks.every((check) => check.ok),
    checks,
  };
}

function add(checks: DoctorCheck[], name: string, ok: boolean, message: string): void {
  checks.push({ name, ok, message });
}
