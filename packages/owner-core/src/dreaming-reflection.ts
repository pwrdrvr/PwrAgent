import { createHash } from "node:crypto";
import type { DreamingCandidate } from "@pwragent/shared/automation-savings";
import { taskPhase } from "@pwragent/shared/assigned-agents";
import { sensitive } from "./dreaming-corrections";
import { studyWindow } from "./dreaming-study";

/** Private owner inputs. Never serialize the rows or source text into a workflow. */
export type ReflectionOutcome = {
  id: string; roleId: string; role: string; template?: string | null; parent?: string | null;
  run?: string | null; node?: string | null; item?: number | null; iteration?: number | null;
  startedAt: number; finishedAt: number; status: string; failure?: string | null;
  dispatch?: string | null; delivery?: string | null;
};

export type ReflectionSource = { file: string; text: string; headroom?: number };

export type ReflectionProposal = DreamingCandidate & {
  source: "reflection"; projectKey: string; key: string; kind: "skill"; status: "new";
  title: string; detail: string; plan: string; verification: string[];
  failures: number; retries: number; lastAt: number;
  file: string; digest: string; beforeBytes: number; afterBytes: number;
};

type ReflectionPorts = {
  now: number;
  isRegistered: (projectKey: string) => boolean;
  outcomes: (projectKey: string, now: number) => ReflectionOutcome[];
  sources: (templates: ReadonlySet<string>, needsRoom: boolean) => Promise<ReflectionSource[]>;
  reread: (file: string) => Promise<string | undefined>;
};

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const safeName = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name) && !sensitive(name);
const clauses = {
  context: "For delegated work, pass file paths, line ranges and a short summary instead of pasting entire files.",
  deadline: "Before starting another long step near a delegation deadline, report completed checks and the next unfinished step.",
  rework: "When retrying a failed handoff, include the unmet acceptance check and the last completed step so the next role can resume there.",
  delivery: "Before repeating a handoff after a failed result delivery, check the original dispatch status and recover the completed result.",
};
type Signal = keyof typeof clauses;
type Attempt = ReflectionOutcome & { signal?: Signal; retried?: boolean };

function attempts(rows: ReflectionOutcome[], now: number) {
  const unique = new Map<string, Attempt>();
  for (const row of rows.slice(0, 2048)) {
    const phase = taskPhase(row.status);
    if (!row.id || !row.roleId || !safeName(row.role) || unique.has(row.id)
      || !Number.isSafeInteger(row.startedAt) || !Number.isSafeInteger(row.finishedAt)
      || row.startedAt < now - studyWindow || row.finishedAt < row.startedAt || row.finishedAt > now
      || (phase !== "done" && phase !== "failed")
      || (row.dispatch && taskPhase(row.dispatch) !== phase)) continue;
    // An HTTP timeout is not evidence that the task overran its deadline.
    const signal = phase === "done" ? (row.delivery === "failed" ? "delivery" : undefined)
      : row.status === "timeout" ? "deadline" : row.failure === "context" ? "context" : undefined;
    unique.set(row.id, { ...row, signal });
  }

  const ordered = [...unique.values()].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  const previous = new Map<string, Attempt>();
  for (const row of ordered) {
    const workflow = row.run && row.node && row.iteration != null;
    if (!workflow && !row.parent) continue;
    const key = JSON.stringify(workflow ? [row.roleId, row.run, row.node, row.item] : [row.roleId, row.parent]);
    const prior = previous.get(key);
    if (prior && prior.finishedAt <= row.startedAt && taskPhase(prior.status) === "failed"
      && (!workflow || row.iteration! > prior.iteration!) && (prior.signal || !prior.failure)) {
      prior.retried = true;
      prior.signal ??= "rework";
    }
    previous.set(key, row);
  }
  return ordered.reverse();
}

function recurring(rows: Attempt[]) {
  const groups = new Map<Signal, Attempt[]>();
  for (const row of rows) {
    if (!row.signal) continue;
    const group = groups.get(row.signal) ?? [];
    group.push(row);
    groups.set(row.signal, group);
  }
  return [...groups].filter(([, group]) => group.length >= 3
    && new Set(group.map(row => row.roleId)).size >= 2
    && new Set(group.map(row => row.parent ?? row.id)).size >= 2)
    .sort(([, a], [, b]) => b.length - a.length || b[0]!.finishedAt - a[0]!.finishedAt);
}

type Edit = { after: string; plan: string; identity: string; title: string };

/** Delete a repeated standalone instruction only within the same section.
 * Preserve all bytes outside the indicated lines, including CRLF and BOM. */
