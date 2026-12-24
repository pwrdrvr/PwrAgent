import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { Pwf3CoreFeature } from "@pwragent/shared/contracts/pwf3";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  FEDERATION_PTY_EXIT_METHOD,
  FEDERATION_PTY_OUTPUT_METHOD,
  FEDERATION_PTY_REAP_GRACE_MS,
  FederationPtyService,
  type FederationPtyCloseRequest,
  type FederationPtyOpenRequest,
  type FederationPtyOutputParams,
} from "../federation/federation-pty-service";
import { bindApplication } from "../federation/pwf3-application";
import type { CarrierConfig } from "../federation/pwf3-carrier-host";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

// A remote terminal whose link dropped and came back. Both endpoints and the
// owner's PTY service are real. The scheduler picks when each RPC leg, stream
// frame and notification arrives, in order within one lane but not across
// lanes. The rules are what the user was promised:
//
// 1. Input the viewer accepted reaches the shell once, in order.
// 2. The pane never skips output, and ends on the shell's last frame.
// 3. A stream does not outlive its shell or its pane. An open stream holds the
//    session on its current carrier.
// 4. A failed reattach fails the call that made it, not every waiting one.
// 5. No order of these steps makes an endpoint close the whole session.
// 6. An exit follows everything the shell printed, however slowly the viewer
//    returns credit for it. A link that drops first only delays it.

type Step = "input" | "resize" | "output" | "burst" | "drop" | "outage" | "reroute" | "exit" | "close";
type Later = (label: string) => Promise<unknown>;
type Handler = (frame: Pwf3Frame, signal: AbortSignal, session: Session) => Promise<void>;

const open = { backend: "codex" as const, threadId: "thread", cols: 80, rows: 25 };
let originRoot: string;
beforeAll(() => { originRoot = mkdtempSync(join(tmpdir(), "pty-reattach-")); });
afterAll(() => rmSync(originRoot, { recursive: true, force: true }));

// The owner's terminal parser yields through a timer. Time moves only with the
// turns, so a busy machine cannot change a replay's order. More turns for each
// millisecond make the parser slower than the link.
const clock = { turns: 0, perMillisecond: 1 };
beforeEach(() => {
  Object.assign(clock, { turns: 0, perMillisecond: 1 });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
});
afterEach(() => { vi.useRealTimers(); });
const tick = () => {
  if (++clock.turns % clock.perMillisecond === 0) vi.advanceTimersByTime(1);
};
const turn = () => {
  tick();
  return new Promise<void>(resolve => setImmediate(resolve));
};
const turns = async (done: () => boolean) => { while (!done()) await turn(); };

function endpoint(host: object) {
  const policy = new ProductionPolicy();
  const register = vi.spyOn(policy, "registerPwf3LaneHandler");
  const carrier = {} as CarrierConfig;
  const app = bindApplication(policy, carrier, {
    connected: vi.fn(), disconnected: vi.fn(), callbacks: () => ({ onEnvelope: vi.fn() }), originRoot,
    full: () => true, capabilities: () => [], resourceCheckoutProtocol: () => undefined, directory: () => [],
    permissions: () => ({ remoteShells: true, portForwarding: false, filePush: false }), ...host,
  } as unknown as Parameters<typeof bindApplication>[2]);
  const streams = register.mock.calls.find(([lane]) => lane === 4)![1] as Handler;
  return { app, carrier, streams };
}

