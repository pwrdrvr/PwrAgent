import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { BOAT_MCP_CONNECTION_ID as BOAT } from "@pwragent/shared/contracts/mcp-connections";
import type { BoatConnection, BoatSessionScope } from "../mcp-connections/boat-connection";
import {
  McpConnectionGatewayService,
  type McpConnectionGatewayServiceOptions,
} from "../mcp-connections/mcp-connection-gateway-service";
import { McpGatewayToolService } from "../mcp-connections/mcp-gateway-tool-service";
import { drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";

type Backend = "codex" | "claude";
type Route = "local" | "broker";
type Binding = {
  token: string;
  bind(threadId: string): Promise<void>;
  revoke(): Promise<void>;
};

// Exercise the owner and the same broker operations as a second instance,
// without a socket, a profile, or an account.
function fixture(options: Pick<McpConnectionGatewayServiceOptions, "readGatewaySelection" | "resolveThreadRoots"> = {}) {
  const boat = { id: BOAT, kind: "boat", enabled: true, serverUrl: "https://boat.dev" };
  const service = new McpConnectionGatewayService({
    leaseManager: null, gatewayEnabled: () => true,
    settings: {} as NonNullable<McpConnectionGatewayServiceOptions["settings"]>,
    registry: { get: () => boat, list: () => [boat] } as unknown as McpConnectionGatewayServiceOptions["registry"],
    readGatewaySelection: async ({ backend }) => backend === "codex" ? [BOAT] : [],
    ...options,
  });
  const owner = service as unknown as {
    boat: BoatConnection;
    bridgeSocketPath: string;
    startBridgeServer(): Promise<void>;
    threadRegistrations: Map<string, { token: string }>;
    grants: Map<string, unknown>;
    requireGatewaySelection(grant: unknown): Promise<void>;
    dispatchBrokerOperation(operation: string, params: unknown): Promise<unknown>;
    boatSessionScope(token: string): Promise<BoatSessionScope>;
  };
  owner.boat.readStatus = async () => ({ configured: true, state: "ready" });
  owner.bridgeSocketPath = "in-memory";
  owner.startBridgeServer = async () => undefined;

  async function register(route: Route, backend: Backend, threadId?: string): Promise<Binding> {
    if (route === "broker") {
      const { token } = await owner.dispatchBrokerOperation("broker/register", {
        connectionId: BOAT, backend, threadId, pendingSelection: !threadId,
      }) as { token: string };
      return {
        token,
        bind: async (id) => { await owner.dispatchBrokerOperation("broker/bind", { token, threadId: id }); },
        revoke: async () => { await owner.dispatchBrokerOperation("broker/revoke", { token }); },
      };
    }
    const bridge = await service.registerBridge(BOAT, threadId, undefined, backend, threadId ? undefined : true);
    return {
      token: bridge.server.env.PWRAGENT_MCP_CONNECTION_TOKEN!,
      bind: async (id) => bridge.bindThread(id),
      revoke: async () => bridge.revoke(),
    };
  }
  return { service, owner, register };
}

type Step = { backend: Backend; route: Route; action: "start" | "resume" | "revoke" };

async function replay(steps: Step[]) {
  const { service, owner, register } = fixture();
  const active = new Map<Backend, Binding>();
  try {
    for (const { action, backend, route } of steps) {
      const previous = active.get(backend);
      if (action === "revoke") {
        await previous?.revoke();
        active.delete(backend);
        continue;
      }
      if (action === "start" && previous) continue;
      const binding = await register(route, backend, action === "resume" ? "same-id" : undefined);
      if (action === "start") await binding.bind("same-id");
      if (previous) expect(binding.token).toBe(previous.token);
      active.set(backend, binding);
      for (const [source, current] of active) {
        const scope = await owner.boatSessionScope(current.token);
        expect({ source, role: scope.role }).toEqual({ source, role: source === "codex" ? "thread" : "none" });
        const states = await service.readThreadSessionStates("same-id", source);
        expect(states[BOAT]?.denied).toEqual(source === "codex" ? undefined : ["native"]);
      }
    }
  } finally {
    await service.close();
  }
}

it.each(["local", "broker"] as const)("isolates Boat denials by binding across %s resumes and replacements", async (route) => {
  const { service, owner, register } = fixture({ readGatewaySelection: async () => [] });
  const denied = async (threadId: string, backend: Backend) =>
    (await service.readThreadSessionStates(threadId, backend))[BOAT]?.denied;
  try {
    const binding = await register(route, "codex", "a");
    await register(route, "claude", "a");
    await register(route, "codex", "b");
    await owner.boatSessionScope(binding.token);
    for (const backend of ["codex", "claude"] as const) {
      for (const id of ["a", "b"]) {
        expect(await denied(id, backend)).toEqual(backend === "codex" && id === "a" ? ["native"] : undefined);
      }
    }
    await binding.bind("a");
    expect(await denied("a", "codex")).toEqual(["native"]);
    await binding.bind("b");
    expect(await denied("a", "codex")).toBeUndefined();
    expect(await denied("b", "codex")).toBeUndefined();
    await owner.boatSessionScope(binding.token);
    expect(await denied("b", "codex")).toEqual(["native"]);
    await binding.revoke();
    await register(route, "codex", "b");
    expect(await denied("b", "codex")).toBeUndefined();
  } finally {
    await service.close();
  }
});

it("keeps a broker's late monitor denial off an ordinary gateway resume", async () => {
  const { service, owner } = fixture();
  const scope = ["gateway", "codex", "worker"];
  const run = JSON.stringify([...scope, {
    selectionOwner: { backend: "claude", threadId: "parent" }, connectionIds: [BOAT], readOnly: true,
  }]);
  const open = (threadId: string) => owner.dispatchBrokerOperation("broker/register", { connectionId: BOAT, threadId });
  const notify = () => owner.dispatchBrokerOperation("broker/boat-gateway-denied", {
    scopeKey: run, observedAt: process.hrtime.bigint().toString(),
  });
  const read = async () => (await service.readThreadSessionStates("worker", "codex"))[BOAT]?.denied;
  try {
    await notify();
    expect(owner.threadRegistrations.size).toBe(0);
    const monitor = await open(run);
    await notify();
    expect(await read()).toEqual(["gateway"]);
    const regular = await open(JSON.stringify(scope));
    expect(regular).not.toEqual(monitor);
    expect(await read()).toBeUndefined();
    // Every tool operation re-registers its scope. An in-flight monitor
    // retry still names the old grant and cannot reclaim the worker's row.
    expect(await open(run)).toEqual(monitor);
    await notify();
    expect(await read()).toBeUndefined();
  } finally {
    await service.close();
  }
});

it.each(["first bind", "replacement", "successful retry", "unrelated retry"])(
  "delivers a second instance's delayed Boat denial only to the original check after %s",
  async (event) => {
    const { service, owner } = fixture();
    const host = fixture().service;
    const scope = (id: string) => JSON.stringify(["gateway", "codex", id]);
    const open = (id: string) => service.registerBridge(BOAT, scope(id));
    const report = async () => (await service.readThreadSessionStates("worker", "codex"))[BOAT]?.denied;
    const sent = Promise.withResolvers<void>();
    const delivery = Promise.withResolvers<void>();
    Object.assign(host, {
      nonOwnerHolder: { instanceId: "owner" },
      requestOwnerBroker: async (_holder: unknown, operation: string, params: unknown) => {
        if (operation === "broker/boat-gateway-denied") {
          sent.resolve();
          await delivery.promise;
        }
        return await owner.dispatchBrokerOperation(operation, params);
      },
    });
    const tools = new McpGatewayToolService({
      connections: host, selectedConnections: async () => [], approve: async () => false,
    });
    try {
      const first = event === "first bind" ? undefined : await open("worker");
      const search = tools.search({ connectionId: BOAT, query: "account_status" }, {
        backend: "codex", threadId: "worker", turnId: "old", transport: "mcp",
      });
      const denied = expect(search).rejects.toThrow("not selected");
      expect(await Promise.race([sent.promise.then(() => "sent"), denied.then(() => "ended")])).toBe("sent");
      if (event === "replacement") first!.revoke();
      const target = await open(event === "unrelated retry" ? "other" : "worker");
      if (event === "successful retry" || event === "unrelated retry") {
        await owner.requireGatewaySelection(owner.grants.get(target.server.env.PWRAGENT_MCP_CONNECTION_TOKEN!));
      }
      expect(await report()).toBeUndefined();
      delivery.resolve();
      await denied;
      expect(await report()).toEqual(event === "unrelated retry" ? ["gateway"] : undefined);
    } finally {
      delivery.resolve();
      await Promise.all([host.close(), service.close()]);
    }
  },
);

it.each([true, false])("ignores a late Boat decision after a newer check (latest selected=%s)", async (selected) => {
  const first = Promise.withResolvers<string[]>();
  let count = 0;
  const { service, owner, register } = fixture({
    readGatewaySelection: async () => ++count === 1 ? first.promise : selected ? [BOAT] : [],
  });
  try {
    const binding = await register("local", "codex", "child");
    const pending = owner.boatSessionScope(binding.token);
    await owner.boatSessionScope(binding.token);
    first.resolve(selected ? [] : [BOAT]);
    expect((await pending).role).toBe(selected ? "none" : "thread");
    const states = await service.readThreadSessionStates("child", "codex");
    expect(states[BOAT]?.denied).toEqual(selected ? undefined : ["native"]);
  } finally {
    await service.close();
  }
});

it("does not reuse an enabled Codex bridge when a disabled Claude thread has the same id", async () => {
  await replay([
    { action: "start", backend: "codex", route: "local" },
    { action: "resume", backend: "claude", route: "broker" },
  ]);
});

it("resumes an enabled Codex thread after a disabled Claude thread bound the same id", async () => {
  await replay([
    { action: "start", backend: "claude", route: "local" },
    { action: "resume", backend: "codex", route: "local" },
  ]);
});

it("keeps native selection and resume scoped to the backend across owner routes", async () => {
  const step = fc.record({
    backend: fc.constantFrom<Backend>("codex", "claude"),
    route: fc.constantFrom<Route>("local", "broker"),
    action: fc.constantFrom<Step["action"]>("start", "resume", "revoke"),
  });
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 12, size: "max" }), replay), {
    numRuns: dstRunCount(10),
  });
});

