import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import {
  FEDERATION_SERVICE_CAPABILITY, type ServiceForward, type ServiceThread, type ThreadService,
} from "@pwragent/shared/contracts/federation-services";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import type { FederationServiceForwarder } from "../federation/federation-service-forwarder";
import { FederationServices, registerFederationServices, SERVICE_METHOD_CAPABILITIES } from "../federation/federation-services";
import { dstRunCount } from "./helpers/dst-kit";

// The port probe is a scheduled step here: wide sweeps over real connections
// run the machine out of ephemeral ports.
const probe = vi.hoisted(() => ({ answers: (_milliseconds: number): Promise<boolean> => Promise.resolve(true) }));
vi.mock(import("../federation/federation-service-socket"), async (original) => ({
  ...await original(), loopbackPortAnswers: (_address, _port, milliseconds) => probe.answers(milliseconds),
}));
afterEach(() => { probe.answers = () => Promise.resolve(true); });

type Command =
  | { kind: "click"; window: number; thread: "t" | "u"; port: number; path: string }
  | { kind: "advertise"; port: number; protocol: "http" | "tcp" }
  | { kind: "run"; steps: number }
  | { kind: "withdraw"; port: number }
  | { kind: "leave"; window: number }
  | { kind: "drop" };
const port = fc.constantFrom(45_101, 45_102);
const window = fc.constantFrom(1, 2);
const commands = fc.array(fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("click" as const), window, thread: fc.constantFrom("t" as const, "u" as const), port, path: fc.constantFrom("a", "b") }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("advertise" as const), port, protocol: fc.constantFrom("http" as const, "tcp" as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("run" as const), steps: fc.integer({ min: 1, max: 12 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("withdraw" as const), port }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("leave" as const), window }) },
  { weight: 1, arbitrary: fc.constant({ kind: "drop" as const }) },
), { minLength: 2, maxLength: 8, size: "max" });

/**
 * Real owner, router, RPC, runtime and forwarder; every wait on the owner's
 * thread list, transcript, or a probe is a scheduler step. Promises:
 * a click fails only when something ended it, a click never changes what the
 * agent declared, one window holds one forward per server, and nothing leaks.
 */
async function replay(scheduler: fc.Scheduler, steps: readonly Command[]): Promise<void> {
  const owns = <T>(value: T, label: string) => scheduler.schedule(Promise.resolve(value), label);
  // The owner's probes wait longer than the viewer's, which find the port free.
  probe.answers = (milliseconds) => owns(milliseconds > 1000, "probe");
  const services = new FederationServices({
    instanceId: "owner", allowForwarding: () => true,
    threadExists: () => owns(true, "thread"), threadNamesPort: () => owns(true, "transcript"),
  });
  const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: SERVICE_METHOD_CAPABILITIES });
  const rpc: FederationRpcEndpoint = new FederationRpcEndpoint({
    localInstanceId: "viewer", remoteInstanceId: "owner",
    sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); },
  });
  router.registerConnection({ peerId: "viewer", capabilities: [FEDERATION_SERVICE_CAPABILITY], sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
  registerFederationServices(router, services);
  const runtime = new DesktopFederationRuntime();
  const internals = runtime as unknown as Record<string, unknown> & { serviceForwarder: FederationServiceForwarder };
  internals.localInstanceId = "viewer";
  internals.visiblePeers = () => [{ id: "owner", status: "connected", capabilities: [FEDERATION_SERVICE_CAPABILITY], receiverPermissions: { portForwarding: true } }];
  internals.viewerCapabilitiesFor = () => [FEDERATION_SERVICE_CAPABILITY];
  internals.rpcFor = () => rpc;

  let pending = 0;
  const failures: string[] = [];
  const agent = new Map<number, ThreadService>();
  const start = (work: Promise<unknown>): void => {
    pending += 1;
    work.catch((error: Error) => { failures.push(error.message); }).finally(() => { pending -= 1; });
  };
  const run = async (count: number): Promise<void> => {
    for (let step = 0; step < count && pending; step += 1) {
      if (scheduler.count()) await scheduler.waitOne();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  const thread = (threadId: string): ServiceThread => ({ backend: "codex", threadId });
  try {
    for (const command of steps) {
      if (command.kind === "click") {
        start(runtime.threadServiceAction(command.window, {
          action: "open_link", viewId: "view", ...thread(command.thread), instanceId: "owner", url: `http://localhost:${command.port}/${command.path}`,
        }));
      } else if (command.kind === "advertise") {
        start(services.advertise(thread("t"), { port: command.port, name: "Preview", protocol: command.protocol, ttlSeconds: 120 })
          .then((service) => { agent.set(command.port, service); }));
      } else if (command.kind === "withdraw") {
        start(services.list(thread("t")).then((listed) => {
          for (const service of listed) if (service.port === command.port) services.remove(thread("t"), service.serviceId);
          agent.delete(command.port);
        }));
      } else if (command.kind === "leave") {
        runtime.leaveThreadServices(command.window);
      } else if (command.kind === "drop") {
        internals.serviceForwarder.disconnectPeer("owner");
        services.disconnect("viewer");
      } else {
        await run(command.steps);
      }
    }
    await run(2000);
    expect(pending).toBe(0);

    const ended = steps.some(({ kind }) => kind === "leave" || kind === "drop" || kind === "withdraw");
    // The agent's own protocol replaces what a link implied, and with it the declaration.
    const replaced = ended || steps.some((command) => command.kind === "advertise" && command.protocol !== "http");
    expect(failures.filter((message) => !(ended && /cancelled|expired or was revoked/.test(message))
      && !(replaced && /no longer advertised/.test(message)))).toEqual([]);

    let listed: ThreadService[] = [];
    start(services.list(thread("t")).then((value) => { listed = value; }));
    await run(50);
    for (const declared of agent.values()) {
      expect(listed.filter((service) => service.port === declared.port)).toEqual([declared]);
    }
    const forwards = [1, 2].flatMap((windowId) => ["t", "u"].flatMap((threadId) =>
      internals.serviceForwarder.list(windowId, "owner", thread(threadId)).map((forward: ServiceForward) => `${windowId}:${forward.service.port}`)));
    // A replaced declaration's forward lives until its next renewal.
    if (!replaced) expect(forwards).toEqual([...new Set(forwards)]);

    runtime.leaveThreadServices(1);
    runtime.leaveThreadServices(2);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect((services as unknown as { leases: Map<string, unknown> }).leases.size).toBe(0);
  } finally {
    runtime.leaveThreadServices(1);
    runtime.leaveThreadServices(2);
    services.dispose();
    rpc.rejectAll(new Error("Test complete"));
  }
}

it("keeps clicks, agent declarations and closing windows consistent in any order", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), commands, replay), { numRuns: dstRunCount(10) });
});
