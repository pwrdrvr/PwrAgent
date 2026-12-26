import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { ServiceUiResponse, ThreadServer, ThreadService } from "@pwragent/shared/contracts/federation-services";
import { summarizeThreadPorts, ThreadPortsStore, type ThreadPortsSnapshot } from "../thread-ports";

const FIXED = [3000, 5173, 5432, 50_001, 50_002, 50_003];
const serverArb = fc.record({
  serverId: fc.constantFrom("1:a", "2:a", "3:a"), port: fc.constantFrom(...FIXED), command: fc.constantFrom("node", "python3", ""),
  shortLived: fc.constantFrom<true | undefined>(true, undefined),
}).map(({ shortLived, ...server }): ThreadServer => shortLived ? { ...server, shortLived } : server);
const serviceArb = fc.record({ port: fc.constantFrom(...FIXED), named: fc.boolean() }).map(({ port, named }): ThreadService => ({
  backend: "codex", threadId: "t", serviceId: `service-${port}`, ownerInstanceId: "owner", ownerSessionId: "session",
  address: "127.0.0.1", port, protocol: "http", name: named ? `App ${port}` : `Port ${port}`, description: "", createdAt: 0, expiresAt: 1,
}));
const servicesArb = fc.uniqueArray(serviceArb, { selector: ({ port }) => port, maxLength: 4 });
const serversArb = fc.uniqueArray(serverArb, { selector: ({ serverId, port }) => `${serverId}:${port}`, maxLength: 6 });

// The badge, the button and the list all read this summary, so the rules are
// checked here against the owner's reply rather than against each other.
it("lists every port once, counts servers rather than ports, and never folds away what was declared", () => {
  fc.assert(fc.property(servicesArb, serversArb, (services, servers) => {
    const snapshot: ThreadPortsSnapshot = { services, servers, forwards: [], inbound: [], busy: false, hadPorts: false };
    const { rows, shortLived, visible } = summarizeThreadPorts(snapshot);
    const declared = new Set(services.map(({ port }) => port));
    const undeclared = servers.filter(({ port }) => !declared.has(port));
    const shown = [...rows, ...shortLived].flatMap(({ ports }) => ports);
    expect(shown.map(({ port, service, server }) => service?.serviceId ?? `${server!.serverId}:${port}`).sort())
      .toEqual([...services.map(({ serviceId }) => serviceId), ...undeclared.map(({ serverId, port }) => `${serverId}:${port}`)].sort());

    // A process that runs a declared port is that row. Any other process is one row, folded only if every port of it is.
    const claimed = new Set(services.flatMap(({ port }) => servers.find((server) => server.port === port)?.serverId ?? []));
    const others = [...new Set(undeclared.map(({ serverId }) => serverId))].filter((serverId) => !claimed.has(serverId));
    const lasting = others.filter((serverId) => undeclared.some((server) => server.serverId === serverId && !server.shortLived));
    expect(rows).toHaveLength(services.length + lasting.length);
    expect(shortLived).toHaveLength(others.length - lasting.length);
    expect(visible).toBe(rows.length > 0);
    expect(shortLived.flatMap(({ ports }) => ports).filter(({ service }) => service)).toEqual([]);
    expect(new Set([...rows, ...shortLived].map(({ key }) => key)).size).toBe(rows.length + shortLived.length);
  }), { numRuns: 100 });
});

// ThreadView holds the store, so a needless change would render the transcript every 3 seconds.
it("tells its readers only when a poll found something new", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { hidden: false });
  try {
    await fc.assert(fc.asyncProperty(fc.array(fc.tuple(servicesArb, serversArb, fc.nat(9)), { minLength: 1, maxLength: 5 }), async (replies) => {
      const steps = replies.flatMap((reply) => [reply, reply]);
      let step = 0;
      const api = async (): Promise<ServiceUiResponse> => {
        const [services, servers, sentBytes] = steps[Math.min(step++, steps.length - 1)]!;
        return structuredClone({
          services, servers, forwards: services.slice(0, 1).map((service) =>
            ({ forwardId: "f", service, localPort: 4000, sentBytes: sentBytes + step, receivedBytes: step })),
        });
      };
      const store = new ThreadPortsStore({ api, backend: "codex", threadId: "t" });
      let changes = 0;
      store.subscribe(() => { changes += 1; });
      const stop = store.start();
      let previous = "";
      let expected = 0;
      for (const [index, [services, servers]] of steps.entries()) {
        const next = JSON.stringify([services, servers]);
        const empty = !previous && !services.length && !servers.length;
        if (next !== previous && !empty) expected += 1;
        previous = next;
        await vi.advanceTimersByTimeAsync(index === 0 ? 0 : 3000);
      }
      stop();
      expect(changes).toBe(expected);
    }), { numRuns: 40 });
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
