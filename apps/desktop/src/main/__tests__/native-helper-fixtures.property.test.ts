import { existsSync } from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestProject, TestSpecification } from "vitest/node";
import setup from "../../test-setup/native-helper-fixtures";
import { runNativeFixtureCommand } from "../../test-setup/native-helper-fixture";

vi.mock("../../test-setup/native-helper-fixture", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../test-setup/native-helper-fixture")>(),
  runNativeFixtureCommand: vi.fn(),
}));

const files = [
  path.resolve("apps/desktop/src/main/__tests__/maintenance-cargo-output.property.test.ts"),
  path.resolve("apps/desktop/src/main/__tests__/mcp-ipc-http.test.ts"),
  path.resolve("apps/desktop/src/main/__tests__/maintenance-disk-usage.property.test.ts"),
  path.resolve("apps/desktop/src/main/__tests__/thread-dependency-marker-probe.property.test.ts"),
  path.resolve("apps/desktop/src/main/__tests__/stack-engine-ports.test.ts"),
  path.resolve("apps/desktop/src/main/__tests__/unrelated.test.ts"),
];

function projectFixture(selected: string[]) {
  const provide = vi.fn();
  const rerun = vi.fn();
  const project = {
    vitest: {
      config: {
        shard: { index: 1, count: 2 },
        sequence: { sequencer: class {
          shard(_specs: TestSpecification[]) { return []; }
        } },
      },
      state: { getPaths: () => selected },
      getModuleSpecifications: (moduleId: string) => [{ moduleId, project }],
    },
    provide,
    onTestsRerun: rerun,
  } as unknown as TestProject;
  return { project, provide, rerun };
}

describe("native helper preparation", () => {
  beforeEach(() => { vi.spyOn(console, "info").mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  // Vitest supplies the already-selected lane. Every consumer in that input
  // owns a distinct directory; unrelated files must invoke no compiler.
  it("prepares exactly the consumers in the selected shard and removes only its outputs", async () => {
    await fc.assert(fc.asyncProperty(fc.subarray(files), async (selected) => {
      const roots: string[] = [];
      vi.mocked(runNativeFixtureCommand).mockImplementation(async (_command, args) => { roots.push(args.at(-1)!); });
      const { project, provide, rerun } = projectFixture(selected);
      const dispose = await setup(project);
      try {
        const expected = files.slice(0, -1).filter((file) => selected.includes(file));
        expect(roots).toHaveLength(expected.length);
        expect(new Set(roots).size).toBe(roots.length);
        expect(roots.every((root) => existsSync(root))).toBe(true);
        const helpers = provide.mock.calls.at(-1)![1];
        expect(Boolean(helpers.maintenanceCargo)).toBe(expected.includes(files[0]));
        expect(Boolean(helpers.mcpIpc)).toBe(expected.includes(files[1]));
        expect(Boolean(helpers.maintenanceAllocation)).toBe(expected.includes(files[2]));
        expect(Boolean(helpers.markerProbe)).toBe(expected.includes(files[3]));
        expect(Boolean(helpers.stackEngine)).toBe(expected.includes(files[4]));
        if (helpers.maintenanceCargo) expect(helpers.maintenanceCargo.identity).toBeUndefined();
        if (helpers.mcpIpc) expect(helpers.mcpIpc.identity).toBeDefined();
        if (helpers.maintenanceAllocation) expect(helpers.maintenanceAllocation.identity).toBeUndefined();
        if (helpers.markerProbe) expect(helpers.markerProbe.identity).toBeDefined();
        // A later selection in this test invocation can acquire the other
        // fixture, without rebuilding one already prepared.
        await rerun.mock.calls[0][0](files.map((moduleId) => ({ moduleId, project })));
        expect(roots).toHaveLength(files.length - 1);
      } finally { await dispose(); }
      expect(roots.every((root) => !existsSync(root))).toBe(true);
    }), { numRuns: 20 });
  });

  it("prepares a selected helper without sharding its lane a second time", async () => {
    const roots: string[] = [];
    vi.mocked(runNativeFixtureCommand).mockImplementation(async (_command, args) => { roots.push(args.at(-1)!); });
    const { project, provide } = projectFixture([files[4]]);
    const dispose = await setup(project);
    try {
      expect(roots).toHaveLength(1);
      expect(provide.mock.calls.at(-1)![1].stackEngine).toBeDefined();
    } finally { await dispose(); }
  });

  it("drains a sibling compiler before cleaning up a failed preparation phase", async () => {
    const roots: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const failure = new Error("controlled build failure");
    vi.mocked(runNativeFixtureCommand).mockImplementation(async (_command, args) => {
      roots.push(args.at(-1)!);
      if (roots.length === 1) throw failure;
      await gate;
    });
    const { project, provide } = projectFixture(files);
    let settled = false;
    const preparation = setup(project).catch((error: unknown) => error).finally(() => { settled = true; });
    try {
      await setImmediate();
      expect(roots).toHaveLength(files.length - 1);
      expect(settled).toBe(false);
      expect(roots[1] && existsSync(roots[1])).toBe(true);
      expect(provide).not.toHaveBeenCalled();
    } finally { release(); await preparation; }
    expect(await preparation).toBe(failure);
    expect(roots.every((root) => !existsSync(root))).toBe(true);
  });
});
