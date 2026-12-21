import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import * as registry from "../app-server/backend-registry";
import * as delivery from "../factory/factory-local-delivery";
import * as leases from "../runtime-lease-manager";
import * as settings from "../settings/desktop-settings-singleton";
import * as admission from "../storage/factory-admission-storage";
import { automaticFixture } from "./helpers/factory-automatic-fixture";

afterEach(() => {
  vi.restoreAllMocks();
  resetAppServerServiceForTests();
});

function fixture() {
  resetAppServerServiceForTests();
  const { projectKey, item, setup, library, ports } = automaticFixture();
  const config = { tracking: { [projectKey]: true }, projectPolicies: { [projectKey]: setup.localPolicy }, workflowLibrary: library };
  const host = appServerService as unknown as {
    readLocalOnlyFactoryItems(keys: string[], options: { launch: true }): Promise<FactoryLocalItem[]>;
    hydrateFactoryLocalThreadSummaries: () => Promise<unknown[]>;
    resolveFactoryProject: () => Promise<unknown>;
    readEffectiveFactoryProjectPolicies: () => Promise<unknown>;
    scheduleAutomaticFactorySteps(rows: FactoryLocalItem[]): void;
    factoryLaunchScheduler: { request(): void };
  };
  const path = "/test/project";
  const template = item();
  const oid = "b".repeat(40);
  const request = vi.fn();
  host.factoryLaunchScheduler = { request };
  host.resolveFactoryProject = async () => ({ path, origin: { remoteName: "origin" } });
  host.readEffectiveFactoryProjectPolicies = async () => new Map([[projectKey, {
    source: { ref: "refs/remotes/origin/main", commitOid: oid },
  }]]);
  vi.spyOn(registry, "getDesktopBackendRegistry").mockReturnValue({ listThreads: async () => [] } as never);
  vi.spyOn(leases, "getExistingRuntimeLeaseManager").mockReturnValue({ snapshot: () => ({ leaseHeld: true }) } as never);
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue({ read: () => config } as never);
  vi.spyOn(admission, "createFactoryWorkflowRunStorage").mockReturnValue(ports.store as never);
  // The UI can lag Git. Each fresh status probe finds a dirty checkout and stops there.
  const git = vi.spyOn(delivery, "localDeliveryGit").mockResolvedValue("# branch.oid " + oid + "\0# branch.head topic\0? dirty\0");
  const ref = (id: string) => buildThreadUrl({ backend: "codex", threadId: id });
  return async (ids: string[], excluded: string[]) => {
    const threads = ids.map((id) => ({
      source: "codex", id, threadStatus: "idle", factoryTurnCwd: "/linked/" + id,
      linkedDirectories: [{ path, worktreePath: "/linked/" + id, kind: "worktree" }],
    }));
    host.hydrateFactoryLocalThreadSummaries = async () => threads;
    let reads = 0;
    setup.automation.excludedThreadRefs = new Proxy(excluded.map(ref), {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    request.mockClear();
    git.mockClear();
    host.scheduleAutomaticFactorySteps(ids.map((threadId) => ({ ...template, threadId, threadRef: ref(threadId) })));
    const wakeReads = reads;
    // Startup and lease handover also discover work without any notification.
    await host.readLocalOnlyFactoryItems([projectKey], { launch: true });
    return { wakeReads, wakes: request.mock.calls.length, probes: git.mock.calls.map(([cwd]) => cwd).sort() };
  };
}

it("indexes the exclusions once per desktop refresh", async () => {
  const observe = fixture();
  const ids = Array.from({ length: 16 }, (_, i) => String(i));
  const result = await observe(ids, ids);
  expect(result.wakes).toBe(0);
  expect(result.wakeReads).toBeLessThanOrEqual(ids.length);
});

it("removing an exclusion restores just that checkout on the next discovery", async () => {
  const observe = fixture();
  expect((await observe(["a"], ["a"])).probes).toEqual([]);
  expect((await observe(["a", "b"], ["a", "b"])).probes).toEqual([]);
  expect((await observe(["a", "b"], ["a"])).probes).toEqual(["/linked/b"]);
  expect((await observe(["a", "b"], ["b", "a"])).wakes).toBe(0);
});

it("agrees with the saved exclusions across repeated and reordered observations", async () => {
  const observe = fixture();
  const rows = fc.array(fc.integer({ min: 0, max: 12 }).map(String), { maxLength: 20, size: "max" });
  await fc.assert(fc.asyncProperty(rows, rows, async (ids, excluded) => {
    const eligible = [...new Set(ids)].filter((id) => !excluded.includes(id));
    const result = await observe(ids, excluded);
    expect(result.wakes).toBe(Number(eligible.length > 0));
    expect(result.probes).toEqual(eligible.map((id) => "/linked/" + id).sort());
    expect(result.wakeReads).toBeLessThanOrEqual(excluded.length);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
