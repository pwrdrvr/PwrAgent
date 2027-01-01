import fc from "fast-check";
import { expect, it } from "vitest";
import type { CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import type { BackendLaunchpadOptions } from "@pwragent/shared/contracts/backend";
import type { ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import { resolveModelSettingsFromOptions } from "../app-server/thread-model-options";
import { ThreadModelSettings } from "../app-server/thread-model-settings";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const programs = ["standard", "daybreakBlue", "daybreakRed"] as const;
const identity = { backend: "codex" as const, threadId: "daybreak" };

// A migration can only move the thread if its destination supports the
// user's choice. A later manual choice must survive any migration retry.
async function replay(
  scheduler: fc.Scheduler,
  initial: CyberAccessProgram,
  supported: CyberAccessProgram[],
  manual: CyberAccessProgram,
) {
  const clock = createSimulatedClock(10);
  let saved: ThreadOverlayState = {
    ...identity, model: "source", cyberAccessProgram: initial, extraLinkedDirectories: [],
  };
  const catalog: BackendLaunchpadOptions = { models: [
    { id: "source", availableAccessPrograms: { daybreakAvailability: "available" as const, cyber: [...programs] } },
    { id: "target", availableAccessPrograms: { daybreakAvailability: "available" as const, cyber: supported } },
  ] };
  const step = (label: string) => scheduler.schedule(Promise.resolve(), label);
  const events: string[] = [];
  const owner = new ThreadModelSettings({
    getThreadOverlayState: async () => {
      await step("read");
      return saved;
    },
    setThreadModelSettings: async (patch) => {
      await step("save");
      saved = { ...saved, ...patch, cyberAccessProgram: patch.cyberAccessProgram ?? saved.cyberAccessProgram };
      return saved;
    },
  }, {
    updateThreadMetadata: async ({ threadId }) => {
      await step("metadata");
      return { threadId };
    },
  }, {
    acquireClientForSession: async () => { throw new Error("Unexpected ACP request"); },
    getInstalledAgent: () => undefined,
    getSession: () => undefined,
  }, {
    resolveCodexModelProvidersFn: () => [],
    resolveProviderModelDefaultsFn: () => ({}),
    resolveProviderThreadModelMigrationsFn: () => ({
      codex: { revision: "move", model: "target", createdAt: 5 },
    }),
  }, async ({ notification }) => {
    await step("notify");
    if (notification.method === "thread/modelSettings/updated") {
      events.push(notification.params.model + "/" + notification.params.cyberAccessProgram);
    }
  }, () => ({
    findThreadForWorkspaceHandoff: async () => undefined,
    getBackendLaunchpadOptions: async () => {
      await step("catalog");
      return catalog;
    },
    resolveModelSettings: async (backend, settings) => {
      await step("resolve");
      return resolveModelSettingsFromOptions(backend, catalog, settings);
    },
    threadHasActiveTurn: () => false,
    getActiveTurnForThread: () => undefined,
    acpSessionPromptLocks: new PerKeyAsyncLock(),
    threadInfoStore: { getSummary: () => undefined },
  }));
  try {
    const migrate = () => owner.applyThreadModelMigration({ ...identity, threadCreatedAt: 1 });
    const order: string[] = [];
    const requests = [
      step("migrate").then(() => {
        order.push("migrate");
        return migrate();
      }),
      step("choose").then(() => {
        order.push("choose");
        return owner.setThreadModelSettings({ ...identity, model: "source", cyberAccessProgram: manual });
      }),
    ];
    let done = false;
    const results = Promise.allSettled(requests).then(async ([migration, edit]) => {
      const retry = await migrate();
      return { migration, edit, retry };
    }).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const { migration, edit, retry } = await results;
    expect(edit.status).toBe("fulfilled");
    const canMove = supported.includes(initial);
    const expected = order[0] === "choose" ? "acknowledged-manual-change" : canMove ? "applied" : "unavailable";
    expect(migration).toMatchObject({ status: "fulfilled", value: { status: expected } });
    expect(retry.status).toBe(expected === "unavailable" ? "acknowledged-manual-change" : "already-applied");
    expect(events).toEqual([
      ...(expected === "applied" ? ["target/" + initial] : []),
      "source/" + manual,
    ]);
    expect(saved).toMatchObject({ model: "source", cyberAccessProgram: manual });
  } finally {
    clock.restore();
  }
}

it("leaves Standard intact when a migration target has no program catalog", async () => {
  // Replay the shrunk migration-first schedule in submission order.
  const fifo = fc.schedulerFor(Array.from({ length: 20 }, (_, i) => i + 1));
  await replay(fifo, "standard", [], "standard");
});

it("serializes a manual access change with migration to a partially supported catalog", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(), fc.constantFrom(...programs), fc.subarray([...programs]), fc.constantFrom(...programs), replay,
  ), { numRuns: dstRunCount(10) });
});
