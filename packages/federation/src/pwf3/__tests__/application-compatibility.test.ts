import { expect, it } from "vitest";
import { Pwf3CoreFeature, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  authorizePwf3Operation, PeerRole, validatePwf3Response, validatePwf3StreamItem,
} from "@pwragent/shared/contracts/pwf3-registry";
import { readDelta, readPeer } from "../../pwf3-navigation/directory";
import { tuple } from "../../pwf3-navigation/wire";
import { encodeCbor } from "../cbor";

const thread = tuple("t", "codex");
const zero = new Uint8Array(32);
const cursor = tuple(7, 9);
const peer = tuple("p", "Peer", 424, new Map([[1, 1]]), 1);
const rich = new Map(peer).set(6, tuple("dual", "connected", ["turn_control"]));
const directory = tuple("visible");
const delta = (row: DetCbor) => tuple(7, 9, 10, [row], []);

it("rejects unknown fields even in the final directory upsert and on the snapshot path", () => {
  const extra = new Map(peer).set(7, "unknown");
  expect(() => readPeer(extra)).toThrow();
  expect(() => readDelta(encodeCbor(tuple(7, 9, 10, [peer, extra], [])))).toThrow();
  expect(() => readDelta(encodeCbor(new Map(delta(peer)).set(6, 0)))).toThrow();
});

it.each([undefined, 1, 2, 3, 4])("requires both directory deltas and NAVIGATION v2 for page metadata at %s", version => {
  const features = 0x1a8n & ~Pwf3CoreFeature.CORE_PEER_DIR_DELTA;
  const page = (row: DetCbor) => validatePwf3Response("collection.read", tuple(13, directory),
    tuple(3, zero, cursor, zero, new Uint8Array(16), [row]), features, version);
  expect(page(peer)).toBeDefined();
  expect(() => page(rich)).toThrow();
});

it.each([undefined, 1, 2, 3, 4])("closes directory pages and deltas at NAVIGATION %s", version => {
  const page = (row: DetCbor) => validatePwf3Response("collection.read", tuple(13, directory),
    tuple(3, zero, cursor, zero, new Uint8Array(16), [row]), 0x1a8n, version);
  const stream = (row: DetCbor) => validatePwf3StreamItem("directory", directory, delta(row), 0x1a8n, version);
  for (const check of [page, stream]) {
    expect(check(peer)).toBeDefined();
    if ((version ?? 0) >= 2) expect(check(rich)).toBeDefined();
    else expect(() => check(rich)).toThrow();
  }
});

function admit(version: number, grants: bigint, method: string, value: DetCbor) {
  return authorizePwf3Operation(PeerRole.client, {
    profiles: new Map([[2, version], [8, 1]]), coreFeatureBits: 0x1a8n,
  }, grants, method, value);
}

const files = new Map(thread).set(4, true);
const ref = tuple("f", zero, 0, "a", "text/plain", "o", 900, "turnInput");
const input = new Map(tuple("", [ref], "queue")).set(22, tuple(undefined, ["file"]));
const dispatch = (target: DetCbor, body: DetCbor) => tuple("turn.start", "o", "r", 1, zero, target, body);
const lookup = (target: DetCbor) => tuple("turn.start", "o", "r", target);
const subscribe = (target: DetCbor) => tuple(1, "command", lookup(target), cursor);

it("rejects one-sided durable file markers before dispatch", () => {
  for (const request of [dispatch(thread, input), dispatch(files, tuple("text", undefined, "queue"))]) {
    expect(admit(4, 8191n, "command.dispatch", request)).toBe(E.ERR_INVALID_REQUEST);
  }
});

it("rejects combined Factory and durable file targets on submit, lookup and subscription", () => {
  const both = tuple("t", "codex", true, true);
  expect(admit(4, 8191n, "command.dispatch", dispatch(both, input))).toBe(E.ERR_INVALID_REQUEST);
  expect(admit(4, 8191n, "command.receipt", lookup(both))).toBe(E.ERR_INVALID_REQUEST);
  expect(admit(4, 8191n, "events.subscribe", subscribe(both))).toBe(E.ERR_INVALID_REQUEST);
});

it.each([1, 2, 3, 4])("negotiates file dispatch, lookup, events and history at THREADS_CORE v%i", version => {
  const durable = [
    ["command.dispatch", dispatch(files, input)],
    ["command.receipt", lookup(files)],
    ["events.subscribe", subscribe(files)],
  ] as const;
  for (const [method, request] of durable) {
    for (const grant of [7n, 512n, 519n]) {
      expect(admit(version, grant, method, request), method).toBe(version < 3 ? E.ERR_PROFILE_UNSUPPORTED
        : grant === 519n ? undefined : E.ERR_SCOPE_DENIED);
    }
  }
  expect(admit(version, 7n, "command.receipt", lookup(thread))).toBeUndefined();
  expect(admit(version, 519n, "command.dispatch", dispatch(thread, tuple("", [ref], "queue"))))
    .toBe(version < 2 ? E.ERR_PROFILE_UNSUPPORTED : undefined);
  const portable = tuple(thread, 1);
  const desktop = new Map(portable).set(5, true);
  expect(admit(version, 3n, "thread.history", portable)).toBeUndefined();
  expect(admit(version, 3n, "thread.history", desktop)).toBe(version < 4 ? E.ERR_PROFILE_UNSUPPORTED : undefined);
});
