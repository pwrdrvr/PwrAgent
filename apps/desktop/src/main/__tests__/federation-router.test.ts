import { describe, expect, it } from "vitest";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import {
  FEDERATION_BACKEND_METHODS,
  additionalFederationBackendCapabilities,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";

describe("FederationRouter", () => {
  it("gates binary service data on service_forward_v2, relays it, and dispatches it in order", async () => {
    const replies: FederationProtocolEnvelope[] = [];
    const relayed: FederationProtocolEnvelope[] = [];
    const handled: number[] = [];
    const router = new FederationRouter({ localInstanceId: "gateway_one" });
    router.registerServiceDataHandler((envelope) => { handled.push(envelope.seq); });
    router.registerConnection({ peerId: "client_one", capabilities: ["gateway_relay"],
      sendEnvelope: (envelope) => replies.push(envelope) });
    router.registerConnection({ peerId: "client_two", capabilities: ["gateway_relay", "service_forward_v2"],
      sendEnvelope: (envelope) => relayed.push(envelope) });
    const frame = (source: string, target: string, seq: number) => ({
      id: `service-data-${seq}`, kind: "service_data" as const, streamId: "stream-1", seq, data: Buffer.from([seq]),
      protocolVersion: 1 as const, sourceInstanceId: source, targetInstanceId: target, createdAt: 1_000,
    });

    await expect(router.routeEnvelope({ sourcePeerId: "client_one", envelope: frame("client_one", "client_two", 0) }))
      .resolves.toMatchObject({ status: "rejected", code: "capability_denied" });
    expect(relayed).toEqual([]);
    expect(replies).toMatchObject([{ kind: "error", error: { code: "capability_denied" } }]);

    await expect(router.routeEnvelope({ sourcePeerId: "client_two", envelope: frame("client_two", "client_one", 0) }))
      .resolves.toMatchObject({ status: "relayed" });
    expect(replies.at(-1)).toMatchObject({ kind: "service_data", seq: 0, hopCount: 1 });

    // Local frames reach the handler before routeEnvelope yields, in arrival order.
    void router.routeEnvelope({ sourcePeerId: "client_two", envelope: frame("client_two", "gateway_one", 1) });
    void router.routeEnvelope({ sourcePeerId: "client_two", envelope: frame("client_two", "gateway_one", 2) });
    expect(handled).toEqual([1, 2]);
  });

  it("handles local requests and replies to the source peer", async () => {
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "gateway_one",
      methodCapabilities: {
        "thread.list": "thread_navigation",
      },
      now: () => 2_000,
    });
    router.registerConnection({
      peerId: "client_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    router.registerHandler("thread.list", () => ({ threads: [] }));

    await expect(
      router.routeEnvelope({
        sourcePeerId: "client_one",
        envelope: {
          id: "request-1",
          kind: "request",
          method: "thread.list",
          params: {},
          protocolVersion: 1,
          sourceInstanceId: "client_one",
          targetInstanceId: "gateway_one",
          createdAt: 1_000,
        },
      }),
    ).resolves.toMatchObject({
      status: "handled",
      response: {
        kind: "response",
        requestId: "request-1",
        result: { threads: [] },
      },
    });
    expect(replies).toMatchObject([
      {
        kind: "response",
        requestId: "request-1",
        targetInstanceId: "client_one",
      },
    ]);
  });

  it.each([1, 3] as const)("refuses version %i traffic when the selected next hop speaks the other protocol", async wireVersion => {
    for (const routed of [false, true]) {
      const router = new FederationRouter({ localInstanceId: "hub", resolveRelayNextHop: () => "next" });
      const forwarded: FederationProtocolEnvelope[] = [];
      const rejected: FederationProtocolEnvelope[] = [];
      router.registerConnection({ peerId: "source", wireVersion, capabilities: ["gateway_relay"],
        sendEnvelope: value => rejected.push(value) });
      router.registerConnection({ peerId: "next", wireVersion: wireVersion === 1 ? 3 : 1,
        capabilities: ["gateway_relay"], sendEnvelope: value => forwarded.push(value) });
      const result = await router.routeEnvelope({ sourcePeerId: "source", envelope: {
        id: "read", kind: "request", method: "thread.read", params: {}, protocolVersion: 1,
        sourceInstanceId: "source", targetInstanceId: routed ? "remote" : "next", createdAt: 1000,
      } });
      expect(result).toMatchObject({ status: "rejected", code: "protocol_mismatch" });
      expect(forwarded).toEqual([]);
      expect(rejected).toMatchObject([{ kind: "error", requestId: "read" }]);
    }
  });

  it("relays client-to-client envelopes when the source is authorized", async () => {
    const relayed: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "gateway_one",
    });
    router.registerConnection({
      peerId: "client_one",
      capabilities: ["gateway_relay"],
      sendEnvelope: () => undefined,
    });
    router.registerConnection({
      peerId: "client_two",
      capabilities: ["remote_window"],
      sendEnvelope: (envelope) => relayed.push(envelope),
    });

    await expect(
      router.routeEnvelope({
        sourcePeerId: "client_one",
        envelope: {
          id: "request-1",
          kind: "request",
          method: "thread.read",
          params: {},
          protocolVersion: 1,
          sourceInstanceId: "client_one",
          targetInstanceId: "client_two",
          createdAt: 1_000,
        },
      }),
    ).resolves.toEqual({
      status: "relayed",
      targetInstanceId: "client_two",
    });
    expect(relayed).toMatchObject([
      {
        id: "request-1",
        targetInstanceId: "client_two",
        hopCount: 1,
      },
    ]);
  });

  it("enforces method capabilities on the originating peer before relaying", async () => {
    const replies: FederationProtocolEnvelope[] = [];
    const relayed: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "gateway_one",
      methodCapabilities: {
        "pty.open": "remote_pty",
      },
    });
    router.registerConnection({
      peerId: "client_one",
      capabilities: ["gateway_relay"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    router.registerConnection({
      peerId: "client_two",
      capabilities: ["gateway_relay", "remote_pty"],
      sendEnvelope: (envelope) => relayed.push(envelope),
    });
    const request = {
      id: "pty-open-1",
      kind: "request" as const,
      method: "pty.open",
      params: {},
      protocolVersion: 1 as const,
      sourceInstanceId: "client_one",
      targetInstanceId: "client_two",
      createdAt: 1_000,
    };

    await expect(router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: request,
    })).resolves.toMatchObject({
      status: "rejected",
      code: "capability_denied",
    });
    expect(relayed).toEqual([]);
    expect(replies).toMatchObject([
      { kind: "error", error: { code: "capability_denied" } },
    ]);

    router.registerConnection({
      peerId: "client_one",
      capabilities: ["gateway_relay", "remote_pty"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    await expect(router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: request,
    })).resolves.toMatchObject({ status: "relayed" });
    expect(relayed).toMatchObject([
      {
        method: "pty.open",
        sourceInstanceId: "client_one",
        targetInstanceId: "client_two",
        hopCount: 1,
      },
    ]);
  });

  it("authenticates relayed origins against the configured upstream gateway", async () => {
    const relayed: FederationProtocolEnvelope[] = [];
    const rejected: FederationProtocolEnvelope[] = [];
    const gatewayRouter = new FederationRouter({
      localInstanceId: "gateway_one",
    });
    gatewayRouter.registerConnection({
      peerId: "client_one",
      capabilities: ["gateway_relay"],
      sendEnvelope: (envelope) => rejected.push(envelope),
    });
    gatewayRouter.registerConnection({
      peerId: "client_two",
      capabilities: ["gateway_relay"],
      sendEnvelope: (envelope) => relayed.push(envelope),
    });
    const forged = {
      id: "forged-relay-1",
      kind: "request" as const,
      method: "thread.read",
      params: {},
      protocolVersion: 1 as const,
      sourceInstanceId: "fabricated_viewer",
      targetInstanceId: "client_two",
      createdAt: 1_000,
      hopCount: 1,
    };

    await expect(gatewayRouter.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: forged,
    })).resolves.toMatchObject({
      status: "rejected",
      code: "relay_origin_mismatch",
    });
    expect(relayed).toEqual([]);
    expect(rejected).toMatchObject([
      { kind: "error", error: { code: "relay_origin_mismatch" } },
    ]);

    const ownerRouter = new FederationRouter({
      localInstanceId: "client_two",
      trustedRelayPeerId: "gateway_one",
    });
    ownerRouter.registerConnection({
      peerId: "gateway_one",
      capabilities: ["gateway_relay"],
      sendEnvelope: () => undefined,
    });
    ownerRouter.registerHandler("thread.read", () => ({ ok: true }));
    await expect(ownerRouter.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        ...forged,
        sourceInstanceId: "client_one",
        targetInstanceId: "client_two",
      },
    })).resolves.toMatchObject({ status: "handled" });
  });

  it("requires scheduler authorization before invoking a durable steer fallback", async () => {
    let handled = 0;
    const router = new FederationRouter({
      localInstanceId: "gateway_one",
      additionalRequiredCapabilities: additionalFederationBackendCapabilities,
    });
    router.registerHandler(FEDERATION_BACKEND_METHODS.steerTurn, () => {
      handled += 1;
      return { status: "steered" };
    });
    router.registerConnection({
      peerId: "client_one",
      capabilities: ["turn_control"],
      sendEnvelope: () => undefined,
    });
    const request = {
      id: "steer-local-1",
      kind: "request" as const,
      method: FEDERATION_BACKEND_METHODS.steerTurn,
      params: {
        backend: "codex",
        threadId: "thread-1",
        expectedTurnId: "turn-1",
        requestId: "request-1",
        input: [{ type: "text", text: "Steer" }],
        fallback: {
          displayText: "Steer",
          turn: { input: [{ type: "text", text: "Steer" }] },
        },
      },
      protocolVersion: 1 as const,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_000,
    };

    await expect(router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: request,
    })).resolves.toMatchObject({
      status: "rejected",
      code: "capability_denied",
    });
    expect(handled).toBe(0);

    router.registerConnection({
      peerId: "client_one",
      capabilities: ["turn_control", "scheduled_actions"],
      sendEnvelope: () => undefined,
    });
    await expect(router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: request,
    })).resolves.toMatchObject({ status: "handled" });
    expect(handled).toBe(1);
  });

  it("requires scheduler authorization while relaying a durable steer fallback", async () => {
    const relayed: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "gateway_one",
      additionalRequiredCapabilities: additionalFederationBackendCapabilities,
    });
    router.registerConnection({
      peerId: "client_one",
      capabilities: ["gateway_relay", "turn_control"],
      sendEnvelope: () => undefined,
    });
    router.registerConnection({
      peerId: "client_two",
      capabilities: ["turn_control", "scheduled_actions"],
      sendEnvelope: (envelope) => relayed.push(envelope),
    });
    const request = {
      id: "steer-1",
      kind: "request" as const,
      method: FEDERATION_BACKEND_METHODS.steerTurn,
      params: {
        backend: "codex",
        threadId: "thread-1",
        expectedTurnId: "turn-1",
        requestId: "request-1",
        input: [{ type: "text", text: "Steer" }],
        fallback: {
          displayText: "Steer",
          turn: { input: [{ type: "text", text: "Steer" }] },
        },
      },
      protocolVersion: 1 as const,
      sourceInstanceId: "client_one",
      targetInstanceId: "client_two",
      createdAt: 1_000,
    };

    await expect(router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: request,
    })).resolves.toMatchObject({
      status: "rejected",
      code: "capability_denied",
    });
    expect(relayed).toEqual([]);

    router.registerConnection({
      peerId: "client_one",
      capabilities: ["gateway_relay", "turn_control", "scheduled_actions"],
      sendEnvelope: () => undefined,
    });
    await expect(router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: request,
    })).resolves.toMatchObject({ status: "relayed" });
    expect(relayed).toHaveLength(1);
  });

  it("fails closed for denied capabilities, unauthorized relay, and expired deadlines", async () => {
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "gateway_one",
      methodCapabilities: {
        "turn.submit": "turn_control",
      },
      now: () => 2_000,
    });
    router.registerConnection({
      peerId: "client_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    router.registerHandler("turn.submit", () => ({ ok: true }));

    await expect(
      router.routeEnvelope({
        sourcePeerId: "client_one",
        envelope: {
          id: "request-1",
          kind: "request",
          method: "turn.submit",
          params: {},
          protocolVersion: 1,
          sourceInstanceId: "client_one",
          targetInstanceId: "gateway_one",
          createdAt: 1_000,
        },
      }),
    ).resolves.toMatchObject({
      status: "rejected",
      code: "capability_denied",
    });

    await expect(
      router.routeEnvelope({
        sourcePeerId: "client_one",
        envelope: {
          id: "request-2",
          kind: "request",
          method: "thread.read",
          params: {},
          protocolVersion: 1,
          sourceInstanceId: "client_one",
          targetInstanceId: "client_two",
          createdAt: 1_000,
        },
      }),
    ).resolves.toMatchObject({
      status: "rejected",
      code: "relay_not_authorized",
    });

    await expect(
      router.routeEnvelope({
        sourcePeerId: "client_one",
        envelope: {
          id: "request-3",
          kind: "request",
          method: "thread.list",
          params: {},
          protocolVersion: 1,
          sourceInstanceId: "client_one",
          targetInstanceId: "gateway_one",
          createdAt: 1_000,
          deadlineAt: 1_500,
        },
      }),
    ).resolves.toMatchObject({
      status: "rejected",
      code: "deadline_expired",
    });

    expect(replies).toMatchObject([
      { kind: "error", error: { code: "capability_denied" } },
      { kind: "error", error: { code: "relay_not_authorized" } },
      { kind: "error", error: { code: "deadline_expired" } },
    ]);
  });
});

