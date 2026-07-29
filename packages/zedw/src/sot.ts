import { access, mkdir } from "node:fs/promises";
import { homedir, hostname, platform } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ZedwError } from "./errors.ts";
import type {
  BootstrapConfig,
  GuardConfirmation,
  HostDefinition,
  OpenBehavior,
  PresetDefinition,
  ProjectDefinition,
  ProjectGuardDefinition,
  ProjectLocationDefinition,
  RegistryIr,
  RootDefinition,
  ZedwConfigDefinition,
} from "./types.ts";
import {
  BOOTSTRAP_SCHEMA,
  CONFIG_SCHEMA,
  REGISTRY_IR_SCHEMA,
} from "./types.ts";
import { isRecord, listTypeScriptFiles, writeJson } from "./util.ts";

const DEFAULT_DELAY_MS = 1_000;
const DEFAULT_OPEN_BEHAVIOR = "new-window" as const;
const DSL_RUNTIME_ENTRY = fileURLToPath(new URL("./dsl.ts", import.meta.url));
const SAFE_ID = /^[a-z0-9][a-z0-9._-]*$/u;
const OPEN_BEHAVIORS = new Set<OpenBehavior>(["add-to-focused", "new-window", "reuse-focused"]);

export interface ResolveSotOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  explicit?: string;
}

export function getBootstrapConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (platform() === "win32") {
    const appData = env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return join(appData, "zedw", "config.json");
  }
  const configHome = env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(configHome, "zedw", "config.json");
}

export async function resolveSotPath(options: ResolveSotOptions = {}): Promise<string> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;

  if (options.explicit) return resolvePathFrom(cwd, options.explicit);
  if (env.ZEDW_SOT) return resolvePathFrom(cwd, env.ZEDW_SOT);

  const bootstrap = await readBootstrapConfig(env);
  if (bootstrap) {
    return resolvePathFrom(dirname(getBootstrapConfigPath(env)), bootstrap.sot);
  }

  const discovered = await discoverSotUpward(cwd);
  return discovered ?? join(cwd, ".private", "zedw");
}

export async function writeBootstrapSot(
  sotPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const configPath = getBootstrapConfigPath(env);
  const config: BootstrapConfig = {
    schema: BOOTSTRAP_SCHEMA,
    sot: resolve(sotPath),
  };
  await mkdir(dirname(configPath), { recursive: true });
  await writeJson(configPath, config);
  return configPath;
}

async function readBootstrapConfig(
  env: NodeJS.ProcessEnv,
): Promise<BootstrapConfig | undefined> {
  const configPath = getBootstrapConfigPath(env);
  if (!(await exists(configPath))) return undefined;
  let value: unknown;
  try {
    value = await Bun.file(configPath).json();
  } catch (error) {
    throw new ZedwError("INVALID_BOOTSTRAP_CONFIG", `Cannot parse ${configPath}.`, { cause: error });
  }
  if (
    !isRecord(value) ||
    value.schema !== BOOTSTRAP_SCHEMA ||
    typeof value.sot !== "string" ||
    value.sot.trim() === ""
  ) {
    throw new ZedwError(
      "INVALID_BOOTSTRAP_CONFIG",
      `${configPath} must use schema ${BOOTSTRAP_SCHEMA} and contain a non-empty sot path.`,
    );
  }
  return value as unknown as BootstrapConfig;
}

