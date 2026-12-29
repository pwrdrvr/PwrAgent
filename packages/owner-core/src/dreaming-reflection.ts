import { createHash } from "node:crypto";
import type { DreamingCandidate } from "@pwragent/shared/automation-savings";
import { taskPhase } from "@pwragent/shared/assigned-agents";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { sensitive, validCitation } from "./dreaming-corrections";
import { studyWindow } from "./dreaming-study";

/** Private owner inputs. Never serialize the rows or source text into a workflow. */
export type ReflectionOutcome = {
  id: string; backend: string; threadId: string; turnId: string;
  roleId: string; role: string; template?: string | null; templateVersion?: string | null; parent?: string | null;
  run?: string | null; node?: string | null; item?: number | null; task?: string | null; retryTask?: string | null;
  startedAt: number; finishedAt: number; status: string; failure?: string | null;
  dispatch?: string | null;
};

export type ReflectionSource = { file: string; text: string; headroom?: number; modifiedAt?: number };

export type ReflectionProposal = DreamingCandidate & {
  source: "reflection"; projectKey: string; key: string; kind: "skill"; status: "new";
  title: string; detail: string; plan: string; verification: string[];
  edit: "trim" | "clause";
  citations: { backend: string; threadId: string; turnId: string }[];
  failures: number; retries: number; lastAt: number;
  file: string; digest: string; beforeBytes: number; afterBytes: number;
};

type ReflectionPorts = {
  now: number;
  isRegistered: (projectKey: string) => boolean;
  outcomes: (projectKey: string, now: number) => ReflectionOutcome[];
  sources: (templates: ReadonlySet<string>, needsRoom: boolean) => Promise<ReflectionSource[]>;
  suppressed?: (keys: string[]) => ReadonlySet<string>;
  reread: (file: string) => Promise<string | undefined>;
};

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const safeName = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name) && !sensitive(name);
const clauses = {
  context: "For delegated work, pass file paths, line ranges and a short summary instead of pasting entire files.",
  deadline: "Before starting another long step near a delegation deadline, report completed checks and the next unfinished step.",
  rework: "When retrying a failed handoff, include the unmet acceptance check and the last completed step so the next role can resume there.",
};
type Signal = keyof typeof clauses;
type Attempt = ReflectionOutcome & { signal?: Signal; retried?: boolean };

function attempts(rows: ReflectionOutcome[], now: number) {
  const unique = new Map<string, Attempt>();
  for (const row of rows.slice(0, 2048)) {
    const phase = taskPhase(row.status);
    if (!row.id || !row.roleId || !safeName(row.role) || unique.has(row.id)
      || !isAppServerBackendKind(row.backend) || sensitive(row.backend)
      || !validCitation(row.threadId) || !validCitation(row.turnId)
      || !Number.isSafeInteger(row.startedAt) || !Number.isSafeInteger(row.finishedAt)
      || row.startedAt < now - studyWindow || row.finishedAt < row.startedAt || row.finishedAt > now
      || (phase !== "done" && phase !== "failed")
      || (row.dispatch && taskPhase(row.dispatch) !== phase)) continue;
    // An HTTP timeout is not evidence that the task overran its deadline.
    const signal = phase === "done" ? undefined
      : row.status === "timeout" ? "deadline" : row.failure === "context" ? "context" : undefined;
    unique.set(row.id, { ...row, signal });
  }

  const ordered = [...unique.values()].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
  const byTask = new Map<string, Attempt>();
  for (const row of ordered) {
    if (row.task) byTask.set(row.task, row);
  }
  for (const row of ordered) {
    // Only the journal can identify an explicit retry. A foreach may
    // revisit an item position with different work in the same run.
    if (!row.run || !row.task || !row.retryTask) continue;
    const prior = byTask.get(row.retryTask);
    if (!prior?.run || prior.run === row.run || prior.roleId !== row.roleId
      || prior.finishedAt > row.startedAt || taskPhase(prior.status) !== "failed"
      || (!prior.signal && prior.failure)) continue;
    prior.retried = true;
    prior.signal ??= "rework";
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
    && new Set(group.map(row => JSON.stringify([row.backend, row.threadId]))).size >= 2
    && new Set(group.map(row => row.run ? JSON.stringify([row.run, row.node, row.item]) : row.parent ?? row.id)).size >= 2)
    .sort(([, a], [, b]) => b.length - a.length || b[0]!.finishedAt - a[0]!.finishedAt);
}

