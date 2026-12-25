import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FEDERATION_CAPABILITIES,
  type FederationCapability,
  type FederationConnectionState,
  type FederationTarget,
} from "../contracts/federation";
import type { UnbindMessagingThreadRequest } from "../contracts/messaging";
import {
  messagingUnbindOffered,
  ownerTakesMessagingUnbind,
  readFederationRevokeThreadMessagingBindingRequest,
  UNBIND_MESSAGING_THREAD_FIELD_POLICY,
} from "../contracts/messaging-binding-revoke";
import { commands } from "../contracts/pwf3-registry";
import { encodeValue } from "../contracts/pwf3-schema";

/**
 * Who offers Unbind. A binding chip on a peer's row is the peer's binding,
 * so only the peer can revoke it: a row offers Unbind only while its owner
 * is connected, answers the request (`messaging_binding_revoke_v1`) and lets
 * this machine control its threads (`turn_control`). A local row always
 * does. In a peer's own window, that peer owns every row. No row without a
 * binding offers it.
 */

const STATES: FederationConnectionState[] = [
  "disabled", "listening", "connecting", "handshaking", "connected",
  "degraded", "rejected", "revoked", "disconnected",
];

type Row = {
  bindings: number;
  owner: "none" | "local" | "remote";
  peer?: { status?: FederationConnectionState; capabilities?: FederationCapability[] };
  windowOwner: FederationCapability[] | undefined | null;
};

const row: fc.Arbitrary<Row> = fc.record({
  bindings: fc.integer({ min: 0, max: 2 }),
  owner: fc.constantFrom("none" as const, "local" as const, "remote" as const),
  peer: fc.option(fc.record({
    status: fc.option(fc.constantFrom(...STATES), { nil: undefined }),
    capabilities: fc.option(fc.subarray([...FEDERATION_CAPABILITIES]), { nil: undefined }),
  }), { nil: undefined }),
  windowOwner: fc.option(fc.option(fc.subarray([...FEDERATION_CAPABILITIES]), { nil: undefined }), { nil: null }),
});

function thread(spec: Row) {
  const target: FederationTarget = spec.owner === "remote"
    ? { scope: "remote", instanceId: "peer" }
    : { scope: "local" };
  return {
    ...(spec.bindings > 0
      ? { messagingBindings: Array.from({ length: spec.bindings }, (_, i) => ({ bindingId: `b${i}` }) as never) }
      : {}),
    ...(spec.owner === "none" ? {} : {
      federation: {
        ref: { target, threadId: "t", backend: "codex" } as never,
        instanceLabel: "Peer",
        ...(spec.peer?.status ? { peerStatus: spec.peer.status } : {}),
        ...(spec.peer?.capabilities ? { capabilities: spec.peer.capabilities } : {}),
      },
    }),
  };
}

/** The rule as a table, written without the implementation's helpers. */
function oracle(spec: Row): boolean {
  if (spec.bindings === 0) return false;
  const takes = (caps: FederationCapability[] | undefined) =>
    (caps ?? []).includes("messaging_binding_revoke_v1") && (caps ?? []).includes("turn_control");
  if (spec.windowOwner !== null) return takes(spec.windowOwner);
  if (spec.owner !== "remote") return true;
  return spec.peer?.status === "connected" && takes(spec.peer.capabilities);
}

// Every request field, so a field added to the request fails typecheck here
// until a generator (and a policy) exists for it.
const REQUEST_FIELDS: { [K in keyof Required<UnbindMessagingThreadRequest>]: fc.Arbitrary<NonNullable<UnbindMessagingThreadRequest[K]>> } = {
  bindingId: fc.string({ minLength: 1, maxLength: 24 }),
  connectionId: fc.string({ minLength: 1, maxLength: 24 }),
  backend: fc.constantFrom("codex" as const, "claude" as const, "acp:gemini" as const),
  threadId: fc.string({ minLength: 1, maxLength: 24 }),
  federationTarget: fc.constantFrom<FederationTarget>(
    { scope: "local" },
    { scope: "remote", instanceId: "viewer-picked" },
  ),
};

const fullRequest = fc.record(REQUEST_FIELDS, { requiredKeys: ["bindingId", "backend", "threadId"] });

