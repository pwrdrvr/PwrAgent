import { useId } from "react";
import {
  formatFactoryAgeCompact,
  type FactoryAuthorityGrant,
  formatFactoryClockTime,
  type FactoryAuthorityRow,
  type FactoryAuthoritySummary as FactoryAuthoritySummaryModel,
  type FactoryDiagnostics as FactoryDiagnosticsModel,
  type FactoryHostRef,
  type FactoryItemAttempt,
  type FactoryLandingGate,
} from "@pwragent/shared/factory-guided-setup";
import {
  BanIcon,
  CheckIcon,
  ChevronRightIcon,
  ClockIcon,
  CopyIcon,
  EyeIcon,
  MergeIcon,
  PauseIcon,
  ServerIcon,
  ShieldIcon,
  ThreadIcon,
} from "../../icons";

export type FactoryStatusMarkTone = "done" | "current" | "todo" | "warn" | "stale" | "paused" | "fail" | "attention";

/** Status mark: shape + tone, never color alone (style guide: Status Colors). */
export function FactoryStatusMark(props: { tone: FactoryStatusMarkTone; className?: string }) {
  const { tone, className } = props;
  return (
    <span className={className ? `factory-mark ${className}` : "factory-mark"} data-tone={tone} aria-hidden="true">
      {tone === "done" ? (
        <CheckIcon size={12} />
      ) : tone === "stale" ? (
        <ClockIcon size={12} />
      ) : tone === "paused" ? (
        <PauseIcon size={11} />
      ) : tone === "fail" ? (
        <BanIcon size={12} />
      ) : tone === "warn" || tone === "attention" ? (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 2.5l6 10.5H2z" />
          <path d="M8 6.5v3" />
          <path d="M8 11.4v.1" />
        </svg>
      ) : tone === "current" ? (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
          <circle cx="8" cy="8" r="3" />
        </svg>
      ) : (
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
          <circle cx="8" cy="8" r="5.5" />
        </svg>
      )}
    </span>
  );
}

/** Host identity chip accepting a `FactoryHostRef` with optional offline age. */
export function FactoryOwnerChip(props: {
  host: FactoryHostRef;
  now?: number;
  className?: string;
}) {
  const { host, now, className } = props;
  const offlineAge = !host.online && host.offlineSince !== undefined && now !== undefined
    ? `offline ${formatFactoryAgeCompact(host.offlineSince, now)}`
    : !host.online
      ? "offline"
      : undefined;

  return (
    <span
      className={className ? `factory-host ${className}` : "factory-host"}
      data-local={host.local ? "true" : "false"}
      data-online={host.online ? "true" : "false"}
    >
      <span className="factory-host__dot" aria-hidden="true" />
      <span className="factory-host__label">{host.label}</span>
      {offlineAge ? <span className="factory-host__offline">{offlineAge}</span> : null}
    </span>
  );
}

// ---------------------------------------------------------------------------
// AuthoritySummary (§4.1, §4.2)
// ---------------------------------------------------------------------------

export interface FactoryAuthoritySummaryProps {
  summary: FactoryAuthoritySummaryModel;
  compact?: boolean;
  title?: string;
  headingLevel?: 2 | 3;
  now?: number;
  onAction?: (actionId: string, row: FactoryAuthorityRow) => void;
}

