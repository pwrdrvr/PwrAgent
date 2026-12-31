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
import { hasFactoryLaunchGrant, isFactoryProjectTracked } from "../factory/factory-local-authority";
import { connectFactoryBudgetHolds } from "./connect-factory-hold";
import { boundedText, opaqueConnectProjectKey } from "./connect-inventory";

type Project = { key: string; label: string; rows: Row[]; partial?: boolean; empty: boolean };
type Visible = { thread: NavigationThreadSummary; key: string };
const PROJECT_LIMIT = 100;
const NOTICE_LIMIT = 100;
const ROW_LIMIT = 200;
const READ_LIMIT = 32;
const priority = { needs_you: 0, failed: 1, held: 2, paused: 3, not_checking: 4, unknown: 5, working: 6, queued: 7, quiet: 8, recent: 9 };
const number = (n?: number) => n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
const safeId = (id: string) => isThreadLinkId(id) && !/[\p{Cc}\p{Cf}\uD800-\uDFFF]/u.test(id);
const ref = (thread: NavigationThreadSummary) => ({ backend: thread.source, threadId: thread.id });
type LiveInputs = {
  input(thread: ReturnType<typeof ref>): boolean;
  questions: ReadonlySet<string>;
  ready: boolean;
};

function operatorWait(index: NavigationQueryIndex, thread: NavigationThreadSummary, live?: LiveInputs) {
  const id = buildThreadIdentityKey(thread.source, thread.id);
  const input = live ? live.input(ref(thread)) : index.inputRequestThreadKeys?.has(id)
    || index.approvalRequestThreadKeys?.has(id) || index.userInputRequestThreadKeys?.has(id);
  if (input) return "Open the work thread to review the pending decision.";
  if (thread.hasOpenQuestion || (live?.questions ?? index.openQuestionThreadKeys)?.has(id)) {
    return "Open the work thread to answer the question.";
  }
}

// Walk the authorized index, but retain identity proofs only for bounded
// candidates. Check collisions through the end, including outside the page.
function visibleThreads(index: NavigationQueryIndex, wanted: ReadonlySet<string>) {
  const threads = new Map<string, Visible>();
  if (!wanted.size) return threads;
  const homes = new Map<string, string | undefined>();
  for (const dir of index.directories ?? []) {
    if (dir.kind !== "directory" || dir.localAvailability || dir.peerProject || !dir.path) continue;
    for (const id of dir.threadKeys ?? []) {
      if (wanted.has(id)) homes.set(id, homes.has(id) ? undefined : dir.key);
    }
  }
  const seen = new Set<string>();
  for (const thread of index.threads) {
    if (thread.federation || !safeId(thread.id)) continue;
    const id = buildThreadIdentityKey(thread.source, thread.id);
    if (!wanted.has(id)) continue;
    if (seen.has(id)) {
      threads.delete(id);
      continue;
    }
    seen.add(id);
    if (thread.archivedAt !== undefined || thread.settledAt !== undefined) continue;
    const home = thread.homeProject?.directoryKey ?? thread.checkoutProject?.key ?? homes.get(id);
    if (!home || (thread.checkoutProject && thread.checkoutProject.key !== home)
      || (homes.has(id) && homes.get(id) !== home)) continue;
    threads.set(id, { thread, key: home });
  }
  return threads;
}