it.each([
  [true, true, "relayed"],
  [false, true, "rejected"],
  [true, false, "rejected"],
  [false, false, "rejected"],
] as const)("thread files require negotiated support on both hops (%s, %s)", async (incoming, outgoing, status) => {
  const router = new FederationRouter({ localInstanceId: "gateway" });
  const sent: FederationProtocolEnvelope[] = [];
  let granted = true;
  for (const peerId of ["sender", "owner"]) {
    router.registerConnection({
      peerId, streamBarrier: true,
      pwf3ThreadFiles: {
        canReceive: () => peerId === "sender" && granted && incoming,
        canSend: () => peerId === "owner" && granted && outgoing,
      },
      capabilities: ["gateway_relay", "turn_input_blobs"],
      sendEnvelope: (item) => { if (peerId === "owner") sent.push(item); },
    });
  }
  const base = { id: "id", sourceInstanceId: "sender", targetInstanceId: "owner", protocolVersion: 1 as const, createdAt: 1000 };
  const transferId = "thread-file:example";
  const blob = {
    ...base, kind: "blob_chunk" as const, transferId, chunkIndex: 0, chunkCount: 1, totalSize: 1,
    name: "a.py", sha256: "a".repeat(64), data: Buffer.of(1), inputType: "localFile" as const,
  };
  const turn = { ...base, kind: "request" as const, method: "backend.startTurn",
    params: { input: [{ type: "federationBlob", transferId }] } };
  for (const envelope of [blob, turn]) {
    expect(await router.routeEnvelope({ sourcePeerId: "sender", envelope })).toMatchObject({ status });
  }
  expect(sent).toHaveLength(status === "relayed" ? 2 : 0);
  granted = false;
  expect(await router.routeEnvelope({ sourcePeerId: "sender", envelope: turn })).toMatchObject({ status: "rejected" });
  router.registerConnection({ peerId: "owner", capabilities: ["turn_input_blobs"], sendEnvelope: () => {} });
  await expect(router.sendToPeerWithBackpressure("owner", blob)).rejects.toThrow(/PWF3/);
  expect(() => router.sendToPeer("owner", turn)).toThrow(/PWF3/);
});

