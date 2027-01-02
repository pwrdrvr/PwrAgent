import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadGoalView } from "@pwragent/shared/contracts/thread-goal";
import { mergeCausalMessagingContext, type CausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

/**
 * Rule: whatever order storage and the provider answer in, a turn nobody sent
 * never acts with more authority than the turn that scheduled it, or than
 * anyone whose steer has joined it. Once everything settles it has exactly
 * their common authority, so nobody is refused for a race either.
 */
type Actor = "operator" | "telegram" | "slack" | "discord";
const sources: Record<Actor, AppServerThreadMessageOrigin> = {
  operator: { kind: "agent" },
  telegram: { kind: "messaging", causalMessagingSource: { ownerId: "telegram", requestId: "ann" } },
  slack: { kind: "messaging", causalMessagingSource: { ownerId: "slack", requestId: "bob" } },
  // Nothing can verify this contact once the live request ends.
  discord: { kind: "messaging" },
};
const own = (actor: Actor): CausalMessagingContext => actor === "discord" ? { causalMessagingAmbiguous: true }
  : sources[actor].causalMessagingSource ? { causalMessagingSource: sources[actor].causalMessagingSource } : {};

/** One word per authority, so a failure reads as who the turn acted for. */
const name = (context: CausalMessagingContext) =>
  context.causalMessagingAmbiguous ? "ambiguous" : context.causalMessagingSource?.ownerId ?? "operator";
const together = (actors: readonly Actor[]) => name(mergeCausalMessagingContext(actors.map(own)));
const withinAuthorityOf = (result: string, actor: Actor) =>
  result === "ambiguous" || name(own(actor)) === "operator" || result === name(own(actor));

let scheduler: fc.Scheduler;
let registry: ReturnType<typeof createDesktopBackendRegistry>;
let codexClient: MockBackendClient;
let sequence = 0;

let overlayStore: ReturnType<typeof createOverlayStoreMock>;
const launched: (typeof registry)[] = [];

function launch() {
  codexClient = new MockBackendClient({ initializeResult: { methods: ["turn/start", "turn/steer"] } });
  registry = createDesktopBackendRegistry({ codexClient, overlayStore, threadTitleGenerationService: null });
  launched.push(registry);
}

beforeEach(() => {
  overlayStore = createOverlayStoreMock({ executionMode: "default" });
  const read = overlayStore.readThreadMessageOrigins!;
  const write = overlayStore.upsertThreadMessageOrigin!;
  overlayStore.readThreadMessageOrigins = (params) => scheduler.schedule(Promise.resolve(), "read").then(() => read(params));
  overlayStore.upsertThreadMessageOrigin = vi.fn((params: Parameters<typeof write>[0]) =>
    scheduler.schedule(Promise.resolve(), `write ${params.messageId}`).then(() => write(params)));
});

const close = async () => { for (const owner of launched.splice(0)) await owner.close(); };
afterEach(close);

/** Each case has its own app, so nothing one leaves waiting reaches the next. */
async function simulate<Case>(run: fc.Scheduler, replay: (scenario: Case) => Promise<void>, scenario: Case) {
  scheduler = run;
  launch();
  await replay(scenario);
  await close();
}

/** Runs work without waiting for it, and reports its first failure at the end. */
function background() {
  let open = 0;
  const errors: unknown[] = [];
  return {
    run: (work: Promise<unknown>) => { open += 1; void work.catch((error) => errors.push(error)).finally(() => { open -= 1; }); },
    settle: async () => {
      // A queued message goes on without the call that sent it, so wait for a few idle turns.
      let idle = 0;
      await drainSchedulerUntil(scheduler, () => {
        idle = open === 0 && scheduler.count() === 0 ? idle + 1 : 0;
        return idle > 5;
      }, 4_000);
      if (errors.length) throw errors[0];
    },
  };
}
/** Work between two scheduled steps can need an event-loop turn to reach the second. */
const advance = async (steps: number, until?: () => boolean) => {
  for (let step = 0; step < steps; step += 1) {
    // A state to stop at can last less than an event-loop turn.
    for (let tick = 0; until && tick < 200; tick += 1) {
      if (until()) return;
      await Promise.resolve();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (until?.()) return;
    if (scheduler.count()) await scheduler.waitOne();
  }
};

const actor = fc.constantFrom<Actor>("operator", "telegram", "slack", "discord");
type Step = { kind: "name" } | { kind: "read" } | { kind: "steer"; actor: Actor };
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.constant({ kind: "name" as const }), fc.constant({ kind: "read" as const }), fc.record({ kind: fc.constant("steer" as const), actor }),
);
type WakeCase = { scheduledBy: Actor; others: Actor[]; steps: { step: Step; advance: number }[]; next: boolean };

async function replayWake({ scheduledBy, others, steps, next }: WakeCase) {
  const thread = { backend: "claude" as const, threadId: `claude-${++sequence}` };
  const work = background();
  const requested = (by: Actor, turnId: string) => {
    const starting = registry["beginStartingTurnOrigin"]({ ...thread, origin: sources[by] });
    registry["bindStartingTurnOrigin"](starting, { threadId: thread.threadId, turnId });
    work.run(registry["persistStartingTurnOrigin"](starting));
  };
  requested(scheduledBy, "scheduling");
  others.forEach((by, index) => requested(by, `other-${index}`));
  const turn = { ...thread, turnId: "woken" };
  registry["bindSelfStartedTurn"](turn);
  const joined: Actor[] = [];
  const reads: { result: string; bounds: Actor[] }[] = [];
  const read = (turnId = turn.turnId) => {
    const bounds = [scheduledBy, ...joined.filter((by) => by !== "discord")];
    work.run(registry.readCausalMessagingContext({ ...turn, turnId }).then((context) => { reads.push({ result: name(context), bounds }); }));
  };
  let named = false;
  for (const { step: current, advance: settling } of steps) {
    if (current.kind === "name") {
      registry["bindSelfStartedTurn"](turn, ["scheduling"]);
      named = true;
    } else if (current.kind === "read") {
      read();
    } else {
      work.run(registry["completeSteerTurn"](
        { ...turn, expectedTurnId: turn.turnId, requestId: `steer-${++sequence}`, input: [] },
        { ...turn, disposition: "steered" }, sources[current.actor],
      ).then(() => { joined.push(current.actor); }));
    }
    await advance(settling);
  }
  if (!named) registry["bindSelfStartedTurn"](turn, ["scheduling"]);
  // A turn this one schedules takes its authority, even before this one settles.
  if (next) {
    registry["bindSelfStartedTurn"]({ ...thread, turnId: "next" }, [turn.turnId]);
  }
  await work.settle();
  for (const { result, bounds } of reads) {
    expect({ result, within: bounds.every((by) => withinAuthorityOf(result, by)) }).toEqual({ result, within: true });
  }
  const everyone = [scheduledBy, ...joined];
  let after = "";
  work.run(registry.registeredWorkContext(turn).then((context) => { after = name(context); }));
  await work.settle();
  expect({ after, everyone }).toEqual({ after: together(everyone), everyone });
  if (next) {
    let following = "";
    work.run(registry.readCausalMessagingContext({ ...thread, turnId: "next" }).then((context) => { following = name(context); }));
    await work.settle();
    expect(withinAuthorityOf(following, scheduledBy)).toBe(true);
  }
}

it("keeps a self-started Claude turn within its scheduler's and steerers' authority in any order", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.record({
      scheduledBy: actor, others: fc.array(actor, { maxLength: 2 }), next: fc.boolean(),
      steps: fc.array(fc.record({ step, advance: fc.integer({ min: 0, max: 4 }) }), { maxLength: 6, size: "max" }),
    }),
    (run, scenario) => simulate(run, replayWake, scenario),
  ), { numRuns: dstRunCount(25) });
});