describe("Unbind across federation", () => {
  it("offers Unbind only where the owner can revoke it for this machine", () => {
    fc.assert(fc.property(row, (spec) => {
      const windowOwnerTakesUnbind = spec.windowOwner === null ? undefined : ownerTakesMessagingUnbind(spec.windowOwner);
      expect(messagingUnbindOffered(thread(spec), windowOwnerTakesUnbind)).toBe(oracle(spec));
    }));
  });

  it("covers each corner of the matrix", () => {
    const both: FederationCapability[] = ["messaging_binding_revoke_v1", "turn_control"];
    const bound = { messagingBindings: [{ bindingId: "b" }] as never };
    const peer = (peerStatus: FederationConnectionState, capabilities?: FederationCapability[]) => ({
      ...bound,
      federation: {
        ref: { target: { scope: "remote", instanceId: "peer" } } as never,
        instanceLabel: "Peer",
        peerStatus,
        ...(capabilities ? { capabilities } : {}),
      },
    });
    expect(messagingUnbindOffered(bound)).toBe(true);
    expect(messagingUnbindOffered({})).toBe(false);
    expect(messagingUnbindOffered({ messagingBindings: [] })).toBe(false);
    expect(messagingUnbindOffered(peer("connected", both))).toBe(true);
    // An older peer, a peer that withholds turn control, and an offline peer.
    expect(messagingUnbindOffered(peer("connected", ["turn_control"]))).toBe(false);
    expect(messagingUnbindOffered(peer("connected", ["messaging_binding_revoke_v1"]))).toBe(false);
    expect(messagingUnbindOffered(peer("disconnected", both))).toBe(false);
    // A peer's window: its owner decides for every bound row.
    expect(messagingUnbindOffered(bound, false)).toBe(false);
    expect(messagingUnbindOffered(peer("disconnected"), true)).toBe(true);
    expect(messagingUnbindOffered({}, true)).toBe(false);
  });

  it("forwards exactly the policy's fields and never the viewer's target", () => {
    const unknownKey = fc.string().filter((key) => !(key in UNBIND_MESSAGING_THREAD_FIELD_POLICY));
    fc.assert(fc.property(fullRequest, fc.dictionary(unknownKey, fc.anything(), { maxKeys: 3 }), (request, extra) => {
      const read = readFederationRevokeThreadMessagingBindingRequest({ ...extra, ...request });
      const expected: Record<string, unknown> = {};
      for (const [field, policy] of Object.entries(UNBIND_MESSAGING_THREAD_FIELD_POLICY)) {
        const value = (request as Record<string, unknown>)[field];
        if (policy === "forward" && value !== undefined) expected[field] = value;
      }
      expect(read).toEqual(expected);
      expect(read).not.toHaveProperty("federationTarget");
      // Reading what was forwarded is the identity: egress and ingress agree.
      expect(readFederationRevokeThreadMessagingBindingRequest(read)).toEqual(read);
    }));
  });

  it("reads only well-formed peer requests", () => {
    fc.assert(fc.property(fc.anything(), (value) => {
      const read = readFederationRevokeThreadMessagingBindingRequest(value);
      if (read) {
        expect(typeof read.bindingId).toBe("string");
        expect(typeof read.threadId).toBe("string");
        expect(typeof read.backend).toBe("string");
        expect(Object.keys(read).every((key) => key in UNBIND_MESSAGING_THREAD_FIELD_POLICY)).toBe(true);
      }
    }));
    const valid = { bindingId: "b", backend: "codex", threadId: "t" };
    expect(readFederationRevokeThreadMessagingBindingRequest(valid)).toEqual(valid);
    expect(readFederationRevokeThreadMessagingBindingRequest({ ...valid, connectionId: "c" }))
      .toEqual({ ...valid, connectionId: "c" });
    expect(readFederationRevokeThreadMessagingBindingRequest({ ...valid, bindingId: "" })).toBeUndefined();
    expect(readFederationRevokeThreadMessagingBindingRequest({ ...valid, bindingId: "b".repeat(1025) }))
      .toBeUndefined();
    expect(readFederationRevokeThreadMessagingBindingRequest({ ...valid, backend: "nope" })).toBeUndefined();
    expect(readFederationRevokeThreadMessagingBindingRequest({ ...valid, backend: 7 })).toBeUndefined();
    expect(readFederationRevokeThreadMessagingBindingRequest({ ...valid, threadId: undefined })).toBeUndefined();
    expect(readFederationRevokeThreadMessagingBindingRequest({ ...valid, connectionId: 3 })).toBeUndefined();
    expect(readFederationRevokeThreadMessagingBindingRequest([valid])).toBeUndefined();
    expect(readFederationRevokeThreadMessagingBindingRequest(null)).toBeUndefined();
  });

  it("classifies every request field, so a new one cannot cross unclassified", () => {
    type Extended = UnbindMessagingThreadRequest & { spoofedOwner?: string };
    // @ts-expect-error A field added to the request needs a policy.
    void (UNBIND_MESSAGING_THREAD_FIELD_POLICY satisfies Record<keyof Required<Extended>, "forward" | "viewer_only">);
    const _extraGenerator: { [K in keyof Required<UnbindMessagingThreadRequest>]: fc.Arbitrary<unknown> } = {
      ...REQUEST_FIELDS,
      // @ts-expect-error The generator table names only real request fields.
      spoofedOwner: fc.string(),
    };
    void _extraGenerator;
    expect(Object.keys(UNBIND_MESSAGING_THREAD_FIELD_POLICY).sort()).toEqual(Object.keys(REQUEST_FIELDS).sort());
  });

  it("carries every forwarded field, at its full length, in the native command too", () => {
    const { target, input } = commands["messaging.unbind"];
    const names = (schema: { describe(): { kind: string } }) => {
      const described = schema.describe() as { kind: string; fields?: Array<{ name: string }> };
      expect(described.kind).toBe("record");
      return described.fields!.map((field) => field.name);
    };
    const forwarded = Object.entries(UNBIND_MESSAGING_THREAD_FIELD_POLICY)
      .filter(([, policy]) => policy === "forward").map(([field]) => field);
    expect([...names(target), ...names(input)].sort()).toEqual(forwarded.sort());
    // The longest binding the RPC accepts, and one byte past it.
    for (const length of [1024, 1025]) {
      const typedInput = { bindingId: "b".repeat(length), connectionId: "c".repeat(length) };
      const accepted = readFederationRevokeThreadMessagingBindingRequest({ ...typedInput, backend: "codex", threadId: "t" });
      if (accepted) expect(() => encodeValue(input, typedInput)).not.toThrow();
      else expect(() => encodeValue(input, typedInput)).toThrow();
      expect(accepted !== undefined).toBe(length === 1024);
    }
  });
});
