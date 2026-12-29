import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { ConnectDreamingRow as Row } from "@pwragent/shared/contracts/pwf3-registry";
import { threadTodoActionProject, threadTodoBlockingItems, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { dreamingFailed, isDreamingBuilderKey, oldDreamingScan, type DreamingActor, type DreamingSchedule, type DreamingScope } from "@pwragent/shared/automation-savings";
import { correctionTargets, isRepeatedCorrection } from "@pwragent/shared/dreaming-corrections";
import type { readPhoneDreaming } from "../storage/desktop-automation-savings";
import { boundedText, inventoryThreads, threadProject } from "./connect-inventory";

export type PhoneDreaming = ReturnType<typeof readPhoneDreaming>;

function scanKey(scope: DreamingScope) {
  return JSON.stringify([scope.projectKey, scope.targetProjectKey]);
}

const correctionKey = /^correction-[a-f0-9]{64}$/;

// dreamingBatch puts the rule in both the title and the body. Only its
// first line contains the comparison. Use the same projection in full review.
export function phoneRepeat(card: ThreadTodo) {
  if (card.action || !card.key || !correctionKey.test(card.key)
    || !card.title.startsWith("Review repeated correction · ")) return;
  const title = "Repeated after adoption";
  const parts = card.detail?.split("\n", 1)[0]?.split(" · ") ?? [];
  const partial = parts.at(-1) === "Partial sample" ? parts.pop() : undefined;
  const declined = /^\d+ declined findings? after adoption$/.test(parts.at(-1) ?? "") ? parts.pop() : undefined;
  const after = parts.pop();
  const before = parts.pop();
  if (!before || !/^Before (?:baseline unavailable|\d+ corrections? \/ \d+ threads? read)$/.test(before)
    || !after || !/^After (?:thread reads unavailable|\d+ corrections? \/ \d+ threads? read)$/.test(after)) {
    return { title, detail: "Comparison unavailable" };
  }
  return { title, detail: [before, after, declined, partial].filter(Boolean).join("\n") };
}

// The suffix on a recurrence can contain the adopted rule itself.
export function correctionTitle(title: string, detail: string) {
  if (isRepeatedCorrection(title, detail)) return "Repeated after adoption";
  const target = title.match(/^Review ([a-z ]+) · \d+ corrections$/u)?.[1];
  return target && correctionTargets.some(choice => choice.replaceAll("_", " ") === target) ? title : "Review correction";
}

function cadence({ schedule, status }: DreamingSchedule) {
  const mode = status === "enabled" ? "Enabled" : "Paused";
  if (!schedule) return mode;
  if (schedule.kind === "interval") return mode + " · Every " + schedule.every + " " + schedule.unit;
  const days = schedule.kind === "weekdays" ? "Weekdays" : schedule.daysOfWeek.map(day => day.slice(0, 3)).join(", ");
  const { hour, minute } = schedule.timeOfDay;
  return mode + " · " + days + " at " + hour + ":" + String(minute).padStart(2, "0") + " on owner";
}

function measured(study: PhoneDreaming["studies"][number]) {
  const { before, beforeRuns, metric, final } = study;
  const unit = metric === "failurePct" ? "Turns with failure, error or retry" : metric === "tokens" ? "Tokens per run" : "USD per run";
  const value = (n: number) => metric === "failurePct" ? Number(n.toFixed(1)) + "%"
    : metric === "tokens" ? String(Math.round(n)) : n > 0 && n < 0.01 ? "<$0.01" : "$" + n.toFixed(2);
  return unit + " · Lower is better\n" + value(before) + " (" + beforeRuns + " runs) → "
    + (final?.after === undefined ? "Awaiting data" : value(final.after) + " (" + final.afterRuns + " runs)")
    + (final?.sampled ? " · Partial sample" : "");
}

// Stored receipts, never a preview. Require a local actor and an exact visible
// directory for every scoped row. A profile scan and a profile repair aimed at
// a project are different from a scan of that project.
export function dreamingFeed(index: NavigationQueryIndex, cards: readonly ThreadTodo[], status: PhoneDreaming,
  running: (id: string) => boolean, opaqueKey: (key: string) => string, now: number, viewerOnly = false) {
  const rows: Row[] = [];
  const threads = inventoryThreads(index);
  const actorOf = (actor: DreamingActor) => threads.get(buildThreadIdentityKey(actor.backend, actor.threadId));
  const projects = new Set(index.directories?.filter(d => d.kind === "directory").map(d => d.key));
  function place(actor: DreamingActor, scope: DreamingScope) {
    const thread = actorOf(actor);
    if (!thread || scope.projectKey && scope.targetProjectKey) return;
    const source = boundedText(thread.title || "Source thread", 160);
    const key = scope.projectKey ?? scope.targetProjectKey;
    if (!key) return { scope: "profile" as const, source };
    if (!projects.has(key)) return;
    const project = threadProject(thread, index, { key, label: "" });
    if (!project) return;
    return { scope: scope.projectKey ? "project" as const : "target" as const, source,
      projectKey: opaqueKey(key), project: project.label };
  }

  const verified = new Map(status.outcomes.map(item => [item.todoId, item]));
  const open = new Map<string, { card: ThreadTodo; row: Row }>();
  const reviews: Row[] = [];
  for (const card of cards) {
    if (card.status !== "open") continue;
    if (card.dependencyId?.startsWith("factory-notice:")) {
      const location = place(card, { projectKey: threadTodoActionProject(card)?.key });
      if (location) reviews.push({ ...location, kind: "notice", title: boundedText(card.title, 200),
        updatedAt: card.updatedAt, state: "open", todoId: card.id });
      continue;
    }
    if (!card.key) continue;
    const repair = isDreamingBuilderKey(card.key);
    const kind = repair ? "repair" : /^reflection-[a-f0-9]{16}$/.test(card.key) ? "reflection"
      : correctionKey.test(card.key) ? "correction"
        : /^dreaming-[a-f0-9]{64}$/.test(card.key) ? "draft" : undefined;
    if (!kind) continue;
    const receipt = verified.get(card.id);
    const projectKey = threadTodoActionProject(card)?.key;
    if (repair && (!projectKey || !receipt || receipt.key !== card.key || receipt.backend !== card.backend
      || receipt.threadId !== card.threadId || receipt.status !== "open" || receipt.child)) continue;
    if ((kind === "reflection" || kind === "correction") && card.action) continue;
    const profile = repair && receipt?.projectKey === null;
    if (repair && !profile && receipt?.projectKey !== projectKey) continue;
    const location = place(card, profile ? { targetProjectKey: projectKey } : { projectKey });
    if (!location) continue;
    const action = card.action;
    const blocked = !repair ? undefined : receipt?.claimed ? "Start already claimed. Check the owner’s desktop."
      : viewerOnly || card.dispatchDefaults?.startThroughViewer ? "Requires the desktop viewer."
        : action?.type !== "start_thread" || action.workMode !== "worktree" || action.executionMode !== "default"
          || action.directorDestination ? "Different destination, workspace or access required." : undefined;
    const state = blocked ? "desktop" : running(card.id) ? "running" : card.error ? "failed"
      : threadTodoBlockingItems(card).length ? "held" : "open";
    // Legacy drafts contain script bodies, corrections contain patches, and
    // reflection cards contain citations. Only carry their numeric summaries.
    const repeat = kind === "correction" && phoneRepeat(card);
    const text = card.detail ?? "";
    const evidence = repeat ? repeat.detail : repair ? text.match(/^(?:Project|Unattributed profile) · [\w.-]+ · \d+ sampled runs in 7 days · \d+ linked threads · \d+ failed · \d+ with errors · \d+ retried · \d+ tokens · (?:Cost not measured|\$\d+\.\d+ recorded cost)/u)?.[0]
      : kind === "reflection" ? text.match(/\d+ [\w -]+ incidents in \d+ sampled handoffs over 7 days, \d+ likely retries\.|\d+ → \d+ bytes\./u)?.[0]
        : kind === "correction" ? text.match(/^(?:Repeated after adoption · )?(\d+ corrections? in 7 days(?: · \d+ (?:projects?|retry|retries|declined findings?))*)/u)?.[1]
          : text.match(/^[\w.-]+ · \d+ sampled runs in 7 days · \d+\.\d{2} USD · \d+ tokens\./u)?.[0];
    const steps = blocked ? [blocked] : repair ? ["Review the proposed checks in the full repair prompt."]
      : kind === "reflection" ? ["Check the current instructions and preserve approvals before applying changes on the computer."] : undefined;
    const title = repeat ? repeat.title : kind === "correction" ? correctionTitle(card.title, text) : card.title;
    const row: Row = { ...location, kind, title: boundedText(title, 200), updatedAt: card.updatedAt, state,
      detail: evidence, steps, todoId: blocked ? undefined : card.id };
    open.set(card.id, { card, row });
    reviews.push(row);
  }

  // Visibility belongs to each actor. Freshness belongs to the selection.
  // Index only the most recent adverse scheduled event per visible scope.
  const schedules: Row[] = [];
  const events = new Map<string, { schedule: DreamingSchedule; source: string; at: number; reason: string }>();
  for (const schedule of status.schedules) {
    const location = place(schedule, schedule);
    if (!location) continue;
    schedules.push({ ...location, kind: "schedule", state: "recent", updatedAt: schedule.lastRunAt ?? 0,
      title: boundedText(cadence(schedule), 200), detail: schedule.lastRunStatus && "Last run · " + schedule.lastRunStatus,
      until: schedule.nextRunAt, coverage: status.truncated ? "partial" : undefined });
    if (schedule.status !== "enabled") continue;
    const key = scanKey(schedule);
    const missed = schedule.nextRunAt && schedule.nextRunAt < now ? schedule.nextRunAt : 0;
    const failed = schedule.lastRunStatus === "failed" ? schedule.lastRunAt ?? 0 : 0;
    const at = Math.max(missed, failed);
    if (at > (events.get(key)?.at ?? 0)) events.set(key, { schedule, source: location.source, at,
      reason: failed >= missed ? "Scheduled run failed" : "Scheduled scan missed" });
  }
  const last = status.last;
  const recent = last && place(last.actor, last);
  const lastKey = recent && last && scanKey(last);
  let matched = false;
  for (const scan of status.scans ?? []) {
    const location = place(scan.actor, scan);
    if (!location) continue;
    const key = scanKey(scan);
    matched ||= key === lastKey;
    const newer = key === lastKey && last && last.at > scan.at ? last : undefined;
    const visible = new Set<string>();
    let matchedRefs = 0;
    for (const ref of scan.open) {
      const review = open.get(ref.todoId);
      if (!review) continue;
      const { card, row } = review;
      if (card.key === ref.key && card.backend === ref.actor.backend && card.threadId === ref.actor.threadId
        && (!location.projectKey || threadTodoActionProject(card)?.key === (scan.projectKey ?? scan.targetProjectKey))) {
        matchedRefs++;
        visible.add(ref.key);
        (row.scanScopes ??= []).push(location.projectKey ? location.scope + ":" + location.projectKey : "profile");
      }
    }
    const failed = newer?.status === "failed" || newer?.status === "cancelled";
    const event = events.get(key);
    const old = oldDreamingScan(scan.at, now, event?.schedule, failed);
    const withheld = matchedRefs < scan.open.length;
    // A complete sample can still have limited visibility on this phone.
    // Keep the existing CONNECT 19 coverage flag for old or lower-bound counts.
    const complete = scan.sampled === false;
    const title = complete ? "Complete scan" : scan.sampled ? "Partial scan" : "Coverage unavailable";
    const coverage = old ? "old" : scan.sampled || withheld ? "partial" : complete ? undefined : "unknown";
    const exact = complete && !withheld;
    const notes: string[] = [];
    if (withheld) notes.push("Some results are unavailable on this phone");
    let until: number | undefined;
    const reason = (text: string, actor: DreamingActor, source: string) => {
      if (actor.backend === scan.actor.backend && actor.threadId === scan.actor.threadId) return text;
      return text + " · " + (source === location.source ? "Another agent" : source);
    };
    if (newer && recent && !failed) {
      const progress = newer.status === "running" ? "in progress" : newer.status === "pending" ? "pending"
        : newer.status === "waiting" ? "waiting" : newer.status === "approval" ? "needs approval" : "finished without a saved scan";
      notes.push(reason("Newer run " + progress, newer.actor, recent.source));
      until = old ? undefined : newer.at;
    }
    if (event && event.at > scan.at && (!failed || event.at > newer.at)) {
      notes.push(reason(event.reason, event.schedule, event.source));
      until = event.at;
    } else if (failed && recent) {
      notes.push(reason("Newer run " + newer.status, newer.actor, recent.source));
      until = newer.at;
    } else if (old) {
      notes.push("More than 7 days old");

    }
    rows.push({ ...location, kind: "scan", state: "recent", title, updatedAt: scan.at, coverage,
      count: exact || visible.size > 0 && !(old && complete) ? visible.size : undefined,
      detail: notes.length ? notes.join(" · ") : undefined, until });
  }
  if (recent && last && !matched) rows.push({ ...recent, kind: "scan", title: last.status,
    updatedAt: last.at, state: dreamingFailed(last.status) ? "failed" : "running", coverage: "unknown" });

  rows.push(...reviews);
  for (const receipt of verified.values()) {
    const child = receipt.child;
    if (!child?.setupFailure || child.instanceId || !actorOf(child) || !receipt.claimed || receipt.tracked
      || receipt.status !== "done" || !receipt.destination || receipt.projectKey && receipt.projectKey !== receipt.destination) continue;
    const location = place(receipt, receipt.projectKey ? { projectKey: receipt.projectKey } : { targetProjectKey: receipt.destination });
    if (location) rows.push({ ...location, kind: "started", state: "failed", title: boundedText(receipt.title, 200),
      updatedAt: receipt.updatedAt, detail: "Setup failed · Check the fix thread", child: { threadId: child.threadId, backend: child.backend } });
  }
  for (const start of status.startedFixes ?? []) {
    const location = place(start.actor, start);
    if (!location || !start.startedThread || start.startedThread.instanceId || !actorOf(start.startedThread)) continue;
    rows.push({ ...location, kind: "started", state: "running", title: boundedText(start.title, 200),
      updatedAt: verified.get(start.todoId)?.updatedAt ?? 0, detail: "Started · Awaiting adoption",
      child: { threadId: start.startedThread.threadId, backend: start.startedThread.backend } });
  }
  for (const study of status.studies) {
    const owner = verified.get(study.id);
    if (!owner?.tracked || owner.key !== study.builderKey || owner.status !== "done" || !owner.child
      || owner.child.instanceId || !actorOf(owner.child) || owner.projectKey !== study.projectKey
      || !owner.destination || owner.destination !== (study.projectKey ?? study.targetProjectKey)) continue;
    const location = place(owner, { projectKey: study.projectKey ?? undefined, targetProjectKey: study.targetProjectKey });
    const result = study.final?.status;
    const label = result === "improved" ? "Better after" : result === "regressed" ? "Worse after"
      : result === "unchanged" ? "Unchanged" : result === "inconclusive" ? "Inconclusive"
        : now - study.startedAt >= 7 * 86_400_000 ? "Ready to update on desktop" : "Collecting";
    if (location) rows.push({ ...location, kind: "measurement", state: "recent", updatedAt: study.startedAt,
      title: boundedText(study.slug + " · " + label, 200), detail: measured(study) });
  }
  rows.push(...schedules);
  return rows;
}