async function network(later: Later, failReattach = 0, graceMs = 0, gateway = false) {
  // The pane's view of the stream, as the terminal IPC bridge keeps it.
  const pane = { seq: 0, skipped: [] as string[], exits: [] as { shown: number; printed: number }[], lostExits: 0 };
  const show = (params: Pick<FederationPtyOutputParams, "seq" | "snapshot">) => {
    if (params.snapshot) pane.seq = Math.max(pane.seq, params.snapshot.seq);
    else if (params.seq > pane.seq) {
      if (params.seq !== pane.seq + 1) pane.skipped.push(`${pane.seq} to ${params.seq}`);
      pane.seq = params.seq;
    }
  };

  // A shell that ended prints nothing more, and never reports a second exit.
  const shell = { inputs: [] as string[], emit: (_data: string) => {}, exit: () => {}, seq: 0, dead: false };
  const alive = () => { if (shell.dead) throw new Error("The shell already ended"); };
  let unnoticed = false;
  let link: { up: AbortController; viewer: Session; owner: Session } | undefined;
  // One lane delivers in order. Nothing orders one lane against another.
  const lane = (label: string, deliver: (item: never) => unknown, lose?: (item: never) => void) => {
    // A new link never delivers what the last one still had queued.
    const queues = new WeakMap<AbortController, unknown[]>();
    return (item: unknown) => {
      const { up } = link!;
      const queue = queues.get(up) ?? [];
      queues.set(up, queue);
      queue.push(item);
      void later(label).then(() => {
        const next = queue.shift();
        if (!up.signal.aborted) return deliver(next as never);
        lose?.(next as never);
      });
    };
  };

  const service = new FederationPtyService({
    graceMs,
    platform: "linux",
    resolveThreadCwd: async () => "/owner",
    spawnPty: async () => ({ cwd: "/owner", shell: { file: "/bin/sh", args: [] }, pty: {
      write: text => { alive(); shell.inputs.push(text); },
      kill: () => shell.exit(), pause() {}, resume() {}, resize: alive,
      onData: listener => {
        shell.emit = data => { if (!shell.dead) { shell.seq++; listener(data); } };
        return { dispose() {} };
      },
      onExit: listener => {
        shell.exit = () => { if (!shell.dead) { shell.dead = true; listener({ exitCode: 0 }); } };
        return { dispose() {} };
      },
    } }),
    sendNotification: (_peer, method, params) => {
      // The runtime retires the owner's side before it sends the exit.
      if (method === FEDERATION_PTY_EXIT_METHOD) owner.app.terminalExited("viewer", (params as { sessionId: string }).sessionId, "owner");
      // A gateway accepts what it can no longer deliver, until it notices.
      if (!link || link.up.signal.aborted) return gateway && unnoticed;
      notify({ method, params });
      return true;
    },
  });
  const owner = endpoint({ pty: () => service });
  const viewer = endpoint({
    pty: () => undefined, consumedPty: vi.fn(),
    output: (_peer: string, _id: string, seq: number) => show({ seq }),
    reattached: (_peer: string, _id: string, snapshot: FederationPtyOutputParams["snapshot"]) => show({ seq: 0, snapshot }),
  });
  const notify = lane("notify", ({ method, params }: { method: string; params: FederationPtyOutputParams }) => {
    if (method === FEDERATION_PTY_EXIT_METHOD) {
      const show = () => { pane.exits.push({ shown: pane.seq, printed: shell.seq }); };
      const settled = viewer.app.terminalExited("owner", params.sessionId, "viewer");
      return settled ? settled.then(show) : show();
    }
    if (method !== FEDERATION_PTY_OUTPUT_METHOD) return;
    show(params);
    if (params.snapshot) void pty().recover!({ sessionId: params.sessionId }).catch(() => undefined);
  }, ({ method }: { method: string }) => { if (method === FEDERATION_PTY_EXIT_METHOD) pane.lostExits++; });

  const pty = () => viewer.app.remotePty("owner", () => {
    const { up } = link!;
    const call = async <T>(run: () => T | Promise<T>) => {
      await later("request");
      up.signal.throwIfAborted();
      const result = await run();
      await later("response");
      up.signal.throwIfAborted();
      return result;
    };
    return {
      open: (request: FederationPtyOpenRequest) => call(() => owner.app.openRaw("viewer", request)),
      snapshot: (request: FederationPtyCloseRequest) => call(() => {
        if (!request.pwf3StreamId) return service.snapshot("viewer", request);
        reattaches.count++;
        if (failReattach-- > 0) throw new Error("Reattach failed");
        return owner.app.openRaw("viewer", request);
      }),
      close: (request: FederationPtyCloseRequest) => call(() => service.close("viewer", request)),
      input: async () => { throw new Error("No stream"); },
      resize: async () => { throw new Error("No stream"); },
      ack: async () => {},
    };
  });

  const reattaches = { count: 0 };
  const closed: string[] = [];
  let rpc = 0;
  const connect = () => {
    // The owner hears of a lost link before it hears of a new one.
    if (unnoticed) noticeCut();
    const up = new AbortController();
    // A frame is written once the receiver has room for it, and its credit
    // comes back once the receiver's handler has finished with it.
    const credited = (label: string, receive: (frame: Pwf3Frame) => Promise<void>) => {
      type Write = { frame: Pwf3Frame; consumed?: () => void; written(): void };
      const waiting: Write[] = [];
      let room = 2;
      const credit = lane(label + " credit", (write: Write) => {
        room++;
        write.consumed?.();
        flush();
      });
      const deliver = lane(label, (write: Write) => receive(write.frame).then(() => credit(write)));
      const flush = () => {
        while (room > 0 && waiting.length) {
          const write = waiting.shift()!;
          room--;
          deliver(write);
          write.written();
        }
      };
      return (frame: Pwf3Frame, consumed?: () => void) => new Promise<void>((written, reject) => {
        up.signal.addEventListener("abort", () => reject(new Error("Link dropped")), { once: true });
        waiting.push({ frame, consumed, written });
        flush();
      });
    };
    const session = (peer: string, sendStream: ReturnType<typeof credited>) => ({
      peer, sessionBindingId: Buffer.alloc(32), signal: up.signal, close: () => { closed.push(peer); up.abort(); },
      features: Pwf3CoreFeature.CORE_STREAM_RELAY, profiles: new Map([[10, 1]]), allocateRpcId: () => ++rpc,
      scopes: 64n, receiveScopes: 64n, peerReceiveScopes: 64n, streamSignal: () => up.signal,
      retireDirectStream: vi.fn(), discardQueuedRealtime: vi.fn(), sendStream,
    } as unknown as Session);
    // A session closes when a lane handler fails.
    const toOwner = credited("to owner", frame =>
      owner.streams(frame, up.signal, sides.owner).catch(() => sides.owner.close()));
    const toViewer = credited("to viewer", frame =>
      viewer.streams(frame, up.signal, sides.viewer).catch(() => sides.viewer.close()));
    const sides = { up, viewer: session("owner", toOwner), owner: session("viewer", toViewer) };
    link = sides;
    owner.carrier.ready!(sides.owner);
    viewer.carrier.adaptClient!(sides.viewer, { onEnvelope: vi.fn() });
    service.notifyPeerConnected("viewer");
  };
  const connected = () => !link!.up.signal.aborted;
  const cut = () => {
    link!.up.abort();
    unnoticed = true;
  };
  const noticeCut = () => {
    unnoticed = false;
    service.notifyPeerDisconnected("viewer");
  };
  const drop = () => {
    cut();
    noticeCut();
  };
  connect();
  const dispose = async () => {
    viewer.app.dispose();
    owner.app.dispose();
    await service.disposeAll();
  };
  const busy = () => ({ viewer: viewer.app.busy(link!.viewer), owner: owner.app.busy(link!.owner) });
  return { closed, owner: service, reattaches, pane, shell, pty, connect, connected, cut, noticeCut, drop, busy, dispose };
}

