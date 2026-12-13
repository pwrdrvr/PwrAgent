import { setTimeout as delay } from "node:timers/promises";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScriptedCodexTransport } from "./fixtures/turn-event-stream-codex-transport";
import { startDesktopOwnerFixture, type DesktopOwnerFixture } from "./helpers/desktop-owner-fixture";

const owner = vi.hoisted(() => ({ registry: undefined as unknown }));
vi.mock("../app-server/backend-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-server/backend-registry")>()),
  getDesktopBackendRegistry: () => owner.registry,
}));
vi.mock("../acp/acp-instance-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/acp-instance-discovery")>()),
  discoverLocalAcpAgentRecords: vi.fn(async () => []),
}));
vi.mock("../log", () => ({ getMainLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../codex-app-server/stdio-transport", async () => ({
  StdioJsonRpcTransport: (await import("./fixtures/turn-event-stream-codex-transport")).ScriptedCodexTransport,
}));

/**
 * Settle files a thread and its local descendants away, so a working thread
 * must never sit in Settled. Through the owner's real registry, store and Codex
 * client, any sequence of Settle, Unsettle, turn starts and ends, and moves
 * between trays keeps that promise:
 *
 * - Settle is refused exactly while the thread or a thread in its tray works,
 *   and otherwise settles the thread and every local descendant in its tray.
 * - Unsettle clears the thread and its settled local descendants while leaving
 *   settled ancestors and siblings settled.
 * - A turn start un-settles the working thread without disturbing finished
 *   settled ancestors or siblings.
 * - Settle and a turn start racing each other never leave the working thread
 *   settled.
 */

const THREADS = 4;
type Command =
  | { kind: "settle"; thread: number }
  | { kind: "unsettle"; thread: number }
  | { kind: "start"; thread: number }
  | { kind: "end"; thread: number }
  | { kind: "move"; thread: number; parent: number }
  /** Settle one thread while a turn starts on another, without waiting between them. */
  | { kind: "race"; thread: number; starts: number };

const index = fc.integer({ min: 0, max: THREADS - 1 });
const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("settle" as const), thread: index }),
  fc.record({ kind: fc.constant("unsettle" as const), thread: index }),
  fc.record({ kind: fc.constant("start" as const), thread: index }),
  fc.record({ kind: fc.constant("end" as const), thread: index }),
  fc.record({ kind: fc.constant("move" as const), thread: index, parent: fc.integer({ min: -1, max: THREADS - 1 }) }),
  fc.record({ kind: fc.constant("race" as const), thread: index, starts: index }),
);
/** Each thread's first parent (-1 for none); a parent always has a lower index, so no cycles. */
type Scenario = { parents: number[]; commands: Command[] };
const scenario: fc.Arbitrary<Scenario> = fc.record({
  parents: fc.tuple(fc.constant(-1), fc.integer({ min: -1, max: 0 }), fc.integer({ min: -1, max: 1 }), fc.integer({ min: -1, max: 2 })),
  commands: fc.array(command, { minLength: 1, maxLength: 16, size: "max" }),
});

async function until(check: () => Promise<boolean> | boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await check()) return;
    await delay(2);
  }
  throw new Error(`${label} did not settle`);
}

let fixture: DesktopOwnerFixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  owner.registry = undefined;
});

