import { hostname as readHostname, platform as readPlatform } from "node:os";
import { posix, win32 } from "node:path";
import { ZedwError } from "./errors.ts";
import type {
  GuardConfirmation,
  GuardLevel,
  HostDefinition,
  OpenBehavior,
  OpenOperation,
  OpenPlanIr,
  OpenPlanSkip,
  OpenRequest,
  Platform,
  ProjectDefinition,
  ProjectLocationDefinition,
  RegistryIr,
  RootDefinition,
  RuntimeHost,
} from "./types.ts";
import { OPEN_PLAN_SCHEMA } from "./types.ts";

export interface PlanOptions {
  hostId?: string;
  runtimeHostname?: string;
  runtimePlatform?: NodeJS.Platform;
  zedCommand?: string;
}

export function createOpenPlan(
  registry: RegistryIr,
  request: OpenRequest,
  options: PlanOptions = {},
): OpenPlanIr {
  const host = resolveRuntimeHost(registry.hosts, options);
  const selectedProjects = resolveSelection(registry, request);
  const preset = request.kind === "preset"
    ? registry.presets.find((entry) => entry.id === request.id)
    : undefined;
  const behavior = preset?.open?.behavior ?? registry.defaults.openBehavior;
  const zedCommand =
    options.zedCommand ?? host.zedCommand ?? registry.defaults.zedCommand ?? "zed";
  const operations: OpenOperation[] = [];
  const skipped: OpenPlanSkip[] = [];

  for (const project of selectedProjects) {
    try {
      const target = resolveProjectTarget(project, registry.roots, host);
      const guard = normalizeGuard(project);
      operations.push({
        projectId: project.id,
        projectLabel: project.label,
        provider: "zed-cli",
        behavior,
        target,
        argv: [zedCommand, behaviorFlag(behavior), target],
        guard: {
          ...guard,
          required: guard.confirmation !== "none",
        },
      });
    } catch (error) {
      if (!(error instanceof ZedwError) || error.code !== "NO_LOCATION_FOR_HOST") {
        throw error;
      }
      skipped.push({
        projectId: project.id,
        projectLabel: project.label,
        failure: { code: error.code, message: error.message },
      });
    }
  }

  return {
    schema: OPEN_PLAN_SCHEMA,
    request,
    host,
    operations,
    skipped,
  };
}

export function resolveSelection(
  registry: RegistryIr,
  request: OpenRequest,
): ProjectDefinition[] {
  const projectsById = new Map(registry.projects.map((project) => [project.id, project]));
  const projectsByKey = new Map(
    registry.projects
      .filter((project): project is ProjectDefinition & { key: number } => project.key !== undefined)
      .map((project) => [String(project.key), project]),
  );
  const presetsById = new Map(registry.presets.map((preset) => [preset.id, preset]));

  let tokens: string[];
  if (request.kind === "preset") {
    const preset = presetsById.get(request.id);
    if (!preset) {
      throw new ZedwError("UNKNOWN_PRESET", `Unknown preset: ${request.id}.`);
    }
    tokens = preset.projects;
  } else {
    tokens = request.tokens;
  }

  if (tokens.length === 0) {
    throw new ZedwError("EMPTY_SELECTION", "Select at least one project or preset.");
  }

  const selected: ProjectDefinition[] = [];
  const seen = new Set<string>();

  const addProject = (project: ProjectDefinition): void => {
    if (!seen.has(project.id)) {
      seen.add(project.id);
      selected.push(project);
    }
  };

  const addPreset = (presetId: string): void => {
    const preset = presetsById.get(presetId);
    if (!preset) {
      throw new ZedwError("UNKNOWN_PRESET", `Unknown preset: ${presetId}.`);
    }
    for (const projectId of preset.projects) {
      if (projectId === "*") {
        for (const project of registry.projects) addProject(project);
        continue;
      }
      const project = projectsById.get(projectId);
      if (!project) {
        throw new ZedwError(
          "UNKNOWN_PRESET_PROJECT",
          `Preset ${preset.id} references unknown project ${projectId}.`,
        );
      }
      addProject(project);
    }
  };

  for (const rawToken of tokens) {
    const token = rawToken.trim();
    if (!token) continue;
    if (token === "*") {
      for (const project of registry.projects) addProject(project);
      continue;
    }
    if (token.startsWith("@")) {
      addPreset(token.slice(1));
      continue;
    }
    const directProject = projectsById.get(token) ?? projectsByKey.get(token);
    if (directProject) {
      addProject(directProject);
      continue;
    }
    if (presetsById.has(token)) {
      addPreset(token);
      continue;
    }
    throw new ZedwError("UNKNOWN_SELECTION", `Unknown project key, id, or preset: ${token}.`);
  }

  if (selected.length === 0) {
    throw new ZedwError("EMPTY_SELECTION", "The selection resolved to zero projects.");
  }
  return selected;
}

