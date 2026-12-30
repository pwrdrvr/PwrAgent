import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { sanitizeProjectDisplayName } from "@pwragent/shared/connect-display-labels";
import {
  buildThreadIdentityKey, isNavigationThreadRunning, type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl, isThreadLinkId, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ConnectFactoryBoardRow as Row } from "@pwragent/shared/contracts/pwf3-registry";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import type { FactoryRun, FactoryRunBlockerKind } from "@pwragent/shared/factory-autopilot";
import { BUILTIN_PR_LATE_WORKFLOW_ID, factoryLocalHold, type FactoryWorkflowRun } from "@pwragent/shared/factory-workflow";
import { currentFactoryBoardSource, type FactoryBoardSource } from "../factory/factory-board-checks";
import { isFactoryProjectTracked } from "../factory/factory-local-authority";
import { opaqueConnectProjectKey } from "./connect-inventory";

type Project = { key: string; label: string; rows: Row[]; partial?: boolean };
type Visible = { thread: NavigationThreadSummary; project: Project };
const priority = { needs_you: 0, failed: 1, held: 2, paused: 3, not_checking: 4, unknown: 5, working: 6, quiet: 7, recent: 8 };
const number = (n?: number) => n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
const safeId = (id: string) => isThreadLinkId(id) && !/[\p{Cc}\p{Cf}\uD800-\uDFFF]/u.test(id);
const ref = (thread: NavigationThreadSummary) => ({ backend: thread.source, threadId: thread.id });

// Only the local Directories row proves visibility. Do not expand aliases,
// match titles or infer a new project from a run's path, a card or a peer.
function visibility(index: NavigationQueryIndex) {
  const projects = new Map<string, Project>();
  const seen = new Set<string>();
  const homes = new Map<string, string | undefined>();
  for (const dir of index.directories ?? []) {
    if (dir.kind !== "directory") continue;
    if (seen.has(dir.key)) {
      projects.delete(dir.key);
      continue;
    }
    seen.add(dir.key);
    if (dir.localAvailability || dir.peerProject || !dir.path || dir.key !== "directory:" + canonicalizeNavigationPath(dir.path)) continue;
    const label = sanitizeProjectDisplayName(dir.label, { projectKey: dir.key }) ?? "Factory project";
    projects.set(dir.key, { key: dir.key, label, rows: [] });
    for (const id of dir.threadKeys ?? []) homes.set(id, homes.has(id) ? undefined : dir.key);
  }
  const threads = new Map<string, Visible>();
  seen.clear();
  for (const thread of index.threads) {
    if (thread.federation || !safeId(thread.id)) continue;
    const id = buildThreadIdentityKey(thread.source, thread.id);
    if (seen.has(id)) {
      threads.delete(id);
      continue;
    }
    seen.add(id);
    if (thread.archivedAt !== undefined || thread.settledAt !== undefined) continue;
    const home = thread.homeProject?.directoryKey ?? thread.checkoutProject?.key ?? homes.get(id);
    const project = home && projects.get(home);
    if (!project || (thread.checkoutProject && thread.checkoutProject.key !== home)
      || (homes.has(id) && homes.get(id) !== home)) continue;
    threads.set(id, { thread, project });
  }
  return { projects, threads };
}

const steps: Record<string, string> = {
  investigate: "Investigate", review: "Review", repair: "Repair", verify: "Verify", open_pr: "Open pull request",
  commit: "Commit", push: "Push", implement: "Implement", audit: "Audit", ux: "UX review",
};