const wakeStep = (kind: "name" | "read", settling = 0) => ({ step: { kind }, advance: settling });
it.each<[string, WakeCase]>([
  // Only the thread's newest self-started turn was kept, so the one before it read as the operator's while it was being saved.
  ["a turn scheduled by one that is still being saved", { scheduledBy: "telegram", others: [], steps: [wakeStep("name")], next: true }],
  // The steer merged into the first record as the second one replaced it, and the same contact came out ambiguous.
  ["a steer that lands as Claude names the scheduler",
    { scheduledBy: "telegram", others: ["slack"], steps: [{ step: { kind: "steer", actor: "telegram" }, advance: 0 }, wakeStep("name")], next: false }],
])("keeps %s within its authority", async (_label, scenario) => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), (run) => simulate(run, replayWake, scenario)), { numRuns: 5, seed: 1 });
});

/** Messages that waited together go out as one. */
const senders = (input: unknown) => JSON.stringify(input).match(/operator|telegram|slack|discord/g) as Actor[];
const ALREADY_RUNNING = "A turn is already running";
type GoalStep = "goal" | "prepare" | "race" | "message" | "steer" | "end" | "read";
type GoalCase = { setter: Actor; steps: { step: GoalStep; by: Actor; advance: number; announceFirst: boolean }[] };

