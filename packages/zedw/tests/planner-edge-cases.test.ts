import { describe, expect, test } from "bun:test";
import { createOpenPlan, resolveProjectTarget } from "../src/planner.ts";
import type { ProjectDefinition, RegistryIr, RootDefinition, RuntimeHost } from "../src/types.ts";

const linuxHost: RuntimeHost = { id: "linux", platform: "linux", hostname: "mint" };

function registry(projects: ProjectDefinition[], roots: RootDefinition[] = []): RegistryIr {
  return {
    schema: "zedw.registry-ir.v0",
    source: { sotPath: "/repo/.private/zedw" },
    defaults: { launchDelayMs: 0, openBehavior: "new-window" },
    hosts: [
      { id: "linux", platform: "linux", hostname: "mint" },
      { id: "windows", platform: "windows", hostname: "pc" },
    ],
    roots,
    projects,
    presets: [{ id: "all", label: "All", projects: ["*"] }],
  };
}

describe("planner edge cases", () => {
  test("keeps host-scoped projects as structured skips instead of aborting a preset", () => {
    const value = registry([
      {
        id: "portable",
        label: "Portable",
        locations: [{ kind: "ssh", host: "server", path: "/repo" }],
      },
      {
        id: "windows-only",
        label: "Windows Only",
        locations: [{ kind: "local", host: "windows", path: "C:\\repo" }],
      },
    ]);
    const plan = createOpenPlan(value, { kind: "preset", id: "all" }, { hostId: "linux" });
    expect(plan.operations.map((entry) => entry.projectId)).toEqual(["portable"]);
    expect(plan.skipped.map((entry) => entry.projectId)).toEqual(["windows-only"]);
  });

  test("inherits host scope from a local root", () => {
    const value = registry(
      [{ id: "local", label: "Local", locations: [{ kind: "local", root: "win-root", path: "project" }] }],
      [{ id: "win-root", kind: "local", host: "windows", path: "C:\\dev" }],
    );
    const plan = createOpenPlan(value, { kind: "selection", tokens: ["local"] }, { hostId: "linux" });
    expect(plan.operations).toHaveLength(0);
    expect(plan.skipped[0]?.failure.code).toBe("NO_LOCATION_FOR_HOST");
  });

  test("encodes SSH path fragments and spaces without breaking the URI", () => {
    const project: ProjectDefinition = {
      id: "special",
      label: "Special",
      locations: [{ kind: "ssh", host: "server", path: "/a folder/#notes" }],
    };
    expect(resolveProjectTarget(project, [], linuxHost)).toBe(
      "ssh://server/a%20folder/%23notes",
    );
  });

  test("accepts @preset tokens in normal selections", () => {
    const value = registry([
      { id: "one", label: "One", locations: [{ kind: "uri", uri: "file:///one" }] },
    ]);
    const plan = createOpenPlan(value, { kind: "selection", tokens: ["@all"] }, { hostId: "linux" });
    expect(plan.operations.map((entry) => entry.projectId)).toEqual(["one"]);
  });
});
