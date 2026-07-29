import { mkdir, readdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ZedwError } from "./errors.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ZedwError("INVALID_VALUE", `${label} must be a non-empty string.`);
  }
  return value;
}

export function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new ZedwError("INVALID_VALUE", `${label} must be an array of strings.`);
  }
  return value;
}

export async function listTypeScriptFiles(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => resolve(directory, entry.name))
      .sort();
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

export async function importDefault<T>(filePath: string): Promise<T> {
  const fileStats = await stat(filePath);
  const url = pathToFileURL(filePath);
  url.searchParams.set("mtime", String(fileStats.mtimeMs));
  const moduleValue = (await import(url.href)) as { default?: unknown };
  if (moduleValue.default === undefined) {
    throw new ZedwError("MISSING_DEFAULT_EXPORT", `${filePath} has no default export.`);
  }
  return moduleValue.default as T;
}

export async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await Bun.write(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