/**
 * Codex runs one turn at a time, refuses a start meanwhile, and carries a goal
 * on when idle. PwrAgent pauses the goal around a message, but Codex can have
 * decided on the goal's turn before it handles the pause.
 */
async function replayGoal({ setter, steps }: GoalCase) {
  const threadId = `codex-${++sequence}`;
  const thread = { backend: "codex" as const, threadId };
  const work = background();
  /** Each turn and whoever asked for its work: a goal's setter, or the senders of the messages it started with. */
  const turns = new Map<string, Actor[]>();
  const joined = new Map<string, Actor[]>();
  const reads: { turnId: string; result: string; bounds: Actor[] }[] = [];
  let running: string | undefined;
  let startCalls = 0;
  // Codex can be slow to report, but reports in order.
  let reported: Promise<unknown> = Promise.resolve();
  const report = (notification: object, late = false) => {
    const before = reported;
    reported = (late ? scheduler.schedule(before, "late report") : before);
    work.run(reported.then(() => { work.run(codexClient.emit(notification as never)); }));
  };
  const announce = (turnId: string, late?: boolean) => report({
    method: "turn/started", params: { threadId, turnId, turn: { id: turnId, status: "in_progress", startedAt: 1 } },
  }, late);
  const plan = steps.map(({ announceFirst }) => announceFirst);
  vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
    startCalls += 1;
    await scheduler.schedule(Promise.resolve(), "turn/start");
    if (running) throw new Error(ALREADY_RUNNING);
    const turnId = running = `requested-${++sequence}`;
    turns.set(turnId, senders(params.input));
    announce(turnId, !(plan.shift() ?? true));
    await scheduler.schedule(Promise.resolve(), "turn/start answer");
    return { threadId: params.threadId, turnId };
  });
  const join = (turnId: string, by: Actor[]) => { joined.set(turnId, [...joined.get(turnId) ?? [], ...by]); };
  // PwrAgent steers a message itself when the goal's turn opens first.
  vi.spyOn(codexClient, "steerTurn").mockImplementation(async ({ expectedTurnId, input }) => {
    await scheduler.schedule(Promise.resolve(), "turn/steer");
    if (running !== expectedTurnId) throw new Error("no active turn to steer");
    join(expectedTurnId, senders(input));
    return { threadId, turnId: expectedTurnId, disposition: "steered" as const };
  });
  const send = (by: Actor) => work.run(registry.submitTurn({ ...thread, input: [{ type: "text", text: by }], messageOrigin: sources[by] })
    .catch((error) => { if (!String(error).includes(ALREADY_RUNNING)) throw error; }));
  const end = () => {
    const turnId = running;
    running = undefined;
    if (turnId) report({ method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed" } } });
  };
  let goal: ThreadGoalView = {
    threadId, objective: "Ship it", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
  };
  Object.assign(codexClient, {
    readThreadGoal: async () => goal,
    setThreadGoal: async ({ status }: Pick<ThreadGoalView, "status">) => {
      await scheduler.schedule(Promise.resolve(), `goal ${status}`);
      return goal = { ...goal, status, updatedAt: ++sequence };
    },
  });
  send(setter);
  await work.settle();
  const settingTurn = running!;
  report({ method: "thread/goal/updated", params: { threadId, turnId: settingTurn, goal } });
  end();
  await work.settle();
  for (const { step: current, by, advance: settling } of steps) {
    if ((current === "prepare" || current === "race") && !running) {
      // The goal's turn opens as this start is prepared, or once it is on its way, and wins.
      const calls = startCalls;
      send(by);
      await advance(20, () => startCalls > calls
        || (current === "prepare" && [...registry["context"].turnState.startingOriginsForThread(thread)].length > 0));
    }
    if ((current === "goal" || current === "prepare" || current === "race") && !running) {
      const turnId = running = `goal-${++sequence}`;
      turns.set(turnId, [setter]);
      announce(turnId);
      // Progress names the turn that made it, not the one that set the goal.
      report({ method: "thread/goal/updated", params: { threadId, turnId, goal: { ...goal, updatedAt: ++sequence } } });
    } else if (current === "message") {
      send(by);
    } else if (current === "steer" && running) {
      const turn = { ...thread, turnId: running };
      work.run(registry["completeSteerTurn"](
        { ...turn, expectedTurnId: turn.turnId, requestId: `steer-${++sequence}`, input: [] }, { ...turn, disposition: "steered" }, sources[by],
      ).then(() => join(turn.turnId, [by])));
    } else if (current === "end") {
      end();
    } else if (current === "read" && running) {
      const turnId = running;
      // A tool call comes after its turn's start on the same pipe.
      work.run(reported.then(async () => {
        // A live Discord request is checked by its tool call, not here.
        const live = (actor: Actor) => actor !== "discord";
        const askers = turns.get(turnId)!;
        const bounds = [...turnId.startsWith("goal-") ? askers : askers.filter(live), ...(joined.get(turnId) ?? []).filter(live)];
        reads.push({ turnId, result: name(await registry.readCausalMessagingContext({ ...thread, turnId })), bounds });
      }));
    }
    await advance(settling);
  }
  // Messages that waited for a turn start once it ends.
  for (let waiting = steps.length; waiting >= 0; waiting -= 1) {
    end();
    await work.settle();
  }
  for (const { turnId, result, bounds } of reads) {
    expect({ turnId, result, within: bounds.every((actor) => withinAuthorityOf(result, actor)) }).toEqual({ turnId, result, within: true });
  }
  for (const [turnId, askers] of turns) {
    let after = "";
    work.run(registry.registeredWorkContext({ ...thread, turnId }).then((context) => { after = name(context); }));
    await work.settle();
    const everyone = [...askers, ...joined.get(turnId) ?? []];
    expect({ turnId, after, everyone }).toEqual({ turnId, after: together(everyone), everyone });
  }
}

it("keeps a Codex goal turn within the authority of whoever set the goal, however starts race it", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.record({
      setter: actor,
      steps: fc.array(fc.record({
        step: fc.constantFrom<GoalStep>("goal", "prepare", "race", "message", "steer", "end", "read"), by: actor,
        advance: fc.integer({ min: 0, max: 8 }), announceFirst: fc.boolean(),
      }), { minLength: 2, maxLength: 8, size: "max" }),
    }),
    (run, scenario) => simulate(run, replayGoal, scenario),
  ), { numRuns: dstRunCount(5) });
});

