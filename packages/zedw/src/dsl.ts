import type {
  HostDefinition,
  LocalLocationDefinition,
  PresetDefinition,
  ProjectDefinition,
  RootDefinition,
  SshLocationDefinition,
  UriLocationDefinition,
  ZedwConfigDefinition,
} from "./types.ts";

export function defineZedw(definition: ZedwConfigDefinition): ZedwConfigDefinition {
  return definition;
}

export function defineHost(definition: HostDefinition): HostDefinition {
  return definition;
}

export function defineRoot(definition: RootDefinition): RootDefinition {
  return definition;
}

export function defineProject(definition: ProjectDefinition): ProjectDefinition {
  return definition;
}

export function definePreset(definition: PresetDefinition): PresetDefinition {
  return definition;
}

export function localLocation(
  definition: Omit<LocalLocationDefinition, "kind">,
): LocalLocationDefinition {
  return { kind: "local", ...definition };
}

export function remoteLocation(
  definition: Omit<SshLocationDefinition, "kind">,
): SshLocationDefinition {
  return { kind: "ssh", ...definition };
}

export function uriLocation(
  definition: Omit<UriLocationDefinition, "kind">,
): UriLocationDefinition {
  return { kind: "uri", ...definition };
}
