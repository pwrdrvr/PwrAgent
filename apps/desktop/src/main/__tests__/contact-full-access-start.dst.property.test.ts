import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import {
  createKimiAcpRegistry, createOverlayStoreMock, createTestDesktopBackendRegistry, MockBackendClient,
} from "./helpers/backend-registry-fixture";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

// Rule: a contact's text runs with Full Access only if messaging cleared the
// contact, whatever the operator changes while the turn is starting and
// whatever access the turn itself names.
type Scenario = {
  backend: "codex" | "claude" | "acp:grok";
  stored: ThreadExecutionMode;
  /** The operator's change, made after some steps of the start. */
  asked: ThreadExecutionMode;
  after: number;
  /** The access that the turn names, as one that a desktop composer scheduled does. */
  named?: ThreadExecutionMode;
  cleared: boolean;
  /** Only Claude's own session has the thread's access. */
  unlisted?: boolean;
};

/** Grok keeps a thread's access in its session, behind the session's lock. */
function grokRegistry(overlayStore: ReturnType<typeof createOverlayStoreMock>, stored: ThreadExecutionMode) {
  const { registry } = createKimiAcpRegistry({
    acpBackendId: "acp:grok", overlayStore, sessionId: "thread-1",
    sessions: [{ backendId: "acp:grok", sessionId: "thread-1", title: "Fixture", status: "idle", executionMode: stored, createdAt: 1, updatedAt: 1 }],
  });
  const acp = registry["acpBackend"];
  // The move relaunches Grok's process. The registry's own order is under test.
  vi.spyOn(acp, "moveGrokSession").mockImplementation(async (threadId, executionMode) => {
    acp.upsertSession({ ...acp.getSession("acp:grok", threadId)!, executionMode });
  });
  return registry;
}

async function replay(scheduler: fc.Scheduler, { backend, stored, asked, after, named, cleared, unlisted }: Scenario) {
  const threadId = "thread-1";
  const codexClient = new MockBackendClient({ initializeResult: { methods: ["turn/start", "thread/resume"] } });
  const overlayStore = createOverlayStoreMock({ overlays: {
    [`${backend}:${threadId}`]: { backend, threadId, ...(!unlisted && { executionMode: stored }), extraLinkedDirectories: [] },
  } });
  const registry = backend === "acp:grok" ? grokRegistry(overlayStore, stored)
    : createTestDesktopBackendRegistry({ codexClient, overlayStore });
  let ran: ThreadExecutionMode | undefined;
  const claude = registry["claudeBackend"];
  let saved = stored;
  vi.spyOn(claude, "executionMode").mockImplementation(async () => saved);
  vi.spyOn(claude, "setExecutionMode").mockImplementation(async (_id, mode) => { saved = mode; });
  vi.spyOn(claude, "startTurn").mockImplementation(async ({ executionMode }) => {
    ran = executionMode ?? saved;
    return { backend: "claude", threadId, turnId: "turn-1" };
  });
  registry["startAcpTurnLocked"] = async () => {
    ran = registry["acpBackend"].getSession("acp:grok", threadId)?.executionMode;
    return { backend, threadId, turnId: "turn-1" };
  };
  const start = codexClient.startTurn.bind(codexClient);
  codexClient.startTurn = async (params) => {
    ran = params.sandbox === "danger-full-access" ? "full-access" : "default";
    return await start(params);
  };
  const read = overlayStore.getThreadOverlayState;
  overlayStore.getThreadOverlayState = async (ref) => {
    await scheduler.schedule(Promise.resolve(), "read");
    return await read(ref);
  };
  try {
    let settled = 0;
    let refusal: string | undefined;
    const turn = registry.startTurn({
      backend, threadId, input: [{ type: "text", text: "From a contact" }],
      ...(named && { executionMode: named }),
      messageOrigin: { kind: "messaging", ...(cleared && { fullAccessCleared: true as const }) },
    }).catch((error: Error) => { refusal = error.message; }).finally(() => { settled++; });
    const change = (async () => {
      for (let step = 0; step < after; step++) await scheduler.schedule(Promise.resolve(), "operator");
      await registry.setThreadExecutionMode({ backend, threadId, executionMode: asked });
    })().finally(() => { settled++; });
    await drainSchedulerUntil(scheduler, () => settled === 2, 2000);
    await Promise.all([turn, change]);
    // Grok refuses a turn that names less access than its session has.
    if (backend === "acp:grok" && refusal?.includes("cannot apply a lower access mode")) return;
    if (cleared) expect(refusal).toBeUndefined();
    else {
      expect(ran).not.toBe("full-access");
      // It either ran with less, or the contact learns why not.
      if (refusal === undefined) expect(ran).toBeDefined();
      else {
        expect(refusal).toContain("not allowed to use it from messaging");
        expect(named ? [named] : [stored, asked]).toContain("full-access");
      }
    }
  } finally {
    // Closing reads the store too, and nothing drains the scheduler any more.
    overlayStore.getThreadOverlayState = read;
    await registry.close();
  }
}

const mode = fc.constantFrom<ThreadExecutionMode>("default", "auto", "full-access");
const after = fc.nat({ max: 24 });
const scenario = fc.record({
  backend: fc.constantFrom("codex", "claude", "acp:grok"), stored: mode, asked: mode, after, cleared: fc.boolean(),
  named: fc.option(mode, { nil: undefined }),
});

describe("a contact's turn while its thread's access changes", () => {
  it("never starts with Full Access that messaging did not clear", async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), scenario, replay), { numRuns: dstRunCount(5) });
  });

  // Found by the property: the change lands after the first check. This seed
  // reaches it on each backend.
  it.each(["codex", "claude", "acp:grok"] as const)("notices a %s thread raised while the turn starts", async (backend) => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), after, (scheduler, after) =>
      replay(scheduler, { backend, stored: "default", asked: "full-access", after, cleared: false })), { seed: 7, numRuns: dstRunCount(20) });
  });

  it("reads the access that only Claude's session has", async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), (scheduler) => replay(scheduler, {
      backend: "claude", stored: "full-access", asked: "full-access", after: 24, cleared: false, unlisted: true,
    })), { numRuns: 1 });
  });

  it("does not take the access that a turn names for clearance", async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom("codex" as const, "claude" as const), (scheduler, backend) =>
      replay(scheduler, { backend, stored: "default", asked: "default", after: 0, named: "full-access", cleared: false })), { numRuns: 2 });
  });
});