// Reserve space for at most one project per selected workflow and notice
// in addition to the ordinary project window. Never infer a project from
// a run's path, a label, an alias or a mounted peer.
function visibleProjects(index: NavigationQueryIndex, named: ReadonlySet<string>, source: FactoryBoardSource | undefined,
  config: ReturnType<FactoryBoardSource["config"]> | undefined, lease: string | undefined) {
  const projects = new Map<string, Project>();
  let ordinary = 0;
  let overflow = false;
  for (const dir of index.directories ?? []) {
    if (dir.kind !== "directory" || dir.localAvailability || dir.peerProject || !dir.path
      || dir.key !== "directory:" + canonicalizeNavigationPath(dir.path)) continue;
    if (!named.has(dir.key) && !source?.checks.hasDelivery(dir.key)) {
      if (!isFactoryProjectTracked(dir.key, config)) continue;
      if (ordinary++ >= PROJECT_LIMIT) {
        overflow = true;
        continue;
      }
    }
    const label = sanitizeProjectDisplayName(dir.label, { projectKey: dir.key }) ?? "Factory project";
    projects.set(dir.key, { key: dir.key, label, rows: [], empty: dir.threadKeys?.length === 0 });
  }
  const seen = new Set<string>();
  for (const dir of index.directories ?? []) {
    if (dir.kind !== "directory" || !projects.has(dir.key)) continue;
    if (seen.has(dir.key)) projects.delete(dir.key);
    seen.add(dir.key);
  }
  // Delivery enrollment is itself bounded. Spend the indexed-read budget
  // first on confirmed operator requests, even for a late directory.
  const rank = (project: Project) => source?.checks.read(project.key, "delivery", lease)?.backlog
    ?.some(item => item.state === "needs_you") ? 0 : named.has(project.key) ? 1 : 2;
  const ordered = [...projects.values()].sort((a, b) => rank(a) - rank(b));
  return { projects, ordered, overflow };
}

// A directory's navigation group alone can omit a linked checkout. A
// conflicting or incomplete local link can veto idle, never establish access.
function checkEmptyProjects(index: NavigationQueryIndex, projects: Map<string, Project>) {
  function occupied(key?: string) {
    const project = key && projects.get(key);
    if (project) project.empty = false;
  }
  for (const thread of index.threads) {
    if (thread.federation) continue;
    occupied(thread.homeProject?.directoryKey);
    occupied(thread.checkoutProject?.key);
    occupied(thread.projectKey);
    for (const dir of thread.linkedDirectories) occupied("directory:" + canonicalizeNavigationPath(dir.path));
  }
}

const steps: Record<string, string> = {
  investigate: "Investigate", review: "Review", repair: "Repair", verify: "Verify", open_pr: "Open pull request",
  commit: "Commit", push: "Push", implement: "Implement", audit: "Audit", ux: "UX review",
};

function workflow(run: FactoryWorkflowRun, thread: NavigationThreadSummary, projectKey: string, now: number,
  budgetHold: ReturnType<typeof connectFactoryBudgetHolds>,
  source: FactoryBoardSource | undefined, wait: string | undefined): Row {
  const hold = factoryLocalHold(run, now);
  const title = thread.title.trim();
  const fallback = run.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID ? "PR Late" : "Factory workflow";
  const row: Row = {
    kind: "workflow", state: "recent", thread: ref(thread), updatedAt: number(run.updatedAt),
    title: title && !/(?:^|\s)(?:[~/]|[A-Za-z]:[\\/]|directory:)|[\p{Cc}\p{Cf}]/u.test(title)
      ? boundedText(title, 200) : fallback,
    steps: run.log?.slice(-8).map(entry => Object.hasOwn(steps, entry.stepId) ? steps[entry.stepId]! : "Workflow step"),
  };
  if (wait && run.running) return { ...row, state: "needs_you", detail: wait };
  const budget = budgetHold(hold, thread, projectKey);
  if (budget?.merged) return row;
  // The phone reads `until` as a retry. The end of a hold does not start a thread that something else stops.
  if (budget) return { ...row, state: "held", detail: boundedText(budget.summary, 300),
    until: budget.state === "no_effect" ? undefined : number(budget.until) };
  if (hold) return { ...row, state: hold.stepId ? "held" : "paused", until: number(hold.until),
    detail: !hold.stepId ? "Autopilot paused. Check the project settings on this computer."
      : /budget|daily limit|spending limit/iu.test(hold.reason ?? "")
        ? "Waiting for budget. Check the project limit on this computer." : "Open the work thread to review the hold." };
  if (run.running?.quotaHold) return { ...row, state: "held", detail: "Waiting for quota. Check provider availability on this computer." };
  if (run.running?.uxHold) return { ...row, state: "held", detail: "Open the work thread to review the UX hold." };
  if (run.running) {
    if (run.running.turnId?.startsWith("pending:") || (!run.running.turnId && run.running.claim)) {
      return { ...row, state: "queued", detail: "Dispatch pending." };
    }
    return run.running.turnId && isNavigationThreadRunning(thread) && source?.activeTurnId(ref(thread)) === run.running.turnId
      ? { ...row, state: "working" }
      : { ...row, state: "unknown", partial: true, detail: "Waiting for confirmation from the work thread." };
  }
  if (run.failed) return { ...row, state: "failed", detail: "Check the failed step on this computer." };
  return row;
}

