import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const modes = ["default", "auto", "full-access"] as const;

/** The operator on the owner: change access, ask for a change after the turn, or let that turn end. */
type Change = { set: ThreadExecutionMode } | { afterTurn: ThreadExecutionMode } | "turnEnds";
type Send = { cleared: boolean; redeliver: boolean };
type Scenario = { initial: ThreadExecutionMode; pending?: ThreadExecutionMode; sends: Send[]; changes: Change[] };

/** The owner's access rules over real PWF3 peers. Every read of the mode is a scheduled step. */
async function owner() {
  const graph = await network(false);
  let stored: ThreadExecutionMode = "default";
  let queued: ThreadExecutionMode | undefined;
  let read = (): Promise<unknown> => Promise.resolve();
  const next = () => queued ?? stored;
  const ran: { requestId: string; mode: ThreadExecutionMode }[] = [];
  vi.mocked(graph.owner.desktop.registry.resolveNextTurnExecutionMode).mockImplementation(async () => {
    await read();
    return next();
  });
  graph.submitTurn.mockImplementation(async request => {
    const { text } = request.input[0];
    ran.push({ requestId: text, mode: next() });
    return { status: "started", turnId: "next", entry: { ...thread, id: request.queueEntryId } };
  });
  const apply = (change: Change) => {
    if (change === "turnEnds") {
      stored = next();
      queued = undefined;
    } else if ("set" in change) stored = change.set;
    else queued = change.afterTurn;
  };
  const dispatch = (requestId: string, cleared: boolean) => graph.client.command({
    tag: "turn.start", owner: "owner", requestId, payloadHash: new Uint8Array(32), createdAtMs: BigInt(Date.now()), target: thread,
    typedInput: { input: requestId, queuePolicy: "queue", messagingOrigin: { ...(cleared && { fullAccess: true as const }) } },
  });
  return { apply, dispatch, ran, reset(scenario: Scenario, seam: typeof read) {
    ran.length = 0;
    stored = scenario.initial;
    queued = scenario.pending;
    read = seam;
  } };
}

type Owner = Awaited<ReturnType<typeof owner>>;

async function replay(host: Owner, scenario: Scenario, scheduler: fc.Scheduler) {
  let release: (() => void) | undefined;
  // Changes compete with the reads that decide the reply, not with its transport.
  const reading = new Promise<void>(resolve => { release = resolve; });
  host.reset(scenario, () => {
    release?.();
    return scheduler.schedule(Promise.resolve(), "read access");
  });
  const sent = scenario.sends.map(({ cleared, redeliver }) => ({ requestId: crypto.randomUUID(), cleared, redeliver }));
  const outcomes = sent.map(async ({ requestId, cleared, redeliver }) => {
    const first = await host.dispatch(requestId, cleared).catch((error: unknown) => error);
    if (!redeliver) return;
    const again = await host.dispatch(requestId, cleared).catch((error: unknown) => error);
    // A lost answer makes a peer ask again. What it hears cannot change.
    if (host.ran.some(turn => turn.requestId === requestId)) expect(again).toMatchObject({ requestId, result: { turnId: "next" } });
    else expect(first).not.toMatchObject({ result: { turnId: "next" } });
  });
  // A cleared contact reads nothing, so nothing opens the gate.
  if (sent.every(({ cleared }) => cleared)) release?.();
  const changes = reading.then(() => Promise.all(scenario.changes.map(change =>
    scheduler.schedule(Promise.resolve(), JSON.stringify(change)).then(() => host.apply(change)))));
  let done = false;
  const settled = Promise.all([...outcomes, changes]).finally(() => { done = true; });
  settled.catch(() => undefined);
  await drainSchedulerUntil(scheduler, () => done, 4000);
  await settled;
  for (const { requestId, cleared } of sent) {
    const turns = host.ran.filter(turn => turn.requestId === requestId);
    expect(turns.length).toBeLessThanOrEqual(1);
    if (cleared) expect(turns).toHaveLength(1);
    else expect(turns.map(({ mode }) => mode)).not.toContain("full-access");
  }
  // No refusal without cause: access that never reaches Full Access runs every reply.
  if (![scenario.initial, scenario.pending, ...scenario.changes.flatMap(change => change === "turnEnds" ? [] : Object.values(change))]
    .includes("full-access")) expect(host.ran).toHaveLength(sent.length);
}

const mode = fc.constantFrom(...modes);
const scenario: fc.Arbitrary<Scenario> = fc.record({
  initial: mode, pending: fc.option(mode, { nil: undefined }),
  sends: fc.array(fc.record({ cleared: fc.boolean(), redeliver: fc.boolean() }), { minLength: 1, maxLength: 3 }),
  changes: fc.array(fc.oneof(fc.record({ set: mode }), fc.record({ afterTurn: mode }), fc.constant("turnEnds" as const)), { maxLength: 4 }),
});

it("refuses a contact when the thread gets Full Access after its current turn", async () => {
  await replay(await owner(), { initial: "default", pending: "full-access", sends: [{ cleared: false, redeliver: false }], changes: [] },
    fc.schedulerFor([1, 2, 3, 4]));
});

it("runs a contact when the thread loses Full Access after its current turn", async () => {
  const host = await owner();
  await replay(host, { initial: "full-access", pending: "default", sends: [{ cleared: false, redeliver: false }], changes: [] },
    fc.schedulerFor([1, 2, 3, 4]));
  expect(host.ran).toHaveLength(1);
});

it("checks access again when it changes between admission and the start", async () => {
  // Shrunk from 300 runs: the change lands after the first read of the access.
  await replay(await owner(), { initial: "default", sends: [{ cleared: false, redeliver: true }], changes: [{ afterTurn: "full-access" }] },
    fc.schedulerFor([1, 2, 3, 4]));
});

it("never runs an uncleared contact at Full Access, however access changes meanwhile", async () => {
  const host = await owner();
  await fc.assert(fc.asyncProperty(scenario, fc.scheduler(), (steps, scheduler) => replay(host, steps, scheduler)),
    { numRuns: dstRunCount(5) });
}, process.env.MBT_RUNS ? 600_000 : undefined);
