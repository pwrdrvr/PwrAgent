import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { Pwf3CoreFeature } from "@pwragent/shared/contracts/pwf3";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { afterEach, expect, it, vi } from "vitest";
import {
  FederationPtyService,
  type FederationPtyCloseRequest,
  type FederationPtyOpenRequest,
  type FederationPtyOpenResponse,
  type FederationPtyProcess,
} from "../federation/federation-pty-service";
import { bindApplication } from "../federation/pwf3-application";
import type { CarrierConfig } from "../federation/pwf3-carrier-host";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { PTY_RESIZE_INTERVAL_MS, PTY_RESIZE_SETTLE_MS } from "../terminal/pty-resize";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

// The rule every case checks: once a resize has been acknowledged, input sent
// after it reaches a shell that is already running at that size. Three things
// broke it: the owner paced the resize and wrote the input at once, the shell
// wrote an older size back, or the viewer's stream was replaced with the
// resize still on it. `stty size` in the PWF3 four-node oracle then printed
// the spawn grid.

type Size = { cols: number; rows: number };
const open = { backend: "codex" as const, threadId: "thread", cols: 80, rows: 25 };
const size = fc.record({ cols: fc.integer({ min: 2, max: 200 }), rows: fc.integer({ min: 2, max: 200 }) });

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.useRealTimers();
});

/**
 * A PTY that records the kernel's grid at each write. `read` and `writeBack`
 * are the shell's side: GNU readline reads the size and sets it again before
 * each line it reads, and a resize that lands in between is undone.
 */
class SizedPty implements FederationPtyProcess {
  size: Size;
  writes: Size[] = [];
  private seen?: Size;
  constructor(initial: Size) { this.size = initial; }
  read() { this.seen = { ...this.size }; }
  writeBack() {
    if (this.seen) this.size = this.seen;
    this.seen = undefined;
  }
  write() { this.writes.push({ ...this.size }); }
  resize(cols: number, rows: number) { this.size = { cols, rows }; }
  kill() {}
  pause() {}
  resume() {}
  onData() { return { dispose() {} }; }
  onExit() { return { dispose() {} }; }
}

async function ownerFixture() {
  vi.useFakeTimers();
  let pty!: SizedPty;
  const service = new FederationPtyService({
    spawnPty: async ({ cols, rows }) => {
      pty = new SizedPty({ cols, rows });
      return { pty, cwd: "/owner", shell: { file: "/bin/sh", args: [] } };
    },
    resolveThreadCwd: async () => "/owner",
    sendNotification: () => true,
    platform: "linux",
  });
  cleanup.unshift(() => void service.disposeAll());
  const { sessionId } = await service.open("viewer", open);
  return { service, sessionId, pty: () => pty };
}

type OwnerStep = { kind: "resize"; size: Size; raced: boolean } | { kind: "input" } | { kind: "wait"; ms: number }
  | { kind: "shell"; action: "read" | "writeBack" };

it("writes owner input only after every resize it has accepted", async () => {
  const step: fc.Arbitrary<OwnerStep> = fc.oneof(
    // A raced resize lands between the shell's read and its write-back.
    fc.record({ size, raced: fc.boolean() }).map(next => ({ kind: "resize" as const, ...next })),
    fc.constant({ kind: "input" as const }),
    fc.integer({ min: 0, max: PTY_RESIZE_INTERVAL_MS * 2 }).map(ms => ({ kind: "wait" as const, ms })),
    fc.constantFrom("read" as const, "writeBack" as const).map(action => ({ kind: "shell" as const, action })),
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 12 }), async steps => {
    const { service, sessionId, pty } = await ownerFixture();
    let accepted: Size = { cols: open.cols, rows: open.rows };
    const expected: Size[] = [];
    for (const next of steps) {
      if (next.kind === "resize") {
        if (next.raced) pty().read();
        service.resize("viewer", { sessionId, ...next.size });
        if (next.raced) pty().writeBack();
        accepted = next.size;
      } else if (next.kind === "input") {
        service.input("viewer", { sessionId, dataBase64: "YQ==" });
        expected.push(accepted);
      } else if (next.kind === "shell") {
        pty()[next.action]();
      } else {
        vi.advanceTimersByTime(next.ms);
      }
    }
    expect(pty().writes).toEqual(expected);
    // Pacing still settles on the newest size, unless the shell wrote an
    // older one back after the last input.
    vi.advanceTimersByTime(PTY_RESIZE_INTERVAL_MS);
    const shellWrote = steps.some(next => next.kind === "shell" || (next.kind === "resize" && next.raced));
    if (!shellWrote) expect(pty().size).toEqual(accepted);
    for (const dispose of cleanup.splice(0)) dispose();
    vi.useRealTimers();
  }), { numRuns: dstRunCount(60) });
});

it("restores a size the shell wrote back before the input that follows it", async () => {
  const { service, sessionId, pty } = await ownerFixture();
  pty().read();
  service.resize("viewer", { sessionId, cols: 71, rows: 19 });
  pty().writeBack();
  service.input("viewer", { sessionId, dataBase64: "YQ==" });
  expect(pty().writes).toEqual([{ cols: 71, rows: 19 }]);
});

