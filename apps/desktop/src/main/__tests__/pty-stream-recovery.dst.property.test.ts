import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { afterEach, expect, it, vi } from "vitest";
import type {
  FederationPtyCloseRequest, FederationPtyOpenRequest, FederationPtyOpenResponse,
} from "../federation/federation-pty-service";
import { bindApplication } from "../federation/pwf3-application";
import type { CarrierConfig } from "../federation/pwf3-carrier-host";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

// The rule: when the owner says it dropped a terminal's stream, the viewer
// binds a new one, and an open that is still in flight succeeds. The owner
// drops streams on a replaced-route notice, which is coalesced through every
// gateway and can arrive after the viewer already uses the new route. Output
// without a stream returns no credit, so a missed rebind froze the shell
// after a few hundred KiB and the ack watchdog then killed it.

const request = { backend: "codex" as const, threadId: "thread", cols: 80, rows: 25 };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

/** The real viewer over one session. The owner is the oracle: it writes to
 *  the last stream an open or reattach gave it until a notice drops it. The
 *  dropped stream stays bound for input until the next one replaces it. */
function fixture(later: (label: string) => Promise<unknown>) {
  const policy = new ProductionPolicy();
  const carrier = {} as CarrierConfig;
  const originRoot = mkdtempSync(join(tmpdir(), "pty-recovery-"));
  cleanup.push(() => rmSync(originRoot, { recursive: true, force: true }));
  const output = vi.fn();
  const app = bindApplication(policy, carrier, {
    connected: vi.fn(), disconnected: vi.fn(), callbacks: () => ({ onEnvelope: vi.fn() }),
    originRoot, capabilities: () => [], resourceCheckoutProtocol: () => undefined, directory: () => [],
    consumedPty: vi.fn(), output,
  } as unknown as Parameters<typeof bindApplication>[2]);
  cleanup.unshift(() => app.dispose());

  const grants = new Map<number, AbortController>();
  const grant = (id: number) => {
    let controller = grants.get(id);
    if (!controller) grants.set(id, controller = new AbortController());
    return controller;
  };
  const connection = new AbortController();
  const sendStream = vi.fn(async (_frame: { streamId: number }) => {});
  let rpc = 0;
  carrier.adaptClient!({
    peer: "owner", sessionBindingId: Buffer.alloc(32), signal: connection.signal, peerReceiveScopes: 64n, features: 0xffffffffn,
    profiles: new Map([[10, 1]]), allocateRpcId: () => ++rpc, retireDirectStream: vi.fn(), close: () => connection.abort(),
    streamSignal: (_scope: bigint, id: number) => grant(id).signal,
    discardQueuedRealtime: vi.fn(), sendStream,
  } as unknown as Session, { onEnvelope: vi.fn() });

  const owner = { opened: false, writer: undefined as number | undefined, bound: undefined as number | undefined, attaches: 0 };
  const bind = (stream: number) => {
    owner.attaches++;
    const previous = owner.bound;
    owner.writer = owner.bound = stream;
    // The owner stops the stream it replaces. Its reset races every reply.
    if (previous !== undefined) void later("reset " + previous).then(() => grant(previous).abort());
  };
  const reply = (): FederationPtyOpenResponse => ({
    sessionId: "pty", cwd: "/owner", shell: "sh", status: "running",
    snapshot: { cols: 80, rows: 25, seq: 0, timestamp: 0, truncated: false, data: "" },
  } as FederationPtyOpenResponse);
  const operations = () => ({
    async open(value: FederationPtyOpenRequest) {
      await later("open request");
      owner.opened = true;
      bind(value.pwf3StreamId!);
      await later("open reply");
      return reply();
    },
    async snapshot(value: FederationPtyCloseRequest) {
      await later("snapshot request");
      if (value.pwf3StreamId !== undefined) bind(value.pwf3StreamId);
      await later("snapshot reply");
      return reply();
    },
    input: vi.fn(), resize: vi.fn(), ack: vi.fn(), close: vi.fn(),
  });
  const pty = app.remotePty("owner", operations);
  const failures: unknown[] = [];
  return {
    pty, owner, failures,
    /** A route notice reaches the owner, whose snapshot tells the viewer. */
    async notice() {
      if (!owner.opened) return;
      owner.writer = undefined;
      await later("snapshot notice");
      await pty.recover!({ sessionId: "pty" }).catch(error => failures.push(error));
    },
    /** The viewer's terminal is on the stream the owner writes, still open. */
    async connected() {
      const writer = owner.writer;
      if (writer === undefined || grant(writer).signal.aborted) return false;
      await pty.input({ sessionId: "pty", dataBase64: "YQ==" });
      return sendStream.mock.lastCall?.[0].streamId === writer;
    },
  };
}

