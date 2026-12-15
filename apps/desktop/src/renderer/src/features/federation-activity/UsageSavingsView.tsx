import { useEffect, useState } from "react";
import {
  savingsPresets, savingsWindows, type AutomationSavingsSummary, type SavingsDay,
  type SavingsLeader, type SavingsRequest,
} from "@pwragent/shared/automation-savings";
import type { DesktopApi } from "../../lib/desktop-api";
import "./usage-savings.css";

const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const dollars = (amount: number) => amount > 0 && amount < 0.01 ? "$" + amount.toFixed(6) : currency.format(amount);
const hours = (amount: number) => amount.toLocaleString("en-US", { maximumFractionDigits: 2 }) + " h";
const dateLabel = (day: SavingsDay) => new Date(day.date).toLocaleDateString("en-US", {
  timeZone: "UTC", month: "short", day: "numeric",
});

function SavedChart({ daily }: { daily: SavingsDay[] }) {
  const [index, select] = useState(daily.length - 1);
  const day = daily[index]!;
  const peak = Math.max(...daily.map((d) => d.savedUsd));
  const description = [
    day.date + " UTC", "Saved (p50) " + dollars(day.savedUsd), "Measured spend " + dollars(day.measuredUsd),
    "LLM spend " + dollars(day.llmUsd), "Substituted-run cost " + dollars(day.substitutedUsd),
  ];
  return <section className="savings-chart">
    <div className="savings-line"><h3>Saved per day</h3><span>p50 · UTC</span></div>
    <div className="savings-plot">
      <div className="savings-axis">{[1, 0.75, 0.5, 0.25, 0].map((f) => <span key={f}>{dollars(peak * f)}</span>)}</div>
      <div className="savings-bars tooltip-target" role="slider" tabIndex={0} aria-label="Saved per day"
        aria-valuemin={1} aria-valuemax={daily.length} aria-valuenow={index + 1} aria-valuetext={description.join(", ")}
        data-tooltip={description.join("\n")} onKeyDown={(event) => {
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
      <div className="savings-dates">{Array.from({ length: 7 }, (_, i) =>
        <span key={i}>{dateLabel(daily[Math.round(i * (daily.length - 1) / 6)]!)}</span>)}</div>
    </div>
    <div className="savings-breakdown">{description.map((part) => <span key={part}>{part}</span>)}</div>
  </section>;
}

function Leaders({ title, rows }: { title: string; rows: SavingsLeader[] }) {
  return <section>
    <h3>{title}</h3>
    {rows.length ? <table aria-label={title}>
      <thead><tr><th>Name</th><th>Share</th><th>Saved</th><th>Runs</th><th>Avg saved</th></tr></thead>
      <tbody>{rows.map((row) => <tr key={row.slug}>
        <th scope="row">{row.slug}</th><td>{row.sharePct}%</td><td>{dollars(row.savedUsd)}</td>
        <td>{row.runs.toLocaleString()}</td><td>{dollars(row.avgSavedUsd)}</td>
      </tr>)}</tbody>
    </table> : <p>No runs in this window.</p>}
  </section>;
}

function SavingsReport({ data }: { data: AutomationSavingsSummary }) {
  const { savedUsd, agentHours, assumption, multiplier, measuredUsd, estimatedUsd, daily } = data;
  const spend = measuredUsd + estimatedUsd;
  return <div className="savings-report">
    <div className="savings-line">
      <span>{dateLabel(daily[0]!)} – {dateLabel(daily.at(-1)!)} UTC · This profile</span>
      <span>{data.substitutions.toLocaleString()} substituted turns · {dollars(assumption.usd.p50)} and {assumption.minutes.p50} min each</span>
    </div>
    {data.partial && <p role="status">Showing the most recent 20,000 entries.</p>}
    <dl className="savings-kpis">
      <div><dt>Saved ({data.days}d)</dt><dd>{dollars(savedUsd.p50)}</dd><dd>{dollars(savedUsd.low)} – {dollars(savedUsd.high)}</dd></div>
      <div><dt>Agent-hours saved</dt><dd>{hours(agentHours.p50)}</dd><dd>{hours(agentHours.low)} – {hours(agentHours.high)}</dd></div>
      <div><dt>Self-optimization</dt><dd>{multiplier === null ? "—" : multiplier.toFixed(1) + "×"}</dd>
        <dd>{spend ? "vs " + dollars(spend) + " agent spend" : "No agent spend"}</dd></div>
      <div><dt>Automation cost</dt><dd>{dollars(spend)}</dd>
        <dd>{dollars(measuredUsd)} measured · {dollars(estimatedUsd)} estimated</dd></div>
    </dl>
    <SavedChart key={data.days} daily={daily} />
    <div className="savings-tables">
      <Leaders title="Top workflows" rows={data.topWorkflows} />
      <Leaders title="Top scripts" rows={data.topScripts} />
    </div>
    <p>Routing saved {dollars(data.routingSavedUsd)}. Shares are within each table. Workflow steps include their scripts.
      The low and high scenarios use half and twice the p50 assumptions. Savings exclude negative differences.</p>
  </div>;
}

export function UsageSavingsView({ desktopApi, lens }: { desktopApi?: DesktopApi; lens: React.ReactNode }) {
  const [days, setDays] = useState<SavingsRequest["days"]>(30);
  const [baseline, setBaseline] = useState<SavingsRequest["baseline"]>("regular");
  const [revision, refresh] = useState(0);
  const [data, setData] = useState<AutomationSavingsSummary>();
  const [error, setError] = useState(false);
  const [copied, setCopied] = useState("");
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
      <div className="usage-segmented" role="group" aria-label="Cost baseline">
        {savingsPresets.map((b) => <button type="button" key={b} aria-pressed={baseline === b} onClick={() => setBaseline(b)}>{b}</button>)}
      </div>
      <div className="usage-segmented" role="group" aria-label="Savings period">
        {savingsWindows.map((d) => <button type="button" key={d} aria-pressed={days === d} onClick={() => setDays(d)}>{d}d</button>)}
      </div>
      <button type="button" className="usage-button" onClick={() => refresh(revision + 1)}>Refresh</button>
    </div>
    {error ? <p role="alert" className="usage-error">Couldn’t read savings. Refresh to try again.</p>
      : !data ? <p className="usage-empty" role="status">Reading savings…</p>
      : data.substitutions || data.measuredUsd || data.estimatedUsd ? <SavingsReport data={data} />
      : <div className="usage-empty usage-empty--initial">
        <h3>No automation savings in the last {days} days</h3>
        <p>Ask an Agent to run the dreaming workflow to find repeated work and draft proposals for review.</p>
        <button type="button" className="usage-button" onClick={() => {
          void navigator.clipboard.writeText('Run workflow_trigger with {"slug":"dreaming"} and report any proposed changes.')
            .then(() => setCopied("Prompt copied"), () => setCopied("Couldn’t copy prompt"));
        }}>Copy Agent prompt</button><span role="status">{copied}</span>
      </div>}
  </div>;
}
