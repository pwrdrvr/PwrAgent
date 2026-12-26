import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { ServiceUiRequest, ServiceUiResponse } from "@pwragent/shared/contracts/federation-services";
import { ThreadPortsStore } from "../thread-ports";

type Step =
  /** Time for the next poll. */
  | "poll"
  /** Something outside this window changes the thread's servers. */
  | "change"
  /** The server exits, or starts again. */
  | "exit"
  /** One leg of a request or a reply arrives. */
  | "deliver"
  /** The operator leaves the thread and comes back. */
  | "reopen"
  | "stop" | "stop-fails" | "open-link";
const step = fc.constantFrom<Step>("poll", "poll", "change", "exit", "deliver", "deliver", "deliver", "reopen", "stop", "stop-fails", "open-link");

/**
 * The real store against an owner whose list carries a version, so what the
 * operator sees tells which moment of the owner it came from. Every request
 * and every reply takes a turn in the scheduler.
 */
async function replay(scheduler: fc.Scheduler, steps: readonly Step[]): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("document", { hidden: false });
  const errors: string[] = [];
  const left = new Set<string>();
  let version = 1;
  let failing = false;
  let up = true;
  const list = (at: number): ServiceUiResponse => ({
    // The version sits on a server that never exits. Port 3000 is the one clicked.
    services: [], forwards: [], servers: [{ serverId: "2:a", port: 4000, command: `v${at}` },
      ...(up ? [{ serverId: "1:a", port: 3000, command: "node" }] : [])],
  });
  const api = async ({ action, viewId }: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (action === "leave") {
      left.add(viewId);
      return { services: [], forwards: [] };
    }
    // The owner's window shows one thread. A request for one it left takes the view from the next.
    if (left.has(viewId)) errors.push(`${action} for a view already left`);
    const fails = failing && action === "stop_server";
    await scheduler.schedule(Promise.resolve(), `${action} request`);
    if (action === "stop_server" && !fails) version += 1;
    const reply = list(version);
    await scheduler.schedule(Promise.resolve(), `${action} reply`);
    if (fails) throw new Error("did not stop");
    return action === "open_link" ? { services: [], forwards: [], linkUrl: "http://localhost:3000/" } : reply;
  };
  const store = new ThreadPortsStore({ api, backend: "codex", threadId: "t" });
  const shown = () => Number(store.getSnapshot().servers[0]?.command.slice(1) ?? 0);
  let seen = 0;
  let clicks = 0;
  const unsubscribe = store.subscribe(() => {
    if (shown() < seen) errors.push(`went back from v${seen} to v${shown()}`);
    seen = Math.max(seen, shown());
  });
  let leave = store.start();
  let view = 0;
  const settle = async () => { await new Promise<void>((resolve) => { setImmediate(resolve); }); };
  try {
    for (const next of steps) {
      if (next === "poll") await vi.advanceTimersByTimeAsync(3000);
      else if (next === "change" || next === "exit") {
        version += 1;
        if (next === "exit") up = !up;
      }
      else if (next === "deliver") { if (scheduler.count()) await scheduler.waitOne(); }
      else if (next === "reopen") {
        leave();
        view += 1;
        leave = store.start();
      } else if (!store.getSnapshot().busy) {
        const from = view;
        const before = version;
        failing = next === "stop-fails";
        clicks += 1;
        void store.act(3000, next === "open-link"
          ? { action: "open_link", url: "http://localhost:3000/" }
          : { action: "stop_server", serverId: "1:a", port: 3000 }).then(() => {
          clicks -= 1;
          if (next === "stop" && from === view && shown() <= before) errors.push(`Stop finished, and the list still shows v${shown()} of v${before + 1}`);
        });
      }
      await settle();
    }
    for (let turn = 0; turn < 200 && (scheduler.count() || clicks); turn += 1) {
      if (scheduler.count()) await scheduler.waitOne();
      await settle();
    }
    // With nothing left to race, one more poll shows what the owner has.
    await vi.advanceTimersByTimeAsync(3000);
    for (let turn = 0; turn < 20 && scheduler.count(); turn += 1) {
      await scheduler.waitOne();
      await settle();
    }
    const { busy, actionError } = store.getSnapshot();
    expect({ errors, clicks, busy, shown: shown() }).toEqual({ errors: [], clicks: 0, busy: false, shown: version });
    if (!up) expect(actionError).toBeUndefined();
  } finally {
    unsubscribe();
    leave();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}

/** The same few orders of delivery each time, so a case fails or passes for good. */
const replayCase = (steps: readonly Step[]) =>
  fc.assert(fc.asyncProperty(fc.scheduler(), (scheduler) => replay(scheduler, steps)), { seed: 1918448069, numRuns: 10 });

// Shrunk from the property below. Each failed before its fix.
it("keeps what Stop did when a poll started while it ran", () => replayCase(["deliver", "stop", "deliver", "poll", "poll"]));
it("ignores a poll already under way when Stop was clicked", () => replayCase(["stop", "deliver", "poll", "change"]));
it("asks nothing for a thread the operator left while a link was opening", () => replayCase(["open-link", "reopen", "poll"]));
it("drops what a click could not do once the port is gone", () =>
  replayCase(["deliver", "deliver", "stop-fails", "deliver", "deliver", "exit", "poll", "deliver", "deliver"]));

it("shows what a click did, never an older list, and asks nothing for a thread it left", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(step, { minLength: 2, maxLength: 20, size: "max" }), replay),
    { numRuns: Number(process.env.MBT_RUNS ?? 25) });
});
