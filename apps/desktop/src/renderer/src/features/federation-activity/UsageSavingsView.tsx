import { useEffect, useId, useState } from "react";
import {
  savingsPresets, savingsWindows, type AutomationSavingsSummary, type SavingsDay, type DreamingActor,
  type DreamingCandidate, type DreamingEvaluation, type DreamingResult, type DreamingSchedule,
  type SavingsLeader, type SavingsRequest,
} from "@pwragent/shared/automation-savings";
import { Select } from "../../components/Select";
import type { DesktopApi } from "../../lib/desktop-api";
import { useDreamingAgents } from "./useDreamingAgents";
import {
  DREAMING_EVALUATION_DAYS, DREAMING_RESERVE_USD, dreamingActor, dreamingActorKey, dreamingExitLabel,
  dreamingFailed, dreamingProposals, dreamingRunBlock, dreamingSchedule, dreamingStatusLabel,
  evaluationChangePct, evaluationDaysLeft, failurePercent, isFailureShare, proposalEvaluation, type DreamingProposal,
} from "./savings-dreaming";
import "./usage-savings.css";

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const dollars = (amount: number) => amount > 0 && amount < 0.01 ? "$" + amount.toFixed(amount < 0.0001 ? 6 : 4) : currency.format(amount);
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const hours = (amount: number) => amount.toLocaleString("en-US", { maximumFractionDigits: 1 }) + " h";
const dateLabel = (day: SavingsDay) => new Date(day.date).toLocaleDateString("en-US", {
  timeZone: "UTC", month: "short", day: "numeric",
});
const timeLabel = (at: number) => new Date(at).toLocaleString("en-US", {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});
const count = (n: number, noun: string) => n.toLocaleString("en-US") + " " + noun + (n === 1 ? "" : "s");

const turnCostNames: Record<SavingsRequest["baseline"], string> = {
  smol: "Smol", regular: "Regular", smart: "Smart", ultra: "Ultra",
};

type Dreaming = { schedule?: DreamingSchedule; result?: DreamingResult; proposals: DreamingProposal[] };

/**
 * Bounded Dreaming reads: the one Dreaming schedule the owner selects, the
 * workflow's own status, and the open cards of the thread Dreaming runs in.
 * Runs on mount and Refresh, never on a timer or a Turn cost or Period change.
 */
function useDreaming(desktopApi: DesktopApi | undefined, revision: number) {
  const [dreaming, setDreaming] = useState<Dreaming>();
  useEffect(() => {
    let current = true;
    if (!desktopApi?.readDreamingSchedule && !desktopApi?.dreaming) return;
    void (async () => {
      const [schedule, result] = await Promise.all([
        desktopApi.readDreamingSchedule?.(),
        desktopApi.dreaming?.({ action: "status" }).catch(() => undefined),
      ]);
      const owner = schedule ?? result?.last?.actor;
      const todos = owner && desktopApi.listThreadTodos
        ? (await desktopApi.listThreadTodos({ status: "open", backend: owner.backend, threadId: owner.threadId })).todos
        : [];
      if (current) setDreaming({ schedule, result, proposals: dreamingProposals(todos) });
    })().catch(() => { if (current) setDreaming(undefined); });
    return () => { current = false; };
  }, [desktopApi, revision]);
  return [dreaming, setDreaming] as const;
}

function SegmentedControl<T extends string | number>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  const id = useId();
  return <span className="savings-control">
    <span id={id}>{label}</span>
    <span className="usage-segmented" role="group" aria-labelledby={id}>
      {options.map((option) => <button type="button" key={option.value} aria-pressed={value === option.value}
        onClick={() => onChange(option.value)}>{option.label}</button>)}
    </span>
  </span>;
}

