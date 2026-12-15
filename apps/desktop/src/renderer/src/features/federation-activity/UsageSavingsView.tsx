import { useEffect, useId, useState } from "react";
import {
  savingsPresets, savingsWindows, type AutomationSavingsSummary, type SavingsDay,
  type DreamingSchedule, type SavingsLeader, type SavingsRequest,
} from "@pwragent/shared/automation-savings";
import type { DesktopApi } from "../../lib/desktop-api";
import { dreamingProposals, type DreamingProposal } from "./savings-dreaming";
import "./usage-savings.css";

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const dollars = (amount: number) => amount > 0 && amount < 0.01 ? "$" + amount.toFixed(6) : currency.format(amount);
const hours = (amount: number) => amount.toLocaleString("en-US", { maximumFractionDigits: 1 }) + " h";
const dateLabel = (day: SavingsDay) => new Date(day.date).toLocaleDateString("en-US", {
  timeZone: "UTC", month: "short", day: "numeric",
});
const timeLabel = (at: number) => new Date(at).toLocaleString("en-US", {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

const turnCostNames: Record<SavingsRequest["baseline"], string> = {
  smol: "Smol", regular: "Regular", smart: "Smart", ultra: "Ultra",
};
export const DREAMING_PROMPT = 'Run workflow_trigger with {"slug":"dreaming"} and report any proposed changes.';

const runStatusLabels: Partial<Record<NonNullable<DreamingSchedule["lastRunStatus"]>, string>> = {
  completed: "succeeded", failed: "failed", cancelled: "cancelled", skipped: "skipped", running: "running",
};

type Dreaming = { schedule?: DreamingSchedule; proposals: DreamingProposal[] };

/**
 * Bounded Dreaming reads: the one Dreaming schedule the owner selects and the
 * open cards of that schedule's own thread. Runs on mount and Refresh, never
 * on a Turn cost or Period change.
 */
function useDreaming(desktopApi: DesktopApi | undefined, revision: number) {
  const [dreaming, setDreaming] = useState<Dreaming>();
  useEffect(() => {
    let current = true;
    const readDreamingSchedule = desktopApi?.readDreamingSchedule;
    if (!readDreamingSchedule) return;
    void (async () => {
      const schedule = await readDreamingSchedule();
      const todos = schedule && desktopApi.listThreadTodos
        ? (await desktopApi.listThreadTodos({
          status: "open", backend: schedule.backend, threadId: schedule.threadId,
        })).todos
        : [];
      if (current) setDreaming({ schedule, proposals: dreamingProposals(todos) });
    })().catch(() => { if (current) setDreaming(undefined); });
    return () => { current = false; };
  }, [desktopApi, revision]);
  return dreaming;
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
    ["Saved", day.savedUsd], ["Avoided turns worth", day.substitutedUsd],
    ["LLM spend", day.llmUsd], ["Measured spend", day.measuredUsd],
  ] as const;
  return <section className="savings-chart" aria-labelledby={headingId}>
    <div className="savings-line"><h3 id={headingId}>Saved per day</h3><span>UTC</span></div>
    <div className="savings-plot">
      <div className="savings-axis" aria-hidden="true">{[1, 0.5, 0].map((f) => <span key={f}>{dollars(peak * f)}</span>)}</div>
      <div className="savings-bars" role="slider" tabIndex={0} aria-label="Saved per day"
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

function DreamingStatus({ schedule, desktopApi }: { schedule?: DreamingSchedule; desktopApi?: DesktopApi }) {
  if (!schedule) return <span className="savings-state is-off"><strong>Not scheduled</strong></span>;
  const enabled = schedule.status === "enabled";
  const lastStatus = schedule.lastRunStatus && runStatusLabels[schedule.lastRunStatus];
  return <>
    <span className={"savings-state" + (enabled ? " is-on" : "")}><strong>{enabled ? "Scheduled" : "Paused"}</strong></span>
    {enabled && schedule.nextRunAt !== undefined && <span>Next {timeLabel(schedule.nextRunAt)}</span>}
    {schedule.lastRunAt !== undefined && <span>Last {timeLabel(schedule.lastRunAt)}{lastStatus ? " · " + lastStatus : ""}</span>}
    {desktopApi?.openUsageThreadInMainWindow && <button type="button" className="savings-link"
      onClick={() => void desktopApi.openUsageThreadInMainWindow!({
        backend: schedule.backend, threadId: schedule.threadId,
      })}>Open thread</button>}
  </>;
}

function DreamingSection({ heading, dreaming, desktopApi }: {
  heading: string;
  dreaming: Dreaming;
  desktopApi?: DesktopApi;
}) {
  const headingId = useId();
  const { proposals } = dreaming;
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? proposals : proposals.slice(0, 3);
  return <section className="savings-dreaming" aria-labelledby={headingId}>
    <div className="savings-line">
      <h3 id={headingId}>{heading}</h3>
      <span className="savings-dreaming__status"><DreamingStatus schedule={dreaming.schedule} desktopApi={desktopApi} /></span>
    </div>
    {proposals.length > 0 && <ul className="savings-proposals" aria-label="Open Dreaming proposals">
      {visible.map((proposal) => <li key={proposal.id}>
        <span>{proposal.kind}</span>
        <span><b>{proposal.slug}</b>{proposal.evidence && <small>{proposal.evidence}</small>}</span>
        {proposal.draft && <details>
          <summary aria-label={"View draft for " + proposal.slug}>View draft</summary>
          <code>{proposal.draft}</code>
        </details>}
      </li>)}
    </ul>}
    {proposals.length > 3 && <button type="button" className="savings-link" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer" : "Show all " + proposals.length + " proposals"}</button>}
    <p className="savings-note">
      {proposals.length ? proposalCount(proposals.length) + " waiting. " : ""}
      Review these to-dos in the thread. Starting one tests the draft and changes no configuration.
    </p>
  </section>;
}

const proposalCount = (count: number) => count + (count === 1 ? " proposal" : " proposals");

function CopyPrompt() {
  const [copied, setCopied] = useState("");
  return <div className="savings-line">
    <button type="button" className="usage-button savings-cta" onClick={() => {
      void navigator.clipboard.writeText(DREAMING_PROMPT)
        .then(() => setCopied("Prompt copied"), () => setCopied("Couldn’t copy prompt"));
    }}>Copy Agent prompt</button>
    <span className="savings-note" role="status">{copied || "Paste into any Agent thread to run it once."}</span>
  </div>;
}

function SavingsStart({ dreaming, desktopApi }: { dreaming?: Dreaming; desktopApi?: DesktopApi }) {
  const headingId = useId();
  const ran = dreaming?.schedule?.lastRunStatus === "completed" || Boolean(dreaming?.proposals.length);
  return <section className="savings-start" aria-labelledby={headingId}>
    <h3 id={headingId}>Savings start when automation does an Agent’s work</h3>
    <p>Each script or workflow run that replaces an Agent turn is counted here, minus what the automation cost.
      Dreaming finds the turns worth replacing.</p>
    <ol className="savings-steps">
      <li className={ran ? "is-done" : undefined}><div>
        <strong>Run Dreaming</strong>
        <p>Dreaming reads the last 7 days of Token Miser, automation and Factory activity and drafts scripts,
          routing rules and workflow changes. Classification is capped at $0.008 per run.</p>
        {dreaming?.schedule
          ? !dreaming.proposals.length && <div className="savings-line"><DreamingStatus schedule={dreaming.schedule} desktopApi={desktopApi} /></div>
          : <CopyPrompt />}
      </div></li>
      <li><div>
        <strong>Review proposals</strong>
        {dreaming?.proposals.length
          ? <DreamingSection heading={proposalCount(dreaming.proposals.length) + " waiting"} dreaming={dreaming}
            desktopApi={desktopApi} />
          : <p>Each proposal arrives as a to-do card in the thread that ran Dreaming, with the evidence and a test plan.
            Starting one tests the draft and changes no configuration.</p>}
      </div></li>
      <li><div>
        <strong>Savings appear here</strong>
        <p>When an accepted script or workflow runs instead of an Agent turn, this view shows what it saved.</p>
      </div></li>
    </ol>
  </section>;
}

function SavingsReport({ data, dreaming, desktopApi }: {
  data: AutomationSavingsSummary;
  dreaming?: Dreaming;
  desktopApi?: DesktopApi;
}) {
  const explainId = useId();
  const [explain, setExplain] = useState(false);
  const { savedUsd, agentHours, assumption, multiplier, measuredUsd, estimatedUsd, daily } = data;
  const spend = measuredUsd + estimatedUsd;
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
        The range uses {dollars(assumption.usd.low)} to {dollars(assumption.usd.high)}.</dd></div>
      <div><dt>Automation cost</dt><dd>LLM spend includes {dollars(measuredUsd)} measured and {dollars(estimatedUsd)} estimated
        for usage awaiting pricing.</dd></div>
      <div className="savings-explain__sum"><dt>Net savings</dt><dd>Each entry counts the value of avoided turns minus spend, with a minimum of zero.
        Routing rules saved {dollars(data.routingSavedUsd)} of the total. Shares are within each table.</dd></div>
    </dl>}
    <dl className="savings-kpis">
      <div><dt>Saved ({data.days}d)</dt><dd>{dollars(savedUsd.p50)}</dd><dd>Range {dollars(savedUsd.low)} – {dollars(savedUsd.high)}</dd></div>
      <div><dt>Agent-hours saved</dt><dd>{hours(agentHours.p50)}</dd><dd>Range {hours(agentHours.low)} – {hours(agentHours.high)}</dd>
        <dd>{assumption.minutes.p50} min per avoided turn</dd></div>
      <div><dt>Self-optimization</dt><dd>{multiplier === null ? "—" : multiplier.toFixed(1) + "×"}</dd>
        <dd>Saved ÷ automation spend</dd></div>
      <div><dt>Automation cost</dt><dd>{dollars(spend)}</dd>
        <dd>{estimatedUsd > 0 ? dollars(measuredUsd) + " measured · " + dollars(estimatedUsd) + " estimated" : "All measured"}</dd></div>
    </dl>
    {dreaming && <DreamingSection heading="Dreaming" dreaming={dreaming} desktopApi={desktopApi} />}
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
  const dreaming = useDreaming(desktopApi, revision);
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
    {data?.partial && <p className="usage-coverage" role="status">
      <strong>Showing the newest 20,000 entries.</strong><span>Earlier days in this period may be undercounted.</span>
    </p>}
    {error ? <p role="alert" className="usage-error">Couldn’t read savings. Refresh to try again.</p>
      : !data ? <p className="usage-empty" role="status">Reading savings…</p>
      : data.substitutions || data.measuredUsd || data.estimatedUsd
        ? <SavingsReport data={data} dreaming={dreaming} desktopApi={desktopApi} />
        : <SavingsStart dreaming={dreaming} desktopApi={desktopApi} />}
  </div>;
}
