import { useState } from "react";
import { copyText } from "../../lib/copy-text";
import { openExternalUrl } from "../../lib/open-external-url";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import { formatRelativeTime } from "../navigation/thread-time";

const SEMI_AUTO_SNIPPET = `[autopilot]
mode = "semi_auto"
daily_spend_usd = 60
max_concurrent_runs = 3
`;

export function FactoryPolicyPanel(props: {
  snapshot: FactoryAutopilotProjectSnapshot;
  origin?: { owner: string; repository: string };
  onBack: () => void;
}) {
  const { policy, policyWarnings, observeSummary, observeEntries } = props.snapshot;
  const [copied, setCopied] = useState(false);
  const shortOid = policy.source.commitOid.slice(0, 7);

  const branch = policy.source.ref.replace(/^refs\/(?:remotes\/origin|heads)\//, "");
  const encodedBranch = branch.split("/").map(encodeURIComponent).join("/");
  const path = props.origin && `https://github.com/${encodeURIComponent(props.origin.owner)}/${encodeURIComponent(props.origin.repository)}`;
  const setupUrl = path && (policy.source.found
    ? `${path}/edit/${encodedBranch}/.pwragent/factory.toml`
    : `${path}/new/${encodedBranch}?${new URLSearchParams({
      filename: ".pwragent/factory.toml",
      value: SEMI_AUTO_SNIPPET,
    })}`);
  return (
    <section className="factory-policy-panel" aria-label="Policy and observe ledger">
      <div className="factory-policy-header">
        <div>
          <h2>Autopilot policy &amp; observe ledger</h2>
          <p className="factory-context">
            Read from default branch <code>{policy.source.ref}</code> @ <code>{shortOid}</code>
            {policy.source.found ? " · .pwragent/factory.toml" : " · defaults (no .pwragent/factory.toml on default branch)"}
          </p>
        </div>
        <button className="button button--secondary" type="button" onClick={props.onBack}>
          Back to board
        </button>
      </div>

      {policyWarnings.length ? (
        <div className="factory-policy-warnings" role="alert">
          <strong>Policy warnings</strong>
          <ul>
            {policyWarnings.map((warning, index) => <li key={index}>{warning}</li>)}
          </ul>
        </div>
      ) : null}

      <div className="factory-policy-grid">
        <article className="factory-policy-card" aria-label="Default branch policy">
          <h3>.pwragent/factory.toml</h3>
          <dl className="factory-revisions">
            <div><dt>Mode</dt><dd><code>{policy.autopilot.mode}</code></dd></div>
            <div><dt>Daily spend cap</dt><dd><code>${policy.autopilot.dailySpendUsd.toFixed(2)}</code></dd></div>
            <div><dt>Max concurrent</dt><dd><code>{policy.autopilot.maxConcurrentRuns}</code></dd></div>
            <div><dt>Review cap</dt><dd><code>{policy.review.maxRounds} rounds · {policy.review.laterRounds}</code></dd></div>
            <div>
              <dt>Seats by risk</dt>
              <dd>
                <code>low={policy.seats.byBand.low}, medium={policy.seats.byBand.medium}, high={policy.seats.byBand.high}</code>
              </dd>
            </div>
            <div>
              <dt>Agent approval</dt>
              <dd><code>false</code> (fixed — agent approval never fills a human seat)</dd>
            </div>
          </dl>
          {setupUrl && (policy.autopilot.mode === "off" || policy.autopilot.mode === "observe") ? (
            <div className="factory-policy-setup">
              <h4>Set up semi-auto</h4>
              <p className="factory-context">
                You can prepare pull requests manually in any mode. In <code>semi_auto</code>, Factory queues guided walkthroughs and tracks human approval seats within your daily spend cap — merges still wait for your explicit click.
              </p>
              <p className="factory-context">
                Commit <code>mode = "semi_auto"</code> under <code>[autopilot]</code> in <code>.pwragent/factory.toml</code> on <code>{branch}</code>, then fetch the default branch in this checkout and refresh Factory.
              </p>
              <pre className="factory-toml-pre">{SEMI_AUTO_SNIPPET.trim()}</pre>
              <div className="factory-actions">
                <button type="button" className="button button--primary" onClick={() => openExternalUrl(setupUrl)}>
                  {policy.source.found ? "Edit policy on GitHub" : "Create semi-auto policy on GitHub"}
                </button>
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => {
                    void copyText(SEMI_AUTO_SNIPPET).then(() => {
                      setCopied(true);
                      window.setTimeout(() => setCopied(false), 1_500);
                    }).catch(() => {});
                  }}
                >
                  {copied ? "Copied TOML" : "Copy TOML"}
                </button>
              </div>
            </div>
          ) : null}
          <div className="factory-policy-subsection">
            <h4>Always-human paths</h4>
            <ul className="factory-sensitive">
              {policy.seats.alwaysHuman.map((pattern) => <li key={pattern}>{pattern}</li>)}
            </ul>
          </div>
          {policy.source.rawToml ? (
            <details className="factory-revisions-fold">
              <summary>Raw TOML</summary>
              <pre className="factory-toml-pre">{policy.source.rawToml}</pre>
            </details>
          ) : null}
        </article>

        <article className="factory-policy-card" aria-label="Observe ledger">
          <h3>Observe ledger · last {observeSummary.windowDays} days</h3>
          <p className="factory-context">
            Every action Autopilot would have taken, compared against what people did.
          </p>
          <div className="factory-ledger-table-wrap">
            <table className="factory-ledger-table">
              <thead>
                <tr>
                  <th>Step</th>
                  <th>Would have</th>
                  <th>Person did</th>
                  <th>Agreed</th>
                </tr>
              </thead>
              <tbody>
                {observeSummary.rows.map((row) => (
                  <tr key={row.step}>
                    <td><strong>{row.label}</strong></td>
                    <td>{row.wouldHaveSummary}</td>
                    <td>{row.personDidSummary}</td>
                    <td>
                      <code>{row.agreedPercent === null ? "—" : `${row.agreedPercent}%`}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="factory-ledger-footer">
            <span>Merged: <strong>{observeSummary.mergedCount}</strong></span>
            <span>Reverted: <strong>{observeSummary.revertedCount}</strong></span>
            <span>Spend: <strong>${observeSummary.spendUsd.toFixed(2)}</strong> of ${observeSummary.capUsd.toFixed(0)}</span>
          </p>

          {observeEntries.length ? (
            <details className="factory-revisions-fold">
              <summary>Recent entries ({observeEntries.length})</summary>
              <ul className="factory-observe-list">
                {observeEntries.slice(0, 20).map((entry) => (
                  <li key={entry.id}>
                    <div className="factory-receipt-line">
                      <strong>{entry.wouldHaveAction}</strong>
                      <span className="factory-context">{formatRelativeTime(entry.createdAt)}</span>
                    </div>
                    <div className="factory-context">
                      {entry.prNumber ? `#${entry.prNumber} · ` : ""}
                      {entry.wouldHaveDetail}
                      {entry.personAction ? ` · Person: ${entry.personAction}` : ""}
                      {entry.agreed === true ? " · Agreed" : entry.agreed === false ? " · Disagreed" : ""}
                    </div>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </article>
      </div>
    </section>
  );
}