it("drops the old local alias on rebind and revokes through any handle", async () => {
  const { service, register } = fixture();
  try {
    const first = await register("local", "codex", "old");
    const second = await register("local", "codex", "old");
    await second.bind("new");
    expect(service.peekThreadBridge(BOAT, "old")).toBeUndefined();
    await first.revoke();
    expect(service.peekThreadBridge(BOAT, "new")).toBeUndefined();
  } finally {
    await service.close();
  }
});

it("does not let a duplicate bind reclaim a replacement's registration", async () => {
  const { service, register } = fixture();
  try {
    const pending = await register("broker", "codex");
    const resumed = await register("local", "codex", "child");
    await pending.bind("child");
    await resumed.bind("child");
    await resumed.revoke();
    expect((await register("broker", "codex", "child")).token).toBe(pending.token);
  } finally {
    await service.close();
  }
});

it("adopts a provisional grant once, independently of status reads", async () => {
  const { service, register } = fixture();
  try {
    const provisional = await service.registerBridge(BOAT, "child");
    await service.readThreadSessionStates("child", "codex");
    const adopted = await register("broker", "claude", "child");
    expect(adopted.token).toBe(provisional.server.env.PWRAGENT_MCP_CONNECTION_TOKEN);
    expect((await register("local", "codex", "child")).token).not.toBe(adopted.token);
    provisional.revoke();
    expect(service.peekThreadBridge(BOAT, "child", "claude")).toBeUndefined();
  } finally {
    await service.close();
  }
});