function SavedChart({ daily }: { daily: SavingsDay[] }) {
  const headingId = useId();
  const [index, select] = useState(daily.length - 1);
  const day = daily[index]!;
  const peak = Math.max(...daily.map((d) => d.savedUsd));
  const parts = [
    ["Modeled savings", day.savedUsd], ["Avoided turns worth", day.substitutedUsd],
    ["Measured spend", day.measuredUsd], ["Estimated spend", day.estimatedUsd ?? day.llmUsd - day.measuredUsd],
    ...(day.promptCacheSavedUsd != null ? [["Prompt cache", day.promptCacheSavedUsd] as const] : []),
  ] as const;
  return <section className="savings-chart" aria-labelledby={headingId}>
    <div className="savings-line"><h3 id={headingId}>Modeled savings per day</h3><span>UTC</span></div>
    <div className="savings-plot">
      <div className="savings-axis" aria-hidden="true">{[1, 0.5, 0].map((f) => <span key={f}>{dollars(peak * f)}</span>)}</div>
      <div className="savings-bars" role="slider" tabIndex={0} aria-label="Modeled savings per day"
        aria-valuemin={1} aria-valuemax={daily.length} aria-valuenow={index + 1}
        aria-valuetext={dateLabel(day) + ": " + parts.map(([label, cost]) => label + " " + dollars(cost)).join(", ")} onKeyDown={(event) => {
          const next = { ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1,
            ArrowUp: index + 1, Home: 0, End: daily.length - 1 }[event.key];
          if (next !== undefined) {
            event.preventDefault();
            select(Math.max(0, Math.min(next, daily.length - 1)));
          }
        }}>
        {daily.map((d, i) => <div key={d.date} className={i === index ? "is-selected" : ""}
          onPointerEnter={() => select(i)} onPointerDown={() => select(i)}>
          <i style={{ height: peak ? (d.savedUsd / peak * 100) + "%" : "0%" }} />
        </div>)}
      </div>
      <div className="savings-dates" aria-hidden="true">
        <span>{dateLabel(daily[0]!)}</span><span>{dateLabel(daily.at(-1)!)}</span>
      </div>
    </div>
    <p className="savings-breakdown" aria-hidden="true">
      <span>{dateLabel(day)}</span>
      {parts.map(([label, cost]) => <span key={label}>{label} <b>{dollars(cost)}</b></span>)}
    </p>
  </section>;
}

function Leaders({ title, rows }: { title: string; rows: SavingsLeader[] }) {
  const headingId = useId();
  return <section aria-labelledby={headingId}>
    <h3 id={headingId}>{title}</h3>
    {rows.length ? <table aria-label={title}>
      <thead><tr><th scope="col">Name</th><th scope="col">Share</th><th scope="col">Saved</th>
        <th scope="col">Runs</th><th scope="col">Per run</th></tr></thead>
      <tbody>{rows.map((row) => <tr key={row.slug}>
        <th scope="row">{row.slug}</th><td>{row.sharePct}%</td><td>{dollars(row.savedUsd)}</td>
        <td>{row.runs.toLocaleString()}</td><td>{dollars(row.avgSavedUsd)}</td>
      </tr>)}</tbody>
    </table> : <p>No runs in this period.</p>}
  </section>;
}

function PreviewScan({ preview }: { preview: NonNullable<DreamingResult["preview"]> }) {
  const headingId = useId();
  const { candidates, proposals = [] } = preview;
  const offered = proposals.filter(item => item.status !== "new").length;
  const untargeted = proposals.filter(item => item.status === "new"
    && !item.projectKey && !item.targetProjectKey && !preview.targetProjectKey).length;
  const ready = proposals.length - offered - untargeted;
  const fixes = proposals.length === 1 ? "1 proposed fix" : proposals.length + " proposed fixes";
  return <section className="savings-preview" aria-labelledby={headingId}>
    <div className="savings-line">
      <h4 id={headingId}>Preview scan</h4>
      <span className="savings-note">
        {proposals.length ? fixes : count(candidates.length, "candidate")}
        {proposals.length > 0 && candidates.length > 0 && " · " + count(candidates.length, "candidate")}
        {" · "}{preview.sampled ? "Sampled activity" : "All activity in 7 days"}
        {preview.estimatedUsd > 0 && " · A run would cost about " + dollars(preview.estimatedUsd)}
      </span>
    </div>
    {proposals.length > 0 && <p className="savings-note">
      {ready} ready for review · {offered} already offered · {untargeted} without a project.
      {" "}Open Dreaming in Factory to inspect the evidence and choose a project.
    </p>}
    {candidates.length
      ? <table aria-label="Preview candidates">
        <thead><tr><th scope="col">Name</th><th scope="col">Source</th><th scope="col">Runs</th>
          <th scope="col">Spend</th><th scope="col">Tokens</th></tr></thead>
        <tbody>{candidates.map((candidate: DreamingCandidate, index) => <tr key={candidate.source + candidate.slug + index}>
          <th scope="row">{candidate.slug}</th><td>{candidate.source}</td><td>{candidate.runs.toLocaleString("en-US")}</td>
          {candidate.source === "correction" ? <><td>—</td><td>—</td></>
            : <><td>{dollars(candidate.micros / 1e6)}</td><td>{compact.format(candidate.tokens)}</td></>}
        </tr>)}</tbody>
      </table>
      : !proposals.length && <p>No repeated corrections or recurring spend to review.</p>}
  </section>;
}