async function discoverSotUpward(start: string): Promise<string | undefined> {
  let current = start;
  for (;;) {
    const candidate = join(current, ".private", "zedw");
    if (await exists(join(candidate, "zedw.ts"))) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function resolvePathFrom(base: string, value: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(base, value);
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function loadRegistry(sotPath: string): Promise<RegistryIr> {
  const rootFile = join(sotPath, "zedw.ts");
  if (!(await exists(rootFile))) {
    throw new ZedwError(
      "SOT_NOT_FOUND",
      `Zedw SOT was not found at ${sotPath}. Expected ${rootFile}. Use --sot, ZEDW_SOT, or 'zedw config set-sot'.`,
    );
  }

  const rawConfig = await importSotDefault<unknown>(rootFile);
  const config = validateConfig(rawConfig, rootFile);
  const [rawHosts, rawRoots, rawProjects, rawPresets] = await Promise.all([
    loadDefinitionDirectory<unknown>(join(sotPath, "hosts")),
    loadDefinitionDirectory<unknown>(join(sotPath, "roots")),
    loadDefinitionDirectory<unknown>(join(sotPath, "projects")),
    loadDefinitionDirectory<unknown>(join(sotPath, "presets")),
  ]);
  const hosts = rawHosts.map((value, index) => validateHost(value, `hosts[${index}]`));
  const roots = rawRoots.map((value, index) => validateRoot(value, `roots[${index}]`));
  const projects = rawProjects.map((value, index) => validateProject(value, `projects[${index}]`));
  const presets = rawPresets.map((value, index) => validatePreset(value, `presets[${index}]`));

  validateUniqueIds("host", hosts);
  validateUniqueIds("root", roots);
  validateUniqueIds("project", projects);
  validateUniqueIds("preset", presets);
  validateProjectKeys(projects);
  validateReferences(hosts, roots, projects, presets);

  return {
    schema: REGISTRY_IR_SCHEMA,
    source: { sotPath: resolve(sotPath) },
    defaults: {
      launchDelayMs: normalizeDelay(config.defaults?.launchDelayMs, "defaults.launchDelayMs"),
      openBehavior: normalizeBehavior(config.defaults?.openBehavior, "defaults.openBehavior"),
      ...(config.defaults?.zedCommand ? { zedCommand: config.defaults.zedCommand } : {}),
    },
    hosts: hosts.sort((left, right) => left.id.localeCompare(right.id)),
    roots: roots.sort((left, right) => left.id.localeCompare(right.id)),
    projects: projects.sort(compareProjects),
    presets: presets.sort((left, right) => left.id.localeCompare(right.id)),
  };
}

export async function compileRegistryFile(registry: RegistryIr): Promise<string> {
  const outputPath = join(registry.source.sotPath, "generated", "registry.ir.json");
  await writeJson(outputPath, registry);
  return outputPath;
}

async function importSotDefault<T>(filePath: string): Promise<T> {
  const result = await Bun.build({
    entrypoints: [filePath],
    format: "esm",
    target: "bun",
    plugins: [
      {
        name: "zedw-dsl-build-alias",
        setup(build) {
          build.onResolve({ filter: /^@reliverse\/zedw$/u }, () => ({ path: DSL_RUNTIME_ENTRY }));
        },
      },
    ],
  });
  if (!result.success) {
    const diagnostics = result.logs.map((log) => log.message).join("\n");
    throw new ZedwError(
      "SOT_COMPILE_FAILED",
      `Failed to compile ${filePath}.${diagnostics ? `\n${diagnostics}` : ""}`,
    );
  }
  const output = result.outputs[0];
  if (!output) throw new ZedwError("SOT_COMPILE_FAILED", `Bun produced no output for ${filePath}.`);
  const source = await output.text();
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
  const moduleValue = (await import(moduleUrl)) as { default?: unknown };
  if (moduleValue.default === undefined) {
    throw new ZedwError("MISSING_DEFAULT_EXPORT", `${filePath} has no default export.`);
  }
  return moduleValue.default as T;
}

async function loadDefinitionDirectory<T>(directory: string): Promise<T[]> {
  const files = await listTypeScriptFiles(directory);
  return Promise.all(files.map((filePath) => importSotDefault<T>(filePath)));
}

function validateConfig(value: unknown, source: string): ZedwConfigDefinition {
  if (!isRecord(value) || value.schema !== CONFIG_SCHEMA) {
    throw new ZedwError(
      "INVALID_CONFIG_SCHEMA",
      `${source} must export an object using schema ${CONFIG_SCHEMA}.`,
    );
  }
  if (value.defaults !== undefined && !isRecord(value.defaults)) {
    throw new ZedwError("INVALID_CONFIG", `${source}.defaults must be an object.`);
  }
  const defaults = value.defaults as Record<string, unknown> | undefined;
  if (defaults?.zedCommand !== undefined) requireNonEmptyString(defaults.zedCommand, `${source}.defaults.zedCommand`);
  if (defaults?.openBehavior !== undefined) normalizeBehavior(defaults.openBehavior, `${source}.defaults.openBehavior`);
  if (defaults?.launchDelayMs !== undefined) normalizeDelay(defaults.launchDelayMs, `${source}.defaults.launchDelayMs`);
  return value as unknown as ZedwConfigDefinition;
}

function validateHost(value: unknown, source: string): HostDefinition {
  if (!isRecord(value)) throw new ZedwError("INVALID_HOST", `${source} must be an object.`);
  const id = requireId(value.id, `${source}.id`);
  if (value.platform !== "darwin" && value.platform !== "linux" && value.platform !== "windows") {
    throw new ZedwError("INVALID_HOST", `${source}.platform is invalid.`);
  }
  if (value.hostname !== undefined) requireNonEmptyString(value.hostname, `${source}.hostname`);
  if (value.zedCommand !== undefined) requireNonEmptyString(value.zedCommand, `${source}.zedCommand`);
  return value as unknown as HostDefinition & { id: typeof id };
}

function validateRoot(value: unknown, source: string): RootDefinition {
  if (!isRecord(value)) throw new ZedwError("INVALID_ROOT", `${source} must be an object.`);
  requireId(value.id, `${source}.id`);
  requireNonEmptyString(value.path, `${source}.path`);
  if (value.kind === "local") {
    if (value.host !== undefined) requireId(value.host, `${source}.host`);
    return value as unknown as RootDefinition;
  }
  if (value.kind === "ssh") {
    requireNonEmptyString(value.host, `${source}.host`);
    if (value.user !== undefined) requireNonEmptyString(value.user, `${source}.user`);
    return value as unknown as RootDefinition;
  }
  throw new ZedwError("INVALID_ROOT", `${source}.kind must be local or ssh.`);
}

function validateProject(value: unknown, source: string): ProjectDefinition {
  if (!isRecord(value)) throw new ZedwError("INVALID_PROJECT", `${source} must be an object.`);
  requireId(value.id, `${source}.id`);
  requireNonEmptyString(value.label, `${source}.label`);
  if (value.key !== undefined && (!Number.isInteger(value.key) || Number(value.key) < 0)) {
    throw new ZedwError("INVALID_PROJECT_KEY", `${source}.key must be a non-negative integer.`);
  }
  if (!Array.isArray(value.locations) || value.locations.length === 0) {
    throw new ZedwError("NO_PROJECT_LOCATION", `${source}.locations must contain at least one location.`);
  }
  value.locations.forEach((location, index) => validateLocation(location, `${source}.locations[${index}]`));
  if (value.guard !== undefined) validateGuard(value.guard, `${source}.guard`);
  return value as unknown as ProjectDefinition;
}

function validateLocation(value: unknown, source: string): ProjectLocationDefinition {
  if (!isRecord(value)) throw new ZedwError("INVALID_LOCATION", `${source} must be an object.`);
  if (value.kind === "uri") {
    requireNonEmptyString(value.uri, `${source}.uri`);
    return value as unknown as ProjectLocationDefinition;
  }
  if (value.kind === "local") {
    requireNonEmptyString(value.path, `${source}.path`);
    if (value.root !== undefined) requireId(value.root, `${source}.root`);
    if (value.host !== undefined) requireId(value.host, `${source}.host`);
    return value as unknown as ProjectLocationDefinition;
  }
  if (value.kind === "ssh") {
    requireNonEmptyString(value.path, `${source}.path`);
    if (value.root !== undefined) requireId(value.root, `${source}.root`);
    if (value.host !== undefined) requireNonEmptyString(value.host, `${source}.host`);
    if (value.user !== undefined) requireNonEmptyString(value.user, `${source}.user`);
    return value as unknown as ProjectLocationDefinition;
  }
  throw new ZedwError("INVALID_LOCATION", `${source}.kind is invalid.`);
}

function validateGuard(value: unknown, source: string): ProjectGuardDefinition {
  if (!isRecord(value)) throw new ZedwError("INVALID_GUARD", `${source} must be an object.`);
  if (value.level !== undefined && !["normal", "careful", "danger"].includes(String(value.level))) {
    throw new ZedwError("INVALID_GUARD", `${source}.level is invalid.`);
  }
  if (value.visibility !== undefined && value.visibility !== "visible" && value.visibility !== "hidden") {
    throw new ZedwError("INVALID_GUARD", `${source}.visibility is invalid.`);
  }
  if (value.confirmation !== undefined) validateConfirmation(value.confirmation, `${source}.confirmation`);
  return value as unknown as ProjectGuardDefinition;
}

function validateConfirmation(value: unknown, source: string): GuardConfirmation {
  if (value === "none" || value === "each-open" || value === "once-per-session") return value;
  if (isRecord(value) && value.kind === "typed-project-id") {
    return value as unknown as GuardConfirmation;
  }
  throw new ZedwError("INVALID_GUARD", `${source} is invalid.`);
}

function validatePreset(value: unknown, source: string): PresetDefinition {
  if (!isRecord(value)) throw new ZedwError("INVALID_PRESET", `${source} must be an object.`);
  requireId(value.id, `${source}.id`);
  if (value.label !== undefined) requireNonEmptyString(value.label, `${source}.label`);
  if (!Array.isArray(value.projects) || value.projects.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
    throw new ZedwError("INVALID_PRESET", `${source}.projects must be a non-empty string array.`);
  }
  if (value.projects.length === 0) throw new ZedwError("INVALID_PRESET", `${source}.projects cannot be empty.`);
  if (value.open !== undefined) {
    if (!isRecord(value.open)) throw new ZedwError("INVALID_PRESET", `${source}.open must be an object.`);
    if (value.open.behavior !== undefined) normalizeBehavior(value.open.behavior, `${source}.open.behavior`);
    if (value.open.delayMs !== undefined) normalizeDelay(value.open.delayMs, `${source}.open.delayMs`);
  }
  return value as unknown as PresetDefinition;
}

function validateUniqueIds(label: string, values: Array<{ id: string }>): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value.id)) throw new ZedwError("DUPLICATE_ID", `Duplicate ${label} id: ${value.id}.`);
    seen.add(value.id);
  }
}

