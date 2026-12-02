import { useEffect, useRef, useState } from "react";
import type { MaterializeDirectoryLaunchpadResponse } from "@pwragent/shared/contracts/agent";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { openExternalUrl } from "../../lib/open-external-url";
import { formatRelativeTime } from "../navigation/thread-time";
import { rememberFactoryPolicyHandoff } from "./factory-handoffs";
import { factoryTaskStarter } from "./factory-start-task";
import { formatFactoryError } from "./prepare-for-merge";

const SEMI_AUTO_SNIPPET = `[autopilot]
mode = "semi_auto"
daily_spend_usd = 60
max_concurrent_runs = 3
`;

export function semiAutoPolicyPrPrompt(options: {
  projectLabel: string;
  defaultBranch: string;
  policyFound: boolean;
  starterToml?: string;
}): string {
  const snippet = (options.starterToml ?? SEMI_AUTO_SNIPPET).trim();
  const editInstruction = options.policyFound
    ? `Update \`.pwragent/factory.toml\` to set \`mode = "semi_auto"\` under \`[autopilot]\`, preserving existing settings and comments.`
    : [
      "Create `.pwragent/factory.toml` with this starter configuration:",
      "```toml",
      snippet,
      "```",
    ].join("\n");
  return [
    `Open a small pull request targeting \`${options.defaultBranch}\` in ${options.projectLabel} to enable Factory semi-auto autopilot policy. Leave the final merge to me.`,
    `Verify this isolated worktree is based on the latest \`${options.defaultBranch}\`. Create a dedicated branch (for example \`chore/factory-semi-auto-policy\`).`,
    editInstruction,
    "Keep the diff limited to `.pwragent/factory.toml`. Commit the change, push the branch, open a pull request targeting the default branch, and attach the PR to this thread with `attach_thread_pull_request`.",
    "Run any lightweight repository validation checks if applicable, obtain independent managed review if required, and wait for CI using durable waits. Check `get_thread_status` (`prAutomation.reviewReadiness`) and `list_todos` before raising cards: if PwrAgent already raised an open `merge_pull_request` offer for the PR head, do not duplicate it. Otherwise, once ready, raise one `add_todo` with a stable key and `action.type=merge_pull_request` for the opened PR URL (omit unchecked items so the merge action is unblocked), or a keyed blocker to-do if you need my input — never merge automatically. Mention that fetching the default branch and refreshing Factory after merge activates `semi_auto`.",
  ].join("\n\n");
}

