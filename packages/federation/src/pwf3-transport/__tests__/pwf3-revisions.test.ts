import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  type DetCbor, Pwf3CoreFeature, Pwf3ProfileId, pwf3ProfileHistory, pwf3ProfileLegs, WireErrorCode,
} from "@pwragent/shared/contracts/pwf3";
import {
  authorizePwf3Operation, connectCallVersion, CORE_NATIVE, describePwf3Operation, getPwf3Operation, type Operation, PeerRole,
  pwf3Operations, validatePwf3Request, validatePwf3Response, validatePwf3StreamItem,
} from "@pwragent/shared/contracts/pwf3-registry";
import { compatibleDesktopEntry, desktopEntry } from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { encodeValue, SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import { sample } from "@pwragent/shared/contracts/__tests__/pwf3-minimal-request";
import { tuple } from "../../pwf3-navigation/wire";
import { decodeCbor, encodeBytes } from "../../pwf3/cbor-values";
import { fingerprints } from "@pwragent/shared/contracts/__tests__/pwf3-fingerprints";
import { navigationCases } from "./pwf3-admission-corpus";
import { checkIntegration, type Contract, requestGate } from "./pwf3-profile-check";
import { decodeNativeRequest } from "../native-rpc";
import { connectLeg } from "../connect-route";
import type { Session } from "../session";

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
const linkedFile = tuple("file", tuple("x", "x"), "x", 0);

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
  features?: bigint;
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
const attachment = tuple("id", new Uint8Array(32), 1, "note", "text/plain", "owner", 30000, "turnInput");
function receipt(tag: string, target: DetCbor) {
  return tuple("request", "owner", new Uint8Array(32), "dispatching", 1, 2, 10,
    undefined, undefined, undefined, tag, target, tuple(1, 2));
}
function voiceMerge(marked: boolean): Witness {
  // Match the published minimum dispatch byte for byte apart from the card.
  const target = tuple(tuple("x", "x"), "x");
  const input = tuple(tuple("x", "x", "x", "x", false), "squash");
  if (marked) input.set(4, tuple("x", new Uint8Array(32)));
  return {
    change: "voiceMergeCard", profile: 5, floor: 3, grant: 55n, method: "command.dispatch", plain: !marked,
    request: tuple("git.merge", "x", "x", 0, new Uint8Array(32), target, input),
    reply: receipt("git.merge", target).set(1, "x").set(2, "x"),
  };
}
const create = tuple("thread.create", "owner", "request", tuple("owner"));
const staged = new Map(create).set(6, true);
const starting = receipt("thread.create", tuple("owner")).set(14, [tuple("setup", 1)]);
const startup = { change: "stagedStarts", profile: 13, floor: 18, grant: 8n };
const workspace = { change: "selectedWorkspace", profile: 5, floor: 2, grant: 19n };
const selectedReview = tuple("owner", thread, "https://github.com/example/repo/pull/7", "a".repeat(40), "work", "main", "b".repeat(40));
const reviewRequest = tuple("git.review", tuple(selectedReview, "diff", tuple(2, undefined, 20, "d".repeat(64))));
const reviewReply = tuple(selectedReview, "diff", 123, [tuple("Changes", "+new")], false);
const minimalReview = tuple("x", tuple("x", "x"), "x", "x".repeat(40), "x", "x");
const windowPlain = tuple(thread, "wide");
const windowWithSummary = new Map(windowPlain).set(8, true);
const windowWithOrigins = new Map(windowPlain).set(9, true);
const windowWithSummaryAndOrigins = new Map(windowPlain).set(8, true).set(9, true);
const windowDigest = "A".repeat(43);
const windowDeferredPlain = tuple("deferred", "call-1", "turn-1", undefined, undefined, undefined, "activity", 1);
const windowDeferredSummary = tuple("deferred", "call-1", "turn-1", undefined, undefined, undefined, "activity", 1, "Ran cargo test");
const windowMessageOriginWire = tuple("pwragent").set(15,
  tuple("watch", "owner/repo#42", "42", "Fix CI", undefined, "abc1234", undefined, "success"));
const windowMessageWithOrigin = tuple(
  "message", "msg-1", "turn-1", undefined, undefined, undefined, "user",
  undefined, undefined, windowDigest, windowDigest, 5, 0, undefined, undefined, "hello", "pwragent",
).set(20, windowMessageOriginWire);
const windowReplyPlain = tuple("replace", windowDigest, undefined, tuple(1, 2), [windowDeferredPlain]);
const windowReplySummary = tuple("replace", windowDigest, undefined, tuple(1, 2), [windowDeferredSummary]);
const windowReplyOrigins = tuple("replace", windowDigest, undefined, tuple(1, 2), [windowMessageWithOrigin]);
const windowReplySummaryAndOrigins = tuple("replace", windowDigest, undefined, tuple(1, 2), [
  windowDeferredSummary, windowMessageWithOrigin,
]);
const preview = { change: "visualizationPreview", profile: 2, floor: 21, grant: 259n, method: "resource.prepare" };
const snapshot = { ...preview, change: "visualizationSnapshot", floor: 22 };
const mcpEventDiscovery = { change: "mcpEventDiscovery", profile: 2, floor: 24, grant: 3n, method: "domain.read" };
const mcpConnection = tuple("game", "Game", undefined, "ready", true, true, tuple("ready", "ready"), 1);
const mcpReply = (entry: DetCbor) => tuple([]).set(3, tuple(true, "next_turn", undefined, undefined, true, [entry]));
const previewTarget = tuple("thread", thread);
const previewReply = tuple(tuple("id", new Uint8Array(32), 1, "chart.html", "text/plain", "owner", 30000, "preview"),
  tuple("prepared", 0));
const admission = { change: "voiceStart", profile: 13, floor: 22 };
const reference = tuple("gateway", "device-" + "a".repeat(43), "owner", "work", "token", "request");
const minimalReference = tuple("x", "x", "x", "x", "x", "x");
const startTarget = tuple("thread", thread);
const proposal = tuple("card", new Uint8Array(16), "start_thread", tuple("default", "daybreakBlue", new Uint8Array(32), "default"));
const cardRow = tuple("card", "codex", "thread", undefined, undefined, "Audit", undefined, "handoff", 1);
const detail = tuple("x", "todo", "Card", "Audit", undefined, 1, "codex", "thread");
function startCases(marked: boolean): Witness[] {
  const dispatch = { ...admission, method: "command.dispatch", grant: 8n, plain: !marked };
  return [
    { ...dispatch, request: tuple("launchpad.materialize", "x", "x", 0, new Uint8Array(32), tuple("x"),
      marked ? tuple().set(21, minimalReference) : tuple()), reply: receipt("launchpad.materialize", tuple("x")).set(1, "x").set(2, "x") },
    { ...dispatch, request: tuple("todo.action", "owner", "request", 1, new Uint8Array(32), startTarget,
      marked ? new Map(proposal).set(5, reference) : proposal), reply: receipt("todo.action", startTarget) },
    { ...admission, grant: marked ? 15n : 3n, plain: !marked, method: "connect.inbox",
      request: tuple("item", "x", marked ? true : undefined),
      reply: tuple(detail, new Uint8Array(32), undefined, tuple(cardRow, [], "Audit", new Uint8Array(32), marked ? new Uint8Array(32) : undefined)) },
  ];
}
const catalog = { ...phone, floor: 25, change: "computerCatalog", method: "connect.computers" };
const scan = new Uint8Array(16).fill(1), selected = new Uint8Array(16).fill(2), next = new Uint8Array(16).fill(3);
const usageLine = tuple("codex", "thread", "openai", "USD", 7, 10, 2, 4, 6, 0, 12).set(15, 4).set(18, 100).set(37, 2)
  .set(39, "priced").set(47, "turn").set(51, "live").set(54, "pending").set(57, 1).set(58, "line");
const usageRow = tuple(usageLine, "Title", 200);
const usageReply = (item: Map<number, DetCbor>) => tuple([]).set(3, tuple([item], false, 300, []));
// The corpus's own requests, so each gate is explained by a witness.
const usageWindow = (timeline: boolean) => tuple("usage.activity",
  tuple(tuple("x", "x")).set(4, timeline ? tuple(0, 0).set(4, true) : tuple(0, 0)));
const timeline = { change: "usageTimeline", profile: 2, floor: 23, grant: 3n, method: "domain.read" };

function reviewSteps(marked: boolean): Witness[] {
  const gate = { change: "reviewContinuation", profile: 2, floor: 25, plain: !marked };
  const target = tuple("x", "x");
  const owner = tuple("x", marked ? true : undefined);
  const step = "Make a PR";
  const identity = tuple("codex", "thread");
  const dispatch = (tag: string, input: DetCbor, grant = 4n, to = target) => ({
    ...gate, method: "command.dispatch", grant,
    request: tuple(tag, "x", "x", 0, new Uint8Array(32), to, input),
    reply: receipt(tag, to).set(1, "x").set(2, "x"),
  });
  const options = (type: DetCbor) => {
    const review = tuple(type).set(5, "auto-fix");
    if (marked) review.set(11, step);
    return review;
  };
  const review = tuple(tuple("uncommittedChanges"));
  if (marked) review.set(14, step);
  const write = tuple("create", "review").set(5, "Review").set(7, review);
  const selection = tuple("x", undefined, marked ? true : undefined);
  const read = tuple(10, tuple("project", "x", selection));
  const action = tuple("x", "codex", "thread", "review", "desktop", "scheduled", 2, "Review")
    .set(10, review).set(19, 1).set(20, 1);
  const rows = [tuple("x", "review", "scheduled", "Review", 2, action)];
  if (marked) {
    const legacy = new Map(action).set(1, "large").set(10, tuple(tuple("uncommittedChanges")).set(15, true));
    rows.push(tuple("large", "review", "scheduled", "Review", 2, legacy));
  }
  const page = tuple(3, new Uint8Array(32), tuple(1, 2), new Uint8Array(32), new Uint8Array(16), rows).set(10, tuple());
  const status = tuple(["turn"], [], marked ? [["turn", step]] : undefined);
  const autoFix = tuple("readReviewAutoFix", identity, marked ? true : undefined);
  const disarm = dispatch("todo.change", tuple("disarmReviewAutoFix", tuple("codex", "thread", "other", marked ? step : undefined)), 8n, owner);
  disarm.reply = tuple("x", "x", new Uint8Array(32), "completed", 1, 2, 10, undefined,
    tuple("disarmReviewAutoFix", tuple(false, status)), "completed", "todo.change", owner, tuple(1, 2));
  const lookup = tuple("todo.change", "x", "x", owner);
  const subscribe = (topic: string, scope: DetCbor, event: DetCbor, grant: bigint) => ({
    ...gate, method: "events.subscribe", grant, request: tuple(0, topic, scope, tuple(0, 0)),
    reply: tuple(0, tuple(1, 2)), stream: tuple(0, 1, 2, [event], undefined, 1),
  });
  return [
    dispatch("review.start", tuple("idle", "", options(tuple("uncommittedChanges")))),
    dispatch("review.pr", tuple("idle", tuple("org/repo", 1), options(tuple("pullRequest", "https://github.com/org/repo/pull/1")))),
    dispatch("review.extended", tuple("idle", "", "branch", options(tuple("branch", "main")))),
    dispatch("review.messaging", tuple("idle", tuple("source", "req"), options(tuple("branch", "main")), tuple("source", "req")), 2052n),
    dispatch("schedule.upsert", tuple(undefined, 2, undefined, tuple("thread", ""), write), 8n),
    dispatch("schedule.cancel", tuple("x", new Uint8Array(16), marked ? true : undefined), 8n),
    { ...gate, method: "collection.read", request: read, reply: page, grant: 3n },
    subscribe("collection", read, page, 3n),
    { ...gate, method: "domain.read", request: tuple("todo.cards", autoFix), reply: tuple("readReviewAutoFix", tuple(status)), grant: 3n },
    disarm,
    { ...gate, method: "command.receipt", request: lookup, reply: disarm.reply, grant: 8n },
    subscribe("command", lookup, disarm.reply, 8n),
  ];
}

// The single-field discovery walk also selects these floors with minimal
// inputs. Pin those exact bytes as well as the correlated examples above.
function reviewDiscovery(): Witness[] {
  const gate = { change: "reviewContinuation", profile: 2, floor: 25 };
  return [
    ...["review.start", "review.pr", "review.extended", "review.messaging", "schedule.upsert", "todo.change"].map(tag => {
      const request = decode(conditional["command.dispatch/" + tag][tag === "schedule.upsert" ? 6 : tag === "todo.change" ? 2 : 3]);
      const target = tag === "todo.change" ? tuple("x", true) : tuple("x", "x");
      return { ...gate, method: "command.dispatch", request,
        grant: tag === "review.messaging" ? 2052n : tag.startsWith("review.") ? 4n : 8n,
        reply: receipt(tag, target).set(1, "x").set(2, "x") };
    }),
    { ...gate, method: "domain.read", grant: 3n, request: decode(conditional["domain.read/todo.cards"][2]),
      reply: tuple("readReviewAutoFix", tuple(tuple([], []))) },
  ];
}

function verifyRetryCases(marked: boolean): Witness[] {
  const gate = { change: "verifyRetry", profile: 8, floor: 3, plain: !marked };
  const query = tuple([]);
  if (marked) query.set(4, tuple("codex", ""));
  const target = tuple("project", "x");
  const action = tuple("x", "codex", "x").set(5, "x");
  if (marked) action.set(10, tuple("x", "x", "x", 0));
  return [
    { ...gate, method: "domain.read", grant: 1025n,
      request: tuple("factory.items", tuple("x").set(4, query)), reply: tuple([]).set(3, tuple([])) },
    { ...gate, method: "command.dispatch", grant: 1028n,
      request: tuple("factory.step", "x", "x", 0, new Uint8Array(32), target, tuple(action)),
      reply: receipt("factory.step", target).set(1, "x").set(2, "x") },
  ];
}

function settingsCommands(tag: "thread.model" | "execution.set"): Witness[] {
  const base = decode(conditional["command.dispatch/" + tag][1]!);
  if (!(base instanceof Map) || !(base.get(7) instanceof Map)) throw Error("Invalid settings control");
  const lookup = tuple(tag, "x", "x", tuple("x", "x"));
  const dispatch = new Map(base).set(7, new Map(base.get(7) as Map<number, DetCbor>)
    .set(tag === "thread.model" ? 5 : 4, tuple("x")));
  const reply = receipt(tag, tuple("x", "x")).set(1, "x").set(2, "x");
  const gate = { change: "threadSettings", profile: 13, floor: 30, grant: 15n,
    features: Pwf3CoreFeature.CORE_PHONE_OPERATIONS };
  return [
    { ...gate, features: undefined, method: "command.dispatch", request: base, reply, plain: true },
    { ...gate, method: "command.dispatch", request: dispatch, reply },
    { ...gate, features: undefined, method: "command.receipt", request: lookup, reply, plain: true },
    { ...gate, method: "command.receipt", request: new Map(lookup).set(6, true), reply },
  ];
}

const witnesses: Witness[] = [
  ...verifyRetryCases(false), ...verifyRetryCases(true),
  { change: "verifyRetry", profile: 8, floor: 3, grant: 1025n, method: "domain.read",
    request: tuple("factory.items", tuple("x").set(4, tuple([]).set(3, true).set(4, tuple("codex", "")))),
    reply: tuple([], undefined, tuple([])) },
  ...settingsCommands("thread.model"), ...settingsCommands("execution.set"),
  { change: "threadSettings", profile: 13, floor: 30, grant: 3n, method: "connect.settings",
    request: tuple("x", tuple("x", "x")),
    reply: tuple("x", tuple("x", "x"), "Codex", true, undefined, "turn", false,
      tuple("revision", tuple("model-a", "low"), tuple("model-a", "low"), tuple("model-b", "high"), false, "standard",
        [tuple("model-b", "Model B", undefined, "low", ["low", "high"], ["standard"])], 0, true),
      tuple("access-revision", "default", "full-access", true,
        [tuple("full-access", "Full Access", true, "boundary", true, "full-access")])) },
  { ...catalog, request: tuple("scan"), reply: tuple(scan, [], next) },
  { ...catalog, request: tuple("scan", scan, next), reply: tuple(scan, [tuple("owner", "Office", 7, 16, "ABCDEF12", false)]) },
  { ...catalog, request: tuple("threads", new Uint8Array(16), "x"), reply: tuple(selected, [], next) },
  { ...catalog, request: tuple("threads", selected, "owner", next), reply: tuple(selected, []) },
  { change: "phoneRelay", profile: 13, floor: 23, grant: 3n, method: "connect.phoneGrant", request: tuple(), reply: tuple(15) },
  ...startCases(false), ...startCases(true),
  { ...admission, method: "connect.admitStart", request: minimalReference, reply: false, grant: 7n },
  { ...admission, method: "connect.admitStart", request: reference, reply: true, grant: 7n },
  { ...admission, method: "connect.checkStart", request: tuple("x"), reply: true, grant: 15n },
  { ...timeline, request: usageWindow(false), reply: usageReply(usageRow), plain: true },
  { ...timeline, request: usageWindow(true),
    reply: usageReply(new Map(usageRow).set(6, true).set(7, [tuple(110, 190, 1, 2, 0, 1, 3)])) },
  { ...snapshot, request: tuple("download", "preview", previewTarget, tuple().set(8, "/other.html")), reply: previewReply, plain: true },
  { ...snapshot, request: tuple("download", "preview", previewTarget, tuple().set(8, "/chart.html").set(9, "message").set(10, "turn")),
    reply: tuple(tuple("id", new Uint8Array(32), 1, "chart.html", "application/vnd.pwragent.visualization+html", "owner", 30000, "preview"),
      tuple("prepared", 0)) },
  { ...mcpEventDiscovery, request: decode(conditional["domain.read/mcp.describe"][1]!), reply: tuple([]), plain: true },
  { ...mcpEventDiscovery, request: decode(conditional["domain.read/mcp.describe"][4]!), reply: tuple([]) },
  { ...mcpEventDiscovery, request: tuple("mcp.describe", tuple(thread).set(4, true).set(5, true).set(6, true)),
    reply: mcpReply(new Map(mcpConnection).set(9, tuple("late", "available"))) },
  { change: "factoryRecovery", profile: 8, floor: 2, grant: 1025n, method: "domain.read", plain: true,
    request: decode(conditional["domain.read/factory.items"][2]!), reply: tuple([], undefined, tuple([])) },
  { change: "factoryRecovery", profile: 8, floor: 2, grant: 1025n, method: "domain.read",
    request: tuple("factory.items", tuple("x").set(4, tuple([]).set(3, true))), reply: tuple([], undefined, tuple([])) },
  ...reviewSteps(false), ...reviewSteps(true), ...reviewDiscovery(),
  voiceMerge(false), voiceMerge(true),
  { change: "placement", profile: 13, floor: 24, grant: 15n, method: "connect.placement",
    features: Pwf3CoreFeature.CORE_PHONE_OPERATIONS, request: tuple(), reply: tuple(1, tuple(8, 3, 1), "draining", "wifi") },
  { ...preview, request: tuple("download", "preview", previewTarget, tuple("/reports/chart.html")), reply: previewReply, plain: true },
  { ...preview, request: tuple("download", "preview", previewTarget, tuple().set(8, "/chart.html")), reply: previewReply },
  { change: "attachedReview", profile: 5, floor: 4, grant: 19n, method: "domain.read",
    request: tuple("git.review", tuple(minimalReview, "checks")), reply: tuple(minimalReview, "checks", 0, [], false) },
  { change: "attachedReview", profile: 5, floor: 4, grant: 19n, method: "domain.read", request: reviewRequest, reply: reviewReply },
  { change: "phoneReview", profile: 13, floor: 21, grant: 19n, method: "domain.read", request: reviewRequest, reply: reviewReply },
  { ...pin, request: pins(), reply: page, plain: true },
  { ...pin, request: pins(""), reply: first },
  { ...pin, request: pins("held"), reply: delta },
  ...links(false), ...links(true),
  { ...phone, change: "pictures", floor: 13, request: pictures, reply: picturePage },
  { ...phone, change: "pictureDownload", floor: 13, method: "connect.image", request: download, reply: piece },
  { ...phone, change: "replyFiles", floor: 28, method: "connect.image", request: linkedFile, reply: tuple(new Uint8Array(32), 1, Uint8Array.of(11)) },
  // Own the minimum admitted wire request of each newly registered operation.
  { ...phone, change: "voiceText", floor: 29, method: "connect.voice", request: tuple("text", "xxxxxxxx", 0, "xxxxxxxx", "x", tuple()), reply: tuple("pending") },
  { ...phone, change: "voiceText", floor: 29, method: "connect.voice", request: tuple("textStatus", "xxxxxxxx", 0, "xxxxxxxx"), reply: tuple("missing") },
  { ...phone, change: "voiceText", floor: 29, method: "connect.voice", request: tuple("openStatus", "xxxxxxxx", 0, 0, tuple().set(2, "x").set(3, "x")), reply: tuple(false) },
  { ...phone, change: "activity", floor: 14, request: activity, reply: live },
  { ...phone, change: "steps", floor: 14, request: tuple(thread, 1, "earlier").set(11, true), reply: steps },
  { ...phone, grant: 15n, change: "voiceLaunch", floor: 27, method: "connect.voice", request: tuple("startLaunch", "xxxxxxxx", "x"), reply: tuple() },
  { ...phone, grant: 15n, change: "voiceLaunch", floor: 27, method: "connect.voice", request: tuple("listenLaunch", "xxxxxxxx", 0, 0),
    reply: tuple([tuple(1, tuple("tool", 1, "create_instance_thread", "running"))], tuple(1, "yyyyyyyy", "Studio", "Checkout")) },
  { ...phone, grant: 15n, change: "voiceLaunch", floor: 27, method: "connect.voice", request: tuple("decideLaunch", "xxxxxxxx", 0, "xxxxxxxx", false), reply: tuple(true) },
  { ...phone, change: "voiceEnding", floor: 19, method: "connect.voice", request: tuple("startPlayback", "xxxxxxxx", "x"), reply: tuple() },
  { ...phone, change: "voiceEnding", floor: 19, method: "connect.voice", request: tuple("resume", "xxxxxxxx", 0, 1), reply: tuple() },
  { ...phone, change: "voiceEnding", floor: 19, method: "connect.voice", request: tuple("listen", "xxxxxxxx", 0, 0),
    reply: tuple([tuple(2, tuple("closing", 1, "The work is running."))]) },
  { ...phone, change: "voice", floor: 15, method: "connect.voice", request: tuple("status"), reply: tuple("ready") },
  {
    change: "phoneOperations", profile: 13, floor: 17, grant: 519n, features: Pwf3CoreFeature.CORE_PHONE_OPERATIONS,
    method: "command.dispatch", request: tuple("turn.start", "owner", "request", 123, new Uint8Array(32),
      thread, tuple("hello", [attachment], "queue").set(25, true)),
    reply: receipt("turn.start", thread),
  },
  {
    ...phone, change: "factoryFeed", floor: 20, method: "collection.read",
    request: tuple(11, tuple("feed", "connect-factory"), undefined, 200),
    reply: tuple(3, new Uint8Array(32), tuple(1, 0), new Uint8Array(32), new Uint8Array(16),
      [tuple("repair", "Reuse checks", "proj:a", "App", 42, "12 runs", "card", "open")]).set(10, tuple(1)),
  },
  {
    ...phone, change: "factoryFeed", floor: 20, method: "collection.read",
    request: tuple(11, tuple("feed", "connect-dreaming"), undefined, 200),
    reply: tuple(3, new Uint8Array(32), tuple(1, 0), new Uint8Array(32), new Uint8Array(16),
      [tuple("scan", "Completed", undefined, undefined, 42, undefined, undefined, "recent")
        .set(11, "profile").set(14, "partial")]).set(10, tuple(1)),
  },
  {
    ...phone, change: "factoryBoard", floor: 26, method: "collection.read",
    request: tuple(11, tuple("feed", "connect-factory-board"), undefined, 200),
    reply: tuple(3, new Uint8Array(32), tuple(1, 0), new Uint8Array(32), new Uint8Array(16),
      [tuple("workflow", "held", "Build", "proj:a", "App", "Waiting for quota", 42, 120, 10, thread)]).set(10, tuple(1)),
  },
  { ...startup, method: "command.receipt", request: staged, reply: starting },
  {
    ...startup, method: "events.subscribe", request: tuple(0, "command", staged, tuple(0, 0)),
    reply: tuple(0, tuple(1, 2)), stream: tuple(0, 1, 2, [starting], undefined, 1),
  },
  {
    ...workspace, method: "events.subscribe", request: tuple(0, "git", tuple(thread, true, "owner"), tuple(0, 0)),
    reply: tuple(0, tuple(1, 2)), stream: tuple(0, 1, 2, [tuple("owner", "updated", thread)], undefined, 1),
  },
  {
    ...workspace, method: "domain.read",
    request: tuple("git.diff", tuple(thread, true, new Uint8Array(16))),
    reply: tuple("patch", false, new Uint8Array(16)),
  },
  {
    change: "mergeProposal", profile: 5, floor: 2, grant: 55n, method: "domain.read",
    request: tuple("git.preflight", tuple(thread, "https://github.com/example/repo/pull/7").set(5, true)),
    reply: tuple(tuple("squash"), tuple(tuple("a", "b", "feature", "main", false), ["squash"])),
  },
  {
    change: "windowSummary", profile: 2, floor: 20, grant: 3n, features: Pwf3CoreFeature.CORE_HISTORY_WINDOW,
    method: "thread.window", request: windowPlain, reply: windowReplyPlain, plain: true,
  },
  {
    change: "windowSummary", profile: 2, floor: 20, grant: 3n, features: Pwf3CoreFeature.CORE_HISTORY_WINDOW,
    method: "thread.window", request: windowWithSummary, reply: windowReplySummary,
  },
  {
    change: "windowMessageOrigin", profile: 2, floor: 26, grant: 3n, features: Pwf3CoreFeature.CORE_HISTORY_WINDOW,
    method: "thread.window", request: windowWithOrigins, reply: windowReplyOrigins,
  },
  {
    change: "windowMessageOrigin", profile: 2, floor: 26, grant: 3n, features: Pwf3CoreFeature.CORE_HISTORY_WINDOW,
    method: "thread.window", request: windowWithSummaryAndOrigins, reply: windowReplySummaryAndOrigins,
  },
];

function probe(w: Witness) {
  const { method, profile, floor, grant } = w;
  const request = decode(wire(w.request));
  const reply = decode(wire(w.reply));
  const review = w.change === "attachedReview" || w.change === "phoneReview";
  const reverse = method === "connect.admitStart";
  const relay = method === "connect.phoneGrant" || method === "connect.placement";
  const ingress = !relay && !review && profile === 13 && method !== "events.subscribe" && !reverse
    && !(w.change === "voiceStart" && method === "command.dispatch") && !(w.change === "threadSettings" && w.plain);
  const gate = (v: number, scopes = grant, verified = ingress, threads = 5, features = w.features ?? 0n,
    navigation = w.change === "factoryFeed" || w.change === "factoryBoard" ? 5 : 2) => {
    const profiles = new Map([[1, navigation], [2, threads], [3, 1], [6, 1], [7, 1], [profile, v]]);
    if (review) profiles.set(profile === 5 ? 13 : 5, profile === 5 ? 21 : 4);
    return authorizePwf3Operation(reverse ? PeerRole.owner : relay ? PeerRole.gateway : PeerRole.client, {
      profiles, coreFeatureBits: CORE_NATIVE | features, authenticatedConnectIngress: verified,
    }, scopes, method, request, reverse ? PeerRole.gateway : PeerRole.owner);
  };
  validatePwf3Request(method, request);
  expect(gate(floor - 1)).toBe(w.plain ? undefined : 771);
  if (ingress && w.change === "voiceStart" && !w.plain) {
    // These variants are for a gateway acting on a desktop link. Even
    // negotiating that exact numeric floor cannot give them to a phone.
    expect(gate(floor)).toBe(WireErrorCode.ERR_PROFILE_UNSUPPORTED);
    const device = "device-" + "v".repeat(43);
    const ownerCall = (v: number, mask: bigint) => {
      const session: Partial<Session> = {
        localId: "hub", peer: "host", role: PeerRole.gateway, peerRole: PeerRole.owner,
        features: CORE_NATIVE, profiles: new Map([[13, v]]), receiveScopes: grant, peerReceiveScopes: grant,
      };
      return decodeNativeRequest(session as Session, "outgoing", method, request, tuple("host", [device, "hub"], mask, "phone:" + device));
    };
    expect(ownerCall(floor - 1, grant).ok).toBe(false);
    expect(ownerCall(floor, grant).ok).toBe(true);
    expect(ownerCall(floor, grant >> 1n)).toMatchObject({ ok: false, error: { code: WireErrorCode.ERR_SCOPE_DENIED } });
  } else {
    expect(gate(floor)).toBeUndefined();
    expect(gate(floor, grant >> 1n)).toBe(514);
  }
  if (w.features) expect(gate(floor, grant, true, 5, 0n)).toBe(771);
  if (w.change === "factoryFeed" || w.change === "factoryBoard") expect(gate(floor, grant, true, 5, 0n, 4)).toBe(771);
  if (relay) expect(connectCallVersion(method, request)).toBe(floor);
  if (review) expect(connectCallVersion(method, request)).toBe(21);
  else if (profile === 5) expect(connectCallVersion(method, request)).toBe(17);
  if (profile === 11) expect(gate(floor, grant, false, 4)).toBe(771);
  if (ingress) {
    if (method !== "thread.history") expect(gate(floor, grant, false)).toBe(514);
    expect(connectCallVersion(method, request)).toBe(method === "connect.voice" || method === "connect.computers" ? undefined
      : w.plain && method === "connect.inbox" ? 11 : floor);
  }
  validatePwf3Response(method, request, reply, CORE_NATIVE | (w.features ?? 0n));
  if (w.stream) validatePwf3StreamItem(method, request, decode(wire(w.stream)), CORE_NATIVE);
}

it.each(witnesses)("replays $change $method (plain=$plain) on both sides of v$floor", probe);

it("keeps ordinary Git, the merge card, playback, feeds and attached review independent on mixed legs", () => {
  const device = "device-" + "v".repeat(43);
  const features = CORE_NATIVE | Pwf3CoreFeature.CORE_PHONE_OPERATIONS;
  const route = tuple("host", [device, "hub"], 55n, "phone:" + device);
  const gitCalls = [
    ["domain.read", tuple("git.preflight", tuple(thread, "https://github.com/example/repo/pull/7").set(5, true)), 2, 17],
    ["command.dispatch", voiceMerge(false).request, 2, 17],
    ["command.receipt", tuple("git.merge", "x", "x", tuple(tuple("x", "x"), "x")), 2, 17],
    ["command.dispatch", voiceMerge(true).request, 3, 17],
    ["domain.read", reviewRequest, 4, 21],
  ] as const;
  for (const git of [2, 3, 4]) for (const connect of [17, 18, 19, 20, 21]) {
    const profiles = new Map([[1, 5], [2, 21], [3, 1], [5, git], [13, connect]]);
    const label = `Git ${git}, CONNECT ${connect}`;
    const ingress = (method: string, request: DetCbor) => authorizePwf3Operation(PeerRole.client, {
      profiles, authenticatedConnectIngress: true, coreFeatureBits: features,
    }, 55n, method, request);
    expect(ingress("connect.voice", tuple("startPlayback", "xxxxxxxx", "x")), label)
      .toBe(connect >= 19 ? undefined : WireErrorCode.ERR_PROFILE_UNSUPPORTED);
    expect(ingress("collection.read", tuple(11, tuple("feed", "connect-factory"), undefined, 200)), label)
      .toBe(connect >= 20 ? undefined : WireErrorCode.ERR_PROFILE_UNSUPPORTED);
    for (const [method, params, minimumGit, minimumConnect] of gitCalls) {
      const request = decode(wire(params));
      const supported = git >= minimumGit && connect >= minimumConnect;
      const call = `${label}, ${method} requires ${minimumGit}/${minimumConnect}`;
      expect(ingress(method, request), call).toBe(supported ? undefined : WireErrorCode.ERR_PROFILE_UNSUPPORTED);
      for (const direction of ["outgoing", "incoming"] as const) {
        const outgoing = direction === "outgoing";
        const session: Partial<Session> = {
          localId: outgoing ? "hub" : "host", peer: outgoing ? "host" : "hub",
          role: outgoing ? PeerRole.gateway : PeerRole.owner, peerRole: outgoing ? PeerRole.owner : PeerRole.gateway,
          receiveScopes: 55n, peerReceiveScopes: 55n, features, profiles,
        };
        const result = decodeNativeRequest(session as Session, direction, method, request, route);
        expect(result.ok ? result.value.connect : false, call + " " + direction).toBe(supported ? "owner" : false);
        if (!result.ok && connect >= minimumConnect && git < minimumGit) {
          expect(result.error.code, call + " " + direction).toBe(WireErrorCode.ERR_PROFILE_UNSUPPORTED);
        }
      }
    }
  }
});

it("never turns next-hop Git, attached review, merge or terminal support into sibling access", () => {
  const device = "device-" + "v".repeat(43);
  const profiles = new Map([[1, 5], [2, 21], [3, 1], [5, 4], [13, 23]]);
  const session = {
    localId: "gateway", peer: "hub", role: PeerRole.dual, peerRole: PeerRole.dual,
    receiveScopes: 127n, peerReceiveScopes: 127n, profiles,
    features: CORE_NATIVE | Pwf3CoreFeature.CORE_PHONE_OPERATIONS | Pwf3CoreFeature.CORE_STREAM_RELAY,
  } as unknown as Session;
  const route = (owner: string) => tuple(owner, [device, "gateway"], 127n, "phone:" + device);
  const cases = [
    ["domain.read", tuple("git.preflight", tuple(thread, "https://github.com/example/repo/pull/7").set(5, true))],
    ["domain.read", reviewRequest], ["command.dispatch", voiceMerge(true).request], ["relay.pty", tuple(1)],
  ] as const;
  expect(connectLeg(session, false, "connect.phoneGrant", tuple(), route("sibling"))?.grants).toBe(15n);
  for (const [method, params] of cases) {
    expect(connectLeg(session, false, method, params, route("hub"))?.kind, method).toBe("owner");
    expect(connectLeg(session, false, method, params, route("sibling")), method).toBeUndefined();
  }
  for (const type of ["start_review", "merge_pull_request", "start_thread"]) {
    const params = tuple("todo.action", "sibling", "x", 0, new Uint8Array(32), startTarget,
      tuple("card", new Uint8Array(16), type));
    expect(connectLeg(session, false, "command.dispatch", params, route("sibling")), type).toBeUndefined();
  }
  for (const [method, params] of [
    ["command.dispatch", tuple("turn.start", "sibling", "request", 10, new Uint8Array(32), thread, tuple("hello", undefined, "queue"))],
    ["command.receipt", tuple("turn.start", "sibling", "request", thread)],
    ["thread.window", windowPlain],
  ] as const) {
    expect(connectLeg(session, false, method, params, route("sibling"))?.version, method).toBe(23);
    profiles.set(13, 22);
    expect(connectLeg(session, false, method, params, route("sibling")), method).toBeUndefined();
    profiles.set(13, 23);
  }
  profiles.set(13, 22);
  expect(connectLeg(session, false, "connect.phoneGrant", tuple(), route("sibling"))).toBeUndefined();
});

it("requires placement on the resolved desktop leg before forwarding", () => {
  const device = "device-" + "v".repeat(43);
  for (const version of [21, 22, 23, 24]) for (const capable of [false, true]) {
    const profiles = new Map([[1, 5], [2, 21], [3, 1], [5, 2], [13, version]]);
    const features = CORE_NATIVE | (capable ? Pwf3CoreFeature.CORE_PHONE_OPERATIONS : 0n);
    for (const path of [[device, "gateway"], [device, "gateway", "transit"]]) {
      const route = tuple("owner", path, 15n, "phone:" + device);
      for (const localId of path.length === 2 ? ["owner", "transit"] : ["owner"]) {
        const session: Partial<Session> = {
          localId, peer: path.at(-1), role: localId === "owner" ? PeerRole.owner : PeerRole.gateway,
          peerRole: PeerRole.gateway, receiveScopes: 7n, peerReceiveScopes: 7n, profiles, features,
        };
        const call = decodeNativeRequest(session as Session, "incoming", "connect.placement", tuple(), route);
        expect(call.ok ? call.value.connect : false).toBe(version >= 24 && capable ? "owner" : false);
      }
    }
  }
});

it("rejects unrequested steps in scheduled and Auto-fix replies and streams", () => {
  const ordinary = reviewSteps(false);
  for (const [i, marked] of reviewSteps(true).entries()) {
    const { method, request } = ordinary[i]!;
    if (marked.stream) {
      expect(() => validatePwf3StreamItem(method, request, marked.stream!, CORE_NATIVE)).toThrow(SchemaError);
    } else if (method === "domain.read" || method === "collection.read" || method === "command.receipt") {
      expect(() => validatePwf3Response(method, request, marked.reply)).toThrow(SchemaError);
    }
  }
  const unmarked = tuple("todo.change", "x", "x", 0, new Uint8Array(32), tuple("x"),
    tuple("disarmReviewAutoFix", tuple("codex", "thread", "turn", "Make a PR")));
  expect(() => getPwf3Operation("command.dispatch")!.resolve(unmarked)).toThrow(SchemaError);
  const invalid = tuple("todo.cards", tuple("readReviewAutoFix", tuple("codex", "thread"), false));
  expect(() => validatePwf3Request("domain.read", invalid)).toThrow(SchemaError);
});

it("restricts the visualization selector to thread previews", () => {
  const selector = tuple().set(8, "/chart.html");
  for (const request of [
    tuple("download", "preview", previewTarget, new Map(selector).set(10, "turn")),
    tuple("download", "filePull", previewTarget, selector),
    tuple("download", "preview", tuple("owner", "owner"), selector),
    tuple("download", "preview", previewTarget, new Map(selector).set(1, "/file.md")),
  ]) {
    expect(() => getPwf3Operation("resource.prepare")!.resolve(request)).toThrow(SchemaError);
  }
});

it("binds retained slots, activity and refusal events to the exact offer", () => {
  expect([pins(), pins(""), pins("held"), delta].map(v => encodeBytes(v).length)).toEqual([82, 84, 88, 46]);
  for (const request of [pins(), pins(""), pins("other")]) {
    expect(() => validatePwf3Response("domain.read", request, delta)).toThrow(SchemaError);
  }
  expect(() => validatePwf3Response("thread.history", pictures, live)).toThrow(SchemaError);
  expect(() => validatePwf3Response("thread.window", windowPlain, windowReplySummary,
    CORE_NATIVE | Pwf3CoreFeature.CORE_HISTORY_WINDOW)).toThrow(SchemaError);
  expect(() => validatePwf3Response("thread.window", windowPlain, windowReplyOrigins,
    CORE_NATIVE | Pwf3CoreFeature.CORE_HISTORY_WINDOW)).toThrow(SchemaError);
  expect(() => validatePwf3Response("thread.window", windowWithSummary, windowReplyOrigins,
    CORE_NATIVE | Pwf3CoreFeature.CORE_HISTORY_WINDOW)).toThrow(SchemaError);
  expect(() => validatePwf3Response("thread.window", windowWithOrigins, windowReplySummaryAndOrigins,
    CORE_NATIVE | Pwf3CoreFeature.CORE_HISTORY_WINDOW)).toThrow(SchemaError);
  expect(() => validatePwf3Response("command.receipt", create, starting)).toThrow(SchemaError);
  expect(() => validatePwf3StreamItem("events.subscribe", tuple(0, "command", create, tuple(0, 0)),
    tuple(0, 1, 2, [starting], undefined, 1), CORE_NATIVE)).toThrow(SchemaError);
  expect(() => validatePwf3StreamItem("events.subscribe", tuple(0, "git", tuple(thread, true, "owner"), tuple(0, 0)),
    tuple(0, 1, 2, [tuple("other", "updated", thread)], undefined, 1), CORE_NATIVE)).toThrow(SchemaError);
  expect(() => validatePwf3Response("connect.inbox", tuple("item", "x"), startCases(true)[2]!.reply)).toThrow(SchemaError);
  expect(connectCallVersion("command.dispatch", startCases(true)[1]!.request)).toBe(22);
  expect(connectCallVersion("command.dispatch", startCases(false)[1]!.request)).toBe(7);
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

function scheduledReturn() {
  const fields = {
    titleSource: "explicit" as const, inbox: { inInbox: false }, linkedDirectories: [], rowRevision: "r",
    ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "ready" as const,
  };
  const row = encodeValue(desktopEntry, { fields: {
    ...fields, scheduledReturn: { at: 960000, recurring: false, waiting: true },
  }, orderKey: "a" });
  const request = tuple(1, tuple("lens", "full", tuple("x")));
  function page(entry: DetCbor) {
    const item = tuple("t", undefined, "t", "title", 0, 1, 0, 1, undefined, 0, 0, 0,
      undefined, 0, undefined, new Uint8Array(16), "codex", entry);
    return tuple(3, new Uint8Array(32), tuple(1, 2), new Uint8Array(32), new Uint8Array(16), [item]);
  }
  return {
    request, row, page, ordinary: encodeValue(desktopEntry, { fields, orderKey: "a" }),
    previousReply: page(compatibleDesktopEntry(row, 18)),
    reply: page(compatibleDesktopEntry(row, 19)),
  };
}

it("accepts the same full list read and projects the cached row at THREADS_CORE 18 and 19", () => {
  const output = scheduledReturn();
  const request = decode(wire(output.request));
  for (const [version, reply] of [[18, output.previousReply], [19, output.reply]] as const) {
    expect(authorizePwf3Operation(PeerRole.client, {
      profiles: new Map([[1, 2], [2, version]]), coreFeatureBits: CORE_NATIVE,
    }, 1n, "collection.read", request)).toBeUndefined();
    validatePwf3Response("collection.read", request, decode(wire(reply)));
    expect(wire(reply)).toBe(wire(output.page(version === 18 ? output.ordinary : output.row)));
  }
});

function nameOf(op: Operation) {
  return op.variant === undefined ? op.method : op.method + "/" + op.variant;
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64");
}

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
  const routes: Contract["routes"] = {};
  const hashes = new WeakMap<Operation["responseSchema"], string>();
  function schemaHash(schema: Operation["responseSchema"]) {
    let hash = hashes.get(schema);
    if (!hash) {
      hash = fingerprint(schema.describe());
      hashes.set(schema, hash);
    }
    return hash;
  }
  function gate(selected: Operation) {
    const a = describePwf3Operation(selected).admission;
    const floors = [[a.profile, a.minimum], ...a.additional].map(([id, version]) => id + "@" + version);
    for (const floor of floors) if (!revisions[floor]) throw Error(nameOf(selected) + " unknown floor " + floor);
    return floors.join("+") + " roles=" + a.from.join(",") + "->" + a.to.join(",")
      + " features=" + a.features + " grants=" + a.grants
      + (a.connectIngress ? " verified" : "") + (a.connectOwner ? " owner" : "");
  }
  function record(op: Operation, encoded: string, navigation?: number, features?: bigint) {
    const request = decode(encoded);
    const selected = op.resolve(request, navigation, features);
    const phone = connectCallVersion(op.method, request);
    let key = requestGate(nameOf(op), encoded);
    if (navigation !== undefined) key += " navigation=" + navigation;
    if (features !== undefined) key += " features=" + features;
    // An extension can change the aggregate descriptor. Pin every selected
    // projection independently, including the default reply and stream.
    let decision = gate(selected) + " response=" + schemaHash(selected.responseSchema);
    if (selected.streamItemSchema) decision += " stream=" + schemaHash(selected.streamItemSchema);
    gates[key] = decision + (phone ? " phone=" + phone : "");
  }
  for (const op of pwf3Operations) {
    const name = nameOf(op);
    const group = conditional[name];
    if (group) shapes[name] += " " + group[0];
    gates[name] = gate(op);
    if (op.phoneRoute) routes[name] = op.phoneRoute;
    const minimum = wire(sample(op.requestSchema.describe()));
    for (const encoded of new Set([minimum, ...(group?.slice(1) ?? [])])) record(op, encoded);
  }
  for (const [method, request, floor] of Object.values(navigationCases)) {
    const op = getPwf3Operation(method)!.resolve(request);
    for (const version of [floor - 1, floor]) record(op, wire(request), version);
  }
  // The same dashboard request selects four wire shapes on paired phones.
  const scope = tuple("gateway", "summary");
  const windows = Pwf3CoreFeature.CORE_HISTORY_WINDOW;
  const services = Pwf3CoreFeature.CORE_PHONE_OPERATIONS;
  for (const extra of [0n, windows, services, windows | services]) {
    record(getPwf3Operation("collection.read", 1)!, wire(tuple(1, scope)), undefined, CORE_NATIVE | extra);
    record(getPwf3Operation("events.subscribe", "dashboard")!,
      wire(tuple(0, "dashboard", scope, tuple(0, 0))), undefined, CORE_NATIVE | extra);
  }
  for (const w of witnesses) {
    const op = getPwf3Operation(w.method)!.resolve(w.request);
    const operation = nameOf(op);
    record(op, wire(w.request));
    const key = w.profile + "@" + w.floor + " " + w.change + " " + operation + " " + encodeBytes(w.request).length + "B";
    if (examples[key]) throw Error("Duplicate " + key);
    examples[key] = {
      operation, below: w.plain ? 0 : 771, grant: String(w.grant),
      request: wire(w.request), reply: wire(w.reply), ...(w.stream && { stream: wire(w.stream) }),
    };
  }
  const output = scheduledReturn();
  const operation = getPwf3Operation("collection.read", 1)!;
  record(operation, wire(output.request));
  examples["2@19 scheduledReturn collection.read/1"] = {
    operation: nameOf(operation), below: 0, grant: "1", request: wire(output.request),
    previousReply: wire(output.previousReply), reply: wire(output.reply),
  };
  return { revisions, witnesses: examples, gates, shapes, routes };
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
  const approved = approvedContract();
  const base = process.env.PWF3_TARGET_CONTRACT;
  const target = base ? JSON.parse(readFileSync(base, "utf8")) : approved;
  expect(checkIntegration(target, next)).toEqual([]);
  expect(next).toEqual(approved);
});

it("rejects independently green siblings that repurpose 18 or skip its admission on integration", () => {
  // Use the shipped CBOR, but deliberately put the preview change in the
  // wrong namespace on the second branch, as in the original collision.
  const actual = approvedContract();
  const parent: Contract = { revisions: {}, gates: {}, shapes: {}, witnesses: {}, routes: {} };
  for (const w of Object.values(actual.witnesses)) {
    if (w.below === 0) parent.gates[requestGate(w.operation, w.request)] = "ordinary";
  }
  for (const [key, row] of Object.entries(actual.revisions)) {
    const isLaterThreadsCore = key.startsWith("2@") && Number(key.slice(2)) >= 18;
    if (!isLaterThreadsCore && key !== "11@4") parent.revisions[key] = row;
  }
  function append(source: Contract, original: string, proposed = original) {
    const result = structuredClone(source);
    const row = actual.revisions[original];
    result.revisions[proposed] = { ...row, profile: proposed.startsWith("2@") ? "THREADS_CORE" : row.profile };
    for (const [key, w] of Object.entries(actual.witnesses)) {
      if (!key.startsWith(original + " ")) continue;
      result.witnesses[key.replace(original, proposed)] = w;
      result.shapes[w.operation] = actual.shapes[w.operation];
      const id = requestGate(w.operation, w.request);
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
  const empty = requestGate("domain.read/navigation.workspace", wire(pins("")));
  combined.gates[empty] = "2@5";
  expect(checkIntegration(combined, combined)).toEqual([]);
  expect(checkIntegration(a, combined)).toEqual(['gates ' + empty + ': "2@18" -> "2@5"']);
});

function approvedContract(): Contract {
  return JSON.parse(readFileSync(fixture, "utf8"));
}

function beforeRevision(next: Contract, floor: string) {
  const prior = structuredClone(next);
  delete prior.revisions[floor];
  for (const key of Object.keys(prior.witnesses)) {
    if (key.startsWith(floor + " ")) delete prior.witnesses[key];
  }
  return prior;
}

it("does not let a TCP 4 subscription license another command gate at a published floor", () => {
  const next = approvedContract();
  const prior = beforeRevision(next, "11@4");
  const marked = requestGate("events.subscribe/command", wire(links(true)[2].request));
  delete prior.gates[marked];
  expect(checkIntegration(prior, next)).toEqual([]);
  const ordinary = links(false)[2];
  const lookup = tuple("tcp.declareLink", "x", "other", tuple("x", "x"));
  const unrelated = requestGate("events.subscribe/command", wire(tuple(0, "command", lookup, tuple(0, 0))));
  next.gates[unrelated] = next.gates[requestGate("events.subscribe/command", wire(ordinary.request))];
  expect(checkIntegration(prior, next)).toContain("unversioned gate " + unrelated);
  delete next.gates[unrelated];
  next.gates[marked] = next.gates[marked].replace("11@4", "11@3");
  expect(checkIntegration(prior, next)).toContain("unversioned gate " + marked);
});

it("pins negotiated grants, replies and subscription items on each side of NAVIGATION floors", () => {
  const next = approvedContract();
  const negotiated = Object.keys(next.gates).filter(key => key.includes(" navigation="));
  expect(negotiated).toHaveLength(16);
  const prior = structuredClone(next);
  for (const [name, field] of [
    ["collection.read/2", "grants"], ["collection.read/11", "response"], ["events.subscribe/collection", "stream"],
  ]) {
    const key = negotiated.find(k => k.startsWith(name + " ") && k.endsWith(" navigation=5"))!;
    expect(next.gates[key]).toContain(field + "=");
    next.gates[key] = next.gates[key].replace(field + "=", field + "=changed");
    expect(checkIntegration(prior, next)).toContainEqual(expect.stringContaining("gates " + key));
    next.gates[key] = prior.gates[key];
  }
});

it("preserves the negotiated dashboard reply and stream for each feature pair", () => {
  const next = approvedContract();
  const prior = structuredClone(next);
  for (const [method, field] of [["collection.read", "response="], ["events.subscribe", "stream="]]) {
    const keys = Object.keys(next.gates).filter(k => k.startsWith(method) && k.includes(" features="));
    expect(new Set(keys.map(k => next.gates[k].split(field)[1])).size).toBe(4);
    next.gates[keys[0]] = next.gates[keys[1]];
    expect(checkIntegration(prior, next)).toContainEqual(expect.stringContaining("gates " + keys[0]));
  }
});

it("accepts an output-only revision and protects both encodings from later changes", () => {
  const next = approvedContract();
  const prior = beforeRevision(next, "2@19");
  expect(checkIntegration(prior, next)).toEqual([]);
  const key = Object.keys(next.witnesses).find(k => k.startsWith("2@19 "))!;
  const output = next.witnesses[key];
  expect(output.previousReply).toBeTruthy();
  expect(output.previousReply).not.toBe(output.reply);
  const unchanged = structuredClone(next);
  unchanged.witnesses[key].previousReply = output.reply;
  expect(checkIntegration(prior, unchanged)).toContain("missing wire witness for 2@19 scheduledReturn");
  for (const field of ["previousReply", "reply"] as const) {
    const changed = structuredClone(next);
    changed.witnesses[key][field] = wire(tuple("changed"));
    expect(checkIntegration(next, changed)).toContainEqual(expect.stringContaining("witnesses " + key));
  }
});

function activityExtension() {
  const next = approvedContract();
  const method = "thread.history";
  for (const floor of Object.keys(next.revisions)) {
    if (!floor.startsWith("13@") || Number(floor.slice(3)) <= 14) continue;
    delete next.revisions[floor];
    for (const key of Object.keys(next.witnesses)) if (key.startsWith(floor + " ")) delete next.witnesses[key];
  }
  const prior = beforeRevision(next, "13@14");
  const route = next.routes[method];
  prior.routes[method] = { cases: route.cases.filter(rule => rule.version < 14) };
  for (const key of Object.keys(prior.gates)) {
    if (key.startsWith(method + " ") && prior.gates[key].includes("phone=14")) delete prior.gates[key];
  }
  return { prior, next, method, route };
}

it.each([
  { projection: "default", request: decode(conditional["thread.history"][1]) },
  { projection: "picture", request: pictures },
])("keeps the $projection history reply pinned when adding activity", ({ request }) => {
  const { prior, next, method } = activityExtension();
  prior.shapes[method] = "before-activity";
  expect(checkIntegration(prior, next)).toEqual([]);
  const id = requestGate(method, wire(request));
  const history = getPwf3Operation(method)!;
  const old = fingerprint(history.resolve(request).responseSchema.describe());
  const changed = fingerprint(history.resolve(activity).responseSchema.describe());
  expect(old).not.toBe(changed);
  next.gates[id] = next.gates[id].replace(old, changed);
  expect(checkIntegration(prior, next)).toContainEqual(expect.stringContaining("gates " + id));
});

it("pins the default search stream independently of the operation descriptor", () => {
  const method = "search.threads";
  const search = getPwf3Operation(method)!;
  const request = sample(search.requestSchema.describe());
  const id = requestGate(method, wire(request));
  const stream = search.resolve(request).streamItemSchema!;
  expect(approvedContract().gates[id]).toContain("stream=" + fingerprint(stream.describe()));
});

it("pins the stream selected by a conditional command subscription", () => {
  const w = links(true)[2];
  const id = requestGate("events.subscribe/command", wire(w.request));
  const selected = getPwf3Operation(w.method)!.resolve(w.request);
  expect(approvedContract().gates[id]).toContain("stream=" + fingerprint(selected.streamItemSchema!.describe()));
});

it("allows new CONNECT routing rules only for the exact witnessed selectors", () => {
  const { prior, next, method, route } = activityExtension();
  expect(checkIntegration(prior, next)).toEqual([]);
  next.routes[method] = { cases: [{ version: 14, has: 12 }, ...route.cases] };
  expect(checkIntegration(prior, next)).toContainEqual(expect.stringContaining("unwitnessed route"));
  next.routes[method] = { cases: [...route.cases].reverse() };
  expect(checkIntegration(prior, next)).toContain("lost or reordered route " + method);
  next.routes[method] = route;
  const oldKey = requestGate(method, wire(pictures));
  next.gates[oldKey] = next.gates[oldKey].replace("phone=13", "phone=14");
  expect(checkIntegration(prior, next)).toContainEqual(expect.stringContaining("gates " + oldKey));
});

it("indexes the requirements of a batched revision once across all witnesses", () => {
  const { prior, next } = activityExtension();
  const revision = next.revisions["13@14"];
  let reads = 0;
  // Include array reads inside Array.includes, not just explicit loop iterations.
  revision.requires = new Proxy(revision.requires, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  expect(checkIntegration(prior, next)).toEqual([]);
  expect(reads).toBe(revision.requires.length);
});