async function replay(input: Scenario): Promise<void> {
  ScriptedCodexTransport.reset();
  await fixture?.close();
  fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-tray-model", runtimeInstanceId: "settle-tray-model" });
  owner.registry = fixture.registry;
  const { registry, overlayStore, workspace } = fixture;
  const { setLocalThreadSettled, afterLocalThreadParentChanged } = await import("../app-server/thread-settle-service");
  const ids: string[] = [];
  for (let count = 0; count < THREADS; count += 1) ids.push((await registry.startThread({ backend: "codex", cwd: workspace })).threadId);
  const parents = [...input.parents];
  for (const [child, parent] of parents.entries()) {
    if (parent >= 0) await overlayStore.setThreadParent({ backend: "codex", threadId: ids[child]!, parentThreadId: ids[parent]!, parentThreadBackend: "codex" });
  }
  const busy = new Set<number>();
  const settled = new Set<number>();
  const ancestors = (thread: number): number[] => {
    const chain: number[] = [];
    for (let current = parents[thread]!; current >= 0 && !chain.includes(current); current = parents[current]!) chain.push(current);
    return chain;
  };
  const tray = (thread: number) => parents.flatMap((_, other) => ancestors(other).includes(thread) ? [other] : []);
  const read = async (thread: number) =>
    (await overlayStore.getThreadOverlayState({ backend: "codex", threadId: ids[thread]! }))?.settledAt !== undefined;
  const turn = async (thread: number, started: boolean) => {
    const threadId = ids[thread]!;
    ScriptedCodexTransport.notify(threadId, started ? "turn/started" : "turn/completed", {
      threadId, turn: { id: `turn-${thread}`, status: started ? "inProgress" : "completed", items: [], error: null },
    });
    await until(() => (registry.threadSettleBusy({ backend: "codex", threadId }) === "running") === started, `turn ${thread}`);
  };
  /** Every flag as the store holds it, once the owner's asynchronous un-settles land. */
  const check = async (label: string) => {
    const expected = ids.map((_, thread) => settled.has(thread));
    await until(async () => (await Promise.all(ids.map((_, thread) => read(thread))))
      .every((value, thread) => value === expected[thread]), label).catch(() => undefined);
    const actual = await Promise.all(ids.map((_, thread) => read(thread)));
    expect({ label, settled: actual }).toEqual({ label, settled: expected });
    // The promise itself, independent of the model's bookkeeping.
    for (const thread of busy) {
      expect({ label, working: thread, settled: actual[thread] })
        .toEqual({ label, working: thread, settled: false });
    }
  };

  for (const [step, cmd] of input.commands.entries()) {
    const label = `${step}: ${JSON.stringify(cmd)}`;
    if (cmd.kind === "settle") {
      const response = await setLocalThreadSettled({ backend: "codex", threadId: ids[cmd.thread]!, settled: true });
      const refused = busy.has(cmd.thread) || tray(cmd.thread).some((other) => busy.has(other));
      expect({ label, refused: response.refusal !== undefined }).toEqual({ label, refused });
      if (!refused) {
        for (const member of [cmd.thread, ...tray(cmd.thread)]) settled.add(member);
      }
    } else if (cmd.kind === "unsettle") {
      await setLocalThreadSettled({ backend: "codex", threadId: ids[cmd.thread]!, settled: false });
      for (const member of [cmd.thread, ...tray(cmd.thread)]) settled.delete(member);
    } else if (cmd.kind === "start") {
      if (busy.has(cmd.thread)) continue;
      await turn(cmd.thread, true);
      busy.add(cmd.thread);
      settled.delete(cmd.thread);
    } else if (cmd.kind === "end") {
      if (!busy.has(cmd.thread)) continue;
      await turn(cmd.thread, false);
      busy.delete(cmd.thread);
    } else if (cmd.kind === "move") {
      // Only moves the sidebar allows: never under itself or its own tray.
      if (cmd.parent === cmd.thread || (cmd.parent >= 0 && ancestors(cmd.parent).includes(cmd.thread))) continue;
      const threadId = ids[cmd.thread]!;
      await overlayStore.setThreadParent({ backend: "codex", threadId,
        parentThreadId: cmd.parent >= 0 ? ids[cmd.parent]! : null, parentThreadBackend: cmd.parent >= 0 ? "codex" : null });
      await afterLocalThreadParentChanged({ backend: "codex", threadId });
      parents[cmd.thread] = cmd.parent;
      if (busy.has(cmd.thread)) settled.delete(cmd.thread);
    } else {
      if (busy.has(cmd.starts)) continue;
      const pending = setLocalThreadSettled({ backend: "codex", threadId: ids[cmd.thread]!, settled: true });
      await turn(cmd.starts, true);
      busy.add(cmd.starts);
      const response = await pending;
      // Either order is allowed; the working thread is never left settled.
      if (response.refusal === undefined) {
        for (const member of [cmd.thread, ...tray(cmd.thread)]) settled.add(member);
      }
      settled.delete(cmd.starts);
    }
    await check(label);
  }
}

describe("Settle keeps working threads out of settled trays", () => {
  it("refuses a parent's Settle while a moved-in child works, and keeps a working moved-in child unsettled", async () => {
    // Shrunk: settle thread 1, start a turn on thread 2 (a root), move it under 1.
    await replay({ parents: [-1, -1, -1, -1], commands: [
      { kind: "settle", thread: 1 }, { kind: "start", thread: 2 }, { kind: "move", thread: 2, parent: 1 },
    ] });
  });

  it("settles a parent once its sub-thread's turn has ended", async () => {
    await replay({ parents: [-1, 0, 0, 2], commands: [
      { kind: "unsettle", thread: 0 }, { kind: "race", thread: 3, starts: 1 }, { kind: "unsettle", thread: 2 },
      { kind: "move", thread: 2, parent: -1 }, { kind: "end", thread: 1 }, { kind: "settle", thread: 0 },
    ] });
  });

  it("holds through any sequence of Settle, turns and moves", async () => {
    await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
  }, 60_000);
});