const blockers: Record<FactoryRunBlockerKind, string> = {
  checks_failed: "Check the failed CI jobs on the pull request.", review_blocked: "Resolve the outstanding review feedback.",
  round_cap: "Review limit reached. Review the remaining feedback on this computer.",
  seats_needed: "Check reviewer availability.", spec_approval: "Review the specification on this computer.",
  triage_human: "Review the triage request on this computer.",
  spend_cap: "Waiting for budget. Check the project limit on this computer.",
  concurrency_cap: "Waiting for capacity. Check active runs.", merge_hold: "Review the merge hold on the pull request.",
  hands_off: "Autopilot paused. Check project settings.", forge_paused: "Check forge polling on this computer.",
  head_moved: "The branch changed. Review the latest commit.",
  verifier_failed: "Review the failed verification step.", enqueue_failed: "Check the queue on this computer.",
  dispatch_failed: "Review the failed dispatch on this computer.", reverted: "Review the reverted change.",
};

function localIdentity(link: string | undefined) {
  const parsed = link && parseThreadUrl(link);
  return parsed && parsed.backend && !parsed.instanceId && !parsed.profile && !parsed.messageId
    && buildThreadUrl(parsed) === link ? buildThreadIdentityKey(parsed.backend, parsed.threadId) : undefined;
}

function autopilot(run: FactoryRun, project: Project, threads: Map<string, Visible>, now: number,
  index: NavigationQueryIndex, live: LiveInputs | undefined, source: FactoryBoardSource): Row | undefined {
  if (run.projectKey !== project.key || run.status === "cancelled" || run.status === "taken_over") return;
  const role = run.activeRole?.toLowerCase();
  const current = role && Object.hasOwn(run.threads, role) ? run.threads[role as keyof FactoryRun["threads"]] : undefined;
  const refs = new Set([run.linkedThread?.threadRef, ...Object.values(run.threads)].filter(Boolean));
  const identity = localIdentity(role ? current : refs.size === 1 ? [...refs][0] : undefined);
  const local = identity ? threads.get(identity) : undefined;
  // A previous role may prove only that the project has a local run.
  const unassigned = role && !current && [...refs].some(link => threads.get(localIdentity(link) ?? "")?.key === project.key);
  if (refs.size && !unassigned && local?.key !== project.key) {
    if (run.status !== "completed") project.partial = true;
    return;
  }
  const pr = number(run.prNumber);
  const row: Row = { kind: "autopilot", state: "recent", updatedAt: number(run.updatedAt),
    title: pr ? "Pull request #" + pr : "Autopilot", thread: local && ref(local.thread) };
  if (run.status === "completed") return row;
  const wait = local && operatorWait(index, local.thread, live);
  if (wait) return { ...row, state: "needs_you", detail: wait };
  const detail = run.blockerKind && Object.hasOwn(blockers, run.blockerKind) ? blockers[run.blockerKind] : undefined;
  if (run.status === "needs_you") return { ...row, state: "needs_you", detail: detail ?? "Review this run on the owner." };
  const until = number(run.snoozedUntil);
  if (run.status === "paused" || (until && until > now)) return { ...row, state: "paused", detail: detail ?? "Autopilot paused.",
    until: until && until > now ? until : undefined };
  if (detail) return { ...row, state: "held", detail };
  if (run.status === "waiting") return { ...row, state: "queued", detail: "Waiting for checks or review." };
  const turn = current && local && source.activeTurnId(ref(local.thread));
  return run.status === "active" && local?.thread.threadStatus === "active" && turn && !turn.startsWith("pending:")
    ? { ...row, state: "working" }
    : { ...row, state: "unknown", partial: true, detail: "Autopilot activity is unconfirmed." };
}

