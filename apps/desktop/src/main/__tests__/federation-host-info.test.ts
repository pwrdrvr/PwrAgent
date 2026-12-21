import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectFederationHostInfo,
  collectFederationLoadStatus,
  readOrCreateFederationMachineId,
} from "../federation/federation-host-info";

describe("federation host info", () => {
  const tempRoots: string[] = [];

  function makeRoot(): string {
    const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-host-info-"));
    tempRoots.push(root);
    return root;
  }

  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("mints a machine id once and returns the same id afterwards", async () => {
    const rootDir = makeRoot();

    const first = await readOrCreateFederationMachineId({ rootDir });
    const second = await readOrCreateFederationMachineId({ rootDir });

    expect(first).toMatch(/^mach_/);
    expect(second).toBe(first);
    expect(readFileSync(path.join(rootDir, "machine-id"), "utf8").trim()).toBe(
      first,
    );
  });

  it("publishes one complete machine identity during concurrent initial startup", async () => {
    const rootDir = makeRoot();
    const reads = await Promise.all(Array.from({ length: 24 }, () => readOrCreateFederationMachineId({ rootDir })));
    expect(new Set(reads).size).toBe(1);
    expect(reads[0]).toMatch(/^mach_/);
    expect(readFileSync(path.join(rootDir, "machine-id"), "utf8").trim()).toBe(reads[0]);
  });

  it("creates the root directory when it does not exist yet", async () => {
    const rootDir = path.join(makeRoot(), "nested", "root");

    const minted = await readOrCreateFederationMachineId({ rootDir });

    expect(minted).toMatch(/^mach_/);
  });

  it("collects host facts with the shared machine id", async () => {
    const rootDir = makeRoot();

    const host = await collectFederationHostInfo({ rootDir });

    expect(host.platform).toBe(process.platform);
    expect(host.hostname).toBeTruthy();
    expect(host.arch).toBeTruthy();
    expect(host.osVersion).toBeTruthy();
    expect(host.cpuCount).toBeGreaterThan(0);
    expect(host.memoryBytes).toBeGreaterThan(0);
    expect(host.diskFreeBytes).toBeGreaterThan(0);
    expect(host.machineId).toMatch(/^mach_/);
    expect(host.cpuModel).toBe(os.cpus()[0]?.model.replace(/\s+/g, " ").trim().slice(0, 120));
    // Two profiles sharing one root — the shared-hardware signal — agree.
    expect((await collectFederationHostInfo({ rootDir })).machineId).toBe(
      host.machineId,
    );
  });

  it("advertises the guest probe's answer, and omits an unknown one", async () => {
    const rootDir = makeRoot();

    expect((await collectFederationHostInfo({
      rootDir,
      detectVirtualMachine: async () => true,
    })).virtualMachine).toBe(true);
    expect("virtualMachine" in await collectFederationHostInfo({
      rootDir,
      detectVirtualMachine: async () => undefined,
    })).toBe(false);
  });

  it("samples a live load reading against the PwrAgent root's volume", async () => {
    const rootDir = makeRoot();
    const before = Date.now();

    const load = await collectFederationLoadStatus({ rootDir });

    // loadAvg* are 0 on Windows by Node contract, so only pin non-negative.
    expect(load.loadAvg1).toBeGreaterThanOrEqual(0);
    expect(load.loadAvg5).toBeGreaterThanOrEqual(0);
    expect(load.loadAvg15).toBeGreaterThanOrEqual(0);
    expect(load.availableMemoryBytes).toBeGreaterThan(0);
    expect(load.diskFreeBytes).toBeGreaterThan(0);
    expect(load.sampledAt).toBeGreaterThanOrEqual(before);
    expect(load.sampledAt).toBeLessThanOrEqual(Date.now());
  });

  it("omits diskFreeBytes when the root's volume cannot be read", async () => {
    const load = await collectFederationLoadStatus({
      rootDir: path.join(makeRoot(), "does-not-exist"),
    });

    expect(load.diskFreeBytes).toBeUndefined();
    expect(load.availableMemoryBytes).toBeGreaterThan(0);
  });

  it("derives path-free build diagnostics from startup metadata without rereading a moving checkout", async () => {
    const rootDir = makeRoot();
    let reads = 0;
    const startupPromise = Promise.resolve({
      applicationVersion: "1.6.33",
      buildIdentity: {
        kind: "development" as const,
        appPath: "/Users/operator/private-repo/apps/desktop",
        checkoutPath: "/Users/operator/private-repo",
        commitSha: "B565DFDC1234567890ABCDEF1234567890ABCDEF",
        branch: "feat/build-diagnostics",
      },
    });
    const readBuildMetadata = () => {
      reads += 1;
      return startupPromise;
    };

    const first = await collectFederationHostInfo({ rootDir, readBuildMetadata });
    const second = await collectFederationHostInfo({ rootDir, readBuildMetadata });

    expect(reads).toBe(2);
    expect(first.appVersion).toBe("1.6.33");
    expect(first.build).toEqual({
      kind: "development",
      commitSha: "b565dfdc1234567890abcdef1234567890abcdef",
      branch: "feat/build-diagnostics",
    });
    expect(second.build).toEqual(first.build);
    expect(JSON.stringify(first)).not.toContain("/Users/operator");
    expect(JSON.stringify(first)).not.toContain("checkoutPath");
    expect(JSON.stringify(first)).not.toContain("appPath");
  });

  it("emits packaged build kind without git fields and handles detached HEAD", async () => {
    const rootDir = makeRoot();
    const packaged = await collectFederationHostInfo({
      rootDir,
      buildMetadata: {
        applicationVersion: "1.6.33",
        buildIdentity: { kind: "packaged" },
      },
    });
    expect(packaged.build).toEqual({ kind: "packaged" });

    const detached = await collectFederationHostInfo({
      rootDir,
      buildMetadata: {
        applicationVersion: "1.6.33",
        buildIdentity: {
          kind: "development",
          appPath: "/repo/apps/desktop",
          checkoutPath: "/repo",
          commitSha: "0123456789abcdef",
          detachedHead: true,
          branch: "should-not-appear",
        },
      },
    });
    expect(detached.build).toEqual({
      kind: "development",
      commitSha: "0123456789abcdef",
      detachedHead: true,
    });
  });
});