async function replay(steps: readonly Step[], later: Later, drain: (done: () => boolean) => Promise<void>, failReattach = 0, gateway = false) {
  // A close waits out the grace period, so it does not mix with an outage.
  const outages = steps.includes("outage") && !steps.includes("close");
  const { closed, owner, reattaches, pane, shell, pty, connect, connected, cut, noticeCut, drop, busy, dispose } = await network(later, failReattach, outages ? 100_000 : 0, gateway);
  try {
    const settle = async <T>(work: Promise<T>) => {
      let done = false;
      void work.catch(() => undefined).finally(() => { done = true; });
      await drain(() => done);
      return await work;
    };
    const { sessionId, snapshot } = await settle(pty().open(open));
    pane.seq = snapshot!.seq;
    drop();
    shell.emit("printed while offline\r\n");
    connect();

    let accepted: string[] = [];
    let earlier: string[] = [];
    const rejected: string[] = [];
    await settle(Promise.all(steps.map(async (step, index) => {
      await later("start");
      const tag = `${index};`;
      if (step === "output") shell.emit(tag);
      else if (step === "burst") for (let frame = 0; frame < 6; frame++) shell.emit(tag);
      else if (step === "drop" || step === "outage") {
        // Input on the old link can be lost with it, but is never repeated.
        earlier = [...earlier, ...accepted];
        accepted = [];
        if (step === "outage" && outages) {
          // Streams through a gateway close before its notice of the loss.
          cut();
          shell.emit(tag);
          await later("notice");
          if (!connected()) noticeCut();
          await later("offline");
          if (!connected()) connect();
          return;
        }
        drop();
        shell.emit(tag);
        connect();
      }
      else if (step === "reroute") {
        if (connected()) owner.notifyPeerRerouted("viewer");
      }
      else if (step === "exit") shell.exit();
      else if (step === "close") await pty().close({ sessionId }).catch(() => undefined);
      else {
        if (step === "input") accepted.push(tag);
        await (step === "input"
          ? pty().input({ sessionId, dataBase64: Buffer.from(tag).toString("base64") })
          : pty().resize({ sessionId, cols: 90 + index, rows: 30 })
        ).catch(() => {
          rejected.push(tag);
          accepted = accepted.filter(other => other !== tag);
        });
      }
    })));
    // Recovery waits for the owner's terminal parser, and a close for its
    // grace period. Then every last frame is delivered. A close can be lost
    // with its link, so the owner says whether the shell ended.
    if (steps.includes("close")) await settle(new Promise(resolve => setTimeout(resolve, 2)));
    const ended = await settle(owner.snapshot("viewer", { sessionId })).then(result => result.status !== "running", () => true);
    if (ended) expect(steps.some(step => step === "exit" || step === "close")).toBe(true);
    let quiet = 0;
    await drain(() => ++quiet > 40);
    // The exit waits for a backlog. Stay far below the time after which the
    // owner calls the viewer stalled, or that would hide a lost frame.
    if (ended) await drain(() => ++quiet > 2_000 || (!busy().viewer && !busy().owner));
    quiet = 0;
    await drain(() => ++quiet > 40);
    return { closed: [...closed], reattaches: reattaches.count, pane, shell, accepted, earlier, dropped: steps.includes("drop") || steps.includes("outage"), rejected,
      reported: steps.includes("exit") && !steps.includes("close") && !pane.lostExits, busy: busy(), ended };
  } finally {
    // Shutdown waits for the terminal parser, so time has to keep moving.
    let disposed = false;
    const disposing = dispose().finally(() => { disposed = true; });
    await turns(() => disposed);
    await disposing;
  }
}

