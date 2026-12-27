import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { ConnectError } from "@pwragent/federation/pwr-connect/errors";
import { CloudflareSignInRequiredError } from "../federation/cloudflare-access-oauth";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { PWRDRVR_CONNECT_ENDPOINT } from "../federation/pwrdrvr-connect";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";

const edge = "wss://gateway.example.test";
vi.mock("../state/app-state", () => ({
  isAppStateInitialized: () => false,
  getAppStateDb: () => ({
    getMeta: (key: string) => key === "federation_gateway_pwf3_migration" ? "saved" : "",
  }),
}));
vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    readFederationConfig: () => ({
      cloudflareEndpoint: edge, cloudflareAccessOAuthEnabled: true, protocolMode: "auto",
      directConnections: true, pwrdrvrConnectRoute: "first",
    }),
  }),
}));

type Dial = {
  stopping: boolean;
  gatewayAutomatic: boolean;
  gatewayInstanceId: string;
  localInstanceId: string;
  configuredEndpoints: string[];
  productionCarrier: { adaptClient(): void };
  pwrdrvrConnect: { available: boolean; detach(): void };
  connectToGateway(): Promise<void>;
  connectClient(endpoint: string): Promise<void>;
  handleClientConnectionFailure(error: unknown): void;
  markEndpointConnected(endpoint: string): void;
  endpointStatuses: Map<string, { state: string }>;
  remotePeerDirectory: Map<string, { id: string; status: string; capabilities: string[]; unavailableReason?: string }>;
  remotePeerDirectoriesBySource: Map<string, Map<string, unknown>>;
  router?: { getConnection(id: string): object | undefined };
  rpcByPeer: Map<string, { rejectAll(error: unknown): void }>;
  rpcFor(target: { scope: "remote"; instanceId: string }): { rejectAll(error: unknown): void };
  reconnectTimer?: ReturnType<typeof setTimeout>;
  lastConnectionError?: string;
  client?: object;
  store(): { appendAudit(): void; getPeer(): undefined; listPeers(): [] };
};

function fixture() {
  const runtime = new DesktopFederationRuntime();
  const dial = runtime as unknown as Dial;
  const start = () => {
    dial.stopping = false;
    dial.localInstanceId = "dual_one";
    dial.configuredEndpoints = [edge];
    dial.gatewayAutomatic = true;
    dial.gatewayInstanceId = "gateway_one";
    dial.productionCarrier = { adaptClient() {} };
    dial.pwrdrvrConnect = { available: true, detach() {} };
  };
  start();
  let audits = 0;
  let reads = 0;
  const store = {
    appendAudit() { audits++; },
    getPeer() { reads++; return undefined; },
    listPeers(): [] { return []; },
  };
  dial.store = () => store;
  const walk = () => dial.connectToGateway().catch(error => dial.handleClientConnectionFailure(error));
  return { runtime, dial, start, walk, audits: () => audits, reads: () => reads };
}

// A restart owns a new dial. Even a late refusal from the old generation
// cannot retire the replacement session, publish a failure or start a timer.
async function restartDuringDial(scheduler: fc.Scheduler, failures: string[]) {
  const { runtime, dial, start, walk, audits } = fixture();
  const attempts: Promise<void>[] = [];
  const replacement = {};
  try {
    for (const failure of failures) {
      dial.connectClient = async endpoint => {
        if (endpoint === edge) {
          await scheduler.schedule(Promise.resolve(), "Access refresh");
          throw new CloudflareSignInRequiredError();
        }
        if (failure === "access") throw new ConnectError("offline");
        await scheduler.schedule(Promise.resolve(), "Connect offer");
        throw new Error(failure);
      };
      attempts.push(walk());
      // Let the first route refuse so the old walk is awaiting Access.
      if (failure === "access") await Promise.resolve();
      await runtime.stop();
      start();
    }
    dial.connectClient = async endpoint => {
      await scheduler.schedule(Promise.resolve(), "new gateway");
      dial.markEndpointConnected(endpoint);
      dial.client = replacement;
    };
    attempts.push(walk());
    let done = false;
    const settled = Promise.all(attempts).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await settled;
    expect({
      active: dial.client === replacement,
      route: dial.endpointStatuses.get(PWRDRVR_CONNECT_ENDPOINT)?.state,
      staleEdge: dial.endpointStatuses.has(edge),
      audits: audits(), retry: !!dial.reconnectTimer, error: dial.lastConnectionError,
    }).toEqual({ active: true, route: "active", staleEdge: false, audits: 0, retry: false, error: undefined });
  } finally {
    clearTimeout(dial.reconnectTimer);
  }
}