it("keeps a size chosen in the shell once the last resize has settled", async () => {
  const { service, sessionId, pty } = await ownerFixture();
  const input = () => service.input("viewer", { sessionId, dataBase64: "YQ==" });
  service.resize("viewer", { sessionId, cols: 71, rows: 19 });
  vi.advanceTimersByTime(PTY_RESIZE_SETTLE_MS);
  input();
  // `stty cols 132`
  pty().size = { cols: 132, rows: 19 };
  input();
  expect(pty().writes).toEqual([{ cols: 71, rows: 19 }, { cols: 132, rows: 19 }]);
});

it("applies a paced resize before the input that follows it", async () => {
  const { service, sessionId, pty } = await ownerFixture();
  service.resize("viewer", { sessionId, cols: 90, rows: 30 });
  service.resize("viewer", { sessionId, cols: 71, rows: 19 });
  service.input("viewer", { sessionId, dataBase64: "YQ==" });
  expect(pty().writes).toEqual([{ cols: 71, rows: 19 }]);
});

/**
 * One owner PTY behind a single viewer session. Lane 4 frames are delivered
 * per stream in order, at times the scheduler picks. Tearing a stream down
 * discards whatever it still holds, as a stopped relay leg does: the
 * viewer's write had already completed, so the viewer believes it was sent.
 * `trip` delays each leg of a reattach: the request, then its response.
 */
function viewerFixture(later: (label: string) => Promise<unknown>, trip: (label: string) => Promise<unknown> = async () => {}) {
  const policy = new ProductionPolicy();
  const carrier = {} as CarrierConfig;
  const originRoot = mkdtempSync(join(tmpdir(), "pty-resize-order-"));
  cleanup.push(() => rmSync(originRoot, { recursive: true, force: true }));
  const app = bindApplication(policy, carrier, {
    connected: vi.fn(), disconnected: vi.fn(), callbacks: () => ({ onEnvelope: vi.fn() }),
    originRoot, capabilities: () => [], resourceCheckoutProtocol: () => undefined, directory: () => [],
    consumedPty: vi.fn(), output: vi.fn(),
  } as unknown as Parameters<typeof bindApplication>[2]);
  cleanup.unshift(() => app.dispose());

  const owner = { size: { cols: open.cols, rows: open.rows }, stream: 0, inputs: new Map<string, Size>() };
  const grants = new Map<number, AbortController>();
  const queues = new Map<number, Pwf3Frame[]>();
  const connection = new AbortController();
  const grant = (id: number) => {
    let controller = grants.get(id);
    if (!controller) grants.set(id, controller = new AbortController());
    return controller;
  };
  const deliver = (id: number) => {
    const frame = queues.get(id)?.shift();
    if (!frame || grant(id).signal.aborted || owner.stream !== id) return;
    const payload = Buffer.from(frame.payload);
    if (frame.frameType === 2) owner.size = { cols: payload.readUInt16BE(0), rows: payload.readUInt16BE(2) };
    else if (frame.frameType === 1) owner.inputs.set(payload.toString("utf8"), { ...owner.size });
  };
  let rpc = 0;
  carrier.adaptClient!({
    peer: "owner", sessionBindingId: Buffer.alloc(32), signal: connection.signal, peerReceiveScopes: 64n,
    features: Pwf3CoreFeature.CORE_STREAM_RELAY, profiles: new Map([[10, 1]]), allocateRpcId: () => ++rpc, retireDirectStream: vi.fn(), close: () => connection.abort(),
    streamSignal: (_scope: bigint, id: number) => grant(id).signal,
    discardQueuedRealtime: (id: number) => queues.delete(id),
    sendStream: async (frame: Pwf3Frame) => {
      const queue = queues.get(frame.streamId) ?? [];
      queues.set(frame.streamId, queue);
      queue.push(frame);
      void later("deliver " + frame.streamId).then(() => deliver(frame.streamId));
    },
  } as unknown as Session, { onEnvelope: vi.fn() });

  const snapshot = (): FederationPtyOpenResponse => ({
    sessionId: "pty", cwd: "/owner", shell: "sh", status: "running",
    snapshot: { ...owner.size, seq: 0, timestamp: 0, truncated: false, data: "" },
  } as FederationPtyOpenResponse);
  const pty = app.remotePty("owner", () => ({
    async open(request: FederationPtyOpenRequest) {
      owner.stream = request.pwf3StreamId!;
      owner.size = { cols: request.cols, rows: request.rows };
      return snapshot();
    },
    async snapshot(request: FederationPtyCloseRequest) {
      await trip("attach");
      // A reattach binds the new stream as the shell's only writer.
      if (request.pwf3StreamId) owner.stream = request.pwf3StreamId;
      const result = snapshot();
      await trip("attached");
      return result;
    },
    input: vi.fn(), resize: vi.fn(), ack: vi.fn(), close: vi.fn(),
  }));
  const tearDown = () => {
    const id = owner.stream;
    queues.delete(id);
    grant(id).abort();
  };
  return { owner, pty, tearDown };
}