function validateProjectKeys(projects: ProjectDefinition[]): void {
  const seen = new Map<number, string>();
  for (const project of projects) {
    if (project.key === undefined) continue;
    const owner = seen.get(project.key);
    if (owner) {
      throw new ZedwError(
        "DUPLICATE_PROJECT_KEY",
        `Project key ${project.key} is used by both ${owner} and ${project.id}.`,
      );
    }
    seen.set(project.key, project.id);
  }
}

function validateReferences(
  hosts: HostDefinition[],
  roots: RootDefinition[],
  projects: ProjectDefinition[],
  presets: PresetDefinition[],
): void {
  const hostIds = new Set(hosts.map((host) => host.id));
  const rootsById = new Map(roots.map((root) => [root.id, root]));
  const projectIds = new Set(projects.map((project) => project.id));

  for (const root of roots) {
    if (root.kind === "local" && root.host && !hostIds.has(root.host)) {
      throw new ZedwError("UNKNOWN_HOST", `Root ${root.id} references unknown host ${root.host}.`);
    }
  }
  for (const project of projects) {
    for (const location of project.locations) {
      if (location.kind === "uri") continue;
      const root = location.root ? rootsById.get(location.root) : undefined;
      if (location.root && !root) {
        throw new ZedwError("UNKNOWN_ROOT", `Project ${project.id} references unknown root ${location.root}.`);
      }
      if (location.kind === "local") {
        if (location.host && !hostIds.has(location.host)) {
          throw new ZedwError("UNKNOWN_HOST", `Project ${project.id} references unknown host ${location.host}.`);
        }
        if (root && root.kind !== "local") {
          throw new ZedwError("ROOT_KIND_MISMATCH", `Project ${project.id} uses local location with ${root.kind} root ${root.id}.`);
        }
        if (root?.kind === "local" && location.host && root.host && location.host !== root.host) {
          throw new ZedwError("HOST_MISMATCH", `Project ${project.id} location host conflicts with root ${root.id}.`);
        }
      } else if (root && root.kind !== "ssh") {
        throw new ZedwError("ROOT_KIND_MISMATCH", `Project ${project.id} uses ssh location with ${root.kind} root ${root.id}.`);
      }
    }
  }
  for (const preset of presets) {
    for (const projectId of preset.projects) {
      if (projectId !== "*" && !projectIds.has(projectId)) {
        throw new ZedwError(
          "UNKNOWN_PRESET_PROJECT",
          `Preset ${preset.id} references unknown project ${projectId}.`,
        );
      }
    }
  }
}