function workflow(run: FactoryWorkflowRun, thread: NavigationThreadSummary, now: number, source?: FactoryBoardSource): Row {
  const hold = factoryLocalHold(run, now);
  const row: Row = {
    kind: "workflow", state: "recent", thread: ref(thread), updatedAt: number(run.updatedAt),
    title: run.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID ? "PR Late" : "Factory workflow",
    steps: run.log?.slice(-8).map(entry => Object.hasOwn(steps, entry.stepId) ? steps[entry.stepId]! : "Workflow step"),
  };
  if (hold) return { ...row, state: hold.stepId ? "held" : "paused", until: number(hold.until),
    detail: !hold.stepId ? "Autopilot paused." : /budget|daily limit|spending limit/iu.test(hold.reason ?? "")
      ? "Waiting for budget." : "Workflow step on hold." };
  if (run.running?.quotaHold) return { ...row, state: "held", detail: "Waiting for quota." };
  if (run.running?.uxHold) return { ...row, state: "held", detail: "Waiting for UX review." };
  if (run.running) {
    if (run.running.turnId?.startsWith("pending:") || (!run.running.turnId && run.running.claim)) {
      return { ...row, state: "held", detail: "Dispatch pending." };
    }
    return run.running.turnId && isNavigationThreadRunning(thread) && source?.activeTurnId(ref(thread)) === run.running.turnId
      ? { ...row, state: "working" }
      : { ...row, state: "unknown", partial: true, detail: "Waiting for confirmation from the work thread." };
  }
  if (run.failed) return { ...row, state: "failed", detail: "Check the failed step on this computer." };
  return row;
}

const blockers: Record<FactoryRunBlockerKind, string> = {
  checks_failed: "Checks failed.", review_blocked: "Waiting for review.", round_cap: "Review limit reached.",
  seats_needed: "Reviewer needed.", spec_approval: "Specification needs approval.", triage_human: "Triage needs input.",
  spend_cap: "Waiting for budget.", concurrency_cap: "Waiting for capacity.", merge_hold: "Merge on hold.",
  hands_off: "Autopilot paused.", forge_paused: "Forge polling paused.", head_moved: "The branch changed.",
  verifier_failed: "Verification failed.", enqueue_failed: "Queueing failed.", dispatch_failed: "Dispatch failed.",
  reverted: "Change reverted.",
};

function autopilot(run: FactoryRun, project: Project, threads: Map<string, Visible>, now: number): Row | undefined {
  if (run.projectKey !== project.key || run.status === "cancelled" || run.status === "taken_over") return;
  const role = run.activeRole?.toLowerCase();
  const current = role && Object.hasOwn(run.threads, role) ? run.threads[role as keyof FactoryRun["threads"]] : undefined;
  const refs = new Set([run.linkedThread?.threadRef, ...Object.values(run.threads)].filter(Boolean));
  const link = role ? current : refs.size === 1 ? [...refs][0] : undefined;
  const parsed = link && parseThreadUrl(link);
  const local = parsed && parsed.backend && !parsed.instanceId && !parsed.profile && !parsed.messageId
    && buildThreadUrl(parsed) === link ? threads.get(buildThreadIdentityKey(parsed.backend, parsed.threadId)) : undefined;
  if (refs.size && (!role || current) && local?.project !== project) {
    if (run.status !== "completed") project.partial = true;
    return;
  }
  const pr = number(run.prNumber);
  const row: Row = { kind: "autopilot", state: "recent", updatedAt: number(run.updatedAt),
    title: pr ? "Pull request #" + pr : "Autopilot", thread: local && ref(local.thread) };
  if (run.status === "completed") return row;
  const detail = run.blockerKind && Object.hasOwn(blockers, run.blockerKind) ? blockers[run.blockerKind] : undefined;
  if (run.status === "needs_you") return { ...row, state: "needs_you", detail: detail ?? "Review this run on the owner." };
  const until = number(run.snoozedUntil);
  if (run.status === "paused" || (until && until > now)) return { ...row, state: "paused", detail: detail ?? "Autopilot paused.",
    until: until && until > now ? until : undefined };
  if (detail || run.status === "waiting") return { ...row, state: "held", detail: detail ?? "Waiting for Autopilot." };
  return local && isNavigationThreadRunning(local.thread) ? { ...row, state: "working" }
    : { ...row, state: "unknown", partial: true, detail: "Autopilot activity is unconfirmed." };
}

