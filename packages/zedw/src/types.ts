export const CONFIG_SCHEMA = "zedw.config.v0" as const;
export const BOOTSTRAP_SCHEMA = "zedw.bootstrap.v0" as const;
export const REGISTRY_IR_SCHEMA = "zedw.registry-ir.v0" as const;
export const OPEN_PLAN_SCHEMA = "zedw.open-plan.v0" as const;
export const RECEIPT_SCHEMA = "zedw.receipt.v0" as const;
export const SESSION_SCHEMA = "zedw.session.v0" as const;

export type Platform = "darwin" | "linux" | "windows";
export type OpenBehavior = "add-to-focused" | "new-window" | "reuse-focused";
export type GuardLevel = "careful" | "danger" | "normal";
export type GuardVisibility = "hidden" | "visible";
export type GuardConfirmation =
  | "each-open"
  | "none"
  | "once-per-session"
  | { kind: "typed-project-id" };

export interface ZedwDefaults {
  launchDelayMs?: number;
  openBehavior?: OpenBehavior;
  zedCommand?: string;
}

export interface ZedwConfigDefinition {
  schema: typeof CONFIG_SCHEMA;
  defaults?: ZedwDefaults;
}

export interface HostDefinition {
  id: string;
  platform: Platform;
  hostname?: string;
  zedCommand?: string;
  capabilities?: {
    desktop?: string;
    display?: Array<"wayland" | "x11">;
    freedesktop?: boolean;
  };
}

export interface LocalRootDefinition {
  id: string;
  kind: "local";
  path: string;
  host?: string;
}

export interface SshRootDefinition {
  id: string;
  kind: "ssh";
  host: string;
  path: string;
  user?: string;
}

export type RootDefinition = LocalRootDefinition | SshRootDefinition;

export interface LocalLocationDefinition {
  kind: "local";
  path: string;
  host?: string;
  root?: string;
}

export interface SshLocationDefinition {
  kind: "ssh";
  path: string;
  host?: string;
  root?: string;
  user?: string;
}

export interface UriLocationDefinition {
  kind: "uri";
  uri: string;
}

export type ProjectLocationDefinition =
  | LocalLocationDefinition
  | SshLocationDefinition
  | UriLocationDefinition;

export interface ProjectGuardDefinition {
  confirmation?: GuardConfirmation;
  level?: GuardLevel;
  visibility?: GuardVisibility;
}

export interface ProjectDefinition {
  id: string;
  key?: number;
  label: string;
  locations: ProjectLocationDefinition[];
  guard?: ProjectGuardDefinition;
}

export interface PresetDefinition {
  id: string;
  label?: string;
  projects: string[];
  open?: {
    behavior?: OpenBehavior;
    delayMs?: number;
  };
}

export interface RegistryIr {
  schema: typeof REGISTRY_IR_SCHEMA;
  source: {
    sotPath: string;
  };
  defaults: Required<Pick<ZedwDefaults, "launchDelayMs" | "openBehavior">> &
    Pick<ZedwDefaults, "zedCommand">;
  hosts: HostDefinition[];
  roots: RootDefinition[];
  projects: ProjectDefinition[];
  presets: PresetDefinition[];
}

export interface RuntimeHost {
  id: string;
  platform: Platform;
  hostname: string;
  zedCommand?: string;
}

export interface SelectionRequest {
  kind: "selection";
  tokens: string[];
}

export interface PresetRequest {
  kind: "preset";
  id: string;
}

export type OpenRequest = PresetRequest | SelectionRequest;

export interface StructuredFailure {
  code: string;
  message: string;
  command?: string[];
}

export interface OpenOperation {
  projectId: string;
  projectLabel: string;
  provider: "zed-cli";
  behavior: OpenBehavior;
  target: string;
  argv: string[];
  guard: {
    confirmation: GuardConfirmation;
    level: GuardLevel;
    required: boolean;
  };
}

export interface OpenPlanSkip {
  projectId: string;
  projectLabel: string;
  failure: StructuredFailure;
}

export interface OpenPlanIr {
  schema: typeof OPEN_PLAN_SCHEMA;
  request: OpenRequest;
  host: RuntimeHost;
  operations: OpenOperation[];
  skipped: OpenPlanSkip[];
}

export interface ReceiptOperation {
  projectId: string;
  projectLabel: string;
  status: "failed" | "opened" | "skipped";
  exitCode?: number;
  failure?: StructuredFailure;
}

export interface ReceiptIr {
  schema: typeof RECEIPT_SCHEMA;
  id: string;
  sessionId: string;
  startedAt: string;
  finishedAt?: string;
  status: "cancelled" | "failed" | "partial" | "running" | "succeeded";
  request: OpenRequest;
  host: RuntimeHost;
  operations: ReceiptOperation[];
  failure?: StructuredFailure;
}

export interface SessionState {
  schema: typeof SESSION_SCHEMA;
  id: string;
  createdAt: string;
  updatedAt: string;
  confirmedProjectIds: string[];
  unlockedHiddenProjectIds: string[];
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  message: string;
}

export interface DoctorResult {
  schema: "zedw.doctor.v0";
  ok: boolean;
  checks: DoctorCheck[];
}

export interface BootstrapConfig {
  schema: typeof BOOTSTRAP_SCHEMA;
  sot: string;
}
