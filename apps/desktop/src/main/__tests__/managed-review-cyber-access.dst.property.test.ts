import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { isDaybreak, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import type { ReviewRunMode } from "@pwragent/shared/contracts/agent";
import type { ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const thread = { backend: "codex" as const, threadId: "thread-parent" };
/** What each model offers this account. `bare` models an owner whose catalog names no programs. */
const offers: Record<string, CyberAccessProgram[]> = {
  blue: ["standard", "daybreakBlue"], "blue-2": ["standard", "daybreakBlue"], plain: ["standard"], bare: [],
};
type Model = keyof typeof offers;
type Settings = { model: Model; program?: CyberAccessProgram };
type Scenario = {
  before: Settings;
  /** Operator changes made after the review is submitted. */
  changes: Array<CyberAccessProgram | undefined>;
  /** The review waits for the running turn; otherwise changes race its start. */
  queued: boolean;
  model?: Model;
  chosen?: CyberAccessProgram;
  runMode?: Exclude<ReviewRunMode, "claude-code-review">;
};

async function replay(scenario: Scenario, scheduler: fc.Scheduler) {
  /** Run the scheduler until `work` settles: its handlers wait on scheduled reads. */
  const pump = async <T>(work: Promise<T>): Promise<T> => {
    let settled = false;
    void work.then(() => { settled = true; }, () => { settled = true; });
    await drainSchedulerUntil(scheduler, () => settled);
    return await work;
  };
  const { before, changes, queued, model, chosen, runMode } = scenario;
  const client = new MockBackendClient({
    initializeResult: { methods: ["thread/start", "turn/start", "review/start"] },
    models: Object.entries(offers).map(([id, cyber]) => ({
      id, label: id, current: id === "blue",
      ...(cyber.length ? { availableAccessPrograms: { cyber, daybreakAvailability: "available" as const } } : {}),
    })),
  });
  const store = createOverlayStoreMock({ overlays: { "codex:thread-parent": {
    ...thread, model: before.model, ...(before.program ? { cyberAccessProgram: before.program } : {}),
  } as ThreadOverlayState } });
  const listModels = vi.spyOn(client, "listModels");
  const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: store, threadTitleGenerationService: null });
  let outcome: "pending" | "started" | string = "pending";
  const unsubscribe = registry.onEvent((event) => {
    const { method, params } = event.notification as { method: string; params: { status?: string; error?: string } };
    if (method !== "thread/reviewStart/updated") return;
    if (params.status === "started") outcome = "started";
    if (params.status === "failed" || params.status === "cancelled") outcome = params.error ?? params.status;
  });
  const setProgram = async (program: CyberAccessProgram | undefined) => {
    await store.setThreadModelSettings({ ...thread, cyberAccessProgram: program } as never);
  };
  try {
    if (queued) await registry.publishLocalEvent({ backend: "codex", notification: {
      method: "turn/started", params: { threadId: thread.threadId, turnId: "busy", turn: { id: "busy" } },
    } } as never);
    // Only the start's own reads are scheduled; an operator change lands whole.
    let exploring = true;
    const read = store.getThreadOverlayState.bind(store);
    store.getThreadOverlayState = async (...args) => {
      if (exploring) await scheduler.schedule(Promise.resolve(), "overlay read");
      return await read(...args);
    };
    const held: Array<CyberAccessProgram | undefined> = [before.program];
    const submitted = registry.submitReview({
      ...thread, target: { type: "uncommittedChanges" },
      ...(model || chosen ? { reviewBackend: "codex" as const } : {}),
      ...(model ? { model } : {}), ...(chosen ? { cyberAccessProgram: chosen } : {}), ...(runMode ? { runMode } : {}),
    }).then((result) => {
      if (result.status === "started") outcome = "started";
    }, (error: Error) => { outcome = error.message; });
    if (queued) {
      await pump(submitted);
      held.length = 0;
      held.push(changes.length ? changes.at(-1) : before.program);
      for (const change of changes) await setProgram(change);
      const completed = registry.publishLocalEvent({ backend: "codex", notification: {
        method: "turn/completed", params: { threadId: thread.threadId, turnId: "busy", turn: { id: "busy", status: "completed" } },
      } } as never);
      await pump(completed);
    } else {
      const operator = scheduler.scheduleSequence(changes.map((change) => ({
        label: `operator picks ${change}`, builder: async () => { held.push(change); await setProgram(change); },
      })));
      await pump(operator.task);
    }
    await drainSchedulerUntil(scheduler, () => outcome !== "pending");
    exploring = false;
    while (scheduler.count() > 0) await scheduler.waitOne();

    const reviewModel = model ?? before.model;
    const native = client.lastStartReviewParams !== undefined;
    // A failed queued start also tells the reviewed thread, in a turn there.
    const turns = (client.startTurnCalls as Array<{ threadId: string; cyberAccessProgram?: CyberAccessProgram }>)
      .filter((turn) => turn.threadId !== thread.threadId);
    const settled = { scenario, outcome, native, sent: turns.map((turn) => turn.cyberAccessProgram) };
    // What the start may request, for each thread state it could have read.
    // A catalog with no program data cannot revoke a saved selection. Only
    // the original model can inherit that unconfirmed selection, and Codex
    // still has to authorize it. A different model must advertise support.
    const wanted = held.map((program) => chosen
      ?? (program && (offers[reviewModel]!.includes(program)
        || (reviewModel === before.model && reviewModel === "bare" && isDaybreak(program))) ? program : undefined));
    if (outcome === "started") {
      expect({ ...settled, engines: Number(native) + turns.length }).toMatchObject({ engines: 1 });
      if (native) expect(wanted.some((program) => !isDaybreak(program)), JSON.stringify(settled)).toBe(true);
      else expect(wanted, JSON.stringify(settled)).toContain(turns[0]!.cyberAccessProgram);
    } else {
      // Only the review's own request may be refused, never a later change to the thread...
      const contradictory = chosen !== undefined && (!offers[reviewModel]!.includes(chosen)
        || (isDaybreak(chosen) && runMode === "codex-sub-agent"));
      // ...except that the thread's own model cannot run the Daybreak it holds.
      const refused = held.some((program) => !chosen && isDaybreak(program)
        && reviewModel === before.model && reviewModel !== "bare" && !offers[reviewModel]!.includes(program));
      expect({ ...settled, allowed: contradictory || refused }).toMatchObject({ allowed: true });
      expect({ native, turns: turns.length }).toEqual({ native: false, turns: 0 });
    }
    expect(listModels.mock.calls.length, JSON.stringify(settled)).toBeLessThanOrEqual(1);
  } finally {
    unsubscribe();
    await registry.close();
  }
}