export function FactoryGrantTable({ grants }: { grants: readonly FactoryAuthorityGrant[] }) {
  return (
    <table className="factory-grant-table" aria-label="What Factory may do">
      <tbody>
        {grants.map((grant) => (
          <tr key={grant.id} data-grant={grant.id}>
            <th scope="row">{grant.capability}<small>{grant.source}</small></th>
            <td>{grant.answer}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function FactoryAuthoritySummary(props: FactoryAuthoritySummaryProps) {
  const { summary, compact = false, title = "Authority", headingLevel = 3, now, onAction } = props;
  const titleId = useId();
  const remote = summary.remoteOnly;
  const effectiveNow = now ?? summary.observedAt;

  return (
    <section
      className={compact ? "factory-authority factory-authority--compact" : "factory-authority"}
      aria-labelledby={titleId}
      data-testid={compact ? "factory-authority-compact" : "factory-authority-summary"}
    >
      <header className="factory-authority__head">
        {headingLevel === 2 ? <h2 id={titleId}>{title}</h2> : <h3 id={titleId}>{title}</h3>}
        {remote ? (
          <span className="factory-authority__scope">
            <EyeIcon size={12} />
            Viewing from this Mac
          </span>
        ) : (
          <span className="factory-authority__scope">
            <ShieldIcon size={12} />
            Scope: this repo
          </span>
        )}
      </header>
      {remote ? (
        <div
          className="factory-authority__remote"
          role="note"
          data-testid="factory-remote-only-policy-note"
        >
          <ServerIcon size={14} />
          <span>
            <b>Remote-only repository · owned by {remote.ownerLabel}.</b>{" "}
            {remote.ownerOnline
              ? "This Mac views and configures policy here. Steps run on the peer."
              : "This Mac can view and change policy when it reconnects. Steps run there."}
          </span>
        </div>
      ) : null}
      <FactoryGrantTable grants={summary.grants} />
      <div className="factory-authority__rows" role="group" aria-label={title}>
        {summary.rows.filter((row) => row.id === "owner" || row.id === "peers" || (row.id === "refinery" && row.action && onAction)).map((row) => (
          <div key={row.id} className="factory-authority__row" data-health={row.health}>
            <span className="factory-authority__cap">{row.label}</span>
            <span className="factory-authority__val">
              <FactoryStatusMark tone={row.health === "ok" ? "done" : row.health} />
              <span>{row.value}</span>
            </span>
            <span className="factory-authority__owner">
              {row.owner ? <FactoryOwnerChip host={row.owner} now={effectiveNow} /> : null}
            </span>
            {compact ? null : <span className="factory-authority__note">{row.note}</span>}
            <span className="factory-authority__act">
              {row.action && onAction ? (
                <button
                  type="button"
                  className="button button--secondary factory-btn--sm"
                  onClick={() => onAction(row.action!.id, row)}
                >
                  {row.action.label}
                </button>
              ) : null}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Landing gates: GateLine + GateSummary (§4.6)
// ---------------------------------------------------------------------------

function GateIcon({ id }: { id: FactoryLandingGate["id"] }) {
  if (id === "checks") return <BanIcon size={12} />;
  if (id === "review") return <EyeIcon size={12} />;
  return <MergeIcon size={12} />;
}

export function FactoryGateLine(props: {
  gates: readonly FactoryLandingGate[];
  label?: string;
}) {
  const { gates, label = "To land" } = props;
  return (
    <ol className="factory-gate-line" aria-label="Landing gates" data-testid="factory-gate-line">
      <li className="factory-gate-line__label">{label}</li>
      {gates.map((gate) => (
        <li key={gate.id} data-state={gate.state}>
          <GateIcon id={gate.id} />
          <span className="factory-gate-line__k">{gate.label}</span>
          <span className="factory-gate-line__v">
            {gate.id === "merge"
              ? `${gate.value} (${gate.detail.split(" · ")[0]})`
              : gate.value}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function FactoryGateSummary(props: { gates: readonly FactoryLandingGate[] }) {
  const titleId = useId();
  return (
    <section className="factory-gates" aria-labelledby={titleId} data-testid="factory-gate-summary">
      <header className="factory-authority__head">
        <h3 id={titleId}>What it takes to land</h3>
        <span className="factory-authority__scope">Checks, review and merge are separate</span>
      </header>
      <ul className="factory-gates__cells">
        {props.gates.map((gate) => (
          <li key={gate.id} className="factory-gate" data-state={gate.state}>
            <span className="factory-gate__k">
              <GateIcon id={gate.id} />
              {gate.label}
            </span>
            <span className="factory-gate__v">
              <FactoryStatusMark
                tone={gate.state === "on" ? "done" : gate.state === "paused" ? "paused" : "todo"}
              />
              <span>{gate.value}</span>
            </span>
            <span className="factory-gate__d">{gate.detail}</span>
            {gate.badge ? (
              <span className="factory-gate__badge">
                <ShieldIcon size={11} />
                {gate.badge}
              </span>
            ) : null}
            <span className="factory-gate__src">From {gate.source}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Diagnostics & AttemptHistory (§6.4)
// ---------------------------------------------------------------------------

export function FactoryDiagnostics(props: {
  diagnostics: FactoryDiagnosticsModel;
  reason?: string;
  defaultOpen?: boolean;
  onCopy?: (plainText: string) => void;
  onOpenFullLog?: (logRef?: string) => void;
}) {
  const { diagnostics, reason, defaultOpen = false, onCopy, onOpenFullLog } = props;
  const plainText = [
    reason ? `Reason: ${reason}` : null,
    `Code: ${diagnostics.code}`,
    ...diagnostics.lines,
  ].filter(Boolean).join("\n");

  return (
    <details
      className="factory-diagnostics"
      open={defaultOpen}
      data-testid="factory-diagnostics"
    >
      <summary className="factory-diagnostics__sum">
        <ChevronRightIcon size={12} className="factory-diagnostics__chev" />
        <span>Diagnostics</span>
        <span className="factory-diagnostics__meta">
          <span className="factory-mono">{diagnostics.code}</span> · {diagnostics.lines.length}{" "}
          {diagnostics.lines.length === 1 ? "line" : "lines"}
        </span>
      </summary>
      <pre className="factory-diagnostics__log">{diagnostics.lines.join("\n")}</pre>
      <div className="factory-diagnostics__actions">
        <button
          type="button"
          className="button button--secondary factory-btn--sm factory-btn--icon"
          onClick={() => {
            if (onCopy) {
              onCopy(plainText);
            } else {
              void navigator.clipboard?.writeText(plainText).catch(() => undefined);
            }
          }}
        >
          <CopyIcon size={12} />
          Copy diagnostics
        </button>
        {onOpenFullLog ? (
          <button
            type="button"
            className="button button--ghost factory-btn--sm"
            onClick={() => onOpenFullLog(diagnostics.logRef)}
          >
            Open full log
          </button>
        ) : null}
      </div>
    </details>
  );
}

export function FactoryAttemptHistory(props: {
  attempts: readonly FactoryItemAttempt[];
  onOpenResult?: (itemId: string) => void;
  onCopyDiagnostics?: (plainText: string) => void;
  onOpenFullLog?: (logRef?: string) => void;
}) {
  const { attempts, onOpenResult, onCopyDiagnostics, onOpenFullLog } = props;
  const titleId = useId();
  if (attempts.length === 0) return null;

  // Render newest-first (§6.4).
  const ordered = [...attempts].sort((a, b) => b.attempt - a.attempt || b.at - a.at);

  return (
    <section className="factory-attempts" aria-labelledby={titleId} data-testid="factory-attempts">
      <h3 id={titleId} className="factory-section-heading">Attempts</h3>
      <ol>
        {ordered.map((attempt) => {
          const clock = formatFactoryClockTime(attempt.at);
          const statusWord = attempt.state === "done" ? "Succeeded" : "Failed";
          return (
            <li
              key={`${attempt.actionKey}:${attempt.attempt}`}
              className="factory-attempt"
              data-state={attempt.state}
            >
              <FactoryStatusMark tone={attempt.state === "done" ? "done" : "fail"} />
              <span className="factory-attempt__text">
                <b>
                  Attempt {attempt.attempt} · {clock} · {statusWord}
                </b>
                <span>{attempt.summary}</span>
              </span>
              {attempt.result?.itemId && onOpenResult ? (
                <button
                  type="button"
                  className="button button--secondary factory-btn--sm factory-btn--icon"
                  onClick={() => onOpenResult(attempt.result!.itemId!)}
                >
                  <ThreadIcon size={12} />
                  {attempt.result.label}
                </button>
              ) : null}
              {attempt.diagnostics ? (
                <div className="factory-attempt__diag">
                  <FactoryDiagnostics
                    diagnostics={attempt.diagnostics}
                    reason={attempt.summary}
                    onCopy={onCopyDiagnostics}
                    onOpenFullLog={onOpenFullLog}
                  />
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