type Edit = { after: string; plan: string; identity: string; title: string };

/** Delete a repeated standalone instruction only within the same section.
 * Preserve all bytes outside the indicated lines, including CRLF and BOM. */
function trimDuplicate(text: string): Edit | undefined {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const seen = new Map<string, number>();
  const setext = /^(?:=+|-+)$/;
  let header = lines[0]?.trim() === "---";
  let fence = "";
  let best: { start: number; end: number; keep: number; bytes: number; identity: string } | undefined;
  for (let start = 0; start < lines.length; start++) {
    const line = lines[start]!;
    const value = line.trim();
    if (header) {
      if (start > 0 && value === "---") header = false;
      continue;
    }
    if (fence) {
      if (value.startsWith(fence) && !value.slice(fence.length).replaceAll(fence[0]!, "")) fence = "";
      continue;
    }
    fence = /^(\x60{3,}|~{3,})/.exec(value)?.[1] ?? "";
    if (fence || /^#/.test(value) || setext.test(value)) seen.clear();
    if (fence || !/^(?:[-*] )?\p{L}/u.test(line)) continue;
    let end = start + 1;
    while (end < lines.length && lines[end]!.trim() && !/^(?:[-*] |#|\s*(?:\x60{3,}|~{3,}))/.test(lines[end]!)) end++;
    // A Setext underline can be consumed as part of a multiline
    // paragraph. Neither the heading nor prior sections are candidates.
    if (lines.slice(start, end).some(part => setext.test(part.trim()))) {
      seen.clear();
      start = end - 1;
      continue;
    }
    // Some files repeat one long line verbatim without a paragraph break.
    if (end === start + 2 && lines[start + 1]!.trim() === value) end--;
    const block = lines.slice(start, end).join("");
    const key = block.trimEnd();
    const bytes = Buffer.byteLength(block);
    const nested = /^[-*] /.test(line) && /^\s+\S/.test(lines[end + 1] ?? "");
    if (!nested && bytes >= 200 && !/[<>{}|\x60]/.test(block)) {
      const keep = seen.get(key);
      if (keep === undefined) seen.set(key, start);
      else if (!best || bytes > best.bytes) best = { start, end, keep, bytes, identity: hash(key) };
    }
    start = end - 1;
  }
  if (!best) return;
  const { start, end, keep, bytes, identity } = best;
  lines.splice(start, end - start);
  const range = (index: number) => end - start === 1 ? `line ${index + 1}` : `lines ${index + 1}–${index + end - start}`;
  return {
    identity, after: lines.join(""), title: "Trim a duplicate instruction",
    plan: `Keep ${range(keep)}. Delete the identical instruction at ${range(start)} (−${bytes} bytes).`,
  };
}

function handoff(source: ReflectionSource, signal: Signal): Edit | undefined {
  const { text, headroom } = source;
  const clause = clauses[signal];
  const root = source.file === "AGENTS.md";
  if ((root && headroom === undefined) || text.includes(clause)
    || /^## Delegated work\s*$/m.test(text)) return;
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const patch = (text.endsWith("\n") ? "" : newline) + newline + "## Delegated work" + newline + newline + clause + newline;
  if (root && Buffer.byteLength(patch) > headroom!) return;
  if (Buffer.byteLength(text + patch) > (root ? 24 : 64) * 1024) return;
  const scope = root ? "For threads loading AGENTS.md" : "After confirming both roles load this repository template";
  return {
    identity: signal, after: text + patch, title: `Review recurring ${signal} failures across roles`,
    plan: `${scope}, append at EOF (+${Buffer.byteLength(patch)} bytes).\n+ ## Delegated work\n+\n+ ${clause}`,
  };
}

function proposal(projectKey: string, source: ReflectionSource, edit: Edit,
  evidence: Attempt[], runs: number): ReflectionProposal {
  const { file, text } = source;
  const beforeBytes = Buffer.byteLength(text);
  const afterBytes = Buffer.byteLength(edit.after);
  const digest = hash(text);
  const roles = new Set<string>();
  const citations: ReflectionProposal["citations"] = [];
  const examples: string[] = [];
  for (const row of evidence) {
    if (roles.has(row.roleId)) continue;
    roles.add(row.roleId);
    const { backend, threadId, turnId } = row;
    citations.push({ backend, threadId, turnId });
    examples.push(`${row.role} at ${new Date(row.finishedAt).toISOString()} #${hash(row.id)}`);
    if (citations.length === 3) break;
  }
  const retries = evidence.filter(row => row.retried).length;
  const summary = evidence.length
    ? `${evidence.length} ${evidence[0]!.signal} incidents in ${runs} sampled handoffs over 7 days, ${retries} likely retries. ${examples.join(", ")}.`
    : "Repeated guidance in the current file.";
  const over = file === "AGENTS.md" && afterBytes > 24 * 1024;
  const slug = hash(JSON.stringify([projectKey, file, edit.identity]));
  return {
    source: "reflection", projectKey, key: "reflection-" + slug, slug, kind: "skill", status: "new",
    file, digest, beforeBytes, afterBytes, citations, edit: afterBytes < beforeBytes ? "trim" : "clause", title: edit.title + " · " + file,
    detail: `${file} @ ${digest} · ${beforeBytes} → ${afterBytes} bytes. ${summary}${over ? " The result still exceeds 24 KiB. Further trimming is required." : ""}`,
    plan: `Review only. ${edit.plan}`,
    verification: [
      `Confirm ${file} still matches SHA-256 prefix ${digest} and review the surrounding instructions.`,
      "Preserve all safety rules, approvals and template variables. Dismiss if the scope or wording differs.",
      file === "AGENTS.md"
        ? "Check root and nested instruction limits. Run pnpm lint:agent-instructions where available before adoption."
        : "Verify front matter, references and any variables against the original file.",
    ],
    failures: evidence.length, retries, runs, lastAt: evidence.reduce((latest, row) => Math.max(latest, row.finishedAt), 0) || source.modifiedAt || 0, tokens: 0, micros: 0,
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
  const versions = new Map<string, string>();
  for (const { template, templateVersion } of rows) {
    if (!template || !safeName(template) || !templateVersion || templates.has(template)) continue;
    templates.add(template);
    versions.set(template, templateVersion);
    if (templates.size === 8) break;
  }
  const sources = await ports.sources(templates, groups.length > 0);
  if (!ports.isRegistered(projectKey)) return [];
  const candidates: ReflectionProposal[] = [];
  const targets = new Map<string, ReflectionSource>();
  for (const source of sources.slice(0, 25)) {
    const { file, text } = source;
    if (!text.trim() || text.includes("\0") || Buffer.byteLength(text) > 65536) continue;
    const skill = /^\.agents\/skills\/([a-z0-9-]+)\/SKILL\.md$/.exec(file)?.[1];
    const prompt = /^\.agents\/prompts\/([a-z0-9_.-]+)\.md$/.exec(file)?.[1];
    if (file !== "AGENTS.md" && !(skill && safeName(skill)) && !(prompt && templates.has(prompt))) continue;
    if (prompt && versions.get(prompt) !== createHash("sha256").update(text).digest("hex")) continue;
    const trim = trimDuplicate(text);
    if (trim) candidates.push(proposal(projectKey, source, trim, [], 0));
    if (!skill) targets.set(file, source);
  }

  for (const [signal, group] of groups) {
    const name = group[0]!.template;
    // Do not transfer failures across a rebind or a file revision.
    const shared = name && group.every(row => row.template === name && row.templateVersion === versions.get(name))
      ? targets.get(`.agents/prompts/${name}.md`) : undefined;
    const target = shared ?? targets.get("AGENTS.md");
    if (!target) continue;
    const edit = handoff(target, signal);
    if (edit) candidates.push(proposal(projectKey, target, edit, group, rows.length));
  }

  candidates.sort((a, b) => b.failures - a.failures || b.retries - a.retries
    || (b.beforeBytes - b.afterBytes) - (a.beforeBytes - a.afterBytes) || a.file.localeCompare(b.file));
  const results: ReflectionProposal[] = [];
  if (!candidates.length) return [];
  const suppressed = ports.suppressed?.(candidates.map(card => card.key));
  const selected = new Set<string>();
  for (const card of candidates) {
    if (suppressed?.has(card.key) || selected.has(card.file)) continue;
    selected.add(card.file);
    if (selected.size > 2) break;
    const live = await ports.reread(card.file);
    if (!ports.isRegistered(projectKey)) return [];
    if (live !== undefined && hash(live) === card.digest) results.push(card);
  }
  return results;
}