function trimDuplicate(text: string): Edit | undefined {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const seen = new Map<string, number>();
  let header = lines[0]?.trim() === "---";
  let fence = "";
  let best: { index: number; keep: number; bytes: number } | undefined;
  for (const [index, line] of lines.entries()) {
    const value = line.trim();
    if (header) {
      if (index > 0 && value === "---") header = false;
      continue;
    }
    if (fence) {
      if (value.startsWith(fence) && !value.slice(fence.length).replaceAll(fence[0]!, "")) fence = "";
      continue;
    }
    fence = /^(\x60{3,}|~{3,})/.exec(value)?.[1] ?? "";
    if (fence || /^#/.test(value)) seen.clear();
    if (fence || !/^(?:[-*] )?\p{L}/u.test(line) || /[<>{}|\x60]/.test(value)) continue;
    const bytes = Buffer.byteLength(line);
    if (bytes < 200) continue;
    const keep = seen.get(value);
    if (keep === undefined) seen.set(value, index);
    else if (!best || bytes > best.bytes) best = { index, keep, bytes };
  }
  if (!best) return;
  const { keep, index } = best;
  const identity = hash(lines[index]!.trim());
  lines.splice(index, 1);
  return {
    identity, after: lines.join(""), title: "Trim a duplicate instruction",
    plan: `Keep line ${keep + 1}. Delete the identical instruction at line ${index + 1} (−${best.bytes} bytes).`,
  };
}

function handoff(source: ReflectionSource, signal: Signal): Edit | undefined {
  const { text, headroom } = source;
  const clause = clauses[signal];
  if (source.file !== "AGENTS.md" || headroom === undefined || text.includes(clause)) return;
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const patch = (text.endsWith("\n") ? "" : newline) + newline + clause + newline;
  if (Buffer.byteLength(patch) > headroom || Buffer.byteLength(text + patch) > 24 * 1024) return;
  return {
    identity: signal, after: text + patch, title: `Review recurring ${signal} failures across roles`,
    plan: `For all project threads, append one paragraph after line ${text.trimEnd().split("\n").length} (+${Buffer.byteLength(patch)} bytes).\n+ ${clause}`,
  };
}

function proposal(projectKey: string, source: ReflectionSource, edit: Edit, now: number,
  evidence: Attempt[], runs: number): ReflectionProposal {
  const { file, text } = source;
  const beforeBytes = Buffer.byteLength(text);
  const afterBytes = Buffer.byteLength(edit.after);
  const digest = hash(text);
  const roles = new Set<string>();
  const citations: string[] = [];
  for (const row of evidence) {
    if (roles.has(row.roleId)) continue;
    roles.add(row.roleId);
    citations.push(`${row.role} at ${new Date(row.finishedAt).toISOString()} #${hash(row.id)}`);
    if (citations.length === 3) break;
  }
  const retries = evidence.filter(row => row.retried).length;
  const summary = evidence.length
    ? `${evidence.length} ${evidence[0]!.signal} incidents in ${runs} sampled handoffs over 7 days, ${retries} likely retries. ${citations.join(", ")}.`
    : "Repeated guidance in the current file.";
  const slug = hash(JSON.stringify([projectKey, file, edit.identity]));
  return {
    source: "reflection", projectKey, key: "reflection-" + slug, slug, kind: "skill", status: "new",
    file, digest, beforeBytes, afterBytes, title: edit.title + " · " + file,
    detail: `${file} @ ${digest} · ${beforeBytes} → ${afterBytes} bytes. ${summary}`,
    plan: `Review only. ${edit.plan}`,
    verification: [
      `Confirm ${file} still matches SHA-256 prefix ${digest} and review the surrounding instructions.`,
      "Preserve all safety rules, approvals and template variables. Dismiss if the scope or wording differs.",
      "Check the proposed diff manually and run pnpm lint:agent-instructions where available before adoption.",
    ],
    failures: evidence.length, retries, runs, lastAt: evidence[0]?.finishedAt ?? now, tokens: 0, micros: 0,
  };
}

/** No model, persistence, thread or mutation port. Only approved, local
 * project files may enter this scan. A preview has no application authority. */
export async function reflectProject(projectKey: string, ports: ReflectionPorts): Promise<ReflectionProposal[]> {
  const { now } = ports;
  if (!Number.isSafeInteger(now) || now < 0 || now > 8.64e15 || !ports.isRegistered(projectKey)) return [];
  const rows = attempts(ports.outcomes(projectKey, now), now);
  const groups = recurring(rows);
  const templates = new Set<string>();
  for (const { template } of rows) {
    if (template && safeName(template)) templates.add(template);
    if (templates.size === 8) break;
  }
  const sources = await ports.sources(templates, groups.length > 0);
  if (!ports.isRegistered(projectKey)) return [];
  const candidates: ReflectionProposal[] = [];
  for (const source of sources.slice(0, 25)) {
    const { file, text } = source;
    if (!text.trim() || text.includes("\0") || Buffer.byteLength(text) > 65536) continue;
    const skill = /^\.agents\/skills\/([a-z0-9-]+)\/SKILL\.md$/.exec(file)?.[1];
    const prompt = /^\.agents\/prompts\/([a-z0-9_.-]+)\.md$/.exec(file)?.[1];
    if (file !== "AGENTS.md" && !(skill && safeName(skill)) && !(prompt && templates.has(prompt))) continue;
    let edit = trimDuplicate(text);
    let evidence: Attempt[] = [];
    if (file === "AGENTS.md") {
      for (const [signal, group] of groups) {
        if (edit && signal !== "context") continue;
        edit ??= handoff(source, signal);
        if (edit) {
          evidence = group;
          break;
        }
      }
    }
    if (edit) candidates.push(proposal(projectKey, source, edit, now, evidence, evidence.length ? rows.length : 0));
  }

  candidates.sort((a, b) => b.failures - a.failures || b.retries - a.retries
    || (b.beforeBytes - b.afterBytes) - (a.beforeBytes - a.afterBytes) || a.file.localeCompare(b.file));
  const results: ReflectionProposal[] = [];
  for (const card of candidates.slice(0, 2)) {
    const live = await ports.reread(card.file);
    if (!ports.isRegistered(projectKey)) return [];
    if (live !== undefined && hash(live) === card.digest) results.push(card);
  }
  return results;
}
