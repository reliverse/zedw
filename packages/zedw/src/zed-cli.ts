import { access, constants } from "node:fs/promises";
import { delimiter, extname, isAbsolute, join } from "node:path";

export interface ResolveZedCommandOptions {
  configured?: string;
  explicit?: string;
  platform?: NodeJS.Platform;
}

export interface ResolvedZedCommand {
  command: string;
  executablePath?: string;
}

export async function resolveZedCommand(
  options: ResolveZedCommandOptions = {},
): Promise<ResolvedZedCommand> {
  const platform = options.platform ?? process.platform;
  const configured = options.explicit ?? options.configured;
  const candidates = configured
    ? [configured]
    : platform === "linux"
      ? ["zed", "zeditor"]
      : ["zed"];

  for (const command of candidates) {
    const executablePath = await findExecutable(command, platform);
    if (executablePath) return { command, executablePath };
  }
  return { command: candidates[0] ?? "zed" };
}

export async function findExecutable(
  command: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return await executableExists(command, platform) ? command : undefined;
  }

  const pathEntries = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const hasExtension = extname(command) !== "";
  const extensions = platform === "win32"
    ? hasExtension
      ? [""]
      : ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)]
    : [""];

  for (const directory of pathEntries) {
    for (const extension of extensions) {
      const candidate = join(directory, `${command}${extension}`);
      if (await executableExists(candidate, platform)) return candidate;
      if (platform === "win32" && extension) {
        const lowerCandidate = join(directory, `${command}${extension.toLowerCase()}`);
        if (lowerCandidate !== candidate && await executableExists(lowerCandidate, platform)) {
          return lowerCandidate;
        }
      }
    }
  }
  return undefined;
}

async function executableExists(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    await access(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
