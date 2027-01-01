import { verifyEnvironmentLabel } from "./FactoryVerifyEnvironment";
import { formatLocalBranchRef } from "@pwragent/shared/git-branch-ref";
import { useEffect, useId, useMemo, useRef } from "react";
import {
  formatFactoryAgeCompact,
  selectGoLiveDispatchRows,
  type FactoryAuthoritySummary,
  type FactoryDryRunCoverageItem,
  type FactoryDryRunPlan as FactoryDryRunPlanModel,
  type FactoryDryRunPlanRow,
  type FactoryLandingGate,
} from "@pwragent/shared/factory-guided-setup";
import {
  BanIcon,
  CloseIcon,
  GitHubIcon,
  HandoffIcon,
  LightningIcon,
  PauseIcon,
  PlanIcon,
  PlayIcon,
  RefreshIcon,
  ShieldIcon,
  TodoIcon,
} from "../../icons";
import { useModalDialog } from "../../lib/useModalDialog";
import { FactoryChip, type FactoryChipTone } from "./FactoryPrimitives";
import { FactoryGateLine, FactoryGrantTable, FactoryStatusMark } from "./FactoryAuthoritySummary";
import { FactoryTrackerLink } from "./FactoryTrackerLink";
import { factoryExternalTrackerName } from "./factory-external-url";


function SourceGlyph({ source }: { source: FactoryDryRunPlanRow["source"] }) {
  if (source === "linear") return <LightningIcon size={12} />;
  if (source === "jira") return <PlanIcon size={12} />;
  if (source === "todo") return <TodoIcon size={12} />;
  if (source === "github-ci") return <BanIcon size={12} />;
  return <GitHubIcon size={12} />;
}

export function FactoryPlanChip(props: {
  row: Pick<FactoryDryRunPlanRow, "decision" | "order" | "dispatchHold">;
  className?: string;
}) {
  const { row, className } = props;
  const tone: FactoryChipTone = row.decision === "dispatch"
    ? "success"
    : row.decision === "blocked"
      ? "warning"
      : "quiet";
  const label = row.dispatchHold && row.dispatchHold.kind !== "adopted_thread"
    ? "Skipped"
    : row.decision === "dispatch"
    ? "Would start"
    : row.decision === "blocked"
      ? "Blocked"
      : "Would wait";
  const icon = row.dispatchHold && row.dispatchHold.kind !== "adopted_thread"
    ? <HandoffIcon size={11} />
    : row.decision === "dispatch"
    ? <PlayIcon size={11} />
    : row.decision === "blocked"
      ? (
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 2.5l6 10.5H2z" />
          <path d="M8 6.5v3" />
          <path d="M8 11.4v.1" />
        </svg>
      )
      : <PauseIcon size={11} />;

  return (
    <FactoryChip
      tone={tone}
      icon={icon}
      className={className ? `factory-plan-chip ${className}` : "factory-plan-chip"}
    >
      {label}
    </FactoryChip>
  );
}