type Delivery = { pick: number; action: "deliver" | "duplicate" | "drop" };

async function race(scheduler: fc.Scheduler, deliveries: Delivery[]) {
  let changed = false;
  let expected = "none";
  const { service, owner, register } = fixture({
    readGatewaySelection: async () => {
      await scheduler.schedule(Promise.resolve(), "selection");
      expected = changed ? "none" : "thread";
      return [BOAT];
    },
  });
  try {
    const binding = await register("broker", "codex", "original");
    const pending = owner.boatSessionScope(binding.token);
    const queue = new SimulatedEnvelopeQueue<string>();
    for (const event of ["other", "original", "revoke"]) queue.enqueue(event);
    let revoked = false;
    const messages = deliveries.map(async ({ pick, action }) => {
      await scheduler.schedule(Promise.resolve(), action);
      if (action === "drop") return queue.drop(pick);
      const id = action === "duplicate" ? queue.peek(pick) : queue.take(pick);
      if (!id) return;
      if (revoked && id !== "revoke") {
        await expect(binding.bind(id)).rejects.toThrow("no longer active");
        return;
      }
      if (id !== "original") changed = true;
      if (id === "revoke") {
        revoked = true;
        await binding.revoke();
      } else {
        await binding.bind(id);
      }
    });
    let done = false;
    const result = Promise.all([pending, ...messages]);
    const finish = () => { done = true; };
    void result.then(finish, finish);
    await drainSchedulerUntil(scheduler, () => done);
    const [scope] = await result;
    expect(scope.role).toBe(expected);
  } finally {
    await service.close();
  }
}

it("rejects a selection read across a change of binding and back", async () => {
  await race(fc.schedulerFor([2, 3, 1]), [{ pick: 0, action: "deliver" }, { pick: 0, action: "deliver" }]);
});

it("accepts only reads that complete in the original binding, including duplicate delivery", async () => {
  const delivery = fc.record({
    pick: fc.integer({ min: 0, max: 2 }),
    action: fc.constantFrom<Delivery["action"]>("deliver", "duplicate", "drop"),
  });
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(delivery, { minLength: 1, maxLength: 6 }), race), {
    numRuns: dstRunCount(10),
  });
});

it("binds and releases a Boat bridge without scanning unrelated registrations", async () => {
  const { service, owner, register } = fixture();
  try {
    await register("local", "codex", "unrelated");
    const scan = vi.spyOn(owner.threadRegistrations, Symbol.iterator);
    const bridge = await register("broker", "codex");
    await bridge.bind("child");
    await bridge.revoke();
    expect(scan).not.toHaveBeenCalled();
  } finally {
    await service.close();
  }
});

it("does not resolve a Boat thread's directories during discovery or binding", async () => {
  const resolveThreadRoots = vi.fn(async () => []);
  const { service, register } = fixture({ resolveThreadRoots });
  try {
    const bridge = await register("local", "codex");
    await bridge.bind("new");
    await register("local", "codex", "resumed");
    expect(resolveThreadRoots).not.toHaveBeenCalled();
  } finally {
    await service.close();
  }
});