const program = fc.constantFrom<CyberAccessProgram | undefined>(undefined, "standard", "daybreakBlue");
const modelArb = fc.constantFrom<Model>("blue", "blue-2", "plain", "bare");
const scenario: fc.Arbitrary<Scenario> = fc.record({
  before: fc.record({ model: modelArb, program }),
  changes: fc.array(program, { maxLength: 3, size: "max" }),
  queued: fc.boolean(),
  model: fc.option(modelArb, { nil: undefined }),
  chosen: fc.oneof({ weight: 3, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: program }),
  runMode: fc.constantFrom(undefined, "codex-sub-agent" as const, "pwragent-sub-agent" as const),
});

// Shrunk from local sweeps of the property below.
const counterexamples: Array<[string, Scenario]> = [
  ["with an unconfirmed saved selection on its original model",
    { before: { model: "bare", program: "daybreakBlue" }, changes: [], queued: false }],
  ["without carrying an unconfirmed selection to a different model",
    { before: { model: "blue", program: "daybreakBlue" }, model: "bare", changes: [], queued: false }],
  ["with a model that explicitly refuses the saved selection",
    { before: { model: "plain", program: "daybreakBlue" }, changes: [], queued: false }],
  ["queued on Codex Sub Agent, then switched to Blue",
    { before: { model: "blue" }, changes: ["daybreakBlue"], queued: true, runMode: "codex-sub-agent" }],
  ["Standard on a model whose catalog names no programs",
    { before: { model: "bare", program: "standard" }, changes: [], queued: false, runMode: "pwragent-sub-agent" }],
];

describe("review Cyber access under concurrent thread changes", () => {
  it.each(counterexamples)("starts a review %s", async (_name, scenario) => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), (scheduler) => replay(scenario, scheduler)), { numRuns: 1 });
  });

  it("runs with an access the thread held, or refuses only the review's own request", async () => {
    await fc.assert(fc.asyncProperty(scenario, fc.scheduler(), replay), {
      numRuns: dstRunCount(5),
    });
  });
});
