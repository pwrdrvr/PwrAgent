import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { createOverlayStoreMock, createTestDesktopBackendRegistry, MockBackendClient } from "./helpers/backend-registry-fixture";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { threadAccessRevision, threadModelRevision } from "../app-server/thread-settings-state";

// The storage invocation is the oracle: every write must still have live
// authority after arbitrary asynchronous owner reads and revocation ordering.
it("DST: revocation fences owner writes across scheduled reads", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom("model", "access"), async (scheduler, group) => {
    const overlay = createOverlayStoreMock();
    const client = new MockBackendClient({ threads: [], models: ["a", "b"].map(id => ({ id, current: id === "a" })) });
    const registry = createTestDesktopBackendRegistry({ overlayStore: overlay, codexClient: client });
    const target = { backend: "codex" as const, threadId: "thread-1" };
    try {
      await registry.setThreadModelSettings({ ...target, model: "a" });
      const before = await registry.readThreadSettingsState(target);
      let allowed = true, writes = 0, done = false, providerAccepted = false;
      const nativeSet = client.setThreadPermissions.bind(client);
      vi.spyOn(client, "setThreadPermissions").mockImplementation(async params => {
        expect(allowed, "provider command after revocation").toBe(true);
        providerAccepted = true;
        return nativeSet(params);
      });
      const get = overlay.getThreadOverlayState.bind(overlay);
      vi.spyOn(overlay, "getThreadOverlayState").mockImplementation(params => scheduler.schedule(get(params), "owner settings read"));
      const writeModel = overlay.setThreadModelSettings.bind(overlay);
      const writeAccess = overlay.setThreadExecutionMode.bind(overlay);
      vi.spyOn(overlay, "setThreadModelSettings").mockImplementation(async params => {
        expect(allowed, "model write after revocation").toBe(true); writes++;
        return writeModel(params);
      });
      vi.spyOn(overlay, "setThreadExecutionMode").mockImplementation(async params => {
        expect(allowed || providerAccepted, "access persistence without an authorized provider acceptance").toBe(true); writes++;
        return writeAccess(params);
      });
      const guard = { expectedRevision: group === "model" ? threadModelRevision(before) : threadAccessRevision(before),
        authorize() { if (!allowed) throw new Error("Revoked"); } };
      const operation = group === "model" ? registry.setThreadModelSettings({ ...target, model: "b" }, guard)
        : registry.setThreadExecutionMode({ ...target, executionMode: "full-access" }, guard);
      const result = operation.then(() => "accepted", error => {
        expect(String(error)).toMatch(/Revoked/); return "refused";
      }).finally(() => { done = true; });
      const revoke = scheduler.schedule(Promise.resolve(), "revoke phone").then(() => { allowed = false; });
      await drainSchedulerUntil(scheduler, () => done);
      await scheduler.waitAll(); await revoke;
      if (await result === "refused") expect(writes).toBe(0);
    } finally { vi.restoreAllMocks(); await registry.close(); }
  }), { numRuns: dstRunCount(5) });
});