export function FactoryPlanCoverage(props: {
  coverage: readonly FactoryDryRunCoverageItem[];
  onInspectFailedRead?: (sourceId: string) => void;
}) {
  const { coverage, onInspectFailedRead } = props;
  return (
    <ul
      className="factory-plan__coverage"
      aria-label="Sources read for this plan"
      data-testid="factory-plan-coverage"
    >
      <li className="factory-plan__coverage-label">Read</li>
      {coverage.map((item) => (
        <li key={item.sourceId} data-state={item.state}>
          <FactoryStatusMark
            tone={item.state === "ok" ? "done" : item.state === "failed" ? "warn" : "todo"}
          />
          <span>{item.label}</span>
          {item.state === "failed" && onInspectFailedRead ? (
            <button
              type="button"
              className="factory-link-btn"
              onClick={() => onInspectFailedRead(item.sourceId)}
            >
              {item.reason ?? "read failed"}
            </button>
          ) : (
            <span className="factory-plan__coverage-n">
              {item.state === "ok" ? (item.count ?? 0) : (item.reason ?? "not planned")}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

export interface FactoryDryRunPlanProps {
  plan: FactoryDryRunPlanModel;
  gates?: readonly FactoryLandingGate[];
  authority?: FactoryAuthoritySummary;
  localBaseBranch?: string;
  verifyPolicy?: import("@pwragent/shared/factory-autopilot").FactoryPolicy["verify"];
  verifyCommands?: readonly string[];
  variant?: "backlog" | "setup";
  live?: boolean;
  busy?: boolean;
  narrow?: boolean;
  now?: number;
  onRerun?: () => void;
  onGoLive?: () => void;
  onPauseLoop?: () => void;
  onInspectFailedRead?: (sourceId: string) => void;
  onOpenThread?: (threadRef: string) => void;
  onAdoptIssue?: (issueId: string) => void;
  canAdoptIssue?: (issueId: string) => boolean;
}

export function FactoryDryRunPlan(props: FactoryDryRunPlanProps) {
  const {
    plan,
    gates,
    variant = "backlog",
    live = false,
    busy = false,
    narrow = false,
    now,
    onRerun,
    onGoLive,
    onPauseLoop,
    onInspectFailedRead,
    onOpenThread,
    onAdoptIssue,
    canAdoptIssue,
  } = props;
  const headingId = useId();
  const effectiveNow = now ?? plan.computedAt;
  const dispatchRows = plan.rows.filter((r) => r.decision === "dispatch");
  const heldRows = plan.rows.filter((r) => r.decision === "hold" && !r.dispatchHold);
  const externalCount = plan.rows.filter((r) => r.dispatchHold && r.dispatchHold.kind !== "adopted_thread").length;
  const blockedRows = plan.rows.filter((r) => r.decision === "blocked");
  const computedAgo = effectiveNow - plan.computedAt < 60_000
    ? "just now"
    : `${formatFactoryAgeCompact(plan.computedAt, effectiveNow)} ago`;

  return (
    <section
      className="factory-plan"
      data-variant={variant}
      aria-labelledby={headingId}
      data-testid="factory-dry-run-plan"
    >
      <header className="factory-plan__head">
        <h3 id={headingId}>
          <PlanIcon size={14} />
          {live ? "Next tick" : "Dry-run plan"}
        </h3>
        <span className="factory-plan__when">
          {plan.localOnly ? "Local only · no tracker · " : ""}Computed {computedAgo} from {plan.sourceCount} intake {plan.sourceCount === 1 ? "row" : "rows"}
          {plan.changedSinceLast ? (
            <span className="factory-plan__diff"> · {plan.changedSinceLast}</span>
          ) : null}
        </span>
        {onRerun ? (
          <button
            type="button"
            className="factory-link-btn"
            disabled={busy}
            onClick={onRerun}
          >
            <RefreshIcon size={12} className={busy ? "factory-fgs-spin" : undefined} />
            {busy ? "Re-running…" : "Re-run"}
          </button>
        ) : null}
      </header>

      {props.authority ? <FactoryGrantTable grants={props.authority.grants} /> : null}
      <div className="factory-plan__summary">
        <span className="factory-plan__stat" data-tone="success">
          <b>{dispatchRows.length}</b> would dispatch
        </span>
        <span className="factory-plan__stat">
          <b>{heldRows.length}</b> held by WIP
        </span>
        <span className="factory-plan__stat" data-tone="warning">
          <b>{blockedRows.length}</b> blocked
        </span>
        {externalCount > 0 ? (
          <span className="factory-plan__stat"><b>{externalCount}</b> managed outside Factory</span>
        ) : null}
        <span className="factory-plan__wip">
          WIP {plan.wip.afterDispatch}/{plan.wip.cap} after dispatch
        </span>
      </div>

      {plan.coverage.length > 0 ? (
        <FactoryPlanCoverage
          coverage={plan.coverage}
          onInspectFailedRead={onInspectFailedRead}
        />
      ) : null}

      {plan.rows.length === 0 ? (
        <div className="factory-plan__empty">
          No open intake rows match the watched sources right now.
        </div>
      ) : (
        <div className="factory-plan__tablewrap">
          <table className="factory-plan__table">
            <thead>
              <tr>
                <th scope="col">Item</th>
                <th scope="col">Decision</th>
                {narrow ? null : <th scope="col" className="factory-plan__wide-cell">Runs on</th>}
                {narrow ? null : <th scope="col" className="factory-plan__wide-cell">Stops at</th>}
                <th scope="col">Why</th>
              </tr>
            </thead>
            <tbody>
              {plan.rows.map((row) => {
                const threadRef = row.dispatchHold?.kind === "external_thread" ? row.dispatchHold.threadRef : undefined;
                return (
                <tr key={row.key} data-decision={row.decision}>
                  <th scope="row" className="factory-plan__item">
                    <FactoryTrackerLink
                      url={row.externalUrl}
                      label={row.ref}
                      trackerName={factoryExternalTrackerName(row.source)}
                      icon={<SourceGlyph source={row.source} />}
                      className="factory-plan__ref"
                    />
                    <span className="factory-plan__title">{row.title}</span>
                  </th>
                  <td>
                    <FactoryPlanChip row={row} />
                  </td>
                  {narrow ? null : <td className="factory-plan__muted factory-plan__wide-cell">{row.runsOn ?? "—"}</td>}
                  {narrow ? null : <td className="factory-plan__muted factory-plan__wide-cell">{row.stopsAt ?? "—"}</td>}
                  <td className="factory-plan__why">
                    <span>{row.why}</span>
                    {threadRef ? (
                      <div className="factory-outside__plan-actions">
                        {onOpenThread ? (
                          <button type="button" className="factory-link-btn" onClick={() => onOpenThread(threadRef)}>
                            Open thread
                          </button>
                        ) : null}
                        {onAdoptIssue && canAdoptIssue?.(row.key) ? (
                          <button type="button" className="factory-link-btn" onClick={() => onAdoptIssue(row.key)}>
                            Adopt…
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    {row.attempt ? (
                      <span className="factory-plan__attempt">
                        <RefreshIcon size={11} />
                        Attempt {row.attempt.n} · {row.attempt.previous}
                      </span>
                    ) : null}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {plan.localOnly ? (
        <dl className="factory-plan__local-gates">
          <dt>Environment</dt><dd>{verifyEnvironmentLabel(props.verifyPolicy)}</dd>
          <dt>Verify</dt>
          <dd>{props.verifyCommands?.length ? props.verifyCommands.join(" · ") : "No Verify commands configured"}</dd>
          <dt>Review</dt><dd>Independent /review at the head commit</dd>
          <dt>Land</dt><dd>You rebase onto {(props.localBaseBranch && formatLocalBranchRef(props.localBaseBranch)) || "main"} and land</dd>
        </dl>
      ) : gates && gates.length > 0 ? (
        <div className="factory-plan__gates">
          <FactoryGateLine gates={gates} label="To land" />
        </div>
      ) : null}

      {variant === "backlog" ? (
        <footer className="factory-plan__foot">
          <span className="factory-plan__foot-text">
            {live
              ? "Live · the loop dispatches on the next tick."
              : "Dry run · nothing is dispatched until you go live."}{" "}
            <span className="factory-plan__foot-aside">
              Dispatch now on an intake row runs that one item once, outside the loop and its WIP cap.
            </span>
          </span>
          {live ? (
            onPauseLoop ? (
              <button
                type="button"
                className="button button--secondary factory-btn--sm factory-btn--icon"
                disabled={busy}
                onClick={onPauseLoop}
              >
                <PauseIcon size={12} />
                Pause loop
              </button>
            ) : null
          ) : onGoLive ? (
            <button
              type="button"
              className="button button--primary factory-btn--sm factory-btn--icon"
              disabled={busy}
              data-testid="factory-go-live-trigger"
              onClick={onGoLive}
            >
              <PlayIcon size={12} />
              Go live · dispatch {dispatchRows.length}
            </button>
          ) : null}
        </footer>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Go live confirmation dialog (§4.4, §11 — uses useModalDialog, safe initial focus)
// ---------------------------------------------------------------------------

export interface FactoryGoLiveConfirmTarget {
  projectKey: string;
  projectLabel?: string;
  planProjectKey: string;
}

export interface FactoryGoLiveConfirmProps {
  plan: FactoryDryRunPlanModel;
  projectKey?: string;
  projectLabel?: string;
  gates?: readonly FactoryLandingGate[];
  ownerLabel: string;
  busy?: boolean;
  onConfirm: (
    dispatchedRows: readonly FactoryDryRunPlanRow[],
    target: FactoryGoLiveConfirmTarget,
  ) => void;
  onClose: () => void;
}

export function FactoryGoLiveConfirm(props: FactoryGoLiveConfirmProps) {
  const { plan, projectKey, projectLabel, gates, ownerLabel, busy = false, onConfirm, onClose } = props;
  const effectiveProjectKey = projectKey ?? plan.projectKey;
  const projectKeyMismatch = Boolean(projectKey && plan.projectKey && projectKey !== plan.projectKey);
  const titleId = useId();
  const safeCancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalDialog<HTMLDivElement>({
    onClose: () => {
      if (!busy) onClose();
    },
    initialFocus: safeCancelRef,
  });

  const dispatchRows = useMemo(() => selectGoLiveDispatchRows(plan), [plan]);
  const initialKeysRef = useRef<ReadonlySet<string> | null>(null);
  if (initialKeysRef.current === null) {
    initialKeysRef.current = new Set(dispatchRows.map((r) => r.key));
  }

  // Detect live changes while the confirmation dialog is open (§4.4).
  const planChangedNote = useMemo(() => {
    const initial = initialKeysRef.current;
    if (!initial) return undefined;
    const currentKeys = new Set(dispatchRows.map((r) => r.key));
    let added = 0;
    for (const key of currentKeys) {
      if (!initial.has(key)) added += 1;
    }
    let removed = 0;
    for (const key of initial) {
      if (!currentKeys.has(key)) removed += 1;
    }
    if (added === 0 && removed === 0) return undefined;
    if (added > 0 && removed === 0) {
      return `Plan changed · ${added} new ${added === 1 ? "item" : "items"}`;
    }
    if (removed > 0 && added === 0) {
      return `Plan changed · ${removed} ${removed === 1 ? "item" : "items"} removed`;
    }
    return `Plan changed · +${added} / −${removed}`;
  }, [dispatchRows]);

  useEffect(() => {
    safeCancelRef.current?.focus();
  }, []);

  const effectiveOwnerLabel = ownerLabel || plan.rows.find((r) => r.runsOn)?.runsOn || "this host";
  const mergeGate = gates?.find((g) => g.id === "merge");
  const mergeRuleText = mergeGate?.autonomousMerge === "on"
    ? "Refinery merges when checks and review pass."
    : "Merge stays with you.";

  return (
    <div
      className="factory-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="factory-golive"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="factory-go-live-dialog"
        data-project-key={effectiveProjectKey}
      >
        <header className="factory-golive__head">
          <h2 id={titleId}>{projectLabel ? `Switch ${projectLabel} to Live?` : "Switch the loop to Live?"}</h2>
          <button
            type="button"
            className="button button--ghost factory-icon-btn"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
          >
            <CloseIcon size={13} />
          </button>
        </header>

        <p className="factory-golive__lede">
          On the next tick, Factory starts these{projectLabel ? ` for ${projectLabel}` : ""} on {effectiveOwnerLabel}. Each stops at Human Review.
        </p>

        {projectKeyMismatch ? (
          <p className="factory-golive__changed" role="alert">
            Preview target does not match the selected repository. Close and re-run dry-run before going live.
          </p>
        ) : null}

        {planChangedNote ? (
          <p className="factory-golive__changed" role="status">
            {planChangedNote}
          </p>
        ) : null}

        {dispatchRows.length > 0 ? (
          <ol className="factory-golive__list">
            {dispatchRows.map((row, index) => (
              <li key={row.key}>
                <span className="factory-golive__n">{row.order ?? index + 1}</span>
                <span className="factory-golive__text">
                  <b>{row.title}</b>
                  <span className="factory-golive__meta">
                    <FactoryTrackerLink
                      url={row.externalUrl}
                      label={row.ref}
                      trackerName={factoryExternalTrackerName(row.source)}
                      className="factory-golive__ref"
                    />
                    <span> · {row.runsOn ?? effectiveOwnerLabel}</span>
                  </span>
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="factory-golive__lede">
            No items are ready to start immediately. The loop will dispatch as new ready items arrive.
          </p>
        )}

        {gates && gates.length > 0 ? <FactoryGateLine gates={gates} label="To land" /> : null}

        <p className="factory-golive__note">
          <ShieldIcon size={12} />
          <span>
            After that, up to {plan.wip.cap} in flight. Opening a PR still asks you. {mergeRuleText}
          </span>
        </p>

        <footer className="factory-golive__foot">
          <button
            ref={safeCancelRef}
            type="button"
            className="button button--ghost"
            disabled={busy}
            onClick={onClose}
          >
            Keep dry run
          </button>
          <button
            type="button"
            className="button button--primary factory-btn--icon"
            disabled={busy || projectKeyMismatch}
            data-testid="factory-go-live-confirm"
            onClick={() => {
              if (projectKeyMismatch) return;
              onConfirm(dispatchRows, {
                projectKey: effectiveProjectKey,
                projectLabel,
                planProjectKey: plan.projectKey,
              });
            }}
          >
            <PlayIcon size={12} />
            Go live · start {dispatchRows.length}
          </button>
        </footer>
      </div>
    </div>
  );
}