const evaluationLabels: Record<DreamingEvaluation["status"], string> = {
  collecting: "Collecting", improved: "Better after", regressed: "Worse after",
  unchanged: "No clear change", inconclusive: "Inconclusive",
};

function perRun(evaluation: DreamingEvaluation, value: number) {
  if (isFailureShare(evaluation.metric)) return failurePercent(value);
  return evaluation.metric === "usd" ? dollars(value) : compact.format(value) + " tokens";
}

function Evaluations({ evaluations, now }: { evaluations: DreamingEvaluation[]; now: number }) {
  const headingId = useId();
  return <section className="savings-evaluations" aria-labelledby={headingId}>
    <div className="savings-line">
      <h4 id={headingId}>Tracked changes</h4>
      <span className="savings-note">Sampled per-run averages, {DREAMING_EVALUATION_DAYS} days before and after.
        A difference does not show the change caused it.</span>
    </div>
    <table aria-label="Tracked changes">
      <thead><tr><th scope="col">Change</th><th scope="col">Result</th><th scope="col">Per run</th>
        <th scope="col">Runs</th><th scope="col">Success</th></tr></thead>
      <tbody>{evaluations.map((evaluation) => {
        const failure = isFailureShare(evaluation.metric);
        const change = evaluationChangePct(evaluation);
        const { status, beforeSuccessPct, afterSuccessPct } = evaluation;
        return <tr key={evaluation.id}>
          <th scope="row">{evaluation.slug}<small>Since {timeLabel(evaluation.startedAt)}</small></th>
          <td className={"savings-evaluation is-" + status}>{evaluationLabels[status]}
            {status === "collecting" && <small>{count(evaluationDaysLeft(evaluation, now), "day")} left</small>}</td>
          <td>{perRun(evaluation, evaluation.before)}{evaluation.after !== undefined && " → " + perRun(evaluation, evaluation.after)}
            {failure ? <small>Failed or retried turns{evaluation.after !== undefined
              && " · " + Number((evaluation.after - evaluation.before).toFixed(1)) + " pp"}</small>
              : change !== undefined && <small>{(change > 0 ? "+" : "") + change.toFixed(0)}%</small>}</td>
          <td>{evaluation.beforeRuns.toLocaleString("en-US")} / {evaluation.afterRuns.toLocaleString("en-US")}</td>
          <td>{beforeSuccessPct === undefined ? "—" : beforeSuccessPct.toFixed(0) + "%"}
            {afterSuccessPct !== undefined && " → " + afterSuccessPct.toFixed(0) + "%"}</td>
        </tr>;
      })}</tbody>
    </table>
  </section>;
}

function CorrectionRow({ proposal }: { proposal: DreamingProposal }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <li>
    <span className="savings-kind">{proposal.kind}</span>
    <span>{proposal.slug}<small>{proposal.evidence}{proposal.file && <> · <span className="savings-path">{proposal.file}</span></>}</small>
      {proposal.reviewHint && <small>{proposal.reviewHint}</small>}</span>
    <span className="savings-proposal__actions">
      {proposal.draft && <button type="button" className="savings-link" aria-expanded={open} aria-controls={id}
        aria-label={"Diff for " + proposal.slug} onClick={() => setOpen(!open)}>Diff</button>}
      <span className="savings-tracking">Review only</span>
    </span>
    {open && <code id={id} className="savings-proposal__more">{proposal.draft}</code>}
  </li>;
}

