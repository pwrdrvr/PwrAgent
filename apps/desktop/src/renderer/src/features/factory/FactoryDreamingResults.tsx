import { useState } from "react";
import type { DreamingActor, DreamingCandidate } from "@pwragent/shared/automation-savings";
import {
  resolveThreadTodoModelSettings, threadTodoActionProject, type ThreadTodo, type ThreadTodoModelSettings,
} from "@pwragent/shared/contracts/thread-todos";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { resolveThreadTodoStartAccess } from "@pwragent/shared/thread-todo-access";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { dreamingProposal, evaluationDaysLeft, failurePercent, isFailureShare } from "../federation-activity/savings-dreaming";
import { useThreadTodoFullAccessGate, withSeenExecutionMode } from "../thread-todos/useThreadTodoFullAccessGate";
import {
  dreamingRows, recheckCard, supportsScopedDreaming, worktreeBlock,
  type DreamingApi, type DreamingSnapshot, type RankedProposal, type StartedFix,
} from "./factory-dreaming";

export function dollars(value: number) {
  return "$" + value.toFixed(value !== 0 && Math.abs(value) < 0.01 ? 4 : 2);
}

export function timeLabel(value: number) {
  return new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

const secondary = "button button--secondary factory-btn--sm";
const primary = "button button--primary factory-btn--sm";

type Props = {
  api: DreamingApi;
  projects: ReadonlyMap<string, FactoryProjectOption>;
  projectKey?: string;
  targetProjectKey?: string;
  data: DreamingSnapshot;
  backends?: readonly BackendSummary[];
  busy: boolean;
  focusId?: string;
  act: (label: string, task: () => Promise<string>, refresh?: boolean) => Promise<void>;
  openThread: (target: DreamingActor & { instanceId?: string }) => void;
};

function Evidence({ candidate, proposal }: { candidate: DreamingCandidate; proposal?: RankedProposal }) {
  return <p>{candidate.source} · {candidate.runs} {candidate.runs === 1 ? "run" : "runs"}
    {candidate.micros > 0 && " · " + dollars(candidate.micros / 1e6) + " spend"}
    {candidate.micros <= 0 && " · Cost unmeasured"}
    {candidate.tokens > 0 && " · " + candidate.tokens.toLocaleString() + " tokens"}
    {proposal && proposal.failures > 0 && " · " + proposal.failures + (proposal.failures === 1 ? " failure" : " failures")}
    {proposal && proposal.retries > 0 && " · " + proposal.retries + (proposal.retries === 1 ? " retry" : " retries")}</p>;
}

export function DreamingResults(props: Props) {
  const { api, data, projects, projectKey, targetProjectKey, busy, act, openThread } = props;
  const { preview, savings, result, cards } = data;
  const gate = useThreadTodoFullAccessGate({ desktopApi: api });
  const [started, setStarted] = useState<StartedFix[]>([]);
  const [adopting, setAdopting] = useState<string>();
  const evaluations = result?.evaluations ?? [];
  const tracking = new Set(evaluations.map(item => item.id));
  const scoped = supportsScopedDreaming(api);
  const rows = dreamingRows(scoped ? cards : cards.filter(card => dreamingProposal(card)), scoped ? preview?.proposals ?? [] : []);
  const trackable = new Set(result?.startedFixes?.map(fix => fix.todoId));
  const fixes = new Map([...started, ...result?.startedFixes ?? []].map(fix => [fix.todoId, fix]));
  const visible = rows.filter(({ proposal, card }) => {
    if (proposal?.status === "dismissed") return false;
    if (targetProjectKey) return proposal?.targetProjectKey === targetProjectKey && !proposal.projectKey;
    if (projectKey) return (proposal ? proposal.projectKey : card && threadTodoActionProject(card)?.key) === projectKey;
    return true;
  });
  for (const { proposal } of visible) {
    if (proposal?.status === "done" && proposal.launched && proposal.todoId && proposal.actor && !fixes.has(proposal.todoId)) {
      fixes.set(proposal.todoId, { ...proposal, actor: proposal.actor, todoId: proposal.todoId });
    }
  }
  const scopedFixes = [...fixes.values()].filter(fix => !tracking.has(fix.todoId)
    && (!projectKey || fix.projectKey === projectKey) && (!targetProjectKey || fix.targetProjectKey === targetProjectKey));
  const coverage = preview?.coverage;
  const partial = preview?.sampled || (coverage && (coverage.failed > 0 || coverage.omitted > 0 || coverage.read < coverage.eligible));
  const complete = preview?.sampled === false && coverage && coverage.failed === 0
    && coverage.omitted === 0 && coverage.read === coverage.eligible;
  const backends = new Map(props.backends?.map(entry => [entry.kind, entry]));

  function start(card: ThreadTodo, modelSettings: ThreadTodoModelSettings, proposal?: RankedProposal) {
    const options = { workMode: "worktree" as const, modelSettings };
    void gate.gateRun(card, options, () => act("Starting worktree…", async () => {
      const current = await recheckCard(api, card);
      const reason = worktreeBlock(current, projects);
      if (reason || current.action?.type !== "start_thread") throw new Error(reason ?? "Review the updated action.");
      const { todo } = await api.runThreadTodoAction!({
        id: current.id, ...withSeenExecutionMode(current, options), seenPrompt: current.action.prompt,
      });
      if (todo.status !== "done" || todo.id !== current.id || todo.error) {
        throw new Error(todo.error || "Start unconfirmed. Check the Agent’s to-dos before retrying.");
      }
      setStarted(previous => [...previous, {
        todoId: current.id, title: current.title, actor: { backend: current.backend, threadId: current.threadId },
        projectKey: proposal?.projectKey, targetProjectKey: proposal?.targetProjectKey, startedThread: todo.startedThread,
      }]);
      if (todo.startedThread?.setupFailure) return "Thread started. Setup failed · " + todo.startedThread.setupFailure;
      return todo.result || "Worktree started. See Started fixes to follow progress.";
    }));
  }

  function track(id: string, actor: DreamingActor) {
    if (tracking.has(id)) return <span>Tracking started</span>;
    return adopting !== id ? (
      <button type="button" className={secondary} disabled={busy} onClick={() => setAdopting(id)}>Mark live…</button>
    ) : <>
      <p>Confirm the change is live before comparing the 7 days before and after adoption.</p>
      <button type="button" className={primary} disabled={busy} onClick={() => void act("Starting comparison…", async () => {
        const next = await api.dreaming!({ action: "track", actor: { backend: actor.backend, threadId: actor.threadId }, todoId: id });
        if (!next.evaluations.some(item => item.id === id)) throw new Error("Tracking unconfirmed. Refresh to check.");
        setAdopting(undefined);
        return "Tracking started for 7 days.";
      })}>Track 7 days</button>
      <button type="button" className={secondary} disabled={busy} onClick={() => setAdopting(undefined)}>Cancel</button>
    </>;
  }

  return <>
    {gate.fullAccessRiskDialog}
    <section>
      <h3>Recurring work</h3>
      {props.focusId && !cards.some(card => card.id === props.focusId)
        && !fixes.has(props.focusId) && !tracking.has(props.focusId)
        && <p>The selected to-do is no longer open here. Check its status in To-dos.</p>}
      {preview ? <p>{partial ? "Partial scan · Some evidence may be missing"
        : complete ? "Complete scan · Last 7 days" : "Coverage unknown · Last 7 days"}
        {preview.estimatedUsd > 0 ? " · Estimated classification cost " + dollars(preview.estimatedUsd)
          : " · No paid classification needed"}</p> : <p>Preview recurring spend and failures before drafting fixes.</p>}
      {coverage && <p>Correction threads · {coverage.read} of {coverage.eligible} read · {coverage.failed} failed · {coverage.omitted} omitted</p>}
      {!!preview?.omittedFindings && <p>{preview.omittedFindings} additional findings outside this batch.</p>}
      {preview?.guidance?.map(item => <div key={item.key} className="factory-dream__row">
        <div className="factory-dream__line"><strong>{item.title}</strong><span>Review only</span></div>
        <p>{item.detail}</p>
        <details>
          <summary>Review instructions</summary>
          <div className="factory-dream__review">
            <pre>{item.plan}</pre>
            <ul>{item.verification.map(check => <li key={check}>{check}</li>)}</ul>
            {item.citations.map(({ backend, threadId, turnId }, index) => isAppServerBackendKind(backend)
              && <button key={backend + "/" + threadId + "/" + turnId} type="button" className={secondary}
                disabled={busy} onClick={() => openThread({ backend, threadId })}>Open source {index + 1}</button>)}
            <p>Run now adds a review to-do. The file stays unchanged.</p>
          </div>
        </details>
      </div>)}
      {preview && preview.candidates.length > 0 && <details open={!preview.proposals?.length}>
        <summary>Scan evidence · {preview.candidates.length}</summary>
        {preview.candidates.map((candidate, index) =>
        <div key={index} className="factory-dream__row">
          <strong>{index + 1}. {candidate.slug}</strong>
          <Evidence candidate={candidate} />
        </div>)}
      </details>}
      {preview && !preview.candidates.length && !preview.proposals?.length && !preview.guidance?.length
        && <p>{complete ? "No recurring work found." : "No match in the available evidence."} Preview again after more runs.</p>}
      {!visible.length && Boolean(preview?.candidates.length)
        && <p>Run now to draft to-dos from eligible work.</p>}
      {visible.map(({ proposal, card }, index) => {
        const target = card && threadTodoActionProject(card);
        const legacy = card && dreamingProposal(card);
        const build = card?.action?.type === "start_thread" ? card.action : undefined;
        const destination = proposal?.projectKey ?? proposal?.targetProjectKey;
        const settings = card && build && resolveThreadTodoModelSettings({
          thread: card.dispatchDefaults?.thread ?? { backend: card.backend },
          action: build, lastDispatch: card.dispatchDefaults?.lastDispatch,
        }).settings;
        const backend = settings?.backend;
        const access = card && build?.executionMode && backend && resolveThreadTodoStartAccess({
          card: build, sourceBackend: card.backend, sourceExecutionMode: card.dispatchDefaults?.threadExecutionMode ?? "default",
          destination: backends.get(backend), destinationBackend: backend,
        });
        const checkPreview = !proposal && build;
        const reason = card && !legacy && ((access?.status === "refused" ? access.message : undefined)
          ?? worktreeBlock(card, projects)
          ?? (proposal && destination !== target?.key ? "Project mismatch. Refresh and check the original to-do." : undefined));
        const actor = card ? { backend: card.backend, threadId: card.threadId } : proposal?.actor;
        const label = destination ? projects.get(destination)?.label ?? destination : target?.label;
        const rowKey = card ? "card:" + card.id : JSON.stringify([
          actor?.backend, actor?.threadId, proposal?.todoId, destination, proposal?.key,
        ]);
        return <div className="factory-dream__row" key={rowKey}>
          <div className="factory-dream__line">
            <strong>{proposal && (index + 1) + ". "}{proposal?.title ?? card?.title}</strong>
            <span>{proposal?.kind ?? legacy?.kind ?? "Worktree"} · {proposal?.status === "done" ? (proposal.launched ? "Started" : "Closed")
              : proposal?.status === "new" ? "Suggested" : build && !reason && !checkPreview ? "Ready to start" : "For review"}</span>
          </div>
          {label && <p>{label}</p>}
          {proposal && <Evidence candidate={proposal} proposal={proposal} />}
          <details open={card && props.focusId === card.id ? true : undefined}>
            <summary>Review {card ? "to-do" : "proposal"}</summary>
            <div className="factory-dream__review">
            <p><strong>Why</strong> · {proposal?.detail ?? legacy?.evidence ?? card?.detail}</p>
            {proposal && <>
              <p>Last seen {timeLabel(proposal.lastAt)} · {proposal.slug}</p>
              <p><strong>Fix</strong> · {proposal.plan}</p>
              <strong>Checks</strong>
              <ul>{proposal.verification.map((check, i) => <li key={i}>{check}</li>)}</ul>
              {proposal.sources?.slice(0, 4).map(source => <button type="button" key={source.backend + source.threadId}
                className={secondary} disabled={busy} onClick={() => openThread(source)}>Open {source.title}</button>)}
              {proposal.projectKey && Boolean(proposal.knowledge?.length) && <strong>Project notes</strong>}
              {proposal.projectKey && proposal.knowledge?.map((note, i) =>
                <blockquote key={i}>{note.text}<cite>{note.citation}</cite></blockquote>)}
              {!proposal.projectKey && <p>{proposal.targetProjectKey ? "Unassigned work · Target " + label
                : "Unassigned work · Preview only. Choose a destination to scope a fix."}</p>}
              {proposal.status === "new" && destination && <p>Run now to draft a to-do for review.</p>}
              {proposal.status === "open" && !card && <p>To-do unavailable. Refresh or inspect the original Agent.</p>}
            </>}
            {build && settings && <><p>{target?.path} · {settings.backend} · {settings.model ?? "Provider default"}
              {settings.reasoningEffort && " · " + settings.reasoningEffort}
              {" · "}{access?.status === "ready" && (access.selected?.kind === "native" ? access.selected.label
                : { "full-access": "Full Access", default: "Default Access", auto: "Auto" }[access.executionMode])}</p>
              <strong>Prompt for the new thread</strong>
              <pre>{build.prompt}</pre></>}
            {legacy?.draft && <pre>{legacy.draft}</pre>}
            {checkPreview && <p>{preview ? "Outside this ranking. Review the original card in To-dos to start it."
              : "Preview this scope to verify the proposal."}</p>}
            {reason && <p role="alert">{reason}</p>}
            {card?.error && <p role="alert">{card.error}</p>}
            <div className="factory-dream__line">
              {card && settings && !legacy && !reason && !checkPreview && api.runThreadTodoAction && <button type="button" className={primary}
                disabled={busy} onClick={() => start(card, settings, proposal)}>Start in worktree</button>}
              {card && legacy && !legacy.reviewOnly && actor && api.dreaming && <>
                <button type="button" className={secondary} disabled={busy} onClick={() => void act("Testing draft…", async () => {
                  const { test } = await api.dreaming!({ action: "test", actor, todoId: card.id });
                  if (!test?.passed) throw new Error(test?.detail ?? "No test result. Refresh to retry.");
                  return test.detail;
                }, false)}>Test draft</button>
                {track(card.id, actor)}
              </>}
              {card && api.resolveThreadTodo && <button type="button" className={secondary} disabled={busy}
                onClick={() => void act("Dismissing…", async () => {
                  await recheckCard(api, card);
                  const { todo } = await api.resolveThreadTodo!({ id: card.id, status: "dismissed" });
                  if (todo.id !== card.id || todo.status !== "dismissed") throw new Error("Dismissal unconfirmed. Refresh to check.");
                  return "Dismissed · " + card.title;
                })}>Dismiss</button>}
              {actor && <button type="button" className={secondary} disabled={busy} onClick={() => openThread(actor)}>Open Agent</button>}
            </div>
            </div>
          </details>
        </div>;
      })}
    </section>
    {scopedFixes.length > 0 && <section>
      <h3>Started fixes</h3>
      {scopedFixes.map(fix => <div className="factory-dream__row" key={fix.todoId}>
        <strong>{fix.title}</strong>
        <div className="factory-dream__line">
          {fix.startedThread && <button type="button" className={secondary} disabled={busy}
            onClick={() => openThread(fix.startedThread!)}>Open fix thread</button>}
          {api.dreaming && trackable.has(fix.todoId) ? track(fix.todoId, fix.actor)
            : <span>Tracking unavailable. Refresh to confirm this fix with the owner.</span>}
        </div>
      </div>)}
    </section>}
    <section>
      <h3>Measured change · Local profile</h3>
      {!evaluations.length && <p>Mark an adopted fix live to compare cost or tokens per run.</p>}
      {evaluations.map(row => {
        const thread = fixes.get(row.id)?.startedThread;
        const failure = isFailureShare(row.metric);
        const amount = (n: number) => failure ? failurePercent(n) : row.metric === "usd" ? dollars(n) : n.toLocaleString() + " tokens";
        const days = evaluationDaysLeft(row, Date.now());
        const label = row.status === "improved" ? (days ? "Better so far" : "Better after")
          : row.status === "regressed" ? (days ? "Worse so far" : "Worse after") : row.status;
        return <div className="factory-dream__row" key={row.id}>
          <strong>{row.slug} · {label}</strong>
          {failure && <p>Share of sampled turns with a failure, error or retry · Lower is better</p>}
          <p>{amount(row.before)} ({row.beforeRuns} {failure ? "turns" : "runs"}) → {row.after === undefined ? "Awaiting data" : amount(row.after)}
            {" (" + row.afterRuns + (failure ? " turns)" : " runs)")}</p>
          {row.beforeSuccessPct !== undefined && row.afterSuccessPct !== undefined
            && <p>Success · {Math.round(row.beforeSuccessPct)}% → {Math.round(row.afterSuccessPct)}%</p>}
          {thread && <button type="button" className={secondary} disabled={busy}
            onClick={() => openThread(thread)}>Open fix thread</button>}
          {days > 0 && <p>{days} {days === 1 ? "day" : "days"} left</p>}
        </div>;
      })}
      {savings && <>
        <h3>Automation savings · Local profile · 7 days</h3>
        <p>Modeled savings · {dollars(savings.savedUsd.p50)} · Regular baseline{savings.partial && " · Partial data"}</p>
        <p>Estimated range · {dollars(savings.savedUsd.low)} – {dollars(savings.savedUsd.high)}</p>
        <p>Measured spend · {savings.measuredUsd ? dollars(savings.measuredUsd) : "Unmeasured"} · Estimated spend · {dollars(savings.estimatedUsd)}</p>
        <p>Profile totals include other automations. A change in cost alone does not establish its cause.</p>
      </>}
    </section>
  </>;
}