it("rechecks the live grant when a queued reference reaches the wire", async () => {
  const { EnvelopeLink } = await import("../federation/pwf3-envelope");
  let writes = 0;
  let closes = 0;
  const session = {
    signal: new AbortController().signal, sessionBindingId: Buffer.alloc(32),
    profiles: new Map([[2, 2]]), receiveScopes: 513n, peerReceiveScopes: 513n,
    close: () => { closes++; },
    allocateRpcId: () => 1,
    request: () => { writes++; throw new Error("unexpected write"); },
  };
  const link = new EnvelopeLink(session as unknown as ConstructorParameters<typeof EnvelopeLink>[0], ["turn_input_blobs"], {
    onEnvelope: () => {},
  });
  const pending = link.client.sendEnvelopeWithBackpressure!({
    id: "turn", sourceInstanceId: "B", targetInstanceId: "D", protocolVersion: 1, createdAt: 1,
    kind: "request", method: "backend.startTurn",
    params: { input: [{ type: "federationBlob", transferId: "thread-file:1" }] },
  });
  session.peerReceiveScopes = 1n;
  await expect(pending).rejects.toThrow(/blob write/);
  expect({ writes, closes }).toEqual({ writes: 0, closes: 0 });
});

it.each([[2, 513n, true], [1, 513n, false], [2, 1n, false]] as const)(
  "B → A → C → D requires profile v%s and grant %s on the middle link",
  async (version, scopes, allowed) => {
    const { EnvelopeLink } = await import("../federation/pwf3-envelope");
    const session = {
      signal: new AbortController().signal, sessionBindingId: Buffer.alloc(32),
      profiles: new Map([[2, version]]), receiveScopes: scopes, peerReceiveScopes: scopes,
    };
    const middle = new EnvelopeLink(session as unknown as ConstructorParameters<typeof EnvelopeLink>[0],
      ["gateway_relay", "turn_input_blobs"], { onEnvelope: () => {} });
    const a = new FederationRouter({ localInstanceId: "A", resolveRelayNextHop: () => "C" });
    const c = new FederationRouter({ localInstanceId: "C", trustedRelayPeerId: "A" });
    const delivered: FederationProtocolEnvelope[] = [];
    const next: FederationProtocolEnvelope[] = [];
    const link = {
      capabilities: ["gateway_relay", "turn_input_blobs"] as const,
      pwf3ThreadFiles: { canReceive: () => true, canSend: () => true }, streamBarrier: true, sendEnvelope: () => {},
    };
    a.registerConnection({ ...link, peerId: "B" });
    a.registerConnection({ ...link, peerId: "C", pwf3ThreadFiles: middle.client.pwf3ThreadFiles,
      sendEnvelope: (item) => { next.push(item); } });
    c.registerConnection({ ...link, peerId: "A", pwf3ThreadFiles: middle.client.pwf3ThreadFiles });
    c.registerConnection({ ...link, peerId: "D", sendEnvelope: (item) => { delivered.push(item); } });
    const base = { id: "a", sourceInstanceId: "B", targetInstanceId: "D", protocolVersion: 1 as const, createdAt: 1 };
    const transferId = "thread-file:1";
    const items: FederationProtocolEnvelope[] = [
      { ...base, kind: "blob_chunk", transferId, chunkIndex: 0, chunkCount: 1, totalSize: 1,
        name: "a", sha256: "a".repeat(64), inputType: "localFile", data: Buffer.of(97) },
      { ...base, id: "turn", kind: "request", method: "backend.startTurn",
        params: { input: [{ type: "text", text: "Review" }, { type: "federationBlob", transferId }] } },
    ];
    for (const envelope of items) {
      expect((await a.routeEnvelope({ sourcePeerId: "B", envelope })).status).toBe(allowed ? "relayed" : "rejected");
    }
    for (const envelope of next) await c.routeEnvelope({ sourcePeerId: "A", envelope });
    expect(delivered).toEqual(allowed ? items.map(item => ({ ...item, hopCount: 2 })) : []);
  },
);