function check(result: Awaited<ReturnType<typeof replay>>, failures = 0) {
  const { pane, shell, accepted, earlier, dropped, reported, rejected, busy, ended } = result;
  expect(result.closed).toEqual([]);
  expect(new Set(shell.inputs).size).toBe(shell.inputs.length);
  if (ended) {
    expect(busy).toEqual({ viewer: false, owner: false });
    // The link can drop while the exit crosses it, and a closed pane has no
    // use for the rest. Any other exit is shown once, after all the output.
    if (reported) expect(pane.exits).toEqual([{ shown: shell.seq, printed: shell.seq }]);
    return;
  }
  const inputs = shell.inputs.filter(tag => !earlier.includes(tag));
  expect({ inputs, skipped: pane.skipped, seq: pane.seq }).toEqual({ inputs: accepted, skipped: [], seq: shell.seq });
  if (!dropped) expect(rejected.length).toBeLessThanOrEqual(failures);
}

it("keeps a reattaching terminal's input, output and streams whole", async () => {
  const steps = fc.array(fc.constantFrom<Step>("input", "resize", "output", "burst", "drop", "outage", "reroute", "exit", "close"), { minLength: 1, maxLength: 5 });
  await fc.assert(fc.asyncProperty(fc.scheduler(), steps, fc.constantFrom(0, 1), fc.constantFrom(1, 5, 20), async (scheduler, next, failures, perMillisecond) => {
    Object.assign(clock, { turns: 0, perMillisecond });
    check(await replay(next, label => scheduler.schedule(Promise.resolve(), label),
      done => drainSchedulerUntil(scheduler, () => { tick(); return done(); }, 20_000), failures), failures);
  }), { numRuns: dstRunCount(20) });
});