function selectNotices(cards: readonly ThreadTodo[]) {
  const selected: ThreadTodo[] = [];
  const newest = (a: ThreadTodo, b: ThreadTodo) => (number(b.updatedAt) ?? 0) - (number(a.updatedAt) ?? 0);
  let count = 0;
  for (const card of cards) {
    if (card.status !== "open" || card.kind !== "reminder" || card.action || card.targetProject || card.federationTarget
      || card.id.startsWith("remote-todo:") || !card.dependencyId?.startsWith("factory-notice:") || !card.sourceProject) continue;
    count++;
    selected.push(card);
    if (selected.length === 2 * NOTICE_LIMIT) selected.sort(newest).length = NOTICE_LIMIT;
  }
  selected.sort(newest).length = Math.min(selected.length, NOTICE_LIMIT);
  // A duplicate outside the selected page still makes the Inbox id ambiguous.
  const ids = new Set(selected.map(card => card.id));
  const seen = new Set<string>();
  const duplicate = new Set<string>();
  for (const card of cards) {
    if (!ids.has(card.id)) continue;
    if (seen.has(card.id)) duplicate.add(card.id);
    seen.add(card.id);
  }
  return { selected, duplicate, overflow: count > NOTICE_LIMIT };
}

function addNotices(notices: ReturnType<typeof selectNotices>, projects: Map<string, Project>, threads: Map<string, Visible>) {
  for (const card of notices.selected) {
    const project = projects.get(card.sourceProject!.key);
    if (!project) continue;
    const summary = card.backend === "codex" && card.threadId === project.key;
    const owner = threads.get(buildThreadIdentityKey(card.backend, card.threadId));
    if (!summary && owner?.key !== project.key) continue;
    const target = !summary && owner && safeId(card.id) && !notices.duplicate.has(card.id) ? ref(owner.thread) : undefined;
    project.rows.push({ kind: "notice", state: "needs_you", updatedAt: number(card.updatedAt),
      title: card.dependencyId!.startsWith("factory-notice:factory-revert-") ? "Reverted change"
        : card.dependencyId!.startsWith("factory-notice:factory-merged-") ? "Merged pull request" : "Factory notice",
      detail: target ? "Review the open Inbox item." : "Review this notice on the owner.",
      ...(target && { thread: target, todoId: card.id }) });
  }
}