function addNotices(cards: readonly ThreadTodo[], { projects, threads }: ReturnType<typeof visibility>) {
  const seen = new Set<string>();
  const duplicate = new Set<string>();
  for (const card of cards) {
    if (seen.has(card.id)) duplicate.add(card.id);
    seen.add(card.id);
  }
  for (const card of cards) {
    if (card.status !== "open" || card.kind !== "reminder" || card.action || card.targetProject || card.federationTarget
      || card.id.startsWith("remote-todo:")
      || !card.dependencyId?.startsWith("factory-notice:") || !card.sourceProject) continue;
    const project = projects.get(card.sourceProject.key);
    if (!project) continue;
    const summary = card.backend === "codex" && card.threadId === project.key;
    const owner = threads.get(buildThreadIdentityKey(card.backend, card.threadId));
    if (!summary && owner?.project !== project) continue;
    const target = !summary && owner && safeId(card.id) && !duplicate.has(card.id) ? ref(owner.thread) : undefined;
    project.rows.push({ kind: "notice", state: "needs_you", updatedAt: number(card.updatedAt),
      title: card.dependencyId.startsWith("factory-notice:factory-revert-") ? "Reverted change"
        : card.dependencyId.startsWith("factory-notice:factory-merged-") ? "Merged pull request" : "Factory notice",
      detail: target ? "Review the open Inbox item." : "Review this notice on the owner.",
      ...(target && { thread: target, todoId: card.id }) });
  }
}

const backlogDetail = {
  capacity: "Waiting for capacity or placement.", harness: "Waiting for a harness.", dependency: "Waiting for dependencies.",
  review: "Review this item on the owner.", dispatch: "Waiting for dispatch.", ownership: "Existing work blocks dispatch.",
  deferred: "Work deferred.", pending: "Task activity is unconfirmed.",
};

function summarize(project: Project, source: FactoryBoardSource, lease: string | undefined,
  config: ReturnType<FactoryBoardSource["config"]>, now: number, tracked: boolean): Row {
  const { key, label, rows } = project;
  const result: Row = { kind: "project", title: label, state: "unknown" };
  const unavailable = (state: Row["state"], detail: string): Row => ({ ...result, state, detail, partial: true });
  if (!lease) return unavailable("not_checking", "This computer does not hold the Factory lease.");
  const assignment = config.workflowLibrary?.assignments[key];
  const delivery = source.delivery(key);
  const inventory = tracked && (config.projectPolicies?.[key]?.autopilotMode !== "off" || !delivery?.enrolled);
  const launch = tracked && assignment?.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID && assignment.automation?.mode === "live";
  const channels = [
    ...(inventory ? ["inventory" as const] : []),
    ...(delivery?.enrolled ? ["delivery" as const] : []),
    ...(launch ? ["launch" as const] : []),
  ];
  const checks = channels.map(channel => source.checks.read(key, channel, lease));
  const ages = checks.map(check => number(check?.successAt) !== undefined ? number(now - check!.successAt!) : undefined);
  if (ages.length && ages.every(age => age !== undefined)) result.checkedAgoMs = Math.max(...ages);
  // An unavailable inventory or launch check affects the summary, not the
  // independently confirmed requests from a live delivery sweep.
  const i = channels.indexOf("delivery");
  const backlog = checks[i];
  if (delivery?.mode === "live" && backlog && ages[i] !== undefined && ages[i] < 3 * backlog.interval) {
    for (const item of backlog.backlog ?? []) {
      rows.push({ kind: "backlog", title: "Backlog", state: item.state, detail: backlogDetail[item.category],
        updatedAt: number(item.updatedAt), partial: item.state === "unknown" || undefined });
    }
  }
  if (assignment?.automation?.paused || delivery?.enrolled && delivery.mode === "dry_run"
    || inventory && !source.polling(key) || checks.some(check => check?.state === "paused")) {
    return unavailable("paused", "A Factory scheduler is paused.");
  }
  if (!channels.length || checks.some(check => check?.state === "not_checking")) {
    return unavailable("not_checking", "This computer is not checking this project.");
  }
  if (checks.some(check => check?.state === "failed")) return unavailable("failed", "A Factory check failed.");
  for (const [i, check] of checks.entries()) {
    if (!check || check.state === "unknown" || ages[i] === undefined) return unavailable("unknown", "Check coverage is incomplete.");
    if (!(ages[i]! < 3 * check.interval)) return unavailable("unknown", "The last successful check is stale.");
    if (check.partial) project.partial = true;
  }
  const active = rows.filter(row => row.state !== "recent").sort(compare)[0];
  const partial = project.partial || rows.some(row => row.partial);
  if (active) return { ...result, state: active.state, detail: active.detail, partial: partial || undefined };
  if (partial || checks.some(check => check?.state !== "clear")) return unavailable("unknown", "Some Factory work is unconfirmed.");
  return { ...result, state: "quiet" };
}