it.each([[1, 2], [2, 1]])("ignores a pre-restart Access refusal across dial completions %i then %i", (a, b) =>
  restartDuringDial(fc.schedulerFor([a, b]), ["access"]));

it("ignores an old handshake rejection after restart", () =>
  restartDuringDial(fc.schedulerFor([2, 1]), ["Invalid federation auth challenge"]));

it("only the current dial affects the gateway across reordered failures and restarts", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(
    fc.constantFrom("access", "Invalid federation auth challenge", "network"),
    { minLength: 1, maxLength: 4, size: "max" },
  ), restartDuringDial), { numRuns: dstRunCount(5) });
});

async function outage(peers: number, events: number[], downstream = false) {
  const { dial, walk, audits, reads } = fixture();
  const clock = createSimulatedClock();
  const faults = new SimulatedEnvelopeQueue<string>();
  for (const issue of ["offline", "expired", "network"]) faults.enqueue(issue);
  const ids = Array.from({ length: peers }, (_, i) => "peer_" + i);
  let downstreamReads = 0;
  if (downstream) {
    dial.router = {
      getConnection(id) {
        if (!id.startsWith("local_")) return;
        if (id !== "local_hub") downstreamReads++;
        return { capabilities: ["gateway_relay"] };
      },
    };
    dial.remotePeerDirectoriesBySource.set("local_hub", new Map());
    for (const id of ids) dial.rpcFor({ scope: "remote", instanceId: "local_" + id });
  }
  for (const id of ids) dial.remotePeerDirectory.set(id, { id, status: "connected", capabilities: [] });
  let transitions = 0;
  let previous: string | undefined;
  let rewrites = 0;
  let dials = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    for (const [index, event] of events.entries()) {
      if (event < 0 && faults.size > 1) faults.drop(event);
      const issue = faults.peek(event)!;
      if (previous !== issue) transitions++;
      previous = issue;
      const before = [...dial.remotePeerDirectory.values()];
      if (downstream && audits() === 1) dial.rpcFor({ scope: "remote", instanceId: ids[0] });
      dial.connectClient = async endpoint => {
        if (endpoint === edge) throw new CloudflareSignInRequiredError();
        dials++;
        throw new ConnectError(issue);
      };
      if (index === 0) {
        await walk();
      } else {
        // Wall time may move either way. The production timer still owes
        // exactly one dial at the elapsed deadline, including at the cap.
        const delay = Math.min(1000 * 2 ** (index - 1), 60_000);
        clock.jump(Math.sign(event) * 120_000);
        clock.advance(delay - 1);
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(dials).toBe(index);
        clock.advance(1);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(dials).toBe(index + 1);
      expect(!!dial.reconnectTimer).toBe(true);
      for (const [i, id] of ids.entries()) {
        const row = dial.remotePeerDirectory.get(id)!;
        if (row !== before[i]) rewrites++;
        if (row.status !== "disconnected" || !row.unavailableReason?.includes(issue)) {
          throw new Error(`Stale peer status after ${issue}`);
        }
      }
    }
    expect(audits()).toBe(events.length);
    if (downstream) {
      expect(dial.rpcByPeer.size).toBe(peers);
      expect(dial.rpcByPeer.has(ids[0])).toBe(false);
      expect(downstreamReads).toBeLessThanOrEqual(peers * transitions);
    }
    expect(rewrites).toBe(peers * transitions);
    expect(reads()).toBeLessThanOrEqual(peers * transitions + events.length);
  } finally {
    clearTimeout(dial.reconnectTimer);
    vi.useRealTimers();
    clock.restore();
  }
}

it("a repeated outage leaves already disconnected relay rows alone", () => outage(1, [0, 0]));
it("keeps the retry deadline across wall clock corrections through capped backoff", () =>
  outage(1, [0, -1, 1, -1, 1, -1, 1, -1, 1]));
it("an unrelated downstream RPC does not force a full retry sweep", () => outage(2, [0, 0, 0], true));
it("updates relay rows only when the outage changes, including after clock jumps", async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 8 }),
    fc.array(fc.integer({ min: -3, max: 3 }), { minLength: 2, maxLength: 10, size: "max" }),
    fc.boolean(), outage,
  ), { numRuns: dstRunCount(5) });
});