const backlogDetail = {
  capacity: "Check available workers and placement on this computer.", harness: "Check harness availability on this computer.",
  dependency: "Check the unfinished prerequisites in the tracker.",
  review: "Review this item on the owner.", dispatch: "Waiting for dispatch.", ownership: "Existing work blocks dispatch.",
  deferred: "Check the deferred item in the tracker.", pending: "Task activity is unconfirmed.",
  ci: "Waiting for CI.", external: "Waiting for external review.", hold: "Review the dispatch hold on this computer.",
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
  const checks = channels.map(channel => source.checks.read(key, channel, lease)
    ?? (channel === "launch" && inventory && project.empty ? source.checks.emptyProjectLaunch(lease) : undefined));
  const ages = checks.map(check => number(check?.successAt) !== undefined ? number(now - check!.successAt!) : undefined);
  if (ages.length && ages.every(age => age !== undefined)) result.checkedAgoMs = Math.max(...ages);
  // An unavailable inventory or launch check affects the summary, not the
  // independently confirmed requests from a live delivery sweep.
  const deliveryIndex = channels.indexOf("delivery");
  const backlog = checks[deliveryIndex];
  const age = ages[deliveryIndex];
  if (delivery?.mode === "live" && backlog && age !== undefined && age < 3 * backlog.interval) {
    for (const item of backlog.backlog ?? []) {
      rows.push({ kind: "backlog", title: item.key ?? "Backlog", state: item.state, detail: backlogDetail[item.category],
        updatedAt: number(item.updatedAt), partial: item.state === "unknown" || undefined });
    }
  }
  if (launch && assignment.automation?.paused || delivery?.enrolled && delivery.mode === "dry_run"
    || inventory && !source.polling(key) || checks.some(check => check?.state === "paused")) {
    return unavailable("paused", "A Factory scheduler is paused.");
  }
  if (!channels.length || launch && !hasFactoryLaunchGrant(key, config) || checks.some(check => check?.state === "not_checking")) {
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
  if (backlog?.deliveryHold && (!active || priority[active.state] > priority.held)) {
    return { ...result, state: "held", detail: backlogDetail[backlog.deliveryHold], partial: partial || undefined };
  }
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
export function factoryBoard(index: NavigationQueryIndex, cards: readonly ThreadTodo[], runs: readonly FactoryWorkflowRun[], now: number,
  live?: LiveInputs) {
  const source = currentFactoryBoardSource();
  const config = source?.config();
  const lease = source?.lease();
  const notices = selectNotices(cards);
  const workflows = runs.slice(0, 100);
  const wanted = new Set([...notices.selected, ...workflows].map(item => buildThreadIdentityKey(item.backend, item.threadId)));
  const threads = visibleThreads(index, wanted);
  const named = new Set(notices.selected.map(card => card.sourceProject!.key));
  for (const owner of threads.values()) named.add(owner.key);
  const { projects, ordered, overflow } = visibleProjects(index, named, source, config, lease);
  addNotices(notices, projects, threads);
  const budgetHold = connectFactoryBudgetHolds(now);
  for (const run of workflows) {
    const owner = threads.get(buildThreadIdentityKey(run.backend, run.threadId));
    const claim = run.running?.claim;
    if (claim && claim.projectKey !== owner?.key) {
      // The claim rules out Quiet but cannot authorize a thread handoff.
      const claimed = projects.get(claim.projectKey);
      if (claimed) claimed.partial = true;
      continue;
    }
    if (!owner) continue;
    projects.get(owner.key)?.rows.push(workflow(run, owner.thread, owner.key, now, budgetHold, source,
      run.running && operatorWait(index, owner.thread, live)));
  }

  const rows: Row[] = [];
  const incomplete = notices.overflow || runs.length > 100 || index.coverage?.state !== "complete" || !source;
  let capped = incomplete || overflow || source?.checks.enrollmentPartial;
  const selected = ordered.filter(project => project.rows.length || isFactoryProjectTracked(project.key, config)
    || source?.checks.hasDelivery(project.key));
  const current: { project: Project; run: FactoryRun }[] = [];
  const identities = new Set<string>();
  if (source && config && lease) {
    if (selected.some(project => project.empty && hasFactoryLaunchGrant(project.key, config))) {
      if (live && !live.ready) for (const project of selected) project.empty = false;
      else checkEmptyProjects(index, projects);
    }
    for (const project of selected.slice(0, READ_LIMIT)) {
      if (!isFactoryProjectTracked(project.key, config)) continue;
      const remaining = 100 - current.length;
      if (!remaining) {
        capped = true;
        project.partial = true;
        continue;
      }
      try {
        const recent = source.runs(project.key, remaining + 1);
        if (recent.length > remaining) {
          capped = true;
          project.partial = true;
        }
        for (const run of recent.slice(0, remaining)) {
          current.push({ project, run });
          for (const link of [run.linkedThread?.threadRef, ...Object.values(run.threads)]) {
            const identity = localIdentity(link);
            if (identity) identities.add(identity);
          }
        }
      } catch {
        project.partial = true;
      }
    }
  }
  const owners = visibleThreads(index, identities);
  for (const { project, run } of current) {
    const row = autopilot(run, project, owners, now, index, live, source!);
    if (row) project.rows.push(row);
  }
  for (const [position, project] of selected.entries()) {
    const { key, label } = project;
    const place = { projectKey: opaqueConnectProjectKey(key), project: label };
    let summary: Row = { kind: "project", title: label, state: "unknown", partial: true, detail: "Factory status is unavailable." };
    if (source && config && position < READ_LIMIT) {
      try {
        summary = summarize(project, source, lease, config, now, isFactoryProjectTracked(key, config));
      } catch {
        project.partial = true;
      }
    } else capped = true;
    for (const row of project.rows) rows.push({ ...row, ...place });
    rows.push({ ...summary, ...place });
  }
  if (incomplete) {
    for (const row of rows) {
      if (row.kind !== "project") continue;
      row.partial = true;
      if (row.state === "quiet") {
        row.state = "unknown";
        row.detail = "Factory coverage is incomplete.";
      }
    }
  }
  const page = rows.sort(compare).slice(0, ROW_LIMIT);
  // PWF3 treats a missing key and a present invalid value differently.
  // These are newly projected records. Never mutate the inventory or a run.
  for (const row of page) {
    for (const key of Object.keys(row) as (keyof Row)[]) if (row[key] === undefined) delete row[key];
  }
  return { rows: page, total: rows.length + Number(capped) };
}