// Shrunk counterexamples. Each hop takes one turn, so calls that start
// together reattach at the same time.
it.each<[string, Step[], number]>([
  ["shows what the shell printed offline when input reattaches first", ["input"], 0],
  ["orders output behind the recovery snapshot it was printed after", ["output"], 0],
  ["fails only the keystroke whose own reattach failed", ["input", "input"], 1],
])("%s", async (_name, steps, failures) => {
  clock.perMillisecond = 20;
  check(await replay(steps, turn, turns, failures), failures);
});

it("delivers a keystroke whose stream a late notice replaces while it is in flight", async () => {
  let starts = 0;
  // The route notice follows the first reattach. Its rebind request then
  // passes the keystroke, which trails on another lane.
  const later = async (label: string) => {
    const hops = label === "to owner" ? 8 : label === "start" && ++starts === 2 ? 7 : 1;
    for (let hop = 0; hop < hops; hop++) await turn();
  };
  check(await replay(["input", "reroute"], later, turns));
});

it("ignores a keystroke on a replaced stream once its shell has exited", async () => {
  const sent = Promise.withResolvers<void>();
  const replaced = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<void>();
  let starts = 0;
  let responses = 0;
  // Keystroke sent, stream replaced by the reroute, shell gone, keystroke read.
  const later = async (label: string) => {
    const start = label === "start" ? ++starts : 0;
    if (start === 2) await sent.promise;
    if (start === 3) {
      await replaced.promise;
      setImmediate(exited.resolve);
      return;
    }
    if (label === "response" && ++responses === 3) replaced.resolve();
    if (label === "to owner") {
      sent.resolve();
      await exited.promise;
      for (let hop = 0; hop < 5; hop++) await turn();
    }
    await turn();
  };
  const result = await replay(["input", "reroute", "exit"], later, turns);
  expect(result.shell.inputs).toEqual([]);
  check(result);
});

it("leaves no stream behind when the exit overtakes the reattach response", async () => {
  const answered = Promise.withResolvers<void>();
  let responses = 0;
  let starts = 0;
  // The shell exits once the owner has answered the reattach. That answer
  // then arrives after the exit notification.
  const later = async (label: string) => {
    if (label === "start" && ++starts === 2) await answered.promise;
    if (label === "response" && ++responses === 2) {
      answered.resolve();
      for (let hop = 0; hop < 5; hop++) await turn();
    }
    await turn();
  };
  check(await replay(["input", "exit"], later, turns));
});

it("shows everything a shell printed before its exit", async () => {
  let starts = 0;
  // The burst and the exit come once the terminal has recovered.
  const later = async (label: string) => {
    const hops = label === "start" ? 20 + starts++ : 1;
    for (let hop = 0; hop < hops; hop++) await turn();
  };
  check(await replay(["burst", "exit"], later, turns));
});

it("leaves no stream behind when the shell exits as its owner answers a reattach", async () => {
  const { owner, pane, shell, pty, connect, drop, busy, dispose } = await network(turn);
  const opened = pty().open(open);
  for (let hop = 0; hop < 20; hop++) await turn();
  await opened;
  const snapshot = owner.snapshot.bind(owner);
  vi.spyOn(owner, "snapshot").mockImplementation(async (...request) => {
    const answer = await snapshot(...request);
    shell.exit();
    return answer;
  });
  drop();
  connect();
  for (let hop = 0; hop < 40; hop++) await turn();
  expect(pane.exits).toHaveLength(1);
  expect(busy()).toEqual({ viewer: false, owner: false });
  await dispose();
});