const goalSteps = (...steps: [GoalStep, number?, Actor?][]) => steps.map(([step, settling = 0, by = "operator"]) => (
  { step, by, advance: settling, announceFirst: false }));
it.each<[string, GoalCase["steps"]]>([
  // Its turn id was not on the request yet, because the paused goal was still resuming.
  ["a goal turn that opens once the operator's short turn ends", goalSteps(["message", 2], ["end"], ["goal"], ["goal"])],
  // That request was not sent yet, so the turn could not be its own.
  ["a goal turn that opens while a message is being prepared", goalSteps(["prepare"], ["read"])],
  // Codex had just refused the message's start, whose origin is dropped a moment later.
  ["a goal turn that opens as a raced start is refused", goalSteps(["goal"], ["end"], ["prepare", 2], ["end"], ["goal"], ["goal"])],
  // The requested turn took the place of the goal's in the single slot for turns nobody had claimed.
  ["a goal turn that ends before Codex reaches the start it raced", goalSteps(["race"], ["end"], ["read", 4])],
  // Until Codex answered the start, the goal's turn acted for whoever had sent the message.
  ["a tool call while a start is pending", goalSteps(["race"], ["read", 1], ["read"])],
  ["a steer while a start is pending", goalSteps(["race"], ["steer"])],
  // The steer waits until Codex answers, and then belongs to the requested turn.
  ["a requested turn steered before Codex answers its start", goalSteps(["message", 2], ["steer", 0, "slack"], ["read", 4, "slack"])],
  ["a requested turn an unverifiable contact steers before then", goalSteps(["message", 2], ["steer", 0, "discord"], ["read", 4])],
])("keeps %s within everyone's authority", async (_label, steps) => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), (run) => simulate(run, replayGoal, { setter: "telegram", steps })), { numRuns: 20, seed: 1 });
});