function Corrections({ rows }: { rows: DreamingProposal[] }) {
  const [expanded, setExpanded] = useState(false);
  return <div className="savings-dreaming__group">
    <h4>{count(rows.length, "correction")} to review</h4>
    <ul className="savings-proposals" aria-label="Open Dreaming corrections">
      {(expanded ? rows : rows.slice(0, 3)).map(row => <CorrectionRow key={row.id} proposal={row} />)}
    </ul>
    {rows.length > 3 && <button type="button" className="savings-link" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer corrections" : "Show all " + rows.length + " corrections"}</button>}
    <p className="savings-note">{rows.some(row => row.draft) && "Apply changes manually. "}
      In the Dreaming thread, mark the to-do done after addressing it or dismiss it.</p>
  </div>;
}

function ProposalRow({ proposal, tracking, disabled, onTest, onTrack }: {
  proposal: DreamingProposal;
  tracking: boolean;
  disabled: boolean;
  onTest: () => Promise<DreamingResult["test"]>;
  onTrack: () => Promise<boolean>;
}) {
  const draftId = useId();
  const [draft, setDraft] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [busy, setBusy] = useState<"test" | "track">();
  const [test, setTest] = useState<DreamingResult["test"] | "error">();
  const [trackError, setTrackError] = useState(false);
  return <li>
    <span className="savings-kind">{proposal.kind}</span>
    <span><b>{proposal.slug}</b>{proposal.evidence && <small>{proposal.evidence}</small>}</span>
    <span className="savings-proposal__actions">
      {proposal.draft && <button type="button" className="savings-link" aria-expanded={draft} aria-controls={draftId}
        aria-label={"View draft for " + proposal.slug} onClick={() => setDraft(!draft)}>Draft</button>}
      <button type="button" className="usage-button" disabled={disabled || busy !== undefined}
        aria-label={"Test " + proposal.slug} onClick={() => {
          setBusy("test");
          void onTest().then((result) => setTest(result ?? "error"), () => setTest("error"))
            .finally(() => setBusy(undefined));
        }}>{busy === "test" ? "Testing…" : "Test"}</button>
      {tracking
        ? <span className="savings-tracking">Tracking</span>
        : <button type="button" className="savings-link" aria-expanded={adopting} disabled={disabled}
          aria-label={"I adopted " + proposal.slug} onClick={() => setAdopting(!adopting)}>I adopted this</button>}
    </span>
    {draft && <code id={draftId} className="savings-proposal__more">{proposal.draft}</code>}
    {test && <p className={"savings-proposal__more savings-result" + (test !== "error" && test.passed ? " is-pass" : " is-fail")}
      aria-live="polite">
      {test === "error" ? "Couldn’t run the test. Try again." : (test.passed ? "Test passed" : "Test failed") + " · " + test.detail}
    </p>}
    {adopting && !tracking && <div className="savings-proposal__more savings-adopt" role="group"
      aria-label={"Track " + proposal.slug}>
      <p>Confirm only once this change is live. Dreaming then compares sampled runs for {DREAMING_EVALUATION_DAYS} days
        before and after. Nothing is published.</p>
      <span className="savings-line">
        <button type="button" className="usage-button savings-cta" disabled={busy !== undefined} onClick={() => {
          setBusy("track");
          setTrackError(false);
          void onTrack().then((ok) => { if (ok) setAdopting(false); else setTrackError(true); }, () => setTrackError(true))
            .finally(() => setBusy(undefined));
        }}>{busy === "track" ? "Starting…" : "Track " + DREAMING_EVALUATION_DAYS + " days"}</button>
        <button type="button" className="usage-button" onClick={() => setAdopting(false)}>Cancel</button>
        {trackError && <span className="savings-result is-fail" role="alert">Couldn’t start tracking. Try again.</span>}
      </span>
    </div>}
  </li>;
}

function DreamingSection({ dreaming, update, desktopApi }: {
  dreaming: Dreaming;
  update: (next: Dreaming) => void;
  desktopApi?: DesktopApi;
}) {
  const headingId = useId();
  const agentLabelId = useId();
  const { schedule, result } = dreaming;
  const proposals = dreaming.proposals.filter(row => !row.reviewOnly);
  const corrections = dreaming.proposals.filter(row => row.reviewOnly);
  const evaluations = result?.evaluations ?? [];
  const last = result?.last;
  const { agents, loading, loadMore, error: agentError } = useDreamingAgents(desktopApi, !schedule);
  const [chosen, setChosen] = useState<DreamingActor>();
  const [busy, setBusy] = useState<"run" | "preview" | "schedule">();
  const [failure, setFailure] = useState<string>();
  const [preview, setPreview] = useState<DreamingResult["preview"]>();
  const [expanded, setExpanded] = useState(false);
  const actor = dreamingActor({ schedule, chosen, last: last?.actor });
  // Only backend and threadId cross IPC, never the rest of the schedule record.
  const owner = dreamingActor({ schedule, last: last?.actor });
  const now = Date.now();
  const block = dreamingRunBlock({ now, actor, last, nextAllowedAt: result?.nextAllowedAt });

  const options = new Map(agents.map((agent) => [dreamingActorKey(agent.actor), agent]));
  if (last && !options.has(dreamingActorKey(last.actor))) {
    options.set(dreamingActorKey(last.actor), { actor: last.actor, label: "Agent from the last run" });
  }

  function act<T>(name: NonNullable<typeof busy>, message: string, task: () => Promise<T>, done: (value: T) => void) {
    setBusy(name);
    setFailure(undefined);
    void task().then(done, () => setFailure(message)).finally(() => setBusy(undefined));
  }
  const applyResult = (next: DreamingResult) => update({ ...dreaming, result: next });
  const toggleSchedule = schedule
    ? schedule.status === "enabled" ? desktopApi?.pauseAutomation : desktopApi?.resumeAutomation
    : undefined;
  const visible = expanded ? proposals : proposals.slice(0, 3);
  const cadence = schedule?.schedule;
  const daily = cadence?.kind === "interval" && cadence.unit === "hours" && cadence.every === 24;

  return <section className="savings-dreaming" aria-labelledby={headingId}>
    <div className="savings-line">
      <h3 id={headingId}>Dreaming</h3>
      <span className="savings-dreaming__status">
        {!schedule ? <span className="savings-state is-off"><strong>Not scheduled</strong></span>
          : <span className={"savings-state" + (schedule.status === "enabled" ? " is-on" : "")}>
            <strong>{schedule.status === "paused" ? "Paused" : daily ? "Scheduled daily" : "Scheduled"}</strong></span>}
        {schedule?.status === "enabled" && schedule.nextRunAt !== undefined && <span>Next {timeLabel(schedule.nextRunAt)}</span>}
        {owner && desktopApi?.openUsageThreadInMainWindow && <button type="button" className="savings-link"
          onClick={() => void desktopApi.openUsageThreadInMainWindow!({ backend: owner.backend, threadId: owner.threadId })}>
          Open thread</button>}
      </span>
    </div>
    <div className="savings-dreaming__bar">
      {!schedule && <span className="savings-control">
        <span id={agentLabelId}>Agent</span>
        <Select className="savings-agent" aria-labelledby={agentLabelId}
          value={actor ? dreamingActorKey(actor) : ""}
          disabled={!options.size}
          placeholder={loading ? "Loading Agents…" : options.size || loadMore || agentError ? "Choose an Agent" : "No Full Access Agents"}
          options={[...options].map(([value, agent]) => ({ value, label: agent.label }))}
          onChange={(value) => setChosen(options.get(value)?.actor)} />
        {loadMore && <button type="button" className="usage-button" disabled={loading || Boolean(busy)}
          onClick={() => void loadMore()}>Load more Agents</button>}
      </span>}
      {desktopApi?.dreaming && <>
        <button type="button" className="usage-button savings-cta" disabled={block !== undefined || busy !== undefined}
          onClick={() => act("run", "Couldn’t start Dreaming. Try again.",
            () => desktopApi.dreaming!({ action: "run", actor: actor! }), applyResult)}>
          {busy === "run" ? "Starting…" : "Run now"}</button>
        <button type="button" className="usage-button" disabled={busy !== undefined}
          onClick={() => act("preview", "Couldn’t scan. Try again.", () => desktopApi.dreaming!({ action: "preview" }),
            (next) => { setPreview(next.preview); applyResult(next); })}>
          {busy === "preview" ? "Scanning…" : "Preview scan"}</button>
      </>}
      {schedule ? toggleSchedule && <button type="button" className="usage-button" disabled={busy !== undefined}
        onClick={() => act("schedule", "Couldn’t change the schedule. Try again.",
          () => toggleSchedule({ automationId: schedule.id }),
          (response) => update({ ...dreaming, schedule: dreamingSchedule(response.automation) }))}>
        {schedule.status === "enabled" ? "Pause" : "Resume"}</button>
        : desktopApi?.createAutomation && <button type="button" className="usage-button"
          disabled={!actor || busy !== undefined}
          onClick={() => act("schedule", "Couldn’t schedule Dreaming. Try again.", () => desktopApi.createAutomation!({
            ...actor!,
            executionMode: "script",
            scriptSlug: "dreaming",
            name: "Dreaming",
            taskPrompt: "Scan recurring spend and propose optimizations for review.",
            schedule: { kind: "interval", every: 24, unit: "hours" },
            dailyRunLimit: 1,
            enabled: true,
            nextRunAt: Date.now() + 86_400_000,
          }), (response) => update({ ...dreaming, schedule: dreamingSchedule(response.automation) }))}>
          Schedule daily</button>}
    </div>
    <p className="savings-run" aria-live="polite">
      {last ? <>
        <span>Last run {timeLabel(last.at)}</span>
        <strong className={dreamingFailed(last.status) ? "is-failed" : undefined}>{dreamingStatusLabel(last.status)}</strong>
        {last.exit && <span>{dreamingExitLabel(last.exit, dreaming.proposals.length)}</span>}
      </> : schedule?.lastRunAt !== undefined
        ? <span>Last run {timeLabel(schedule.lastRunAt)}</span>
        : <span>No runs yet</span>}
      {block?.reason === "running" && <span>Refresh to see results</span>}
      {block?.reason === "cooldown" && <span>Run now available {timeLabel(block.until)}</span>}
      {block?.reason === "agent" && !loading && <span>{agentError ? "Could not read Agents. Refresh to retry."
        : loadMore ? "Showing part of the Agent list. Load more to see other local Full Access Agents."
        : options.size
        ? "Choose an Agent to run Dreaming"
        : "Give an Agent Full Access in the main window, then Refresh"}</span>}
    </p>
    {failure && <p className="savings-result is-fail" role="alert">{failure}</p>}
    <p className="savings-note">Preview scan uses no inference. A run sets aside up to {dollars(DREAMING_RESERVE_USD)} for
      classification, a reserve rather than a billing cap.</p>
    {preview && <PreviewScan preview={preview} />}
    {proposals.length > 0 && <div className="savings-dreaming__group">
      <h4>{count(proposals.length, "proposal")} waiting</h4>
      <ul className="savings-proposals" aria-label="Open Dreaming proposals">
        {visible.map((proposal) => <ProposalRow key={proposal.id} proposal={proposal}
          tracking={proposalEvaluation(proposal, evaluations) !== undefined}
          disabled={!owner || !desktopApi?.dreaming}
          onTest={async () => (await desktopApi!.dreaming!({ action: "test", actor: owner!, todoId: proposal.id })).test}
          onTrack={async () => {
            const next = await desktopApi!.dreaming!({ action: "track", actor: owner!, todoId: proposal.id });
            applyResult(next);
            return proposalEvaluation(proposal, next.evaluations) !== undefined;
          }} />)}
      </ul>
      {proposals.length > 3 && <button type="button" className="savings-link" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer" : "Show all " + proposals.length + " proposals"}</button>}
      <p className="savings-note">Testing a draft changes no configuration. Open the thread to ask for deeper analysis.</p>
    </div>}
    {corrections.length > 0 && <Corrections rows={corrections} />}
    {evaluations.length > 0 && <Evaluations evaluations={evaluations} now={now} />}
  </section>;
}

function SavingsStart({ dreaming, update, desktopApi }: {
  dreaming?: Dreaming;
  update: (next: Dreaming) => void;
  desktopApi?: DesktopApi;
}) {
  const headingId = useId();
  const last = dreaming?.result?.last;
  const ran = (last !== undefined && !dreamingFailed(last.status)) || dreaming?.schedule?.lastRunStatus === "completed"
    || Boolean(dreaming?.proposals.length);
  return <section className="savings-start" aria-labelledby={headingId}>
    <h3 id={headingId}>Savings start when automation does an Agent’s work</h3>
    <p>Each script or workflow run that replaces an Agent turn is valued at the Turn cost, minus what the automation
      spent. Dreaming finds the turns worth replacing.</p>
    <ol className="savings-steps">
      <li className={ran ? "is-done" : undefined}><div>
        <strong>Run Dreaming</strong>
        <p>Dreaming looks for repeated corrections and recurring spend in the last 7 days of local activity.</p>
      </div></li>
      <li className={dreaming?.result?.evaluations.length ? "is-done" : undefined}><div>
        <strong>Review proposals</strong>
        <p>Review instruction changes, test proposals and track adopted fixes in Dreaming.</p>
      </div></li>
      <li><div>
        <strong>Savings appear here</strong>
        <p>When an adopted script or workflow runs instead of an Agent turn, this view shows its modeled savings.</p>
      </div></li>
    </ol>
    {dreaming && <DreamingSection dreaming={dreaming} update={update} desktopApi={desktopApi} />}
  </section>;
}

function SavingsReport({ data, dreaming, update, desktopApi }: {
  data: AutomationSavingsSummary;
  dreaming?: Dreaming;
  update: (next: Dreaming) => void;
  desktopApi?: DesktopApi;
}) {
  const explainId = useId();
  const [explain, setExplain] = useState(false);
  const { savedUsd, agentHours, assumption, multiplier, measuredUsd, estimatedUsd, daily, calibration } = data;
  const cache = data.promptCacheSavedUsd;
  const turnCost = turnCostNames[data.baseline];
  return <div className="savings-report">
    <div className="savings-line">
      <p>{dateLabel(daily[0]!)} – {dateLabel(daily.at(-1)!)} · UTC · This profile</p>
      <button type="button" className="savings-link" aria-expanded={explain} aria-controls={explainId}
        onClick={() => setExplain(!explain)}>How savings are counted</button>
    </div>
    {explain && <dl className="savings-explain" id={explainId}>
      <div><dt>Avoided turns</dt><dd>{data.substitutions.toLocaleString("en-US")} from scripts, workflows and routing.
        Workflow totals include the scripts they ran.</dd></div>
      <div><dt>Turn cost · {turnCost}</dt><dd>{dollars(assumption.usd.p50)} and {assumption.minutes.p50} min each.
        The range uses {dollars(assumption.usd.low)} to {dollars(assumption.usd.high)}.</dd>
        {calibration && <dd>For reference, priced turns on this profile have a median of
          {" " + dollars(calibration.medianUsd)} across {count(calibration.samples, "turn")}.</dd>}</div>
      <div><dt>Measured usage</dt><dd>Spend uses recorded token prices. The prompt cache discount compares reported cache reads
        with the same tokens at full price. Spend already includes that discount. Missing prices are excluded.</dd></div>
      <div><dt>Estimated spend</dt><dd>Work without a reported price uses an admission estimate.
        The final invoice can differ.</dd></div>
      <div className="savings-explain__sum"><dt>Modeled savings</dt><dd>The model subtracts measured and estimated spend from
        the value of avoided turns, with a minimum of zero per entry. A baseline change affects modeled savings only.
        Validate classifier savings with a live run and provider usage.
        Routing accounts for {dollars(data.routingSavedUsd)} of modeled savings. Shares are within each table.
        {data.dreamingCostUsd ? " Dreaming’s own " + dollars(data.dreamingCostUsd) + " counts as cost, never as savings." : ""}
      </dd></div>
    </dl>}
    <dl className="savings-kpis">
      <div><dt>Measured spend</dt><dd>{!measuredUsd && estimatedUsd ? "Unpriced" : dollars(measuredUsd)}</dd>
        <dd>Reported usage at recorded rates</dd></div>
      <div><dt>Prompt cache savings</dt><dd>{cache == null ? "Unavailable" : dollars(cache)}</dd>
        <dd>Discount included in measured spend</dd></div>
      <div><dt>Estimated spend</dt><dd>{dollars(estimatedUsd)}</dd>
        <dd>Admission estimates for unpriced work</dd></div>
      <div className="savings-modeled"><dt>Modeled savings ({data.days}d)</dt><dd>{dollars(savedUsd.p50)}</dd>
        <dd>Range {dollars(savedUsd.low)} – {dollars(savedUsd.high)}</dd></div>
      <div className="savings-modeled"><dt>Modeled Agent-hours</dt><dd>{hours(agentHours.p50)}</dd><dd>Range {hours(agentHours.low)} – {hours(agentHours.high)}</dd>
        <dd>{assumption.minutes.p50} min per avoided turn</dd></div>
      <div className="savings-modeled"><dt>Self-optimization</dt><dd>{multiplier === null ? "—" : multiplier.toFixed(1) + "×"}</dd>
        <dd>Modeled savings ÷ automation cost</dd>
        {data.dreamingCostUsd ? <dd>Includes {dollars(data.dreamingCostUsd)} Dreaming</dd> : null}</div>
    </dl>
    {dreaming && <DreamingSection dreaming={dreaming} update={update} desktopApi={desktopApi} />}
    <SavedChart key={data.days} daily={daily} />
    <div className="savings-tables">
      <Leaders title="Top scripts" rows={data.topScripts} />
      <Leaders title="Top workflows" rows={data.topWorkflows} />
    </div>
  </div>;
}

export function UsageSavingsView({ desktopApi, lens }: { desktopApi?: DesktopApi; lens: React.ReactNode }) {
  const [days, setDays] = useState<SavingsRequest["days"]>(30);
  const [baseline, setBaseline] = useState<SavingsRequest["baseline"]>("regular");
  const [revision, refresh] = useState(0);
  const [data, setData] = useState<AutomationSavingsSummary>();
  const [error, setError] = useState(false);
  const [linkError, setLinkError] = useState(false);
  const [dreaming, setDreaming] = useDreaming(desktopApi?.openFactoryWindow ? undefined : desktopApi, revision);
  useEffect(() => {
    let current = true;
    setData(undefined);
    setError(false);
    if (!desktopApi?.readAutomationSavings) setError(true);
    else void desktopApi.readAutomationSavings({ days, baseline }).then((summary) => {
      if (current) setData(summary);
    }, () => { if (current) setError(true); });
    return () => { current = false; };
  }, [desktopApi, days, baseline, revision]);
  return <div className="usage-workspace savings-view">
    <div className="usage-controls">
      {lens}
      <span className="usage-controls__spacer" />
      <SegmentedControl label="Turn cost" value={baseline} onChange={setBaseline}
        options={savingsPresets.map((preset) => ({ value: preset, label: turnCostNames[preset] }))} />
      <SegmentedControl label="Period" value={days} onChange={setDays}
        options={savingsWindows.map((period) => ({ value: period, label: period + "d" }))} />
      <button type="button" className="usage-button" onClick={() => refresh(revision + 1)}>Refresh</button>
    </div>
    {desktopApi?.openFactoryWindow && <div className="savings-line">
      <span>Review recurring costs, failures and tracked repairs in Factory.</span>
      <button type="button" className="usage-button" onClick={() => {
        setLinkError(false);
        void desktopApi.openFactoryWindow!("dreaming").catch(() => setLinkError(true));
      }}>Open Dreaming in Factory</button>
      {linkError && <span role="alert">Open Factory on the local machine and select Dreaming.</span>}
    </div>}
    {data?.partial && <p className="usage-coverage" role="status">
      <strong>Showing the newest 20,000 entries.</strong><span>Earlier days in this period may be undercounted.</span>
    </p>}
    {error ? <p role="alert" className="usage-error">Couldn’t read savings. Refresh to try again.</p>
      : !data ? <p className="usage-empty" role="status">Reading savings…</p>
      : data.substitutions || data.measuredUsd || data.estimatedUsd || data.promptCacheSavedUsd
        ? <SavingsReport data={data} dreaming={dreaming} update={setDreaming} desktopApi={desktopApi} />
        : <SavingsStart dreaming={dreaming} update={setDreaming} desktopApi={desktopApi} />}
  </div>;
}