type ViewerStep = { kind: "resize"; size: Size } | { kind: "input" };

it("keeps an acknowledged resize ahead of input when the viewer's stream is replaced", async () => {
  const step: fc.Arbitrary<ViewerStep> = fc.oneof(
    size.map(next => ({ kind: "resize" as const, size: next })),
    fc.constant({ kind: "input" as const }),
  );
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(step, { minLength: 1, maxLength: 6 }), fc.nat({ max: 6 }),
    async (scheduler, steps, faultAt) => {
      const { owner, pty, tearDown } = viewerFixture(label => scheduler.schedule(Promise.resolve(), label));
      const { sessionId } = await pty.open(open);
      let acknowledged: Size = { cols: open.cols, rows: open.rows };
      const expected = new Map<string, Size>();
      let done = false;
      const run = (async () => {
        for (const [index, next] of steps.entries()) {
          // The fault races the frames already in flight.
          if (index === faultAt) void scheduler.schedule(Promise.resolve(), "tear down").then(tearDown);
          // A rejected call was never acknowledged, and the oracle fails
          // on it. Stop there: nothing later has a defined expectation.
          try {
            if (next.kind === "resize") {
              await pty.resize({ sessionId, ...next.size });
              acknowledged = next.size;
            } else {
              const tag = String(index);
              expected.set(tag, acknowledged);
              await pty.input({ sessionId, dataBase64: Buffer.from(tag).toString("base64") });
            }
          } catch {
            break;
          }
        }
      })().finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      await run;
      await scheduler.waitAll();
      // Input torn down in flight is lost, which is not this rule. Every
      // input that reached the shell saw the size acknowledged before it.
      for (const [tag, reached] of owner.inputs) expect(reached, "input " + tag).toEqual(expected.get(tag));
      for (const dispose of cleanup.splice(0)) dispose();
    }), { numRuns: dstRunCount(60) });
});

it("sends the acknowledged size on the new stream when the old one drops it unread", async () => {
  const held: (() => void)[] = [];
  const release = async () => {
    for (const resume of held.splice(0)) resume();
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const { owner, pty, tearDown } = viewerFixture(() => new Promise<void>(resolve => held.push(resolve)));
  const { sessionId } = await pty.open(open);
  await pty.resize({ sessionId, cols: 71, rows: 19 });
  tearDown();
  await release();
  await pty.input({ sessionId, dataBase64: Buffer.from("stty size").toString("base64") });
  await release();
  expect(owner.inputs).toEqual(new Map([["stty size", { cols: 71, rows: 19 }]]));
});

// The rule: after a reconnect, every input the viewer accepted reaches the
// shell once, in order. The owner announces the reconnect with a snapshot, and
// the viewer reattaches for it at any time relative to the user's own input.
// Two reattaches retire each other's stream, and the owner drops input that
// arrives on a retired one, so the keystroke vanished without an error.
type ReconnectStep = "input" | "recover" | "resize";

async function reconnect(steps: readonly ReconnectStep[], later: (label: string) => Promise<unknown>,
  drain: (done: () => boolean) => Promise<void>) {
  const { owner, pty, tearDown } = viewerFixture(later, later);
  const { sessionId } = await pty.open(open);
  tearDown();
  let done = false;
  const accepted: string[] = [];
  const calls = Promise.all(steps.map(async (next, index) => {
    // Calls start in order. Nothing waits for the one before it.
    await later("start");
    if (next === "recover") await pty.snapshot!({ sessionId });
    else if (next === "resize") await pty.resize({ sessionId, cols: 90 + index, rows: 30 });
    else {
      const tag = String(index);
      accepted.push(tag);
      await pty.input({ sessionId, dataBase64: Buffer.from(tag).toString("base64") });
    }
  })).finally(() => { done = true; });
  await drain(() => done);
  await calls;
  return { owner, accepted };
}

it("delivers every accepted input in order while a reconnect reattaches the terminal", async () => {
  const steps = fc.array(fc.constantFrom<ReconnectStep>("input", "recover", "resize"), { minLength: 1, maxLength: 5 });
  await fc.assert(fc.asyncProperty(fc.scheduler(), steps, async (scheduler, next) => {
    const { owner, accepted } = await reconnect(next, label => scheduler.schedule(Promise.resolve(), label),
      done => drainSchedulerUntil(scheduler, done));
    await scheduler.waitAll();
    expect([...owner.inputs.keys()]).toEqual(accepted);
    for (const dispose of cleanup.splice(0)) dispose();
  }), { numRuns: dstRunCount(60) });
});

it.each([
  ["input before the recovery reattach", ["input", "recover"]],
  ["input after the recovery reattach", ["recover", "input"]],
  ["two keystrokes at once", ["input", "input"]],
] as const)("does not drop %s", async (_name, steps) => {
  // Each leg takes one turn, so both calls are reattaching at the same time.
  const later = () => new Promise<void>(resolve => setImmediate(resolve));
  const { owner, accepted } = await reconnect(steps, later, async done => { while (!done()) await later(); });
  await later();
  expect([...owner.inputs.keys()]).toEqual(accepted);
});