it("shows output that arrived ahead of the attach reply its shell's exit overtook", async () => {
  let starts = 0;
  let responses = 0;
  // The second reply is the reattach. Output and exit cross the link first.
  const later = async (label: string) => {
    const hops = label === "start" ? [1, 20, 30][starts++]! : label === "response" && ++responses === 2 ? 60 : 1;
    for (let hop = 0; hop < hops; hop++) await turn();
  };
  check(await replay(["input", "output", "exit"], later, turns));
});

it.each<[string, Step[], boolean]>([
  ["ends the pane of a shell that exited during an outage", ["outage", "exit"], false],
  ["ends the pane of a shell whose link dropped before its exit was sent", ["burst", "exit", "outage"], false],
  ["ends the pane of a shell whose gateway lost the viewer before its exit was sent", ["burst", "exit", "outage"], true],
])("%s", async (_name, steps, gateway) => {
  let starts = 0;
  // The steps come once the terminal has recovered from the first drop.
  const later = async (label: string) => {
    const hops = label === "start" ? 20 + starts++ : label === "offline" ? 10 : 1;
    for (let hop = 0; hop < hops; hop++) await turn();
  };
  const result = await replay(steps, later, turns, 0, gateway);
  expect(result.reported).toBe(true);
  check(result);
});

it("keeps a finished shell no longer than the grace period for a viewer whose link dropped", async () => {
  let stalled = false;
  const later = (label: string) => stalled && label === "to viewer credit" ? new Promise(() => {}) : turn();
  const { owner, shell, pty, drop, dispose } = await network(later, 0, 1_000);
  const opened = pty().open(open);
  for (let hop = 0; hop < 20; hop++) await turn();
  const { sessionId } = await opened;
  stalled = true;
  // Both are on the link, so no queued write is left to report the drop.
  shell.emit("x");
  shell.emit("x");
  await turn();
  shell.exit();
  drop();
  vi.advanceTimersByTime(1_000);
  for (let hop = 0; hop < 20; hop++) await turn();
  // Saved history, not a live session that still waits.
  await expect(owner.list("viewer", open)).resolves.toEqual([expect.objectContaining({ sessionId, status: "exited" })]);
  await dispose();
});

it("ends a finished shell whose viewer stopped returning credit", async () => {
  let stalled = false;
  const later = (label: string) => stalled && label === "to viewer credit" ? new Promise(() => {}) : turn();
  const { pane, shell, pty, busy, dispose } = await network(later);
  const opened = pty().open(open);
  for (let hop = 0; hop < 20; hop++) await turn();
  await opened;
  stalled = true;
  for (let frame = 0; frame < 6; frame++) shell.emit("x");
  shell.exit();
  for (let hop = 0; hop < 20; hop++) await turn();
  vi.advanceTimersByTime(FEDERATION_PTY_REAP_GRACE_MS - 100);
  for (let hop = 0; hop < 20; hop++) await turn();
  expect(pane.exits).toEqual([]);
  expect(busy().owner).toBe(true);
  vi.advanceTimersByTime(100);
  for (let hop = 0; hop < 20; hop++) await turn();
  expect(pane.exits).toHaveLength(1);
  expect(busy()).toEqual({ viewer: false, owner: false });
  await dispose();
});

// One read for the keystrokes and one for the reconnect notice.
it("reads the owner's whole screen no more often for a longer burst of keystrokes", async () => {
  const counts = [];
  for (const keystrokes of [4, 8, 16]) {
    const result = await replay(Array<Step>(keystrokes).fill("input"), turn, turns);
    check(result);
    counts.push(result.reattaches);
  }
  expect(counts).toEqual([2, 2, 2]);
});