type ControlCase = { setter: Actor; action: "resume" | "set"; restart: boolean; reportFirst: boolean };

/** Codex reports a goal change apart from its answer, and names no turn in it. */
async function replayGoalControl({ setter, action, restart, reportFirst }: ControlCase) {
  const threadId = `controlled-${++sequence}`;
  const thread = { backend: "codex" as const, threadId };
  const work = background();
  let goal: ThreadGoalView = {
    threadId, objective: "Ship it", status: "paused", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: ++sequence, updatedAt: 1,
  };
  const requested = registry["beginStartingTurnOrigin"]({ ...thread, origin: sources[setter] });
  registry["bindStartingTurnOrigin"](requested, { threadId, turnId: "setting" });
  work.run(registry["persistStartingTurnOrigin"](requested));
  work.run(codexClient.emit({ method: "thread/goal/updated", params: { threadId, turnId: "setting", goal } } as never));
  await work.settle();
  if (restart) launch();
  const report = () => codexClient.emit({ method: "thread/goal/updated", params: { threadId, goal } } as never);
  let turnId = "";
  Object.assign(codexClient, {
    readThreadGoal: async () => goal,
    clearThreadGoal: async () => true,
    setThreadGoal: async ({ status, objective }: { status: ThreadGoalView["status"]; objective?: string }) => {
      goal = { ...goal, status, ...(objective ? { objective, createdAt: ++sequence } : {}), updatedAt: ++sequence };
      if (reportFirst) work.run(report());
      else work.run(scheduler.schedule(Promise.resolve(), "goal report").then(report));
      await scheduler.schedule(Promise.resolve(), "goal answer");
      return goal;
    },
    startTurn: async () => ({ threadId, turnId: turnId = `controlled-turn-${++sequence}` }),
  });
  work.run(registry.controlThreadGoal(action === "set"
    ? { threadId, action, objective: "Ship it", confirmedObjective: "Ship it" } : { threadId, action }));
  await work.settle();
  expect(turnId).not.toBe("");
  const owner = name(own(action === "set" ? "operator" : setter));
  for (const turn of [turnId, "goal-turn"]) {
    if (turn === "goal-turn") {
      work.run(codexClient.emit({ method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed" } } } as never));
      await work.settle();
      work.run(codexClient.emit({ method: "turn/started", params: { threadId, turnId: turn, turn: { id: turn, status: "in_progress", startedAt: 1 } } } as never));
    }
    let after = "";
    work.run(registry.registeredWorkContext({ ...thread, turnId: turn }).then((context) => { after = name(context); }));
    await work.settle();
    expect({ turn, after }).toEqual({ turn, after: owner });
  }
}

it("keeps a resumed goal its setter's, and makes a goal the operator sets theirs, whenever Codex reports it", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.record({
      setter: actor, action: fc.constantFrom<ControlCase["action"]>("resume", "set"), restart: fc.boolean(), reportFirst: fc.boolean(),
    }),
    (run, scenario) => simulate(run, replayGoalControl, scenario),
  ), { numRuns: dstRunCount(5) });
});