type Step = "notice" | "input";
async function replay(scheduler: fc.Scheduler, steps: Step[]) {
  const viewer = fixture(label => scheduler.schedule(Promise.resolve(), label));
  const work: Promise<unknown>[] = [];
  let settled = 0;
  const track = (promise: Promise<unknown>) => { work.push(promise.finally(() => { settled++; })); };
  let openError: unknown;
  let opened = false;
  track(viewer.pty.open(request).then(() => { opened = true; }, error => { openError = error; }));
  for (const step of steps) {
    track(scheduler.schedule(Promise.resolve(), step).then(async () => {
      if (step === "notice") await viewer.notice();
      // The window cannot type before the open gave it the session's id.
      else if (opened) await viewer.pty.input({ sessionId: "pty", dataBase64: "YQ==" }).catch(() => {});
    }));
  }
  await drainSchedulerUntil(scheduler, () => settled === work.length && scheduler.count() === 0);
  await flush();
  expect(openError).toBeUndefined();
  expect(viewer.failures).toEqual([]);
  expect(await viewer.connected()).toBe(true);
  // Each notice needs at most one rebind, and input none of its own.
  expect(viewer.owner.attaches).toBeLessThanOrEqual(1 + steps.filter(step => step === "notice").length);
  for (const dispose of cleanup.splice(0)) dispose();
}

it("reads the stream the owner writes after any order of late notices", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.constantFrom<Step>("notice", "input"), { minLength: 1, maxLength: 5 }),
    replay), { numRuns: dstRunCount(60) });
});

/** Run each scheduled step in arrival order. */
const inOrder = () => (_label: string) => flush();

it("binds a new stream when a notice arrives after the open", async () => {
  const viewer = fixture(inOrder());
  await viewer.pty.open(request);
  await viewer.notice();
  expect(viewer.failures).toEqual([]);
  expect(await viewer.connected()).toBe(true);
});

it("finishes an open whose stream the owner dropped before its reply", async () => {
  const held = new Map<string, () => void>();
  const viewer = fixture(label => label === "open reply" ? new Promise<void>(resolve => held.set(label, resolve)) : flush());
  const opening = viewer.pty.open(request);
  await vi.waitFor(() => expect(held.has("open reply")).toBe(true), { interval: 1 });
  const recovery = viewer.notice();
  for (let turn = 0; turn < 10; turn++) await flush();
  held.get("open reply")!();
  await expect(opening).resolves.toMatchObject({ sessionId: "pty" });
  await recovery;
  expect(viewer.failures).toEqual([]);
  expect(await viewer.connected()).toBe(true);
});

it("rebinds again when a notice arrives during a reattach", async () => {
  const held: (() => void)[] = [];
  const viewer = fixture(label => label === "snapshot reply" && !held.length
    ? new Promise<void>(resolve => held.push(resolve)) : flush());
  await viewer.pty.open(request);
  const first = viewer.notice();
  await vi.waitFor(() => expect(held).toHaveLength(1), { interval: 1 });
  const second = viewer.notice();
  for (let turn = 0; turn < 10; turn++) await flush();
  held[0]!();
  await Promise.all([first, second]);
  expect(viewer.failures).toEqual([]);
  expect(await viewer.connected()).toBe(true);
});

it("joins a burst of notices into one rebind", async () => {
  const viewer = fixture(inOrder());
  await viewer.pty.open(request);
  await Promise.all(Array.from({ length: 50 }, () => viewer.notice()));
  expect(viewer.failures).toEqual([]);
  expect(await viewer.connected()).toBe(true);
  expect(viewer.owner.attaches).toBeLessThanOrEqual(3);
});
