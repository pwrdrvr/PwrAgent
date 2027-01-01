import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { isDreamingBuilderKey } from "@pwragent/shared/automation-savings";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { threadTodoActionProject, threadTodoBlockingItems, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { factoryLocalHold, type FactoryWorkflowRun } from "@pwragent/shared/factory-workflow";
import { correctionTitle, phoneRepeat } from "./connect-dreaming";
import { connectFactoryBudgetHolds } from "./connect-factory-hold";
import { boundedText, inventoryThreads, threadProject } from "./connect-inventory";
import type { ConnectFactoryRow } from "@pwragent/shared/contracts/pwf3-registry";

// Only published cards and progress on threads this phone can already inspect.
// No preview scan, transcript read, log bodies, paths, prompts or launch parameters.
export function factoryFeed(index: NavigationQueryIndex, cards: readonly ThreadTodo[], runs: readonly FactoryWorkflowRun[],
  running: (id: string) => boolean, opaqueKey: (key: string) => string, now: number, viewerOnly = false) {
  const threads = inventoryThreads(index);
  const rows: ConnectFactoryRow[] = [];
  function place(project: ReturnType<typeof threadProject>) {
    return { projectKey: project && opaqueKey(project.key), project: project?.label };
  }
  for (const card of cards) {
    if (card.status !== "open") continue;
    const repair = isDreamingBuilderKey(card.key) && card.action?.type === "start_thread";
    const kind = repair ? "repair" : card.key?.startsWith("dreaming-") || card.key?.startsWith("correction-") ? "draft"
      : card.dependencyId?.startsWith("factory-notice:") ? "notice" : undefined;
    if (!kind) continue;
    const thread = threads.get(buildThreadIdentityKey(card.backend, card.threadId));
    if (!thread) continue;
    const named = threadTodoActionProject(card);
    const project = named || kind === "notice" ? threadProject(thread, index, named) : undefined;
    const other = card.action?.type === "start_thread" && (card.action.directorDestination || card.dispatchDefaults?.startThroughViewer);
    const blocked = repair && (!named || other || viewerOnly);
    // A legacy draft appends executable arguments after the sampled totals.
    // Match the evidence itself, never an arbitrary prefix of its prompt.
    const repeat = phoneRepeat(card);
    const summary = repeat ? repeat.detail : kind === "draft"
      ? card.detail?.match(/^[\w.-]+ · \d+ sampled runs in 7 days · \d+\.\d{2} USD · \d+ tokens\./u)?.[0]
      : card.detail;
    const state = blocked ? "desktop" : running(card.id) ? "running" : card.error ? "failed"
      : threadTodoBlockingItems(card).length ? "held" : "open";
    rows.push({
      kind, title: boundedText(card.key?.startsWith("correction-") ? correctionTitle(card.title, card.detail ?? "") : card.title, 200),
      ...place(project), updatedAt: card.updatedAt,
      detail: summary ? boundedText(summary, 1000) : undefined, todoId: blocked ? undefined : card.id, state,
      steps: card.items?.slice(0, 8).map(step =>
        boundedText((step.checked ? "Done · " : step.prerequisite ? "Required · " : "Next · ") + step.text, 120)),
      until: undefined,
    });
  }
  const budgetHold = connectFactoryBudgetHolds(now);
  for (const run of runs) {
    const thread = threads.get(buildThreadIdentityKey(run.backend, run.threadId));
    if (!thread) continue;
    const project = threadProject(thread, index);
    const saved = factoryLocalHold(run, now);
    const budget = budgetHold(saved, thread, project?.key);
    // A held repair keeps `running`, so a merged branch must not fall through to it.
    const merged = budget?.merged === true;
    const hold = merged ? undefined : saved;
    const log = run.log ?? [];
    const wait = merged ? undefined : run.running?.quotaHold ? "Waiting for quota" : run.running?.uxHold ? "Waiting for UX review" : undefined;
    const state = merged ? "recent" : hold || wait ? "held" : run.running ? "running" : run.failed ? "failed" : "recent";
    // A hold note or exception may include command output. Only expose
    // the state category and the configured step label.
    const pause = !hold?.stepId ? "Autopilot paused"
      : /budget|daily limit|spending limit/iu.test(hold.reason ?? "") ? "Waiting for budget" : "Step paused";
    const reason = hold ? [hold.stepLabel, budget?.summary ?? pause].filter(Boolean).join(" · ")
      : wait ?? (state === "failed" ? "Step failed. Check the workflow on this computer for details." : undefined);
    rows.push({
      kind: "workflow", title: boundedText(thread.title || "Factory workflow", 200),
      ...place(project), updatedAt: run.updatedAt,
      detail: reason ? boundedText(reason, 300) : undefined,
      todoId: undefined, state, until: budget?.state === "no_effect" ? undefined : hold?.until,
      steps: log.slice(-8).map(step => boundedText(step.stepLabel, 92) + " · " + step.event.replace("_", " ")),
    });
  }
  const priority = (row: ConnectFactoryRow) => row.kind === "repair" ? 0 : row.kind === "draft" ? 1
    : row.state === "held" || row.state === "failed" ? 2 : row.state === "recent" ? 4 : 3;
  return rows.sort((a, b) => priority(a) - priority(b) || b.updatedAt - a.updatedAt);
}
