import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { TestProject, TestSpecification } from "vitest/node";
import * as nativeFixture from "../../test-setup/native-helper-fixture";
import { createNativeHelperFixture, runNativeFixtureCommand } from "../../test-setup/native-helper-fixture";
import setup, { nativeHelperConsumers } from "../../test-setup/native-helper-fixtures";
import { isProcessIdAlive } from "../process-tree";

describe("native helper fixture ownership", () => {
  it("requires only the native helpers used by the selected files", () => {
    const cargo = path.resolve("apps/desktop/src/main/__tests__/maintenance-cargo-output.property.test.ts");
    const allocation = path.resolve("apps/desktop/src/main/__tests__/maintenance-disk-usage.property.test.ts");
    const ipc = path.resolve("apps/desktop/src/main/__tests__/mcp-ipc-http.test.ts");
    const codexIpc = path.resolve("apps/desktop/src/main/__tests__/codex-agent-tool-ipc.property.test.ts");
    const launcher = path.resolve("apps/desktop/src/main/__tests__/windows-git-job-launcher.test.ts");
    fc.assert(fc.property(
      fc.array(fc.constantFrom(cargo, allocation, ipc, codexIpc, launcher, path.resolve("unrelated.test.ts"))),
      (files) => {
        const httpConsumers = [
          ...(files.includes(cargo) ? ["maintenanceCargo"] : []),
          ...(files.includes(allocation) ? ["maintenanceAllocation"] : []),
          ...(files.includes(ipc) ? ["mcpIpc"] : []),
        ];
        expect(nativeHelperConsumers(files, "darwin")).toEqual([
          ...httpConsumers,
          ...(files.includes(codexIpc) ? ["mcpStdio"] : []),
        ]);
        expect(nativeHelperConsumers(files, "win32")).toEqual([
          ...httpConsumers,
          ...(files.includes(launcher) ? ["windowsGitJobLauncher"] : []),
        ]);
      },
    ), { examples: [[[launcher]], [[codexIpc]], [[ipc, codexIpc]]] });
  });

  it.each([["6.4.0", []], ["6.5.0", ["mcpStdio"]], ["7.0.0", ["mcpStdio"]]] as const)(
    "selects the stdio fixture only on a Linux kernel with peer credentials (%s)",
    (kernel, expected) => {
      const codexIpc = path.resolve("apps/desktop/src/main/__tests__/codex-agent-tool-ipc.property.test.ts");
      expect(nativeHelperConsumers([codexIpc], "linux", "x64", kernel)).toEqual(expected);
    },
  );

  it("prepares the native pipe probe only for its selected Windows x64 suite", () => {
    const probe = path.resolve("apps/desktop/scripts/windows-pipe-observation.test.mjs");
    expect(nativeHelperConsumers([probe], "win32", "x64")).toEqual(["windowsPipeProbe"]);
    expect(nativeHelperConsumers([probe], "win32", "arm64")).toEqual([]);
    expect(nativeHelperConsumers([probe], "darwin", "x64")).toEqual([]);
    expect(nativeHelperConsumers([], "win32", "x64")).toEqual([]);
  });

  it("prepares the compiled Job launcher for a standalone Windows navigation Git reuse rerun", () => {
    const navigation = path.resolve("apps/desktop/src/main/__tests__/navigation-stack-git-reuse.property.test.ts");
    expect(nativeHelperConsumers([navigation], "win32")).toEqual(["windowsGitJobLauncher"]);
    expect(nativeHelperConsumers([navigation], "darwin")).toEqual([]);
  });

  it("prepares only the compiled Job launcher for standalone Windows archive and hibernation reruns", () => {
    const archive = path.resolve("apps/desktop/src/main/__tests__/archive-worktree-restart.test.ts");
    const hibernation = path.resolve("apps/desktop/src/main/__tests__/checkout-hibernation.test.ts");
    expect(nativeHelperConsumers([archive], "win32")).toEqual(["windowsGitJobLauncher"]);
    expect(nativeHelperConsumers([hibernation], "win32")).toEqual(["windowsGitJobLauncher"]);
    expect(nativeHelperConsumers([archive, hibernation], "darwin")).toEqual([]);
  });

  it.each([
    "factory-publication.test.ts",
    "git-command-contract.test.ts",
    "git-runtime.test.ts",
    "git-working-state-service.test.ts",
    "sidebar-checkout-launch-storm.property.test.ts",
    "stack-reader.property.test.ts",
  ])("prepares only the compiled Job launcher for standalone Windows %s runs", (filename) => {
    const suite = path.resolve("apps/desktop/src/main/__tests__", filename);
    expect(nativeHelperConsumers([suite], "win32")).toEqual(["windowsGitJobLauncher"]);
    expect(nativeHelperConsumers([suite], "darwin")).toEqual([]);
  });

  it("does not prepare the compiled Job launcher for non-consumer git-head-branch-environment.property.test.ts", () => {
    const suite = path.resolve("apps/desktop/src/main/__tests__/git-head-branch-environment.property.test.ts");
    expect(nativeHelperConsumers([suite], "win32")).toEqual([]);
  });

  it.each([
    ["windowsGitJobLauncher", "src/main/__tests__/windows-git-job-launcher.test.ts"],
    ["windowsPipeProbe", "scripts/windows-pipe-observation.test.mjs"],
  ] as const)("rebuilds %s on a selected watch rerun", async (consumer, testFile) => {
    const { platform, arch } = process;
    const testPath = path.resolve("apps/desktop", testFile);
    const provide = vi.fn();
    let rerun!: (specs: TestSpecification[]) => Promise<void>;
    const project = {
      provide,
      onTestsRerun: (callback: typeof rerun) => { rerun = callback; },
      vitest: { config: {}, state: { getPaths: () => [testPath] }, getModuleSpecifications: () => [spec] },
    } as unknown as TestProject;
    const spec = { project, moduleId: testPath } as TestSpecification;
    let source = "first build";
    const build = vi.spyOn(nativeFixture, "runNativeFixtureCommand").mockImplementation(async (_command, args, signal) => {
      if (consumer === "windowsPipeProbe") {
        expect(signal).toBeInstanceOf(AbortSignal);
        writeFileSync(args.find((arg) => arg.startsWith("/out:"))!.slice(5), source);
      } else {
        writeFileSync(path.join(args[1]!, "pwragent-windows-job.exe"), source);
      }
    });
    const preparing = `[native-helper-fixtures] preparing ${consumer}`;
    const ready = `[native-helper-fixtures] ready ${consumer}`;
    const info = console.info.bind(console);
    const progress = vi.spyOn(console, "info").mockImplementation((...args) => {
      if (args.length === 1 && (args[0] === preparing || args[0] === ready)) return;
      info(...args);
    });
    let dispose: (() => Promise<void>) | undefined;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      Object.defineProperty(process, "arch", { value: "x64" });
      dispose = await setup(project);
      const first = provide.mock.lastCall![1][consumer];
      expect(readFileSync(first, "utf8")).toBe("first build");
      await rerun([]);
      expect(build).toHaveBeenCalledTimes(1);
      source = "edited native source";
      await rerun([spec]);
      const second = provide.mock.lastCall![1][consumer];
      expect(readFileSync(second, "utf8")).toBe(source);
      expect(existsSync(first)).toBe(false);
      expect(progress.mock.calls).toEqual([[preparing], [ready], [preparing], [ready]]);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      Object.defineProperty(process, "arch", { value: arch });
      build.mockRestore();
      progress.mockRestore();
      await dispose?.();
    }
  });

  it("stops an active compiler on deadline and drains before removing its build tree", async () => {
    const deadline = new AbortController();
    const timeout = new DOMException("Compiler deadline expired", "TimeoutError");
    const fixture = createNativeHelperFixture((root) => runNativeFixtureCommand(process.execPath, ["-e", `
      const fs = require("node:fs");
      const [pidFile, release] = process.argv.slice(1);
      fs.writeFileSync(pidFile, String(process.pid));
      const timer = setInterval(() => { if (fs.existsSync(release)) clearInterval(timer); }, 10);
    `, path.join(root, "compiler.pid"), path.join(root, "release")], deadline.signal));
    const result = vi.fn();
    void fixture.ready.then(() => result("completed"), result);
    try {
      const pid = await vi.waitFor(() => {
        const pid = Number(readFileSync(path.join(fixture.root, "compiler.pid"), "utf8"));
        expect(isProcessIdAlive(pid)).toBe(true);
        return pid;
      }, { timeout: 5_000 });
      const cleanup = fixture.dispose();
      deadline.abort(timeout);
      await vi.waitFor(() => expect(result).toHaveBeenCalledWith(timeout), { timeout: 2_000 });
      expect(isProcessIdAlive(pid)).toBe(false);
      await cleanup;
      expect(existsSync(fixture.root)).toBe(false);
    } finally {
      if (existsSync(fixture.root)) writeFileSync(path.join(fixture.root, "release"), "");
      await fixture.dispose();
    }
  });

  // Model: requesting teardown does not transfer output ownership away from
  // an unfinished compiler, whether that compiler later succeeds or fails.
  it("joins preparation before deleting output, including failed preparation", async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 4 }), async (fails, disposals) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const failure = new Error("controlled compiler failure");
      const fixture = createNativeHelperFixture(async (root) => {
        writeFileSync(path.join(root, "main.obj"), "compiler owns this output");
        await gate;
        if (fails) throw failure;
        return "compiled helper";
      });
      const result = fixture.ready.catch((error: unknown) => error);
      const cleanups = Array.from({ length: disposals }, () => fixture.dispose());
      try {
        await Promise.resolve();
        expect(existsSync(path.join(fixture.root, "main.obj"))).toBe(true);
      } finally {
        release();
        await Promise.all([result, ...cleanups]);
      }
      expect(await result).toBe(fails ? failure : "compiled helper");
      expect(existsSync(fixture.root)).toBe(false);
    }), { numRuns: 12 });
  });

  // The process table and filesystem are independent oracles. The driver
  // exits before its compiler, which closes stdio but still owns main.obj.
  // Finite Windows builds retire that descendant; POSIX waits for completion.
  it.each([0, 7])("drains a compiler descendant after driver exit %s before publishing readiness or removing files", async (exitCode) => {
    const control = mkdtempSync(path.join(os.tmpdir(), "native-compiler-control-"));
    const entered = path.join(control, "entered"), release = path.join(control, "release");
    const done = path.join(control, "done");
    const driverPid = path.join(control, "driver");
    const driverExit = path.join(control, "driver-exit");
    const compiler = `
      const fs = require("node:fs");
      const [root, entered, release, done] = process.argv.slice(1);
      const object = require("node:path").join(root, "main.obj");
      fs.writeFileSync(object, "compiling");
      fs.writeFileSync(entered, String(process.pid));
      function compile() {
        if (!fs.existsSync(release)) return setTimeout(compile, 10);
        fs.writeFileSync(object, "compiled");
        fs.writeFileSync(done, "finished");
      }
      compile();
    `;
    const fixture = createNativeHelperFixture(async (root) => {
      const driver = `
        require("node:fs").writeFileSync(${JSON.stringify(driverPid)}, String(process.pid));
        // Bypass Node's own kill-child-on-exit Job on Windows. Detachment
        // does not request Job breakaway, so PwrAgent still owns the compiler.
        const child = require("node:child_process").spawn(process.execPath,
          ["-e", ${JSON.stringify(compiler)}, ...process.argv.slice(1)],
          { stdio: "ignore", detached: process.platform === "win32" });
        child.unref();
        function finishDriver() {
          if (!require("node:fs").existsSync(${JSON.stringify(driverExit)})) return setTimeout(finishDriver, 10);
          process.exitCode = ${exitCode};
        }
        finishDriver();
      `;
      await runNativeFixtureCommand(process.execPath, ["-e", driver, root, entered, release, done]);
    });
    let settled = false;
    const result = fixture.ready.catch((error: unknown) => error).finally(() => { settled = true; });
    let cleanup: Promise<void> | undefined;
    try {
      await vi.waitFor(() => {
        expect(existsSync(entered)).toBe(true);
        expect(isProcessIdAlive(Number(readFileSync(driverPid, "utf8")))).toBe(true);
      }, { timeout: 5_000 });
      expect(settled).toBe(false);
      cleanup = fixture.dispose();
      await Promise.resolve();
      expect(existsSync(path.join(fixture.root, "main.obj"))).toBe(true);
      writeFileSync(driverExit, "driver finished");
      if (process.platform !== "win32") {
        await vi.waitFor(() => expect(isProcessIdAlive(Number(readFileSync(driverPid, "utf8")))).toBe(false));
        expect(settled).toBe(false);
        writeFileSync(release, "finish compilation");
      }
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 5_000 });
      await result;
      expect(isProcessIdAlive(Number(readFileSync(entered, "utf8")))).toBe(false);
      expect(existsSync(done)).toBe(process.platform !== "win32");
    } finally {
      writeFileSync(driverExit, "driver finished");
      writeFileSync(release, "finish compilation");
      await result;
      await vi.waitFor(() => {
        expect(isProcessIdAlive(Number(readFileSync(entered, "utf8")))).toBe(false);
      }, { timeout: 5_000 });
      await (cleanup ?? fixture.dispose());
      rmSync(control, { recursive: true, force: true });
    }
    if (exitCode === 0) expect(await result).toBeUndefined();
    else expect(await result).toEqual(expect.objectContaining({ message: expect.stringContaining("exited 7") }));
    expect(existsSync(fixture.root)).toBe(false);
  });
});
