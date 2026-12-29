import { createHash } from "node:crypto";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadReviewItem } from "@pwragent/shared/contracts/thread-reviews";
import type { CorrectionCluster, CorrectionRule } from "@pwragent/shared/dreaming-corrections";
import { studyWindow } from "./dreaming-study";

type Source = { backend: string; threadId: string; project: string; repo?: boolean };
type Signal = Source & {
  id: string; at: number; rule: CorrectionRule; kind: "redirect" | "rerun" | "declined";
};

export function sensitive(text: string) {
  return /(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA|ASIA[A-Z0-9]|-----BEGIN|bearer\s|password|passwd|secret|credential|api[ _-]?key|token\b|https?:|@|[a-z0-9_+/=-]{32})/i.test(text);
}

// Project only short imperative clauses into a fixed vocabulary. A transcript,
// arbitrary identifier, command argument or model-generated text is never a draft.
const vocabulary = new Set(`a an the and or of in on with by for to after before without when only instead rather than
  all any new changed current existing every each first last this that always never do not use prefer avoid run rerun
  check verify test tests testing unit integration property e2e targeted focused full suite lint typecheck build
  push pushing commit committing merge merging publish publishing opening changes review reviews pr prs pull request requests
  pnpm npm yarn bun npx node deno vitest jest pytest playwright tsc oxlint eslint prettier git status diff log
  add include update read write edit files file docs documentation instructions skills skill agent agents prompt template
  ask approval permission confirmation wait report show explain summarize results failures errors warnings examples
  screenshots screenshot capture light dark mode macos linux windows vm host local remote ci github actions
  format formatting code style types typescript javascript python rust cargo go bash shell scripts script tools commands
  output logs links citations sources evidence paths absolute relative short concise comments title description
  production branches branch main worktree checkout workspace project repository repo commits changes patches patch
  fix fixes apply run running install dependencies lockfile package manager rg grep search find cat sed head tail
  sqlite database migrations schema data queries query sql parameters prepared statements transactions
  skip retries timeouts failed failing passing pass fail fast checks clean staged unstaged deployment deploy
  create start new threads thread visible drafts draft messages message send sending responses response markdown
  ui renderer desktop app snapshots snapshot changes making edits modifying reading writing saving deleting
  from it is are as at into then if available required complete successful using default direct directly`.split(/\s+/));

