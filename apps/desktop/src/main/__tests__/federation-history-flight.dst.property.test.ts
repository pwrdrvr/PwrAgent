import fc from "fast-check";
import { expect, it } from "vitest";
import { FEDERATION_PROTOCOL_VERSION, type FederationNotificationEnvelope } from "@pwragent/shared/contracts/federation";
import { FEDERATION_EVENT_STREAM_METHOD } from "../federation/federation-event-stream";
import {
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const target = { scope: "remote", instanceId: "owner" } as const;
const page = { backend: "codex", threadId: "card", limit: 10 } as const;

function viewer() {
  const runtime = new DesktopFederationRuntime();
  const { rpcByPeer } = runtime as unknown as { rpcByPeer: Map<string, FederationRpcEndpoint> };
  // The app server resolves a fresh backend for every card or window.
  const read = (limit = 10) => runtime.remoteBackend(target).readThread({ ...page, limit });
  const connect = (rpc: FederationRpcEndpoint) => rpcByPeer.set(target.instanceId, rpc);
  return { runtime, read, connect };
}

function response(fetchedAt: number) {
  return { ...page, fetchedAt, replay: {
    entries: [], messages: [], pagination: { supportsPagination: true, hasPreviousPage: false },
  } };
}

it("shares one owner request and hydration across independently resolved backends only while pending", async () => {
  const { runtime, read, connect } = viewer();
  let requests = 0;
  let hydrations = 0;
  const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
  const rpc = new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner",
    sendEnvelope(envelope) {
      void router.routeEnvelope({ envelope: JSON.parse(JSON.stringify(envelope)), sourcePeerId: "viewer" });
    },
  });
  router.registerConnection({ peerId: "viewer", capabilities: ["thread_detail"],
    sendEnvelope: envelope => { rpc.receiveEnvelope(envelope); } });
  registerFederationBackendHandlers({
    router, backend: { readThread: async () => response(++requests) } as unknown as FederationBackendOperations,
  });
  connect(rpc);
  runtime.hydrateThreadMessageOrigins = async value => { hydrations++; return value; };
  await Promise.all([read(), read()]);
  expect([requests, hydrations]).toEqual([1, 1]);
  await Promise.all([read(), read(20)]);
  expect([requests, hydrations]).toEqual([3, 3]);
});

it("keeps a pending read separate from two identical reads on a replacement endpoint", async () => {
  const { runtime, read, connect } = viewer();
  runtime.hydrateThreadMessageOrigins = async value => value;
  let calls = 0;
  const replace = () => connect({ request: async () => response(++calls) } as unknown as FederationRpcEndpoint);
  replace();
  const old = read();
  replace();
  const results = await Promise.all([old, read(), read()]);
  expect(results.map(value => value.fetchedAt)).toEqual([1, 2, 2]);
});

async function recover(scheduler: fc.Scheduler) {
  const { runtime, read, connect } = viewer();
  const stream = Object.assign(runtime as object, {
    localInstanceId: "viewer",
    desiredEventStreams: new Map([["owner", { id: "live" }]]),
  }) as unknown as { publishRemoteBackendEvent(envelope: FederationNotificationEnvelope, peer: string): void };
  let version = 1;
  const dispatched: number[] = [];
  const request = () => {
    dispatched.push(version);
    return scheduler.schedule(Promise.resolve(response(version)), "owner reply");
  };
  connect({ request } as unknown as FederationRpcEndpoint);
  runtime.hydrateThreadMessageOrigins = value => scheduler.schedule(Promise.resolve(value), "origin hydration");
  const reads = [read()];
  runtime.onRemoteBackendEvent(event => {
    if (event.notification.method === "federation/eventStream/changed") reads.push(read());
  });
  let done = false;
  const result = scheduler.schedule(Promise.resolve(), "stream acknowledgement").then(() => {
    version++;
    const ack: FederationNotificationEnvelope = {
      id: "ack", kind: "notification", method: FEDERATION_EVENT_STREAM_METHOD,
      params: { subscriptionId: "live", epoch: "next" },
      protocolVersion: FEDERATION_PROTOCOL_VERSION, createdAt: 1,
      sourceInstanceId: "owner", targetInstanceId: "viewer",
    };
    stream.publishRemoteBackendEvent(ack, "owner");
    stream.publishRemoteBackendEvent(ack, "owner");
    // A duplicate acknowledgement must leave the recovery read shareable.
    return Promise.all([...reads, read()]);
  }).finally(() => { done = true; });
  await drainSchedulerUntil(scheduler, () => done);
  expect((await result).map(value => value.fetchedAt)).toEqual([1, 2, 2]);
  expect(dispatched).toEqual([1, 2]);
}

