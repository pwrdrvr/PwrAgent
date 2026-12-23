import type { CloseReason } from "@pwragent/federation/pwf3-quic/link-process";
import type { dialUpgrade, Upgraded } from "@pwragent/federation/pwf3-quic/upgrade";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3CoreFeature } from "@pwragent/shared/contracts/pwf3";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Pwf3QuicUpgrader, type UpgradeRequest } from "../federation/pwf3-quic-upgrade";

vi.mock("../log", () => ({ getMainLogger: () => ({ warn: vi.fn(), info: vi.fn() }) }));
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

class Carrier {
  readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  readonly features = Pwf3CoreFeature.CORE_CARRIER_UPGRADE;
  close = () => this.lifetime.abort();
}
type Attempt = { settle: (done: boolean) => void; signal: AbortSignal };
type Link = { session: Carrier; exit: () => void };

// "switch-stop" stops the runtime in the same turn as the last handshake step.
type Step = "switch" | "switch-stop" | "refuse" | "exit" | "drop" | "stop" | "start" | "soon" | "minute" | "clock-back";
const step = fc.constantFrom<Step>("switch", "switch-stop", "refuse", "exit", "drop", "stop", "start", "soon", "minute", "clock-back");
const micro = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const delays = { firstMs: 1000, retryMs: 60000 };

/**
 * The runtime's side of the contract: `take` before every dial, `start` for a
 * new socket, `stop` when it stops. A process exits some time after its session
 * closes, or takes the session with it.
 */
async function replay(steps: Step[]) {
  const attempts: Attempt[] = [];
  const links: Link[] = [];
  let dials = 0;
  const dial = ((_session, _pin, _options, _quic, signal) => new Promise<Upgraded>((resolve, reject) => {
    dials++;
    attempts.push({ signal, settle(done) {
      if (!done || signal.aborted) return reject(new Error("no path"));
      const session = new Carrier();
      let settleClosed!: (reason: CloseReason) => void;
      const closed = new Promise<CloseReason>(settle => { settleClosed = settle; });
      signal.addEventListener("abort", session.close, { once: true });
      links.push({ session, exit: () => { session.close(); settleClosed("local"); } });
      resolve({ session: session as unknown as Session, release() {},
        link: { closed, path: { kind: "direct-lan", rttMs: 1, mtu: 1400, changes: 0 } } as Upgraded["link"] });
    } });
  })) as typeof dialUpgrade;
  const upgrader = new Pwf3QuicUpgrader(delays, dial);
  let life = 0;
  let running = false;
  let current: Carrier | undefined;
  let connecting: Promise<void> | undefined;
  const wrong: string[] = [];

  const connect = () => {
    const mine = life;
    const work = (async () => {
      const prepared = await upgrader.take("gateway");
      if (!running || mine !== life) return prepared?.session.close();
      if (prepared?.session.signal.aborted) wrong.push("took a dead session");
      current = (prepared?.session ?? new Carrier()) as Carrier;
      if (prepared) return;
      upgrader.start({ session: current as unknown as Session, pin: { id: "gateway" }, options: {}, quic: {}, adopt() {
        if (!running || mine !== life) return void wrong.push("adopted after stop");
        current!.close();
        connect();
      } } as unknown as UpgradeRequest);
    })();
    connecting = work.finally(() => { if (connecting === work) connecting = undefined; });
  };
  const start = () => {
    if (running) return;
    running = true;
    connect();
  };
  start();
  await micro();
  for (const next of steps) {
    if (next === "switch" || next === "refuse") attempts.shift()?.settle(next === "switch");
    if (next === "switch-stop") attempts.shift()?.settle(true);
    if (next === "exit") links.shift()?.exit();
    else if (next === "drop" && running && current && !current.signal.aborted) {
      current.close();
      connect();
    } else if ((next === "stop" || next === "switch-stop") && running) {
      running = false;
      life++;
      upgrader.stop();
      current?.close();
      current = undefined;
    } else if (next === "start") start();
    else if (next === "soon") await vi.advanceTimersByTimeAsync(1000);
    else if (next === "minute") await vi.advanceTimersByTimeAsync(60000);
    else if (next === "clock-back") vi.setSystemTime(Date.now() - 3600000);
    // An aborted attempt that has not finished yet fails on its own.
    await micro();
  }

  // A restart begins without the history of the connection it replaced.
  if (running) {
    running = false;
    life++;
    upgrader.stop();
    current?.close();
  }
  for (const { settle } of attempts.splice(0)) settle(false);
  for (const link of links) link.exit();
  await micro();
  const before = dials;
  start();
  await micro();
  await vi.advanceTimersByTimeAsync(delays.firstMs);
  const prompt = dials - before;
  attempts.shift()?.settle(true);
  await micro();
  await vi.advanceTimersByTimeAsync(20000);
  const leaked = links.filter(({ session }) => !session.signal.aborted && session !== current).length;
  expect({ wrong, prompt, leaked }).toEqual({ wrong: [], prompt: 1, leaked: 0 });
  upgrader.stop();
}

it("offers only live sessions, leaks none and starts fresh after a stop", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 40, size: "max" }), replay),
    { numRuns: Number(process.env.MBT_RUNS ?? 25) });
}, 60000);

// Shrunk from the property. The first waited a minute for QUIC after a restart,
// because the stopped link counted as a failure. The second kept a dead session.
it.each<[string, Step[]]>([
  ["a stop on QUIC", ["soon", "switch"]], ["a stop during the last handshake step", ["minute", "switch-stop"]],
])("tries again at once after %s", (_, steps) => replay(steps));

it("counts a long-lived link as stable when the machine's clock moves back", async () => {
  let settleClosed!: (reason: CloseReason) => void;
  const dial = vi.fn(async () => ({ session: new Carrier(), release() {}, link: {
    closed: new Promise<CloseReason>(resolve => { settleClosed = resolve; }), path: { kind: "direct-lan", rttMs: 1 },
  } }));
  const upgrader = new Pwf3QuicUpgrader(delays, dial as unknown as typeof dialUpgrade);
  const start = () => upgrader.start({ session: new Carrier(), pin: { id: "gateway" }, adopt() {} } as unknown as UpgradeRequest);
  start();
  await vi.advanceTimersByTimeAsync(delays.firstMs);
  expect(await upgrader.take("gateway")).toBeDefined();
  await vi.advanceTimersByTimeAsync(3600000);
  vi.setSystemTime(Date.now() - 3600000);
  settleClosed("path-lost");
  await micro();
  start();
  await vi.advanceTimersByTimeAsync(delays.firstMs);
  expect(dial).toHaveBeenCalledTimes(2);
  upgrader.stop();
});