export function FactoryPolicyPanel(props: {
  snapshot: FactoryAutopilotProjectSnapshot;
  origin?: { owner: string; repository: string };
  project?: FactoryProjectOption;
  api?: DesktopApi;
  onOpenDecisions?: () => void;
  onBack: () => void;
}) {
  const { policy, policyWarnings, observeSummary, observeEntries } = props.snapshot;
  const projectKey = props.snapshot.projectKey;
  const [prevProjectKey, setPrevProjectKey] = useState(projectKey);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [createdThread, setCreatedThread] = useState<MaterializeDirectoryLaunchpadResponse>();
  const [sent, setSent] = useState(false);

  const submittingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const activeProjectKeyRef = useRef(projectKey);
  activeProjectKeyRef.current = projectKey;
  const mountedRef = useRef(true);
  useEffect(() => () => {
    mountedRef.current = false;
    window.clearTimeout(copyTimerRef.current);
  }, []);

  if (prevProjectKey !== projectKey) {
    setPrevProjectKey(projectKey);
    setCopied(false);
    setBusy(false);
    setError("");
    setCreatedThread(undefined);
    setSent(false);
    submittingRef.current = false;
    requestSeqRef.current += 1;
    window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = undefined;
  }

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

  const canStartInApp = Boolean(
    props.project
    && props.api?.materializeDirectoryLaunchpad
    && props.api.getNavigationLaunchpadConfig,
  );
  const showSemiAutoSetup = (policy.autopilot.mode === "off" || policy.autopilot.mode === "observe")
    && (canStartInApp || Boolean(setupUrl));
  const envFailure = Boolean(
    createdThread?.codexEnvironmentStartupFailure || createdThread?.codexSkillProfilePersistenceFailure,
  );
  const canRetryCreatedThread = Boolean(createdThread && !sent && !envFailure && props.api?.submitThreadReply);

  async function startPolicyPrInApp() {
    const project = props.project;
    const api = props.api;
    if (submittingRef.current || envFailure || !project || !api?.materializeDirectoryLaunchpad || !api.getNavigationLaunchpadConfig) return;
    submittingRef.current = true;
    const requestedProjectKey = projectKey;
    const seq = ++requestSeqRef.current;
    const isCurrent = () => mountedRef.current
      && activeProjectKeyRef.current === requestedProjectKey
      && requestSeqRef.current === seq;
    const handoffTitle = policy.source.found
      ? "Update .pwragent/factory.toml to semi_auto"
      : "Add .pwragent/factory.toml (semi_auto)";
    setBusy(true);
    setError("");
    try {
      const text = semiAutoPolicyPrPrompt({
        projectLabel: project.label,
        defaultBranch: branch,
        policyFound: policy.source.found,
      });
      let activeThread = createdThread;
      if (activeThread) {
        if (!api.submitThreadReply) throw new Error("Thread submission is unavailable.");
        await api.submitThreadReply({
          backend: activeThread.backend,
          threadId: activeThread.threadId,
          input: [{ type: "text", text }],
        });
      } else {
        const start = await factoryTaskStarter(api, project);
        if (!isCurrent()) return;
        const result = await start(text, true);
        activeThread = result;
        if (isCurrent()) setCreatedThread(result);
        const failure = result.turnStartFailure
          ?? result.codexEnvironmentStartupFailure
          ?? result.codexSkillProfilePersistenceFailure;
        if (failure) {
          void rememberFactoryPolicyHandoff(project.key, handoffTitle, buildThreadUrl(result), "attention");
          throw new Error(failure.message);
        }
      }
      void rememberFactoryPolicyHandoff(project.key, handoffTitle, buildThreadUrl(activeThread), "new_worktree");
      if (isCurrent()) setSent(true);
    } catch (cause) {
      if (isCurrent()) {
        setError(formatFactoryError(cause, "Could not start the semi-auto policy PR thread."));
      }
    } finally {
      if (isCurrent()) {
        submittingRef.current = false;
        setBusy(false);
      }
    }
  }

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
          {showSemiAutoSetup ? (
            <div className="factory-policy-setup">
              <h4>Set up semi-auto</h4>
              <p className="factory-context">
                You can prepare pull requests manually in any mode. In <code>semi_auto</code>, Factory queues guided walkthroughs and tracks human approval seats within your daily spend cap — merges still wait for your explicit click.
              </p>
              <p className="factory-context">
                {canStartInApp
                  ? <>Start an isolated worktree PR to {policy.source.found ? "set" : "add"} <code>mode = "semi_auto"</code> in <code>.pwragent/factory.toml</code> targeting <code>{branch}</code>, or edit it directly on GitHub.</>
                  : <>Commit <code>mode = "semi_auto"</code> under <code>[autopilot]</code> in <code>.pwragent/factory.toml</code> on <code>{branch}</code>, then fetch the default branch in this checkout and refresh Factory.</>}
              </p>
              <pre className="factory-toml-pre">{SEMI_AUTO_SNIPPET.trim()}</pre>
              <div className="factory-actions">
                {canStartInApp ? (
                  sent ? (
                    <span className="factory-card-pill" data-tone="success" role="status">
                      Started semi-auto policy PR thread in a worktree.
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="button button--primary"
                      disabled={busy || envFailure || (Boolean(createdThread) && !canRetryCreatedThread)}
                      onClick={() => void startPolicyPrInApp()}
                    >
                      {busy
                        ? "Starting worktree PR…"
                        : canRetryCreatedThread
                          ? "Retry starting turn"
                          : policy.source.found
                            ? "Update policy via worktree PR"
                            : "Start semi-auto PR in worktree"}
                    </button>
                  )
                ) : null}
                {createdThread && props.api?.openFactoryThread ? (
                  <button
                    type="button"
                    className={sent ? "button button--primary" : "button button--secondary"}
                    onClick={() => {
                      const requestedProjectKey = projectKey;
                      void props.api!.openFactoryThread!(buildThreadUrl(createdThread)).catch((cause: unknown) => {
                        if (mountedRef.current && activeProjectKeyRef.current === requestedProjectKey) {
                          setError(formatFactoryError(cause, "Could not open policy PR thread."));
                        }
                      });
                    }}
                  >
                    Open PR thread
                  </button>
                ) : null}
                {sent && props.onOpenDecisions ? (
                  <button type="button" className="button button--secondary" onClick={props.onOpenDecisions}>
                    View Project to-dos
                  </button>
                ) : null}
                {setupUrl ? (
                  <button
                    type="button"
                    className={canStartInApp ? "button button--secondary" : "button button--primary"}
                    onClick={() => openExternalUrl(setupUrl)}
                  >
                    {policy.source.found ? "Edit policy on GitHub" : "Create semi-auto policy on GitHub"}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => {
                    const requestedProjectKey = projectKey;
                    void copyText(SEMI_AUTO_SNIPPET).then(() => {
                      if (!mountedRef.current || activeProjectKeyRef.current !== requestedProjectKey) return;
                      window.clearTimeout(copyTimerRef.current);
                      setCopied(true);
                      copyTimerRef.current = window.setTimeout(() => {
                        copyTimerRef.current = undefined;
                        if (mountedRef.current && activeProjectKeyRef.current === requestedProjectKey) {
                          setCopied(false);
                        }
                      }, 1_500);
                    }).catch(() => {});
                  }}
                >
                  {copied ? "Copied TOML" : "Copy TOML"}
                </button>
              </div>
              {error ? <p role="alert" className="factory-warning">{error}</p> : null}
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
