import { fields, type Machine } from "../../packages/federation/relay/viewer";
import { check } from "../../packages/federation/src/pwf3/cbor-values";
import { sanitizeProjectDisplayName } from "../../packages/shared/src/connect-display-labels";

export type Computer = Machine & { device: string; team: string; port?: number };
// remote is the owner behind this computer's gateway, and machine its label.
export type Thread = { id: string; backend: string; title: string; remote?: string; machine?: string };
export type Review = {
  provider: string; org: string; repo: string; number: number; title: string;
  checks: string; lifecycle: string; review: string; base: string; head: string;
  merge: string; sha: string; kind: string; running: boolean; queue: string; queueState: string;
  changes: string; baseSha: string; methods?: string;
};

export const groups = ["Needs you", "Running", "To review", "Other"] as const;
export type Work = Thread & {
  host: Computer; state: string; group: typeof groups[number]; unread: boolean;
  project: string; summary: string; updated: number; created: number;
  pinned: boolean; reviews: Review[]; omitted: number;
};

// Never use an id from a row as a routing authority. The pinned computer
// that supplied this authenticated inventory owns the route. It authorizes
// this phone for the remote owner on every call.
export function route(host: Computer, thread: Thread) {
  const key = [host.id, thread.backend, thread.id];
  if (thread.remote) key.push(thread.remote);
  return JSON.stringify(key);
}

type Value = Parameters<typeof fields>[0];

function review(value: Value): Review {
  const row = fields(value);
  const text = (field: number) => String(row.get(field) ?? "");
  const count = (field: number, label: string) => row.has(field)
    ? text(field) + " " + label + (row.get(field) === 1 ? "" : "s") : "";
  const methods = row.get(23);
  const queue = [text(15), text(16), text(17), row.has(24) ? "Position " + text(24) : ""];
  return {
    provider: text(1), org: text(2), repo: text(3), number: Number(row.get(4)), title: text(5),
    checks: text(6), lifecycle: text(7), review: text(8), base: text(9), head: text(10),
    merge: text(11), sha: text(12), kind: text(13), running: row.get(14) === true,
    queueState: text(16), queue: queue.filter(Boolean).join(" · ").replaceAll("_", " "),
    changes: [count(18, "file"), count(21, "commit"), row.has(19) ? "+" + text(19) : "",
      row.has(20) ? "−" + text(20) : ""].filter(Boolean).join(" · "),
    baseSha: text(22), methods: Array.isArray(methods) ? methods.join(", ") || "None" : undefined,
  };
}

const attentionLabels = new Map([
  ["recent", "Recent"], ["approval", "Approval needed"], ["input", "Input needed"],
  ["question", "Open question"], ["failed", "Turn failed"], ["held", "Message held"],
  ["blocked", "Check dependency"], ["running", "Running"], ["review", "Review"],
]);

export function work(host: Computer, value: Value): Work {
  const row = fields(value);
  const id = row.get(1), backend = row.get(17);
  check(typeof id === "string" && !!id && typeof backend === "string" && !!backend);
  const text = (field: number) => String(row.get(field) ?? "");
  const state = attentionLabels.get(text(18)) ?? "";
  const group = !state || state === "Recent" ? "Other"
    : state === "Review" ? "To review" : state === "Running" ? "Running" : "Needs you";
  const attached = row.get(21);
  const reviews = Array.isArray(attached) ? attached.map(review) : [];
  return {
    host, id, backend, title: text(4) || "Untitled thread", state, group,
    updated: Number(row.get(8) ?? 0), created: Number(row.get(27) ?? 0),
    unread: row.get(19) === true, project: sanitizeProjectDisplayName(row.get(20)) ?? "", reviews,
    omitted: Number(row.get(22) ?? 0) - reviews.length, summary: text(23),
    pinned: row.get(25) === true,
  };
}

export function age(time: number) {
  if (!time) return "";
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return "Now";
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h";
  return Math.floor(minutes / 1440) + "d";
}