function compare(a: Row, b: Row) {
  return priority[a.state] - priority[b.state] || Number(a.kind === "project") - Number(b.kind === "project")
    || (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
}

/** The caller supplies the already authorized local inventory and open Inbox.
 * Only bounded indexed reads for matching projects. No discovery or refresh. */
export function factoryBoard(index: NavigationQueryIndex, cards: readonly ThreadTodo[], runs: readonly FactoryWorkflowRun[], now: number) {
  const source = currentFactoryBoardSource();
  const { projects, threads } = visibility(index);
  addNotices(cards, { projects, threads });
  for (const run of runs.slice(0, 100)) {
    const owner = threads.get(buildThreadIdentityKey(run.backend, run.threadId));
    if (!owner || run.running?.claim && run.running.claim.projectKey !== owner.project.key) continue;
    owner.project.rows.push(workflow(run, owner.thread, now, source));
  }

  const rows: Row[] = [];
  const config = source?.config();
  const lease = source?.lease();
  let capped = runs.length > 100 || index.coverage?.state !== "complete" || !source || source.checks.enrollmentPartial;
  let remaining = 100;
  let reads = 0;
  for (const project of projects.values()) {
    const { key, label } = project;
    const tracked = isFactoryProjectTracked(key, config);
    if (!tracked && !project.rows.length && !source?.checks.hasDelivery(key)) continue;
    const place = { projectKey: opaqueConnectProjectKey(key), project: label };
    let summary: Row = { kind: "project", title: label, state: "unknown", partial: true, detail: "Factory status is unavailable." };
    if (source && config && reads++ < 32) {
      try {
        if (lease && tracked && remaining > 0) {
          const current = source.runs(key, remaining + 1);
          if (current.length > remaining) capped = true;
          for (const run of current.slice(0, remaining)) {
            const row = autopilot(run, project, threads, now);
            if (row) project.rows.push(row);
          }
          remaining -= Math.min(current.length, remaining);
        } else if (lease && tracked) capped = true;
        summary = summarize(project, source, lease, config, now, tracked);
      } catch {
        project.partial = true;
      }
    } else capped = true;
    for (const row of project.rows) rows.push({ ...row, ...place });
    rows.push({ ...summary, ...place });
  }
  if (capped) {
    for (const row of rows) {
      if (row.kind !== "project") continue;
      row.partial = true;
      if (row.state === "quiet") {
        row.state = "unknown";
        row.detail = "Factory coverage is incomplete.";
      }
    }
  }
  // PWF3 treats a missing key and a present invalid value differently.
  // These are newly projected records. Never mutate the inventory or a run.
  for (const row of rows) {
    for (const key of Object.keys(row) as (keyof Row)[]) if (row[key] === undefined) delete row[key];
  }
  return { rows: rows.sort(compare), total: rows.length + Number(capped) };
}