export function resolveRuntimeHost(
  hosts: HostDefinition[],
  options: PlanOptions = {},
): RuntimeHost {
  const runtimePlatform = normalizePlatform(options.runtimePlatform ?? readPlatform());
  const runtimeHostname = options.runtimeHostname ?? readHostname();

  if (options.hostId) {
    const explicit = hosts.find((host) => host.id === options.hostId);
    if (!explicit) {
      throw new ZedwError("UNKNOWN_HOST", `Unknown host: ${options.hostId}.`);
    }
    return {
      id: explicit.id,
      platform: explicit.platform,
      hostname: explicit.hostname ?? runtimeHostname,
      ...(explicit.zedCommand ? { zedCommand: explicit.zedCommand } : {}),
    };
  }

  const exact = hosts.find((host) => host.hostname === runtimeHostname || host.id === runtimeHostname);
  const platformMatches = hosts.filter((host) => host.platform === runtimePlatform && !host.hostname);
  if (platformMatches.length > 1) {
    throw new ZedwError(
      "AMBIGUOUS_HOST",
      `Multiple generic ${runtimePlatform} hosts are defined: ${platformMatches.map((host) => host.id).join(", ")}. Add hostnames or pass --host.`,
    );
  }
  const selected = exact ?? platformMatches[0];
  if (selected) {
    return {
      id: selected.id,
      platform: selected.platform,
      hostname: selected.hostname ?? runtimeHostname,
      ...(selected.zedCommand ? { zedCommand: selected.zedCommand } : {}),
    };
  }

  return {
    id: runtimeHostname,
    platform: runtimePlatform,
    hostname: runtimeHostname,
  };
}

export function resolveProjectTarget(
  project: ProjectDefinition,
  roots: RootDefinition[],
  host: RuntimeHost,
): string {
  const rootsById = new Map(roots.map((root) => [root.id, root]));
  const ranked = project.locations
    .map((location) => ({ location, rank: rankLocation(location, rootsById, host) }))
    .filter((entry) => entry.rank < Number.MAX_SAFE_INTEGER)
    .sort((left, right) => left.rank - right.rank);

  const selected = ranked[0]?.location;
  if (!selected) {
    throw new ZedwError(
      "NO_LOCATION_FOR_HOST",
      `Project ${project.id} has no usable location for host ${host.id} (${host.platform}).`,
    );
  }

  if (selected.kind === "uri") return selected.uri;

  const root = selected.root ? rootsById.get(selected.root) : undefined;
  if (selected.root && !root) {
    throw new ZedwError("UNKNOWN_ROOT", `Project ${project.id} references unknown root ${selected.root}.`);
  }

  if (selected.kind === "local") {
    if (root && root.kind !== "local") {
      throw new ZedwError(
        "ROOT_KIND_MISMATCH",
        `Project ${project.id} uses local location with non-local root ${root.id}.`,
      );
    }
    const pathApi = host.platform === "windows" ? win32 : posix;
    return root ? pathApi.resolve(root.path, selected.path) : selected.path;
  }

  if (root && root.kind !== "ssh") {
    throw new ZedwError(
      "ROOT_KIND_MISMATCH",
      `Project ${project.id} uses ssh location with non-ssh root ${root.id}.`,
    );
  }
  const sshHost = selected.host ?? (root?.kind === "ssh" ? root.host : undefined);
  if (!sshHost) {
    throw new ZedwError("MISSING_SSH_HOST", `Project ${project.id} has an ssh location without host.`);
  }
  const sshUser = selected.user ?? (root?.kind === "ssh" ? root.user : undefined);
  const basePath = root?.kind === "ssh" ? root.path : "/";
  const remotePath = posix.resolve(basePath, selected.path);
  const authority = `${sshUser ? `${encodeURIComponent(sshUser)}@` : ""}${formatSshHost(sshHost)}`;
  return `ssh://${authority}${encodeRemotePath(remotePath)}`;
}

function rankLocation(
  location: ProjectLocationDefinition,
  rootsById: Map<string, RootDefinition>,
  host: RuntimeHost,
): number {
  if (location.kind === "local") {
    const root = location.root ? rootsById.get(location.root) : undefined;
    const requiredHost = location.host ?? (root?.kind === "local" ? root.host : undefined);
    if (requiredHost === host.id || requiredHost === host.hostname) return 0;
    if (!requiredHost) return 1;
    return Number.MAX_SAFE_INTEGER;
  }
  if (location.kind === "ssh") return 10;
  return 20;
}

function normalizeGuard(project: ProjectDefinition): {
  confirmation: GuardConfirmation;
  level: GuardLevel;
} {
  const level = project.guard?.level ?? "normal";
  const confirmation =
    project.guard?.confirmation ??
    (level === "danger"
      ? { kind: "typed-project-id" as const }
      : level === "careful"
        ? "once-per-session"
        : "none");
  return { confirmation, level };
}

function behaviorFlag(behavior: OpenBehavior): string {
  switch (behavior) {
    case "new-window": return "--new";
    case "add-to-focused": return "--add";
    case "reuse-focused": return "--reuse";
  }
}

function normalizePlatform(value: NodeJS.Platform): Platform {
  if (value === "win32") return "windows";
  if (value === "darwin") return "darwin";
  if (value === "linux") return "linux";
  throw new ZedwError("UNSUPPORTED_PLATFORM", `Unsupported runtime platform: ${value}.`);
}

function encodeRemotePath(value: string): string {
  return value.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function formatSshHost(value: string): string {
  return value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;
}
