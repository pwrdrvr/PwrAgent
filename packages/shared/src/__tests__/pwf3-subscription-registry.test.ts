import { expect, it } from "vitest";
import { WireErrorCode as E, type DetCbor } from "../contracts/pwf3";
import {
  authorizePwf3Operation, CORE_NATIVE, getPwf3Operation, PeerRole, validatePwf3StreamItem,
} from "../contracts/pwf3-registry";
import { encodeValue, SchemaError } from "../contracts/pwf3-schema";
import { changeVectors } from "../contracts/pwf3-vectors";

const method = "events.subscribe";

it.each([
  ["operator", 2, 3n],
  ["notifications", 2, 3n],
  ["factory", 8, 1024n],
  ["checkout", 12, 1024n],
] as const)("requires exactly the read capability for %s", (topic, profile, mask) => {
  const op = getPwf3Operation(method, topic);
  expect(op).toMatchObject({ profileId: profile, profileVersion: 1, requiredGrantScopes: mask,
    lane: 3, streaming: "server_stream" });
  const scope = { owner: "o", ...(topic === "factory" && { projectKey: "p" }),
    ...(topic === "checkout" && { resourceId: "r" }) };
  const request = encodeValue(op!.requestSchema, { topic, scope, subId: 1, resume: { epoch: 7n, seq: 9n } });
  const support = { coreFeatureBits: CORE_NATIVE, profiles: new Map([[profile, 1]]) };
  const gate = (grant: bigint) => authorizePwf3Operation(PeerRole.client, support, grant, method, request);
  expect(gate(mask)).toBeUndefined();
  for (const bit of [1n, 2n, 1024n]) {
    if (mask & bit) expect(gate(8191n ^ bit)).toBe(E.ERR_SCOPE_DENIED);
  }
});

it.each(changeVectors)("binds every $topic event to the requested scope", ({ topic, scope, event, wire }) => {
  const op = getPwf3Operation(method, topic)!;
  const request = encodeValue(op.requestSchema, { topic, scope, subId: 1, resume: { epoch: 7n, seq: 9n } });
  const item = new Map<number, DetCbor>(wire);
  const batch = new Map<number, DetCbor>([[1, 1], [2, 9n], [3, 10n], [4, [item]], [6, 7n]]);
  const parse = () => validatePwf3StreamItem(method, request, batch, CORE_NATIVE);
  expect(parse()).toEqual({ subId: 1, baseSeq: 9n, newSeq: 10n, events: [event], epoch: 7n });
  expect(encodeValue(op.resolve(request).streamItemSchema!, parse())).toEqual(batch);
  for (const [key, value] of [[1, "other"], [2, "other"], [1, "a".repeat(129)], [4, "extra"]] as const) {
    batch.set(4, [item, new Map(item).set(key, value)]);
    expect(parse).toThrow(SchemaError);
  }
  const bad = (scope: unknown) => encodeValue(op.requestSchema, { topic, scope, subId: 1, resume: { epoch: 7n, seq: 9n } });
  expect(() => bad({ ...scope, owner: "" })).toThrow(SchemaError);
  if (topic === "factory" || topic === "checkout") {
    expect(() => bad({ owner: "o" })).toThrow(SchemaError);
    batch.set(4, [item, new Map(item).set(3, "unknown")]);
    expect(parse).toThrow(SchemaError);
  }
});

it.each(changeVectors)("uses the exact $topic subscription scope and grants for atomic reads", ({ topic, scope }) => {
  const tag = topic + ".state";
  const read = getPwf3Operation("domain.read", tag)!;
  const { profileId, requiredGrantScopes } = getPwf3Operation(method, topic)!;
  expect(read).toMatchObject({ lane: 2, profileId, requiredGrantScopes });
  const request = encodeValue(read.requestSchema, { tag, selector: scope });
  expect(request).toEqual(new Map<number, DetCbor>([[1, tag], [2, new Map(Object.values(scope).map((v, i) => [i + 1, v]))]]));
  expect(() => encodeValue(read.requestSchema, { tag, selector: { ...scope, cursor: new Uint8Array() } })).toThrow();
  const result = read.resolve(request).responseSchema;
  const typedState = topic === "factory" ? { items: [], prStates: [], policies: [] }
    : topic === "checkout" ? { resource: { id: "r", name: "CPU" }, allocations: [] } : { items: [] };
  expect(() => encodeValue(result, { typedState })).toThrow();
  expect(encodeValue(result, { typedState, snapshot: { epoch: 7n, seq: 9n } })).toBeInstanceOf(Map);
});
