import type { DetCbor } from "@pwragent/shared/contracts/pwf3";
import { tuple } from "../../pwf3-navigation/wire";

// Canonical inputs and outputs, independent of the registry and its minimal
// request generator. A route selector is a version decision, not permission
// to operate on a background shell or a thread absent from the inventory.
export interface ViewerCase {
  method: string;
  request: DetCbor;
  reply: DetCbor;
  stream?: DetCbor;
  grant: bigint;
  service: "window" | "terminal" | "files" | "decision" | "workspace" | "seen";
}

const key = tuple("x", "x");
const digest = new Uint8Array(32);
const token = new Uint8Array(16);
const clock = tuple(0, 0);
const file = tuple("x", digest, 0, "x", "x", "x", 0, "turnInput");
const thread = tuple("thread", "codex");
const upload = tuple("id", digest, 1, "note", "text/plain", "owner", 30000, "turnInput");
const expected = tuple("x", "x", "x", "x", false);
const gitTarget = tuple(key, "x");
const decide = tuple("x", "decide", key, "question");

function receipt(tag: string, target: DetCbor, id = "x", owner = "x") {
  return tuple(id, owner, digest, "accepted", 0, 0, 0).set(11, tag).set(12, target).set(13, clock);
}

function command(service: ViewerCase["service"], grant: bigint, tag: string, target: DetCbor, input: DetCbor): ViewerCase[] {
  const reply = receipt(tag, target);
  return [
    { service, grant, method: "command.dispatch", request: tuple(tag, "x", "x", 0, digest, target, input), reply },
    { service, grant, method: "command.receipt", request: tuple(tag, "x", "x", target), reply },
  ];
}

function events(service: ViewerCase["service"], grant: bigint, topic: string, scope: DetCbor, event: DetCbor): ViewerCase {
  return { service, grant, method: "events.subscribe", request: tuple(0, topic, scope, clock),
    reply: tuple(0, clock), stream: tuple(0, 0, 1, [event], undefined, 1) };
}

function decision(seen: boolean): ViewerCase {
  const target = seen ? tuple("owner", "markSeen") : tuple("owner", "decide", thread, "request");
  const input = seen ? tuple("markSeen", tuple([])) : tuple("decide", tuple("item", digest, "allow"));
  return { service: seen ? "seen" : "decision", grant: seen ? 3n : 7n, method: "command.dispatch",
    request: tuple("operator.respond", "owner", "req", 1, digest, target, input),
    reply: receipt("operator.respond", target, "req", "owner") };
}

export const viewerCases: ViewerCase[] = [
  { service: "window", grant: 3n, method: "thread.window", request: tuple(key, "compact"),
    reply: tuple("replace", "x".repeat(43), undefined, clock, []) },
  { service: "files", grant: 512n, method: "resource.prepare",
    request: tuple("upload", digest, 0, "x", "x", 0, "turnInput", tuple("thread", key)), reply: tuple(file, tuple("prepared", 0)) },
  { service: "files", grant: 512n, method: "resource.open",
    request: tuple(file, "upload", 1, 0), reply: tuple(0, 1), stream: new Uint8Array(8) },
  { service: "files", grant: 512n, method: "resource.status", request: tuple(file), reply: tuple("prepared", 0) },
  { service: "files", grant: 512n, method: "resource.abort", request: tuple(file), reply: tuple("aborted", 0) },
  { service: "files", grant: 512n, method: "resource.commit", request: tuple(file), reply: file },
  ...[false, true].map((join): ViewerCase => ({
    service: "files", grant: 519n, method: "command.dispatch",
    request: tuple("turn.start", "owner", "request", 123, digest, thread,
      join ? tuple("hello", [upload], "queue").set(25, true) : tuple("hello", [upload], "queue")),
    reply: receipt("turn.start", thread, "request", "owner"),
  })),
  decision(true), decision(false),
  { service: "decision", grant: 7n, method: "command.receipt", request: tuple("operator.respond", "x", "x", decide),
    reply: receipt("operator.respond", decide) },
  events("decision", 7n, "command", tuple("operator.respond", "x", "x", decide), receipt("operator.respond", decide)),
  { service: "workspace", grant: 19n, method: "domain.read", request: tuple("git.workingState", tuple(key, true)),
    reply: tuple(tuple(token).set(7, 0).set(8, 0).set(9, 0).set(10, 0).set(11, false).set(12, []).set(13, false), clock) },
  { service: "workspace", grant: 19n, method: "domain.read", request: tuple("git.diff", tuple(key, true, token)),
    reply: tuple("", false, token) },
  { service: "workspace", grant: 55n, method: "domain.read",
    request: tuple("git.preflight", tuple(thread, "https://github.com/example/repo/pull/7").set(5, true)),
    reply: tuple(tuple("squash"), tuple(expected, ["squash"])) },
  ...command("workspace", 55n, "git.merge", gitTarget, tuple(expected, "squash")),
  events("workspace", 19n, "git", tuple(key, true, "x"), tuple("x", "updated", key)),
  events("workspace", 55n, "command", tuple("git.merge", "x", "x", gitTarget), receipt("git.merge", gitTarget)),
  { service: "terminal", grant: 64n, method: "domain.read", request: tuple("pty.state", key),
    reply: tuple(tuple("x", "attached"), clock) },
  { service: "terminal", grant: 64n, method: "domain.read", request: tuple("pty.list", tuple()), reply: tuple([]) },
  { service: "terminal", grant: 65n, method: "domain.read", request: tuple("pty.list", tuple().set(4, true)), reply: tuple([]) },
  { service: "terminal", grant: 64n, method: "domain.read", request: tuple("pty.snapshot", tuple("x", "x", 0)),
    reply: tuple(tuple("x", "x", 1, 1, 0), new Uint8Array(), false) },
  ...command("terminal", 64n, "pty.open", tuple("x"), tuple(1, 1)),
  ...command("terminal", 64n, "pty.detach", tuple("x"), tuple("x", 1)),
  ...command("terminal", 64n, "pty.reattach", tuple("x"), tuple(undefined, 1, 0)),
  ...command("terminal", 64n, "pty.close", tuple("x"), tuple("x")),
  { service: "terminal", grant: 68n, method: "command.dispatch",
    request: tuple("pty.close", "x", "x", 0, digest, tuple("x"), tuple(key)), reply: receipt("pty.close", tuple("x")) },
  events("terminal", 64n, "terminal", key, tuple("x", "attached")),
  { service: "terminal", grant: 64n, method: "relay.pty", request: tuple(0x40000000),
    reply: tuple(0x40000000), stream: new Uint8Array() },
];
