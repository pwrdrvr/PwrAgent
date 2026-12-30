import { expect, it } from "vitest";
import { WireErrorCode as E, type DetCbor } from "../contracts/pwf3";
import {
  authorizePwf3Operation, CORE_NATIVE, getPwf3Operation, PeerRole, validatePwf3StreamItem,
} from "../contracts/pwf3-registry";
import { decodeValue, encodeValue, SchemaError } from "../contracts/pwf3-schema";
import { changeVectors, filePushVector, mediaSelectorVectors, workspacePageVectors } from "../contracts/pwf3-vectors";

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

it.each(mediaSelectorVectors)("distinguishes retained media and history even for identical strings", ({ selector, wire }) => {
  const schema = getPwf3Operation("resource.prepare")!.requestSchema;
  const request = { direction: "download", purpose: "transcriptMedia", selector,
    target: { kind: "thread", thread: { backend: "codex", threadId: "t" } } };
  const encoded = encodeValue(schema, request);
  expect(encoded).toBeInstanceOf(Map);
  if (!(encoded instanceof Map)) throw new Error("Expected a map");
  expect(encoded.get(4)).toEqual(new Map<number, string>(wire));
  expect(decodeValue(schema, encoded)).toEqual(request);
});

it("admits only filePush references with THREADS_CORE v2 and blob write", () => {
  const method = "command.dispatch";
  const schema = getPwf3Operation(method, "file.push")!.requestSchema;
  const request = encodeValue(schema, filePushVector);
  expect(decodeValue(schema, request)).toEqual(filePushVector);
  const authorize = (version: number, mask: bigint) => authorizePwf3Operation(PeerRole.client,
    { coreFeatureBits: CORE_NATIVE, profiles: new Map([[2, version]]) }, mask, method, request);
  expect(authorize(2, 512n)).toBeUndefined();
  expect(authorize(1, 512n)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(authorize(2, 8191n ^ 512n)).toBe(E.ERR_SCOPE_DENIED);
  for (const extra of [{ path: "/tmp" }, { purpose: "turnInput" }]) {
    const ref = { ...filePushVector.typedInput.ref, ...extra };
    expect(() => encodeValue(schema, { ...filePushVector, typedInput: { ref } })).toThrow();
  }
});

it.each(workspacePageVectors)("round-trips $kind workspace field $key", ({ kind, key, fields }) => {
  const tag = "navigation.workspace";
  const op = getPwf3Operation("domain.read", tag)!;
  const generation = { revision: "r", ownerEpoch: "e" };
  const selector = { consumer: "test", query: { kind }, ...("rangeUnchanged" in fields && {
    retainedRange: { ...generation, ...fields.rangeUnchanged },
  }) };
  const schema = op.resolve(encodeValue(op.requestSchema, { tag, selector })).responseSchema;
  const page = { ...generation, threads: [], directories: [], ...fields };
  const wire = encodeValue(schema, page);
  expect(decodeValue(schema, wire)).toEqual(page);
  if (!(wire instanceof Map)) throw new Error("Expected a workspace map");
  if (key === 8) expect(wire.get(key)).toEqual([new Map<number, DetCbor>([[1, "codex"], [2, "m"], [3, "r"], [4, 2], [5, 1]])]);
  if (key === 9) {
    expect(wire.get(key)).toEqual(new Map([[1, 10], [2, 20]]));
    expect(() => decodeValue(schema, new Map(wire).set(2, "other"))).toThrow(SchemaError);
    expect(() => encodeValue(op.requestSchema, { tag, selector: { ...selector, completeBaselineRevision: "r" } })).toThrow();
  }
  if (key === 5) {
    const metadata = wire.get(key);
    const counts = metadata instanceof Map && metadata.get(1);
    expect(counts instanceof Map && counts.get(15)).toEqual(new Map([[2, 0], [12, 3]]));
  }
});

it("requires a negotiated mounted page and a matching, bounded slot list for workspace reuse", () => {
  const tag = "navigation.workspace";
  const op = getPwf3Operation("domain.read", tag)!;
  const selector = {
    pageIdentity: true, consumer: "main-sidebar", readReason: "pins", pageSize: 3,
    query: { kind: "group-members", roots: [{ backend: "codex", threadId: "root" }] },
  };
  const request = (fields: object) => encodeValue(op.requestSchema, { tag, selector: { ...selector, ...fields } });
  const offer = request({ ownerPageBase: "held" });
  const gate = (version: number, wire: DetCbor) => authorizePwf3Operation(PeerRole.client, {
    coreFeatureBits: CORE_NATIVE, profiles: new Map([[1, 2], [2, version]]),
  }, 1n, "domain.read", wire);
  expect(gate(17, request({}))).toBeUndefined();
  expect(gate(17, request({ ownerPageBase: "" }))).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(gate(18, offer)).toBeUndefined();
  expect(() => request({ ownerPageBase: "", readReason: "demand" })).toThrow(SchemaError);
  expect(() => request({ ownerPageBase: "", query: { ...selector.query, membershipOnly: true } })).toThrow(SchemaError);

  const page = {
    revision: "r", ownerEpoch: "e", threads: [], directories: [],
    identity: { countsRevision: "c", queryKey: "q", complete: true },
  };
  const patch = (slots: unknown[], base = "held") => ({ ...page, ownerPagePatch: { token: "new", delta: { base, slots } } });
  const schema = op.resolve(offer).responseSchema;
  const valid = patch([[1, "a"], [0, "b"]]);
  const wire = encodeValue(schema, valid);
  expect(decodeValue(schema, wire)).toEqual(valid);
  expect(() => decodeValue(op.resolve(request({})).responseSchema, wire)).toThrow(SchemaError);
  for (const bad of [patch([0], "other"), patch([1, 1]), patch([0, -1]), patch([0, 1, 2, 3]), patch([100])]) {
    expect(() => encodeValue(schema, bad)).toThrow(SchemaError);
  }
});
