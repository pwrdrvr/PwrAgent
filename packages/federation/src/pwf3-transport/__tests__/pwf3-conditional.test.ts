import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { type DetCbor, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import {
  authorizePwf3Operation, connectCallVersion, CORE_NATIVE, describePwf3Operation, getPwf3Operation,
  PeerRole, phoneService, ProfileId, pwf3Operations, validatePwf3Request,
} from "@pwragent/shared/contracts/pwf3-registry";
import { SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import { tuple } from "../../pwf3-navigation/wire";
import { decodeCbor, encodeBytes } from "../../pwf3/cbor-values";
import { choices, navigationCases } from "./pwf3-admission-corpus";

const baseline: Record<string, string[]> = JSON.parse(
  readFileSync(new URL("../../../test-vectors/pwf3-conditional-v1.json", import.meta.url), "utf8"),
);

function hash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64");
}

function resolve(key: string, bytes: Uint8Array, navigation?: number) {
  const [method] = key.split("/");
  const decoded = decodeCbor(bytes);
  if (!decoded.ok) throw Error("Invalid CBOR witness for " + method);
  validatePwf3Request(method, decoded.value);
  const op = getPwf3Operation(method)!.resolve(decoded.value, navigation);
  if (key !== method && key !== method + "/" + op.variant) throw Error("Witness resolved to another variant for " + key);
  const { admission, response, stream } = describePwf3Operation(op);
  return { admission, response, stream, phone: connectCallVersion(method, decoded.value) };
}

// The first value per variant pins the ordered pairs of canonical CBOR request
// and decision. The remaining values are those requests, in base64. Replay the
// approved inputs even if a changed schema would no longer generate them.
function fingerprint(key: string, requests: string[]) {
  return hash(requests.map(request => [request, resolve(key, Buffer.from(request, "base64"))]));
}

it("pins conditional admission and selected reply and stream schemas at application revision 1", () => {
  expect(Object.keys(baseline)).toHaveLength(203);
  expect(Object.values(baseline).reduce((count, rows) => count + rows.length - 1, 0)).toBe(702);
  expect(fingerprint("domain.read/factory.items", baseline["domain.read/factory.items"].slice(1, 3)))
    .toBe("WWk7uXf/z7lONWIS+mPdAtaNA9xpu5Kkhv4NtudzdWk=");
  expect(fingerprint("domain.read/factory.items", baseline["domain.read/factory.items"].slice(1, 4)))
    .toBe("RV8NlqdFXAsBag8S09sjgEBjOM/R6qFZoZw5/7YkvbY=");
  // The usage timeline appends one decision. A plain usage window keeps its admission and reply.
  expect(fingerprint("domain.read/usage.activity", baseline["domain.read/usage.activity"].slice(1, -1)))
    .toBe("A8VXdkT9Aolpy1e5ugqQbB5/J+Gk5w8oTKNanbOmjbs=");
  // The three pre-Events requests keep the exact older MCP report schema.
  expect(fingerprint("domain.read/mcp.describe", baseline["domain.read/mcp.describe"].slice(1, -1)))
    .toBe("DuDR6dDpoS75BEQRbj2F6H8vsknPjjvnC6ac3bcvjew=");
  // Saved charts append one decision. The six published requests
  // must retain their exact admission and response schemas.
  expect(fingerprint("resource.prepare", baseline["resource.prepare"].slice(1, -1)))
    .toBe("A+S8lNoIqTpbsCPWfi6UlIeCvdJPbbo5bIzmHy/vmK0=");
  // Preserve the published command subscription decisions before adding the
  // staged thread.create lookup discovered by the CONNECT 18 sweep.
  const commands = "events.subscribe/command";
  const staged = Buffer.from(encodeBytes(tuple(0, "command",
    tuple("thread.create", "x", "x", tuple("x")).set(6, true), tuple(0, 0)))).toString("base64");
  const steps = Buffer.from(encodeBytes(tuple(0, "command",
    tuple("todo.change", "x", "x", tuple("x", true)), tuple(0, 0)))).toString("base64");
  expect(fingerprint(commands, baseline[commands].slice(1).filter(request => request !== staged && request !== steps)))
    .toBe("m7MkfrdFN7o8o5kMhu1jSKHs9+e2+qrqvW89Fs2zYXU=");
  // CONNECT 20 adds phone feeds. Replay the two published requests
  // with the original descriptor, including their negotiated decisions.
  const todos = "collection.read/11";
  const publishedTodos = (count: number) => baseline[todos].slice(1, count + 1).map(request => {
    const previous = resolve(todos, Buffer.from(request, "base64"));
    const { phone } = previous.admission;
    return [request, { ...previous, admission: { ...previous.admission,
      phone: { ...phone, cases: phone!.cases.slice(0, count) } } }];
  });
  expect(hash(publishedTodos(2))).toBe("5lMXaRaek7VTErENlliORda/WDq6qtkUbmr3ACxSWxI=");
  // Keep both Factory and Dreaming at their published CONNECT 20 meanings.
  expect(hash(publishedTodos(4))).toBe("JdZjhRJ876yrTcJNdHpy6v7a4Q+U86IBuMwQePC5rRo=");
  // Only the route descriptor is new for these published selectors.
  const legacyRoutes = new Map<string, [number, string]>([
    ["command.dispatch/execution.set", [2, "5XJlX5J7H2Xn9A3kARBv3K3Fz/Q7ASKPK8d49hSOMP8="]],
    ["command.dispatch/thread.model", [2, "BM8vlMMuvFZbb451ssrRpldl4jFzqxz5TVqrhCcYX6Q="]],
    ["domain.read/git.preflight", [3, "ghKpGXWiCqL+L1eOvZSUDbxO6rCrkKahWsVbTXUbNdU="]],
    ["domain.read/git.diff", [2, "MR3Bu2FEFxk/9PYevNxR2s2AEF48IRwhxvF+MpqHRe0="]],
    ["domain.read/git.workingState", [2, "6vBlWyAsRXho17qVaX7W1kK/LZBAk5ArTKm8ANoqk7w="]],
  ]);
  for (const [key, [expected, ...requests]] of Object.entries(baseline)) {
    const legacy = legacyRoutes.get(key);
    if (legacy) {
      const published = requests.slice(0, legacy[0]).map(request => {
        const previous = resolve(key, Buffer.from(request, "base64"));
        expect(previous.phone).toBeUndefined();
        return [request, { ...previous, admission: { ...previous.admission, phone: undefined } }];
      });
      expect(hash(published)).toBe(legacy[1]);
    }
    expect(fingerprint(key, requests), key).toBe(expected);
  }
});

// The mounted pins selector needs several siblings together. Key 11 is an
// offer even when the viewer has no retained token yet.
function pinPage(base?: string) {
  const query = tuple("group-members", [tuple("root", "codex")]);
  const selector = tuple(query, "main-sidebar", undefined, "pins", 3).set(10, true);
  if (base !== undefined) selector.set(11, base);
  return tuple("navigation.workspace", selector);
}

// Local discovery: PWF3_ADMISSION_SWEEP=1 pnpm test --maxWorkers=4 pwf3-conditional.test.ts
// Keep the first witness of each distinct decision per variant, including
// its minimum for comparison. Do not silently drop a published witness on
// regeneration. Review changes alongside the application revision.
function decisionTarget() {
  return tuple("owner", "decide", tuple("thread", "codex"), "request");
}
function decisionDispatch() {
  return tuple("operator.respond", "owner", "req", 1, new Uint8Array(32), decisionTarget(),
    tuple("decide", tuple("item", new Uint8Array(32), "allow")));
}
function* candidates(op: (typeof pwf3Operations)[number]) {
  if (op.method === "thread.describe") yield tuple(tuple("t", "codex"), true);
  for (const value of choices(op.requestSchema.describe())) {
    yield value;
    // A selection can require a view-only description. Exercise every nested
    // selection choice with that sibling enabled, including an empty selection.
    if (op.method === "thread.describe" && value instanceof Map && value.has(3)) {
      yield tuple(tuple("t", "codex"), true, value.get(3));
    }
  }
  if (op.method === "resource.prepare") {
    // The selector must travel with a preview purpose and a thread target.
    yield tuple("download", "preview", tuple("thread", tuple("thread", "codex")), tuple().set(8, "/chart.html"));
    yield tuple("download", "preview", tuple("thread", tuple("thread", "codex")),
      tuple().set(8, "/chart.html").set(9, "message").set(10, "turn"));
  }
  if (op.method === "collection.read" && op.variant === 11) {
    yield tuple(11, tuple("feed", "connect-factory"), undefined, 200);
    yield tuple(11, tuple("feed", "connect-dreaming"), undefined, 200);
    yield tuple(11, tuple("feed", "connect-factory-board"), undefined, 200);
  }
  if (op.method === "domain.read" && op.variant === "git.preflight") {
    yield tuple("git.preflight", tuple(tuple("thread", "codex"), "https://github.com/example/repo/pull/7").set(5, true));
  }
  if (op.method === "domain.read" && op.variant === "navigation.workspace") {
    yield pinPage();
    yield pinPage("");
    yield pinPage("held");
  }
  // A single-path walk cannot select these history projections. Keep the
  // published request keys independent of the route implementation.
  if (op.method === "thread.history") {
    const thread = tuple("thread", "codex");
    yield tuple(thread, 10).set(7, true).set(9, true);
    yield tuple(thread, 10).set(7, true).set(9, true).set(10, true);
    yield tuple(thread, 1, "earlier").set(11, true);
  }
  // An action and its target move together. A single-field walk cannot
  // exercise these dispatches, even when it covers the lookup.
  if (op.method === "command.dispatch" && op.variant === "turn.start") {
    yield stagedTurn("queue", false);
    yield stagedTurn("queue", true);
  }
  if (op.method === "command.dispatch" && op.variant === "todo.action") {
    yield tuple("todo.action", "owner", "request", 1, new Uint8Array(32), tuple("thread", tuple("thread", "codex")),
      tuple("card", new Uint8Array(16), "start_thread", tuple("default", "daybreakBlue", new Uint8Array(32), "default"),
        tuple("gateway", "device-" + "a".repeat(43), "owner", "work", "token", "request")));
  }
  if (op.method === "command.dispatch" && op.variant === "operator.respond") {
    yield tuple("operator.respond", "owner", "req", 1, new Uint8Array(32),
      tuple("owner", "markSeen"), tuple("markSeen", tuple([])));
    yield decisionDispatch();
  }
  if (op.method === "events.subscribe" && op.variant === "command") {
    yield tuple(0, "command", tuple("operator.respond", "owner", "req", decisionTarget()), tuple(0, 0));
  }
}

function discover() {
  const result: Record<string, string[]> = {};
  let nonMinimal = 0;
  for (const op of pwf3Operations) {
    const { method, variant } = op;
    const key = variant === undefined ? method : method + "/" + variant;
    const seen = new Set<string>();
    const decisions = new Map<string, string>();
    for (const value of candidates(op)) {
      const bytes = encodeBytes(value);
      const request = Buffer.from(bytes).toString("base64");
      if (seen.has(request)) continue;
      seen.add(request);
      if (seen.size > 512) throw Error("Review corpus size for " + key);
      try {
        const decision = hash(resolve(key, bytes));
        if (seen.size > 1) nonMinimal++;
        if (!decisions.has(decision)) decisions.set(decision, request);
      } catch (error) {
        // A single path may violate a cross-field constraint. Only discovery
        // skips invalid combinations. Replay must validate every witness.
        if (seen.size === 1 || !(error instanceof SchemaError)) throw error;
      }
    }
    // Picture download shares the image method with writes but selects a
    // different grant, profile and response even at its minimal request.
    if (decisions.size > 1 || key === "connect.image/get") {
      const requests = [...decisions.values()];
      result[key] = [fingerprint(key, requests), ...requests];
    }
  }
  return { result, nonMinimal };
}

it.runIf(process.env.PWF3_ADMISSION_SWEEP === "1")("reproduces the conditional witness set from descriptors", () => {
  const { result, nonMinimal } = discover();
  // THREADS_CORE 24 adds one MCP Events selector, 23 one usage window selector, and 22 one saved chart selector.
  // Git 4 / CONNECT 21 add six review selectors.
  // A marked materialization, a voice start action, an identified card and a thread-page cursor.
  // CONNECT 26 adds a read-only Factory board request. CONNECT 27 adds the launch offer and decision selectors.
  // Review steps add 15 more cases.
  // CONNECT 29 adds text, receipt and pending-open selectors.
  // CONNECT 30 adds six marked dispatch candidates and two receipt candidates.
  // Factory 2 adds one peer read with recovery details.
  // Factory 3 adds the selected Verify read and the attempt-bound retry.
  expect(nonMinimal).toBe(4419);
  expect(result).toEqual(baseline);
});

it("combines view-only reads with nested selection fields during discovery", () => {
  const method = "thread.describe";
  const operation = pwf3Operations.find(op => op.method === method)!;
  const generated = new Set(Array.from(candidates(operation), value =>
    Buffer.from(encodeBytes(value)).toString("hex")));
  for (const wire of [
    "a201a20161740265636f64657802f5",         // view only
    "a301a20161740265636f64657802f503a0",     // empty selection
    "a301a20161740265636f64657802f503a101f5", // include workspace configuration
  ]) {
    expect(generated.has(wire), wire).toBe(true);
    expect(resolve(method, Buffer.from(wire, "hex")).admission).toMatchObject({ features: "256", grants: "1" });
  }
  const inspection = "a301a20161740265636f64657802f503a106f5";
  expect(generated.has(inspection)).toBe(true);
  expect(resolve(method, Buffer.from(inspection, "hex")).admission).toMatchObject({ features: "2304", grants: "3" });
});

it("negotiates inspection independently of the thread profile version", () => {
  const thread = tuple("t", "codex");
  const plain = tuple(thread, true);
  const inspection = tuple(thread, true, tuple().set(6, true));
  for (const version of [15, 17, 18]) {
    const gate = (request: DetCbor, bits: bigint, grants: bigint) => authorizePwf3Operation(PeerRole.client, {
      coreFeatureBits: bits, profiles: new Map([[ProfileId.THREADS_CORE, version]]),
    }, grants, "thread.describe", request);
    expect(gate(plain, CORE_NATIVE, 1n)).toBeUndefined();
    expect(gate(inspection, CORE_NATIVE, 3n)).toBe(WireErrorCode.ERR_PROFILE_UNSUPPORTED);
    expect(gate(inspection, CORE_NATIVE | (1n << 11n), 1n)).toBe(WireErrorCode.ERR_SCOPE_DENIED);
    expect(gate(inspection, CORE_NATIVE | (1n << 11n), 3n)).toBeUndefined();
  }
});

it("keeps unmarked link subscriptions usable when the owner only offers TCP 3", () => {
  const method = "events.subscribe";
  for (const marker of [undefined, true] as const) {
    const target = tuple("x", "x", marker);
    const lookup = tuple("tcp.declareLink", "x", "x", target);
    const request = tuple(0, "command", lookup, tuple(0, 0));
    const bytes = encodeBytes(request);
    expect(bytes).toHaveLength(marker ? 53 : 51);
    expect(baseline["events.subscribe/command"]).toContain(Buffer.from(bytes).toString("base64"));
    const gate = (tcp: number) => authorizePwf3Operation(PeerRole.client, {
      coreFeatureBits: CORE_NATIVE, profiles: new Map([[ProfileId.REALTIME_TCP, tcp], [ProfileId.THREADS_CORE, 5]]),
    }, 128n, method, request);
    expect(gate(3)).toBe(marker ? WireErrorCode.ERR_PROFILE_UNSUPPORTED : undefined);
    expect(gate(4)).toBeUndefined();
  }
});

it.each([
  [undefined, 82, 5],
  ["", 84, 18],
  ["held", 88, 18],
] as const)("negotiates mounted pins with ownerPageBase %j at the v17/v18 boundary", (base, length, floor) => {
  const bytes = encodeBytes(pinPage(base));
  expect(bytes).toHaveLength(length);
  expect(resolve("domain.read/navigation.workspace", bytes).admission.additional).toEqual([[2, floor]]);
  const decoded = decodeCbor(bytes);
  if (!decoded.ok) throw Error("Invalid pin page");
  const gate = (version: number) => authorizePwf3Operation(PeerRole.client, {
    coreFeatureBits: CORE_NATIVE, profiles: new Map([[ProfileId.NAVIGATION, 2], [ProfileId.THREADS_CORE, version]]),
  }, 1n, "domain.read", decoded.value);
  expect(gate(17)).toBe(base === undefined ? undefined : WireErrorCode.ERR_PROFILE_UNSUPPORTED);
  expect(gate(18)).toBeUndefined();
});

it("keeps desktop history at v4 and requires v16 for its earlier revision cursor", () => {
  const request = tuple(tuple("thread", "codex"), 10).set(5, true);
  const desktop = resolve("thread.history", encodeBytes(request));
  const earlier = resolve("thread.history", encodeBytes(request.set(8, true)));
  expect(desktop.admission.minimum).toBe(4);
  expect(earlier.admission.minimum).toBe(16);
  expect(hash(earlier)).toBe("nX7Zimpkmc5zvwqxuYQDQFLAFQEKIVp8f5I5++MEVXQ=");
});

function stagedTurn(policy: "queue" | "reject", join: boolean) {
  const attachment = tuple("id", new Uint8Array(32), 1, "note", "text/plain", "owner", 30000, "turnInput");
  const input = tuple("hello", [attachment], policy);
  if (join) input.set(25, true);
  return tuple("turn.start", "owner", "request", 123, new Uint8Array(32), tuple("thread", "codex"), input);
}

it("raises only the queued attachment route without changing earlier desktop admission", () => {
  const key = "command.dispatch/turn.start";
  // A published desktop request has a resource and rejects a busy turn.
  // The verified viewer only stages references with the queue policy.
  const published = resolve(key, Buffer.from(baseline[key][3], "base64"));
  const ordinary = resolve(key, encodeBytes(stagedTurn("reject", false)));
  const queued = resolve(key, encodeBytes(stagedTurn("queue", false)));
  const joined = resolve(key, encodeBytes(stagedTurn("queue", true)));
  expect([published.phone, ordinary.phone, queued.phone, joined.phone]).toEqual([5, 5, 17, 17]);
  expect(ordinary.admission).toEqual(published.admission);
  expect(queued.admission).toEqual(ordinary.admission);
  expect(joined.admission).toMatchObject({ grants: "519", connectIngress: true, additional: [[13, 17], [2, 2]] });
});

it("requires steering admission even when a turn also supplies phone images", () => {
  const input = tuple("hello", undefined, "queue").set(23, [tuple(new Uint8Array(32), "image/png")]);
  const request = tuple("turn.start", "owner", "request", 123, new Uint8Array(32), tuple("thread", "codex"), input);
  const images = resolve("command.dispatch", encodeBytes(request));
  input.set(25, true);
  const steer = resolve("command.dispatch", encodeBytes(request));
  expect(images.phone).toBe(9);
  expect(steer.phone).toBe(12);
  expect(steer.admission).toMatchObject({ additional: [[13, 12]], connectIngress: true, from: [1] });
});

it("pins negotiated navigation replies and the stream selected by collection subscriptions", () => {
  const resolutions = Object.entries(navigationCases).map(([name, [method, request, floor]]) => [
    name, [floor - 1, floor].map(version => hash(resolve(method, encodeBytes(request), version))),
  ]);
  expect(Object.fromEntries(resolutions)).toEqual({
    directory: ["weHC1d+XDcH9Lc44jSY6d29X7KCes7sII+uDTvwVIjA=", "tGRb4MxBI1NHrJh/15Ra3ZzXp8JK6EBuxP97mJKwsiw="],
    peers: ["oW/wucb+R82CNdL/ip0CesD1MJVXaGZQBZUmdjKk/2U=", "UmpoJWkEta5zA8LGcx1ds16i7yTpr2SiVW/9TdGKfto="],
    inventory: ["C3duEHfcYg7ueJLk/5/S9AX95sgBkaYtwcj2GgMD3TY=", "TRBCbWkLLXEkR6HHWLJ9fyb/NOGAHSQZWVIOrINOpI4="],
    projects: ["uD02PKpLRmm3onKPCziYeNKvxJu2G0H27mtS0fcHdzE=", "xa4TcNGDQd061cdG7EMgnj/BmYgYJYYJr3OE8Ktod7k="],
    launch: ["8zdWLYU+k+F1+Rpb9xhMYgZJth9YPT0Swfu8Er7X+bE=", "8XrhSHzm95HVGyvYzzfCjg+FPzIGObzzHjRNEMVwy1M="],
    todos: ["4KeETXCHfikkKnjpJrBgYMzmv8zPNwABsCYOye7S7kA=", "4EE7sSzqP/OCArgcVREcITC5yStlOWxPHIUu2ttneIk="],
    inventoryStream: ["lBJ6rUY7u+XrQQbWnomOuGERv6vd+QlJMCPRF8OJ2VM=", "DLqLqmkfjvgJzgCHJ7CW0ADvoO6rhz0/f8cHBaU+spk="],
    projectStream: ["vmMuhZOCZDFN4DpIjSNF/p0o/FyMpvqucltFFJd8t4k=", "nn8jft8rvBGr5iPgRRtSE/EHFdxwHHyeYDMAlfD3SoU="],
  });
});

it("binds only the compact decision to verified phone routes and gates desktop subscriptions too", () => {
  const receipt = tuple("operator.respond", "owner", "req", decisionTarget());
  const dispatch = decisionDispatch();
  for (const [method, query] of [
    ["command.dispatch", dispatch], ["command.receipt", receipt],
    ["events.subscribe", tuple(0, "command", receipt, tuple(0, 0))],
  ] as const) {
    const gate = (features: bigint, grants = 7n) => authorizePwf3Operation(PeerRole.client, {
      coreFeatureBits: features, profiles: new Map([[ProfileId.THREADS_CORE, 2]]),
    }, grants, method, query);
    expect(connectCallVersion(method, query)).toBe(method === "events.subscribe" ? undefined : 17);
    expect(phoneService(method, query)).toBe(method === "events.subscribe" ? undefined : 15n);
    expect(gate(CORE_NATIVE)).toBe(WireErrorCode.ERR_PROFILE_UNSUPPORTED);
    expect(gate(CORE_NATIVE | 16384n, 3n)).toBe(WireErrorCode.ERR_SCOPE_DENIED);
    expect(gate(CORE_NATIVE | 16384n)).toBeUndefined();
  }
  for (const kind of ["dismiss", "markSeen", "reply"]) {
    const key = tuple("owner", kind);
    expect(phoneService("command.receipt", new Map(receipt).set(4, key))).toBeUndefined();
    expect(phoneService("command.dispatch", new Map(dispatch).set(6, key))).toBeUndefined();
    expect(() => getPwf3Operation("command.dispatch")!.resolve(new Map(dispatch).set(6, key))).toThrow();
  }
});
