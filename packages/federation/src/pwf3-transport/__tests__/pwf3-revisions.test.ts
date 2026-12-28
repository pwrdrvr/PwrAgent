import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  type DetCbor, Pwf3ProfileId, pwf3ProfileHistory, pwf3ProfileLegs,
} from "@pwragent/shared/contracts/pwf3";
import {
  authorizePwf3Operation, connectCallVersion, CORE_NATIVE, describePwf3Operation, getPwf3Operation, PeerRole,
  pwf3Operations, validatePwf3Request, validatePwf3Response, validatePwf3StreamItem,
} from "@pwragent/shared/contracts/pwf3-registry";
import { compatibleDesktopEntry, desktopEntry } from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { encodeValue, SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import { sample } from "@pwragent/shared/contracts/__tests__/pwf3-minimal-request";
import { tuple } from "../../pwf3-navigation/wire";
import { decodeCbor, encodeBytes } from "../../pwf3/cbor-values";
import { fingerprints } from "@pwragent/shared/contracts/__tests__/pwf3-fingerprints";
import { checkIntegration, type Contract } from "./pwf3-profile-check";

const conditional: Record<string, string[]> = JSON.parse(
  readFileSync(new URL("../../../test-vectors/pwf3-conditional-v1.json", import.meta.url), "utf8"),
);

const fixture = new URL("../../../test-vectors/pwf3-revisions.json", import.meta.url);
const wire = (value: DetCbor) => Buffer.from(encodeBytes(value)).toString("base64");
function decode(bytes: string) {
  const result = decodeCbor(Buffer.from(bytes, "base64"));
  if (!result.ok) throw Error("Invalid witness " + bytes);
  return result.value;
}

// Keep the wire keys independent of the descriptor that will validate them.
const group = tuple("group-members", [tuple("root", "codex")]);
function pins(base?: string) {
  const selector = tuple(group, "main-sidebar", undefined, "pins", 3).set(10, true);
  if (base !== undefined) selector.set(11, base);
  return tuple("navigation.workspace", selector);
}
const page = tuple("r", "e").set(6, []).set(7, []).set(11, tuple("q", "c").set(4, true));
const first = new Map(page).set(12, tuple("held"));
const delta = new Map(page).set(12, tuple("new", tuple("held", [[1, "a"], [0, "b"]])));
const thread = tuple("thread", "codex");
const pictures = tuple(thread, 10).set(7, true).set(9, true);
const activity = new Map(pictures).set(10, true);
const segment = tuple("m", "assistant", "hello", "owner", 0, [tuple(new Uint8Array(16))]);
const picturePage = tuple([tuple("turn", [segment])]).set(4, tuple(1, 2)).set(5, true);
const live = new Map(picturePage).set(6, tuple(123, tuple(1)));
const steps = tuple([]).set(4, tuple(1, 2)).set(7, tuple([tuple("read", "file")]));
const download = tuple("get", thread, "m", new Uint8Array(16), "full", 0);
const piece = tuple(new Uint8Array(32), "image/png", 1, Uint8Array.of(11));

interface Witness {
  change: string;
  method: string;
  request: DetCbor;
  reply: DetCbor;
  stream?: DetCbor;
  profile: number;
  floor: number;
  grant: bigint;
  plain?: boolean;
}

function links(marked: boolean): Witness[] {
  const tag = "tcp.declareLink";
  const target = tuple("x", "x", marked ? true : undefined);
  const lookup = tuple(tag, "x", "x", target);
  const dispatch = decode(conditional["command.dispatch/tcp.declareLink"][marked ? 2 : 1]!);
  const receipt = tuple("x", "x", new Uint8Array(32), "completed", 1, 2, 10, undefined,
    marked ? tuple().set(13, "port_unmentioned") : undefined, "failed", tag, target, tuple(1, 2));
  const gate = { change: "linkRefusal", profile: 11, floor: 4, grant: 128n, plain: !marked };
  return [
    { ...gate, method: "command.dispatch", request: dispatch, reply: receipt },
    { ...gate, method: "command.receipt", request: lookup, reply: receipt },
    { ...gate, method: "events.subscribe", request: tuple(0, "command", lookup, tuple(0, 0)),
      reply: tuple(0, tuple(1, 2)), stream: tuple(0, 1, 2, [receipt], undefined, 1) },
  ];
}

const pin = { change: "mountedPage", profile: 2, floor: 18, grant: 1n, method: "domain.read" };
const phone = { profile: 13, grant: 3n, method: "thread.history" };
const witnesses: Witness[] = [
  { ...pin, request: pins(), reply: page, plain: true },
  { ...pin, request: pins(""), reply: first },
  { ...pin, request: pins("held"), reply: delta },
  ...links(false), ...links(true),
  { ...phone, change: "pictures", floor: 13, request: pictures, reply: picturePage },
  { ...phone, change: "pictureDownload", floor: 13, method: "connect.image", request: download, reply: piece },
  { ...phone, change: "activity", floor: 14, request: activity, reply: live },
  { ...phone, change: "steps", floor: 14, request: tuple(thread, 1, "earlier").set(11, true), reply: steps },
  { ...phone, change: "voice", floor: 15, method: "connect.voice", request: tuple("status"), reply: tuple("ready") },
];

function probe(w: Witness) {
  const { method, profile, floor, grant } = w;
  const request = decode(wire(w.request));
  const reply = decode(wire(w.reply));
  const ingress = profile === 13;
  const gate = (v: number, scopes = grant, verified = ingress, threads = 5) => {
    const profiles = new Map([[1, 2], [2, threads], [profile, v]]);
    return authorizePwf3Operation(PeerRole.client, {
      profiles, coreFeatureBits: CORE_NATIVE, authenticatedConnectIngress: verified,
    }, scopes, method, request);
  };
  validatePwf3Request(method, request);
  expect(gate(floor - 1)).toBe(w.plain ? undefined : 771);
  expect(gate(floor)).toBeUndefined();
  expect(gate(floor, grant >> 1n)).toBe(514);
  if (profile === 11) expect(gate(floor, grant, false, 4)).toBe(771);
  if (ingress) {
    if (method !== "thread.history") expect(gate(floor, grant, false)).toBe(514);
    expect(connectCallVersion(method, request)).toBe(method === "connect.voice" ? undefined : floor);
  }
  validatePwf3Response(method, request, reply);
  if (w.stream) validatePwf3StreamItem(method, request, decode(wire(w.stream)), CORE_NATIVE);
}

it.each(witnesses)("replays $change $method (plain=$plain) on both sides of v$floor", probe);

it("binds retained slots, activity and refusal events to the exact offer", () => {
  expect([pins(), pins(""), pins("held"), delta].map(v => encodeBytes(v).length)).toEqual([82, 84, 88, 46]);
  for (const request of [pins(), pins(""), pins("other")]) {
    expect(() => validatePwf3Response("domain.read", request, delta)).toThrow(SchemaError);
  }
  expect(() => validatePwf3Response("thread.history", pictures, live)).toThrow(SchemaError);
  const old = links(false);
  for (const [i, marked] of links(true).entries()) {
    const { method, request } = old[i]!;
    if (marked.stream) {
      expect(() => validatePwf3StreamItem(method, request, marked.stream!, CORE_NATIVE)).toThrow(SchemaError);
    } else {
      expect(() => validatePwf3Response(method, request, marked.reply)).toThrow(SchemaError);
    }
  }
});

it("projects the same cached desktop row at THREADS_CORE 18 and 19", () => {
  const fields = {
    titleSource: "explicit" as const, inbox: { inInbox: false }, linkedDirectories: [], rowRevision: "r",
    ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "ready" as const,
  };
  const row = encodeValue(desktopEntry, { fields: {
    ...fields, scheduledReturn: { at: 960000, recurring: false, waiting: true },
  }, orderKey: "a" });
  expect(wire(compatibleDesktopEntry(row, 18))).toBe(wire(encodeValue(desktopEntry, { fields, orderKey: "a" })));
  expect(wire(compatibleDesktopEntry(row, 19))).toBe(wire(row));
});

// One row per actual operation and resolution. Request identities survive
// insertions or reordering in the discovery fixture. No cross product of
// profiles, operations, witnesses and versions.
function contract(): Contract {
  const revisions: Contract["revisions"] = {};
  const gates: Contract["gates"] = {};
  const shapes = fingerprints(pwf3Operations);
  const examples: Contract["witnesses"] = {};
  for (const profile of Object.keys(Pwf3ProfileId) as (keyof typeof Pwf3ProfileId)[]) {
    for (const [version, scope, ...requires] of pwf3ProfileHistory[profile]) {
      const key = Pwf3ProfileId[profile] + "@" + version;
      revisions[key] = { profile, legs: pwf3ProfileLegs[scope], requires };
    }
  }
  for (const op of pwf3Operations) {
    const { method, variant } = op;
    const name = variant === undefined ? method : method + "/" + variant;
    const group = conditional[name];
    if (group) shapes[name] += " " + group[0];
    function gate(selected: typeof op) {
      const a = describePwf3Operation(selected).admission;
      const floors = [[a.profile, a.minimum], ...a.additional].map(([id, version]) => id + "@" + version);
      for (const floor of floors) if (!revisions[floor]) throw Error(name + " unknown floor " + floor);
      return floors.join("+") + " roles=" + a.from.join(",") + "->" + a.to.join(",")
        + " features=" + a.features + " grants=" + a.grants
        + (a.connectIngress ? " verified" : "") + (a.connectOwner ? " owner" : "");
    }
    gates[name] = gate(op) + (op.phoneRoute ? " routes=" + JSON.stringify(op.phoneRoute) : "");
    const minimum = wire(sample(op.requestSchema.describe()));
    for (const encoded of new Set([minimum, ...(group?.slice(1) ?? [])])) {
      const request = decode(encoded);
      const phoneVersion = connectCallVersion(method, request);
      const bytes = Buffer.from(encoded, "base64");
      const id = bytes.length + "B " + createHash("sha256").update(bytes).digest("base64");
      gates[name + " " + id] = gate(op.resolve(request)) + (phoneVersion ? " phone=" + phoneVersion : "");
    }
  }
  for (const w of witnesses) {
    const op = getPwf3Operation(w.method)!.resolve(w.request);
    const operation = op.variant === undefined ? w.method : w.method + "/" + op.variant;
    const key = w.profile + "@" + w.floor + " " + w.change + " " + operation + " " + encodeBytes(w.request).length + "B";
    if (examples[key]) throw Error("Duplicate " + key);
    examples[key] = {
      operation, below: w.plain ? 0 : 771, grant: String(w.grant),
      request: wire(w.request), reply: wire(w.reply), ...(w.stream && { stream: wire(w.stream) }),
    };
  }
  return { revisions, witnesses: examples, gates, shapes };
}

it("preserves the tested merge parent's published meanings and bytes", () => {
  const next = contract();
  if (process.env.PWF3_WRITE_REVISIONS === "1" && !process.env.CI && !process.env.PWF3_TARGET_CONTRACT) {
    const rows = Object.entries(next).map(([name, entries]) => {
      const lines = Object.entries(entries).map(([key, value]) => "    " + JSON.stringify(key) + ": " + JSON.stringify(value));
      return "  " + JSON.stringify(name) + ": {\n" + lines.join(",\n") + "\n  }";
    });
    writeFileSync(fixture, "{\n" + rows.join(",\n") + "\n}\n");
  }
  const approved = JSON.parse(readFileSync(fixture, "utf8"));
  const base = process.env.PWF3_TARGET_CONTRACT;
  const target = base ? JSON.parse(readFileSync(base, "utf8")) : approved;
  expect(checkIntegration(target, next)).toEqual([]);
  expect(next).toEqual(approved);
});

it("rejects independently green siblings that repurpose 18 or skip its admission on integration", () => {
  // Use the shipped CBOR, but deliberately put the preview change in the
  // wrong namespace on the second branch, as in the original collision.
  const actual: Contract = JSON.parse(readFileSync(fixture, "utf8"));
  const parent: Contract = { revisions: {}, gates: {}, shapes: {}, witnesses: {} };
  for (const [key, row] of Object.entries(actual.revisions)) {
    if (key !== "2@18" && key !== "2@19" && key !== "11@4") parent.revisions[key] = row;
  }
  function append(source: Contract, original: string, proposed = original) {
    const result = structuredClone(source);
    const row = actual.revisions[original];
    result.revisions[proposed] = { ...row, profile: proposed.startsWith("2@") ? "THREADS_CORE" : row.profile };
    for (const [key, w] of Object.entries(actual.witnesses)) {
      if (!key.startsWith(original + " ")) continue;
      result.witnesses[key.replace(original, proposed)] = w;
      result.shapes[w.operation] = actual.shapes[w.operation];
      const id = w.operation + " " + Buffer.from(w.request, "base64").length + "B";
      result.gates[id] = w.below ? proposed : "ordinary";
    }
    return result;
  }
  const a = append(parent, "2@18");
  const b = append(parent, "11@4", "2@18");
  expect(checkIntegration(parent, a)).toEqual([]);
  expect(checkIntegration(parent, b)).toEqual([]);
  expect(checkIntegration(a, b)).toContainEqual(expect.stringContaining("revisions 2@18"));
  expect(checkIntegration(a, append(parent, "11@4", "2@19"))).toContain("gap or duplicate 2@19");
  const combined = append(a, "11@4");
  expect(checkIntegration(a, combined)).toEqual([]);
  // A locally refreshed snapshot still has to satisfy the parent's gate.
  // Truthiness instead of presence admits just the empty base at v5.
  const empty = "domain.read/navigation.workspace 84B";
  combined.gates[empty] = "2@5";
  expect(checkIntegration(combined, combined)).toEqual([]);
  expect(checkIntegration(a, combined)).toEqual(['gates ' + empty + ': "2@18" -> "2@5"']);
});