it("starts a fresh recovery read while the previous window is hydrating origins", () =>
  recover(fc.schedulerFor([1, 2, 3, 4, 5])));

it("isolates recovery from earlier reads across reply and hydration schedules", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), recover), { numRuns: dstRunCount(5) });
});

it("stops sharing pending reads when a gateway changes grants on the same route", async () => {
  const { runtime, read, connect } = viewer();
  runtime.hydrateThreadMessageOrigins = async value => value;
  const owner = { id: "owner", label: "Owner", status: "connected", capabilities: ["thread_detail"] };
  const advertised = new Map([["owner", owner]]);
  const directory = Object.assign(runtime as object, {
    localInstanceId: "viewer",
    gatewayInstanceId: "gateway",
    syntheticPeerDirectorySources: new Set(["gateway"]),
    remotePeerDirectoriesBySource: new Map([["gateway", advertised]]),
    remotePeerDirectory: new Map([["owner", owner]]),
    remotePeerRoutes: new Map([["owner", "gateway"]]),
  }) as unknown as { reconcileRemotePeerDirectory(options: { disconnectReason: string }): void };
  let requests = 0;
  const request = async () => {
    requests++;
    if (!advertised.get("owner")!.capabilities.includes("thread_detail")) throw new Error("withdrawn");
    return response(requests);
  };
  connect({ request } as unknown as FederationRpcEndpoint);
  const original = read();
  directory.reconcileRemotePeerDirectory({ disconnectReason: "refresh" });
  const unchanged = read();
  advertised.set("owner", { ...owner, capabilities: [] });
  directory.reconcileRemotePeerDirectory({ disconnectReason: "refresh" });
  await expect(read()).rejects.toThrow("withdrawn");
  expect((await Promise.all([original, unchanged])).map(value => value.fetchedAt)).toEqual([1, 1]);
  expect(requests).toBe(2);
});

it("isolates overlapping owner generations and releases successful and failed reads", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.record({
    copies: fc.integer({ min: 1, max: 5 }),
    failure: fc.constantFrom("none", "rpc", "hydrate"),
  }), { minLength: 2, maxLength: 5 }), async (scheduler, links) => {
    const { runtime, read, connect } = viewer();
    const calls = links.map(() => 0);
    const hydrated = links.map(() => 0);
    runtime.hydrateThreadMessageOrigins = async value => {
      const epoch = value.fetchedAt;
      hydrated[epoch]++;
      await scheduler.schedule(Promise.resolve(), "hydrate " + epoch);
      if (links[epoch].failure === "hydrate") throw new Error("hydrate");
      return value;
    };
    const jobs = links.map(async ({ copies, failure }, epoch) => {
      await scheduler.schedule(Promise.resolve(), "connect " + epoch);
      const request = async () => {
        calls[epoch]++;
        await scheduler.schedule(Promise.resolve(), "reply " + epoch);
        if (failure === "rpc") throw new Error("rpc");
        return response(epoch);
      };
      connect({ request } as unknown as FederationRpcEndpoint);
      return Promise.all(Array.from({ length: copies }, () =>
        read().then(value => value.fetchedAt, (error: Error) => error.message)));
    });
    let done = false;
    const results = Promise.all(jobs).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    expect(await results).toEqual(links.map(({ copies, failure }, epoch) =>
      Array(copies).fill(failure === "none" ? epoch : failure)));
    expect(calls).toEqual(links.map(() => 1));
    expect(hydrated).toEqual(links.map(({ failure }) => failure === "rpc" ? 0 : 1));
    done = false;
    void read().then(() => { done = true; }, () => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    expect(calls.reduce((sum, count) => sum + count, 0)).toBe(links.length + 1);
  }), { numRuns: dstRunCount(5) });
});
