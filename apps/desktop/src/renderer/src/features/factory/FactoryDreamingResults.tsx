import { Fragment, useEffect, useRef, useState } from "react";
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
  dreamingRows, reviewEvidence, reviewSummary, recheckCard, supportsScopedDreaming, worktreeBlock,
  type DreamingApi, type DreamingSnapshot, type SourceEvidence, type RankedProposal, type StartedFix,
} from "./factory-dreaming";
import { FactorySlideover } from "./FactorySlideover";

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
  untracked?: ReadonlyMap<string, string>;
  projectKey?: string;
  targetProjectKey?: string;
  data: DreamingSnapshot;
  summary?: ReturnType<typeof reviewSummary>;
  backends?: readonly BackendSummary[];
  busy: boolean;
  focusId?: string;
  active: boolean;
  feedback: { text: string; failed?: boolean };
  clearFeedback?: () => void;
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

function SourceThreads({ evidence, failed, busy, openThread, threads }: {
  evidence?: SourceEvidence;
  failed?: boolean;
  threads?: number;
} & Pick<Props, "busy" | "openThread">) {
  if (failed) return <p>Couldn’t check source threads. Refresh to try again.</p>;
  const sources = evidence?.sources.filter(source => isAppServerBackendKind(source.backend) && source.threadId).slice(0, 4) ?? [];
  const missing = evidence?.unavailable ?? 0;
  if (!sources.length && !missing) return <p>Source threads weren’t saved with this review.</p>;
  return <>
    <strong>Source threads{threads && threads > sources.length ? " · " + sources.length + " of " + threads : ""}</strong>
    <div className="factory-dream__line">
      {sources.map(({ backend, threadId, title }, index) => {
        const ordinal = title.match(/^Source thread (\d+)$/i)?.[1] ?? index + 1;
        return <button type="button" key={backend + "/" + threadId} className={secondary}
          disabled={busy} onClick={() => openThread({ backend, threadId })}>Open source {ordinal}</button>;
      })}
    </div>
    {missing > 0 && <p>{missing} {missing === 1 ? "source is" : "sources are"} no longer available.</p>}
  </>;
}