// A conditional, question or second sentence can reverse the imperative.
// Only mine an unambiguous, self-contained directive. Persist its slots,
// never the source string, punctuation, wrapper or trailing context.
export function correctionRule(text: string, corroborated = false): CorrectionRule | undefined {
  if (typeof text !== "string" || text.length > 1024 || sensitive(text)) return;
  const clause = text.toLowerCase().replaceAll("’", "'").replaceAll("`", "").trim()
    .replace(/[.!]$/, "").replace(/\s+/g, " ");
  if (!corroborated && !/^(?:no|wrong|actually|incorrect|instead|correction)\b|\b(?:always|never|do not|don't|instead|rather than|avoid|prefer|rerun|re-run)\b/.test(clause)) return;
  const directive = clause.replace(/^(?:no|wrong|actually|incorrect|please|instead|correction)\b[,: -]*/, "")
    .replace(/^please /, "").replace(/^don't /, "do not ").replace(/^re-run /, "rerun ")
    .replace(", not ", " instead of ").replace(" rather than ", " instead of ");
  const match = /^(?:(always|never|do not) )?(use|prefer|avoid|run|rerun|check|verify|test|ask|add|include|update|read|write|edit|push|commit|merge|publish|skip|create|send|format|capture|wait|report|show|explain|summarize|start|install|apply|deploy) (.+)$/.exec(directive);
  if (!match || directive.length > 100) return;
  const [, qualifier, action, subject] = match;
  if (subject!.split(" ").some(word => !vocabulary.has(word) || /^(?:never|not|if|always)$/.test(word))) return;
  return { policy: qualifier && qualifier !== "always" ? "forbid" : "require", action: action!, subject: subject! };
}

// Render from the policy fields. Keep the verb and object distinct even for
// very short inputs ("Use pnpm") which could otherwise survive verbatim.
export function draftRule(rule: CorrectionRule) {
  const { action, subject, policy } = rule;
  const parsed = correctionRule(action + " " + subject, true);
  if (!parsed || parsed.action !== action || parsed.subject !== subject || !["require", "forbid"].includes(policy)) return;
  const temporal = /^(.+) (before|after) (.+)$/.exec(subject);
  const verb = policy === "forbid" ? "do not " + action : action;
  if (temporal) {
    const when = temporal[2] === "before" ? "Before" : "After";
    return when + " " + temporal[3] + ", " + verb + " " + temporal[1] + ".";
  }
  const replacement = /^(.+) instead of (.+)$/.exec(subject);
  if (replacement) return "Instead of " + replacement[2] + ", " + verb + " " + replacement[1] + ".";
  return (policy === "forbid" ? "Do not **" + action : "**" + action[0]!.toUpperCase() + action.slice(1)) + "** " + subject + ".";
}

export function validCitation(id: string) {
  return /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)
    || (/^[\w.-]{1,96}$/.test(id) && !sensitive(id));
}

function recent(at: number, now: number) {
  return at >= now - studyWindow && at <= now;
}

export function correctionSignals(source: Source, entries: AppServerThreadEntry[], reviews: ThreadReviewItem[], now: number) {
  const rows: Signal[] = [];
  let replied = false;
  let pending: Signal | undefined;
  let needsRerun = false;
  let previous = new Set<string>();
  let tools = new Set<string>();
  for (const entry of entries.slice(-128)) {
    const at = entry.startedAtMs ?? entry.createdAt ?? entry.turn?.startedAt ?? NaN;
    if (!recent(at, now)) continue;
    if (entry.type === "activity") {
      for (const detail of entry.details.slice(0, 16)) {
        const command = detail.command?.displayCommand ?? detail.label;
        if (!command || command.length > 512 || detail.kind !== "command") continue;
        if (pending && previous.has(command)) {
          pending.kind = "rerun";
          if (needsRerun) rows.push(pending);
          pending = undefined;
        }
        tools.add(command);
      }
    } else if (entry.type === "message") {
      if (entry.role === "assistant") {
        replied = true;
        continue;
      }
      previous = tools;
      tools = new Set();
      pending = undefined;
      if (replied && (!entry.origin || entry.origin.kind === "messaging")) {
        const explicit = correctionRule(entry.text);
        const rule = explicit ?? (previous.size ? correctionRule(entry.text, true) : undefined);
        needsRerun = !explicit;
        if (rule) {
          pending = { ...source, id: "message:" + entry.id, at, rule, kind: "redirect" };
          if (!needsRerun) rows.push(pending);
        }
      }
      replied = false;
    }
  }
  for (const item of reviews) {
    const at = item.resolution?.at ?? item.updatedAt;
    if (item.status !== "declined" || item.resolution?.actor !== "user" || !recent(at, now)) continue;
    // Only the rationale states the desired behavior. A declined title
    // can describe precisely the opposite of the operator's intent.
    const rule = correctionRule(item.resolution?.note ?? "", true);
    if (rule) rows.push({ ...source, id: "review:" + item.id, at, rule, kind: "declined" });
  }
  return rows;
}

function correctionKey(project: string, rule: CorrectionRule) {
  return "correction-" + createHash("sha256").update(JSON.stringify([project, rule])).digest("hex");
}

export function clusterCorrections(rows: Signal[], now: number,
  prior?: (keys: string[]) => ReadonlySet<string>): CorrectionCluster[] {
  const groups = new Map<string, { cluster: CorrectionCluster; threads: Set<string> }>();
  const seen = new Set<string>();
  for (const row of rows) {
    const { backend, threadId, rule, project } = row;
    if (!recent(row.at, now) || !validCitation(threadId) || sensitive(backend)) continue;
    const thread = backend + ":" + threadId;
    const event = thread + ":" + row.id;
    if (seen.has(event)) continue;
    seen.add(event);
    const key = correctionKey(project, rule);
    let group = groups.get(key);
    if (!group) {
      group = { threads: new Set(), cluster: { source: "correction", key, rule, runs: 0, reruns: 0,
        declined: 0, citations: [], repo: !!row.repo } };
      groups.set(key, group);
    }
    const { cluster, threads } = group;
    cluster.runs++;
    if (row.kind === "rerun") cluster.reruns++;
    if (row.kind === "declined") cluster.declined++;
    if (!threads.has(thread)) cluster.citations.push({ backend, threadId });
    threads.add(thread);
  }
  const result = [];
  for (const { cluster, threads } of groups.values()) {
    if (threads.size < 2) continue;
    cluster.citations = cluster.citations.sort((a, b) => a.threadId.localeCompare(b.threadId)
      || a.backend.localeCompare(b.backend)).slice(0, 4);
    result.push(cluster);
  }
  const suppressed = prior?.(result.map(cluster => cluster.key));
  return result.filter(cluster => !suppressed?.has(cluster.key))
    .sort((a, b) => b.runs - a.runs || a.key.localeCompare(b.key));
}

/** Only a profile scan can join identical rule slots across registered
 * projects. Never select a repository as the destination of a shared rule. */
export function correctionReport(rows: Signal[], now: number, registered: ReadonlySet<string>,
  outcomes: (keys: string[]) => { key: string; status: string; at: number }[]) {
  const shared = "profile:registered";
  const keys = new Set<string>();
  const seen = new Set<string>();
  const events = [];
  for (const row of rows) {
    if (!recent(row.at, now) || !validCitation(row.threadId) || sensitive(row.backend)) continue;
    const draft = draftRule(row.rule);
    if (!draft) continue;
    const id = JSON.stringify([row.backend, row.threadId, row.id]);
    if (seen.has(id)) continue;
    seen.add(id);
    const local = correctionKey(row.project, row.rule);
    const common = registered.has(row.project) ? correctionKey(shared, row.rule) : undefined;
    keys.add(local);
    if (common) keys.add(common);
    events.push({ row, local, common, draft });
  }
  const prior = new Map<string, { status: string; at: number }>();
  for (const result of outcomes([...keys])) {
    if ((prior.get(result.key)?.at ?? -1) < result.at) prior.set(result.key, result);
  }
  const active: Signal[] = [];
  const repeated = new Map<string, { slug: string; runs: number }>();
  const eligible = new Map<string, Set<string>>();
  for (const { row, local, common, draft } of events) {
    const history = prior.get(local) ?? (common ? prior.get(common) : undefined);
    if (history) {
      if (history.status === "adopted" && row.at > history.at) {
        const key = prior.has(local) ? local : common!;
        const repeat = repeated.get(key) ?? { slug: "Repeated after adoption · " + draft.replaceAll("**", ""), runs: 0 };
        repeat.runs++;
        repeated.set(key, repeat);
      }
      continue;
    }
    if (common) {
      const included = eligible.get(common) ?? new Set<string>();
      included.add(row.project);
      eligible.set(common, included);
    }
    active.push(row);
  }
  const projected = active.map(row => {
    if (!registered.has(row.project) || (eligible.get(correctionKey(shared, row.rule))?.size ?? 0) < 2) return row;
    return { ...row, project: shared, repo: false };
  });
  const corrections = clusterCorrections(projected, now);
  for (const item of corrections) {
    const scopes = eligible.get(item.key);
    if (scopes) item.projectCount = scopes.size;
  }
  const recurrences = [...repeated.values()].sort((a, b) => b.runs - a.runs || a.slug.localeCompare(b.slug))
    .map(r => ({ source: "correction", ...r, tokens: 0, micros: 0 }));
  return { corrections, recurrences };
}
