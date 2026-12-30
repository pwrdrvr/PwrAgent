import { setImmediate } from "node:timers/promises";
import fc from "fast-check";
import { expect, it } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ViewerWorkspace } from "@pwragent/shared/contracts/pwf3-registry";
import { gitOperations, type GitClient, type GitInterest } from "@pwragent/federation/pwf3-client/git";
import { dstRunCount } from "./helpers/dst-kit";

const thread = { backend: "codex", threadId: "t" };
const unused = async (): Promise<never> => { throw new Error("unexpected mutation"); };

// The owner has a single number written in its checkout. Changes can reach
// the UI before or after any read, even one belonging to an obsolete watch.
// A paint must show that owner's current number at that instant.
function fixture() {
  const owners = [0, 0];
  let selected = -1, generation = 0;
  const painted: number[] = [], invalid: string[] = [];
  let retired = 0;
  const reads: { signal: AbortSignal; finish(): void }[] = [];
  const observers: { owner: number; signal: AbortSignal; ack(): void; changed(): void; reset(error: unknown): void }[] = [];
  const pending = () => reads.filter(read => !read.signal.aborted);
  const live = () => observers.filter(entry => !entry.signal.aborted);
  let stop: AbortController;
  let watch: ReturnType<ReturnType<typeof gitOperations>["watch"]>;
  let requiresAck = true;
  let finished = false;

  function open(owner: number) {
    stop?.abort();
    stop = new AbortController();
    selected = owner;
    const current = ++generation;
    requiresAck = true;
    finished = false;
    const peer = String(owner);
    const interest: GitInterest = (scope, snapshot, signal, listener) => {
      if (scope.owner !== peer || scope.thread.threadId !== thread.threadId) invalid.push("wrong owner");
      let opened = false;
      observers.push({ signal, owner, reset: listener.reset,
        changed() { if (opened) listener.changed(); },
        ack() {
          if (opened) return;
          opened = true;
          if (snapshot.seq < BigInt(owners[owner]!)) listener.changed();
          if (!signal.aborted) requiresAck = false;
          listener.ready();
        },
      });
    };
    const git = gitOperations({
      peer, receipt: unused, command: unused,
      read: ((_query, signal) => {
        const value = owners[owner]!;
        const workspace: ViewerWorkspace = {
          revision: new Uint8Array(16), staged: value, unstaged: 0, untracked: 0, conflicts: 0,
          partial: false, pulls: [], morePulls: false,
        };
        return new Promise<{ workspace: ViewerWorkspace; snapshot: { epoch: bigint; seq: bigint } }>(resolve => {
          reads.push({ signal: signal!, finish: () => resolve({ workspace, snapshot: { epoch: 1n, seq: BigInt(value) } }) });
        });
      }) as GitClient["read"],
    }, code => new Error(String(code)), interest);
    watch = git.watch(thread, stop.signal, {
      invalidated() { retired++; },
      apply(view) {
        if (requiresAck || finished || current !== generation || view.staged !== owners[selected]) invalid.push("stale paint");
        painted.push(view.staged);
      },
      failed() { if (!finished || current !== generation) invalid.push("wrong failure"); },
    });
  }
  function change(owner: number, count = 1) {
    for (let i = 0; i < count; i++) {
      owners[owner]!++;
      for (const listener of observers) if (listener.owner === owner) listener.changed();
    }
  }
  async function step(action: string) {
    if (action === "switch") open(1 - selected);
    else if (action === "change") change(selected, 3);
    else if (action === "unrelated") change(1 - selected);
    else if (action === "read") reads.shift()?.finish();
    else if (action === "ack") observers.forEach(observer => observer.ack());
    else if (action === "refresh") watch.refresh();
    else if (action === "stop") {
      finished = true;
      watch.close();
    } else if (action === "deny" && live().length) {
      finished = true;
      live()[0]!.reset(E.ERR_SCOPE_DENIED);
    }
    await setImmediate();
    const bound = finished ? 0 : 1;
    if (pending().length > bound || live().length > bound) invalid.push("fanout");
  }
  open(0);
  return {
    step, change, painted, invalid, pending, retired: () => retired,
    async drain() {
      const count = painted.length;
      for (let i = 0; i < 4; i++) {
        while (reads.length) reads.shift()!.finish();
        await setImmediate();
        await step("ack");
        if (!reads.length) break;
      }
      expect(invalid).toEqual([]);
      expect(reads).toHaveLength(0);
      if (!finished) {
        expect(live()).toHaveLength(1);
        expect(painted.at(-1)).toBe(owners[selected]);
      } else expect(painted).toHaveLength(count);
    },
  };
}

it("never paints a pre-replay or superseded status and eventually shows the last owner", async () => {
  const step = fc.constantFrom("change", "read", "ack", "unrelated", "refresh", "switch", "stop", "deny");
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 28 }), async actions => {
    const view = fixture();
    for (const action of actions) await view.step(action);
    await view.drain();
  }), { numRuns: dstRunCount(32) });
});

it.each([4, 8, 16])("bounds %i invalidations per wave to one outstanding and one trailing request", async n => {
  const view = fixture();
  await view.drain();
  view.change(1, n);
  await setImmediate();
  expect(view.pending()).toHaveLength(0);
  view.change(0, n);
  await setImmediate();
  expect(view.pending()).toHaveLength(1);
  view.change(0, n);
  await view.step("read");
  expect(view.pending()).toHaveLength(1);
  await view.drain();
  expect(view.painted).toEqual([0, 2 * n]);
  expect(view.retired()).toBe(2);
});