export function DreamingResults(props: Props) {
  const { api, data, projects, projectKey, targetProjectKey, busy, act, openThread } = props;
  const { preview, savings, result, cards } = data;
  const gate = useThreadTodoFullAccessGate({ desktopApi: api });
  const [started, setStarted] = useState<StartedFix[]>([]);
  const heading = useRef<HTMLHeadingElement>(null);
  const [selected, select] = useState<string>();
  const [dismissed, setDismissed] = useState<Map<string, number>>(() => new Map());
  useEffect(() => {
    if (props.focusId) select("card:" + props.focusId);
  }, [props.focusId]);
  const [adopting, setAdopting] = useState<string>();
  const evaluations = result?.evaluations ?? [];
  const tracking = new Set(evaluations.map(item => item.id));
  const scoped = supportsScopedDreaming(api);
  const resolveSources = reviewEvidence(result?.reviewSources);
  const savedCards = new Map((data.scan?.open ?? data.reviewOnly)?.map(item => [item.todoId, item]));
  function inScan(card: ThreadTodo) {
    const saved = savedCards.get(card.id);
    return !!saved && saved.key === card.key && saved.actor.backend === card.backend && saved.actor.threadId === card.threadId;
  }
  const rows = dreamingRows(scoped ? cards : cards.filter(card => dreamingProposal(card)), scoped ? preview?.proposals ?? [] : []);
  const trackable = new Set(result?.startedFixes?.map(fix => fix.todoId));
  const fixes = new Map([...started, ...result?.startedFixes ?? []].map(fix => [fix.todoId, fix]));
  const launched = new Set(started.map(fix => fix.todoId));
  const matching = rows.filter(({ proposal, card }) => {
    const id = card?.id ?? proposal?.todoId;
    if (proposal?.status === "dismissed" || (id && launched.has(id))) return false;
    const dismissedAt = id ? dismissed.get(id) : undefined;
    if (dismissedAt !== undefined && (!card || card.status !== "open" || card.updatedAt <= dismissedAt)) return false;
    if (card && (card.id === props.focusId || inScan(card))) return true;
    if (targetProjectKey) return proposal?.targetProjectKey === targetProjectKey && !proposal.projectKey;
    if (projectKey) return (proposal ? proposal.projectKey : card && threadTodoActionProject(card)?.key) === projectKey;
    return true;
  });
  const ranked = matching.filter(({ proposal, card }) => proposal || !card || inScan(card));
  const older = matching.filter(({ proposal, card }) => !proposal && card && !inScan(card));
  const visible = [...ranked, ...older];
  const eligible = ranked.flatMap(({ proposal }) => proposal?.status === "new"
    && (proposal.projectKey || proposal.targetProjectKey) ? [proposal] : []);
  const offers = new Set(eligible.slice(0, 3));
  for (const { proposal } of visible) {
    if (proposal?.status === "done" && proposal.launched && proposal.todoId && proposal.actor && !fixes.has(proposal.todoId)) {
      fixes.set(proposal.todoId, { ...proposal, actor: proposal.actor, todoId: proposal.todoId });
    }
  }
  const scopedFixes = [...fixes.values()].filter(fix => !tracking.has(fix.todoId)
    && (!projectKey || fix.projectKey === projectKey) && (!targetProjectKey || fix.targetProjectKey === targetProjectKey));
  const coverage = preview?.coverage;
  const { partial, old, count } = props.summary ?? reviewSummary(data, Date.now());
  const complete = !old && !partial && preview?.sampled === false && coverage && coverage.failed === 0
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
      select(undefined);
      setStarted(previous => [...previous, {
        todoId: current.id, title: current.title, actor: { backend: current.backend, threadId: current.threadId },
        projectKey: proposal?.projectKey ?? projectKey, targetProjectKey: proposal?.targetProjectKey ?? targetProjectKey, startedThread: todo.startedThread,
      }]);
      if (todo.startedThread?.setupFailure) return "Thread started. Setup failed · " + todo.startedThread.setupFailure;
      return todo.result || "Worktree started. See Started fixes to follow progress.";
    }));
  }

  function track(id: string, actor: DreamingActor) {
    if (tracking.has(id)) return <span>Tracking started</span>;
    if (data.statusUnavailable) return <span>Refresh to confirm tracking status.</span>;
    return adopting !== id ? (
      <button type="button" className={secondary} disabled={busy} onClick={() => setAdopting(id)}>Mark live…</button>
    ) : <>
      <p>Confirm the change is live before comparing the 7 days before and after adoption.</p>
      <button type="button" className={primary} disabled={busy} onClick={() => void act("Starting comparison…", async () => {
        const next = await api.dreaming!({ action: "track", actor: { backend: actor.backend, threadId: actor.threadId }, todoId: id });
        if (!next.evaluations.some(item => item.id === id)) throw new Error("Tracking unconfirmed. Refresh to check.");
        setAdopting(undefined);
        select(undefined);
        return "Tracking started for 7 days.";
      })}>Track 7 days</button>
      <button type="button" className={secondary} disabled={busy} onClick={() => setAdopting(undefined)}>Cancel</button>
    </>;
  }

  return <>
    {gate.fullAccessRiskDialog}
    <section>
      <div className="factory-dream__line">
        <h2 tabIndex={-1} ref={heading}>To review</h2>
        {data.scannedAt && <span>Last preview · {timeLabel(data.scannedAt)}</span>}
      </div>
      {props.focusId && !cards.some(card => card.id === props.focusId)
        && !fixes.has(props.focusId) && !tracking.has(props.focusId)
        && <p>The selected to-do is no longer open here. Check its status in To-dos.</p>}
      {preview ? <p>{old && "Out of date · "}{partial ? "Partial scan · Some evidence may be missing"
        : complete ? "Complete scan · Last 7 days" : "Coverage unknown · Last 7 days"}
        {preview.estimatedUsd > 0 ? " · Estimated classification cost " + dollars(preview.estimatedUsd)
          : " · No paid classification needed"}</p> : data.scan ? <p>
        {data.scan.open.length ? count + " open from the latest saved scan."
          : "No open reviews from this scan."}
        {partial && " Partial scan. Some work wasn’t read."}
        {old && (data.statusUnavailable ? " Out of date. Refresh to try again." : " Out of date. Preview or run again.")}
      </p> : <p>{data.statusUnavailable ? "Couldn’t read results. Refresh to try again."
        : "No saved scan for this scope. Preview recurring spend and failures before drafting fixes."}</p>}
      {!!data.reviewOnly?.length && <p>Includes open review-only to-dos from the last saved scan.</p>}
      {eligible.length > 0 && <p>Each run drafts up to 3 repairs. {partial ? "At least " : ""}{eligible.length}
        {eligible.length === 1 ? " qualifies." : " qualify."}
        {eligible.length > 3 && " " + (eligible.length - 3) + " more outside the first three."}</p>}
      {coverage && coverage.eligible > 0 && <p>Correction threads · {coverage.read} of {coverage.eligible} read · {coverage.failed} failed · {coverage.omitted} omitted</p>}
      {!!preview?.omittedFindings && <p>{preview.omittedFindings} additional findings outside this batch.</p>}
      {preview?.guidance?.map(item => <div key={item.key} className="factory-dream__row">
        <div className="factory-dream__line"><strong>{item.title}</strong><span>Review only</span></div>
        <p>{item.detail}</p>
        <button type="button" className={secondary} onClick={() => select("guide:" + item.key)}>Review instructions</button>
        {props.active && selected === "guide:" + item.key && <FactorySlideover title={item.title}
          titleId="dreaming-guidance" returnFocus={heading} onClose={() => select(undefined)}>
          <div className="factory-dream__review">
            <strong>{item.file} · Review only</strong>
            <p>{item.beforeBytes} → {item.afterBytes} bytes</p>
            <pre>{item.plan}</pre>
            <ul>{item.verification.map(check => <li key={check}>{check}</li>)}</ul>
            {item.citations.map(({ backend, threadId, turnId }, index) => isAppServerBackendKind(backend)
              && <button key={backend + "/" + threadId + "/" + turnId} type="button" className={secondary}
                disabled={busy} onClick={() => openThread({ backend, threadId })}>Open source {index + 1}</button>)}
            <p>Run now adds a review to-do. The file stays unchanged.</p>
          </div>
        </FactorySlideover>}
      </div>)}
      {preview && preview.candidates.length > 0 && <details open={!preview.proposals?.length}>
        <summary>Scan evidence · {preview.candidates.length}</summary>
        {preview.candidates.map((candidate, index) =>
        <div key={index} className="factory-dream__row">
          <strong>{index + 1}. {candidate.slug}</strong>
          <Evidence candidate={candidate} />
        </div>)}
      </details>}
      {preview && !data.reviewOnly?.length && !preview.candidates.length && !preview.proposals?.length && !preview.guidance?.length
        && <p>{complete ? "No recurring work found." : "No match in the available evidence."} Preview again after more runs.</p>}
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
        const verified = card && inScan(card) && (!projectKey && !targetProjectKey || target?.key === (projectKey ?? targetProjectKey));
        const checkPreview = !proposal && !verified && build;
        const reason = card && !legacy && ((access?.status === "refused" ? access.message : undefined)
          ?? worktreeBlock(card, projects)
          ?? (proposal && destination !== target?.key ? "Project mismatch. Refresh and check the original to-do." : undefined));
        const actor = card ? { backend: card.backend, threadId: card.threadId } : proposal?.actor;
        const key = destination ?? target?.key;
        const label = key ? projects.get(key)?.label ?? props.untracked?.get(key)
          ?? (target?.key === key ? target.label : "Scope unavailable") : target?.label;
        const title = card?.key?.startsWith("correction-") ? legacy?.slug ?? card.title : proposal?.title ?? card?.title;
        const rowKey = card ? "card:" + card.id : JSON.stringify([
          actor?.backend, actor?.threadId, proposal?.todoId, destination, proposal?.key,
        ]);
        return <Fragment key={rowKey}>
          {index === ranked.length && <><h3 className="factory-dream__older">Not counted</h3>
            <p>{data.scan || preview ? "These open to-dos are outside the latest scan for this scope."
              : "These open to-dos have no matching scan for this scope."}</p></>}
          <div className="factory-dream__row">
          <div className="factory-dream__line">
            <strong>{proposal && (index + 1) + ". "}{title}</strong>
            <span>{proposal?.kind ?? legacy?.kind ?? "Worktree"} · {proposal?.status === "done" ? (proposal.launched ? "Started" : "Closed")
              : proposal?.status === "new" ? "Suggested" : build && !reason && !checkPreview ? "Ready to start" : "For review"}</span>
          </div>
          {label && <p>{label}</p>}
          {proposal && !destination && <p>Unassigned · Choose a destination above to preview a scoped fix.</p>}
          {proposal && <Evidence candidate={proposal} proposal={proposal} />}
          <button type="button" className={secondary} onClick={() => { props.clearFeedback?.(); select(rowKey); }}>
            Review {card ? "to-do" : "proposal"}
          </button>
          {props.active && selected === rowKey && <FactorySlideover title={title ?? "Finding"}
            titleId="dreaming-finding" returnFocus={heading} onClose={() => { if (!busy) select(undefined); }}
            footer={props.feedback.text ? <span role={props.feedback.failed ? "alert" : "status"}>{props.feedback.text}</span> : undefined}>
            <div className="factory-dream__review">
            {label && <strong>{label}</strong>}
            {proposal && <Evidence candidate={proposal} proposal={proposal} />}
            <p className="factory-dream__evidence"><strong>Why</strong> · {proposal?.detail
              ?? (legacy ? legacy.evidence : card?.detail) ?? "Evidence unavailable"}</p>
            {(proposal || build || card?.key?.startsWith("correction-")) && <SourceThreads
              evidence={resolveSources(card, proposal)} threads={proposal?.threads}
              failed={data.statusUnavailable} busy={busy} openThread={openThread} />}
            {proposal && <>
              <p>Last seen {timeLabel(proposal.lastAt)} · {proposal.slug}</p>
              <p><strong>Fix</strong> · {proposal.plan}</p>
              <strong>Checks</strong>
              <ul>{proposal.verification.map((check, i) => <li key={i}>{check}</li>)}</ul>
              {proposal.projectKey && Boolean(proposal.knowledge?.length) && <strong>Project notes</strong>}
              {proposal.projectKey && proposal.knowledge?.map((note, i) =>
                <blockquote key={i}>{note.text}<cite>{note.citation}</cite></blockquote>)}
              {!proposal.projectKey && <p>{proposal.targetProjectKey ? "Unassigned work · Target " + label
                : "Unassigned work · Preview only. Choose a destination to scope a fix."}</p>}
              {proposal.status === "new" && destination && <p>{offers.has(proposal)
                ? "Run now to draft a to-do for review." : "Outside the first 3 repairs in this scan."}</p>}
              {proposal.status === "open" && !card && <p>To-do unavailable. Refresh or inspect the original Agent.</p>}
            </>}
            {build && settings && <><p>{target?.path} · {settings.backend} · {settings.model ?? "Provider default"}
              {settings.reasoningEffort && " · " + settings.reasoningEffort}
              {" · "}{access?.status === "ready" && (access.selected?.kind === "native" ? access.selected.label
                : { "full-access": "Full Access", default: "Default Access", auto: "Auto" }[access.executionMode])}</p>
              <p>Starts one repair in a new worktree on this machine. Review the project, access and prompt first.</p>
              <strong>Prompt for the new thread</strong>
              <pre>{build.prompt}</pre></>}
            {legacy?.file && <strong>{legacy.file}</strong>}
            {legacy?.draft && <pre>{legacy.draft}</pre>}
            {legacy?.reviewOnly && <p>Review only. {legacy.reviewHint ?? "Apply changes manually."}{" "}
              Mark this to-do done in its Agent or dismiss it here.</p>}
            {checkPreview && <p>{preview ? "Outside this ranking. Review the original card in To-dos to start it."
              : "Preview this scope to verify the proposal."}</p>}
            {reason && <p role="alert">{reason}</p>}
            {card?.error && <p role="alert">{card.error}</p>}
            <div className="factory-dream__line">
              {card && settings && !legacy && !reason && !checkPreview && api.runThreadTodoAction && <button type="button" className={primary}
                disabled={busy || data.statusUnavailable} onClick={() => start(card, settings, proposal)}>Start in worktree</button>}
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
                  setDismissed(previous => new Map(previous).set(card.id, todo.updatedAt));
                  select(undefined);
                  return "Dismissed · " + card.title;
                })}>Dismiss</button>}
              {actor && <button type="button" className={secondary} disabled={busy} onClick={() => openThread(actor)}>Open Agent</button>}
            </div>
            </div>
          </FactorySlideover>}
          </div>
        </Fragment>;
      })}
    </section>
    {scopedFixes.length > 0 && <section>
      <h2>Tracked repairs</h2>
      <h3>Started fixes</h3>
      {scopedFixes.map(fix => <div className="factory-dream__row" key={fix.todoId}>
        <strong>{fix.title}</strong>
        <div className="factory-dream__line">
          {fix.startedThread && <button type="button" className={secondary} disabled={busy}
            onClick={() => openThread(fix.startedThread!)}>Open fix thread</button>}
          {api.dreaming && !data.statusUnavailable && trackable.has(fix.todoId) ? <>
            <button type="button" className={secondary} disabled={busy} onClick={() => {
              props.clearFeedback?.();
              setAdopting(fix.todoId);
              select("live:" + fix.todoId);
            }}>Mark live…</button>
            {props.active && selected === "live:" + fix.todoId && adopting === fix.todoId && <FactorySlideover
              title={fix.title} titleId="dreaming-live" returnFocus={heading} onClose={() => { if (!busy) select(undefined); }}>
              <div className="factory-dream__review">{track(fix.todoId, fix.actor)}
                {props.feedback.failed && <span role="alert">{props.feedback.text}</span>}
              </div>
            </FactorySlideover>}
          </> : <span>Tracking unavailable. Refresh to confirm this fix with the owner.</span>}
        </div>
      </div>)}
    </section>}
    <section>
      {!scopedFixes.length && <h2>Tracked repairs</h2>}
      <h3>Measured change</h3>
      {!evaluations.length && <p>Mark an adopted fix live to compare cost or tokens per run.</p>}
      {evaluations.map(row => {
        const thread = row.startedThread ?? fixes.get(row.id)?.startedThread;
        const key = row.projectKey ?? row.targetProjectKey;
        const project = key && projects.get(key);
        const name = project && !project.remoteOnly ? project.label : key && props.untracked?.get(key);
        const scope = name ? (row.targetProjectKey ? "Unassigned → " : "") + name
          : key ? "Scope unavailable" : "Local profile";
        const failure = isFailureShare(row.metric);
        const amount = (n: number) => failure ? failurePercent(n) : row.metric === "usd" ? dollars(n) : n.toLocaleString() + " tokens";
        const days = evaluationDaysLeft(row, Date.now());
        const label = row.status === "improved" ? (days ? "Better so far" : "Better after")
          : row.status === "regressed" ? (days ? "Worse so far" : "Worse after") : row.status;
        return <div className="factory-dream__row" key={row.id}>
          <strong>{scope}{row.sampled && " · Partial sample"}</strong>
          <p>{row.slug} · {label}</p>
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
        <dl className="factory-dream__metrics">
          <div><dt>Measured spend</dt><dd>{savings.measuredUsd ? dollars(savings.measuredUsd) : "Unmeasured"}</dd></div>
          <div><dt>Estimated spend</dt><dd>{dollars(savings.estimatedUsd)}</dd></div>
          <div><dt>Modeled savings</dt><dd>{dollars(savings.savedUsd.p50)}</dd></div>
          <div><dt>Estimated range</dt><dd>{dollars(savings.savedUsd.low)} – {dollars(savings.savedUsd.high)}</dd></div>
        </dl>
        <p>Regular baseline{savings.partial && " · Partial data"}</p>
        <p>Profile totals include other automations. A change in cost alone does not establish its cause.</p>
      </>}
    </section>
  </>;
}