function normalizeDelay(value: unknown, label: string): number {
  if (value === undefined) return DEFAULT_DELAY_MS;
  if (!Number.isInteger(value) || Number(value) < 0) {
    throw new ZedwError("INVALID_DELAY", `${label} must be a non-negative integer.`);
  }
  return Number(value);
}

function normalizeBehavior(value: unknown, label: string): OpenBehavior {
  if (value === undefined) return DEFAULT_OPEN_BEHAVIOR;
  if (!OPEN_BEHAVIORS.has(value as OpenBehavior)) {
    throw new ZedwError("INVALID_OPEN_BEHAVIOR", `${label} is invalid.`);
  }
  return value as OpenBehavior;
}

function requireId(value: unknown, label: string): string {
  const id = requireNonEmptyString(value, label);
  if (!SAFE_ID.test(id)) {
    throw new ZedwError("INVALID_ID", `${label} must match ${SAFE_ID.source}.`);
  }
  return id;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ZedwError("INVALID_VALUE", `${label} must be a non-empty string.`);
  }
  return value;
}

function compareProjects(left: ProjectDefinition, right: ProjectDefinition): number {
  const leftKey = left.key ?? Number.MAX_SAFE_INTEGER;
  const rightKey = right.key ?? Number.MAX_SAFE_INTEGER;
  return leftKey - rightKey || left.id.localeCompare(right.id);
}

export function currentRuntimeIdentity(): { hostname: string; platform: NodeJS.Platform } {
  return { hostname: hostname(), platform: platform() };
}
