import { useId, useMemo, useState, type FormEvent } from "react";
import type {
  FactoryDeliveryLoopAttemptCategory,
  FactoryDeliveryLoopAutoMergeDisarm,
  FactoryDeliveryLoopCaps,
  FactoryDeliveryLoopCommand,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopPlannedAction,
  FactoryDeliveryLoopQuotedComment,
  FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import { Select } from "../../components/Select";
import { CloseIcon, ShieldIcon, UserIcon } from "../../icons";
import { useSettingsDraft } from "../settings/useSettingsDraft";
import type { FactoryDeliveryLoopCommandOutcome } from "./useFactoryDeliveryLoops";

interface CapDescriptor {
  key: keyof Pick<
    FactoryDeliveryLoopCaps,
    "implement" | "ciFix" | "reviewFix" | "mergeQueueFix" | "noCiTicks" | "totalAttempts"
  >;
  attemptKey: "implement" | "ciFix" | "reviewFix" | "mergeQueueFix" | "noCiTicks" | "total";
  refundKey?: FactoryDeliveryLoopAttemptCategory;
  label: string;
}

const CAP_ROWS: readonly CapDescriptor[] = [
  { key: "implement", attemptKey: "implement", refundKey: "implement", label: "Implement dispatches" },
  { key: "ciFix", attemptKey: "ciFix", refundKey: "ci_fix", label: "CI fixes (failed checks, conflicts)" },
  { key: "reviewFix", attemptKey: "reviewFix", refundKey: "review_fix", label: "Review fixes" },
  { key: "mergeQueueFix", attemptKey: "mergeQueueFix", refundKey: "merge_queue_fix", label: "Merge-queue fixes" },
  { key: "noCiTicks", attemptKey: "noCiTicks", refundKey: "no_ci", label: "Ticks with no CI reported" },
  { key: "totalAttempts", attemptKey: "total", label: "Attempts in total" },
];

const INFRA_CAP_LABEL = "Infra failures (separate budget)";

const GITHUB_LOGIN_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;

/** Meters draw at most this many cells; larger caps scale into them. */
const MAX_METER_CELLS = 25;

type CapDraftFields = {
  implement: number;
  ciFix: number;
  reviewFix: number;
  mergeQueueFix: number;
  noCiTicks: number;
  totalAttempts: number;
  infraFailures: number;
};

type DeliveryLoopCommandResult = FactoryDeliveryLoopCommandOutcome | boolean | void;

function formatClockTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return "--:--";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function formatCategoryLabel(category: FactoryDeliveryLoopAttemptCategory): string {
  switch (category) {
    case "implement":
      return "implement";
    case "ci_fix":
      return "CI fix";
    case "review_fix":
      return "review fix";
    case "merge_queue_fix":
      return "merge-queue fix";
    case "no_ci":
      return "no-CI";
    case "reviewer_boot":
      return "reviewer";
  }
}

function hasAttemptHistory(issue: FactoryDeliveryLoopIssueInput): boolean {
  const { attempts } = issue;
  return attempts.total > 0 || attempts.infra > 0 || attempts.failureLog.length > 0;
}

/**
 * Issues whose budgets or auto-merge state say something: anything with
 * attempts, an open PR, an escalation, or a disarmed auto-merge. Escalated
 * issues come first, then disarmed ones, so the default is the one that
 * needs a person.
 */
export function deliveryLoopSafeguardIssues(
  issues: readonly FactoryDeliveryLoopIssueInput[],
): FactoryDeliveryLoopIssueInput[] {
  const rank = (issue: FactoryDeliveryLoopIssueInput) => (
    issue.state === "requires_human" ? 0 : issue.autoMergeDisarmed ? 1 : 2
  );
  return issues
    .filter((issue) => (
      issue.state === "requires_human"
      || Boolean(issue.autoMergeDisarmed)
      || Boolean(issue.pr)
      || hasAttemptHistory(issue)
    ))
    .map((issue, index) => ({ issue, index }))
    .sort((a, b) => rank(a.issue) - rank(b.issue) || a.index - b.index)
    .map((entry) => entry.issue);
}

/**
 * Cells a cap meter fills. Caps up to {@link MAX_METER_CELLS} draw one cell
 * per attempt; larger caps scale, but never show an unused meter as empty
 * or a partly used one as full.
 */
export function capMeterCells(used: number, cap: number, refunded: number): {
  cellCount: number;
  filled: number;
  refunded: number;
} {
  const cellCount = Math.min(Math.max(cap, 1), MAX_METER_CELLS);
  const clampedUsed = Math.min(Math.max(used, 0), cap);
  const filled = cap > cellCount
    ? clampedUsed === 0
      ? 0
      : clampedUsed >= cap
        ? cellCount
        : Math.max(1, Math.min(Math.max(1, cellCount - 1), Math.round((clampedUsed / cap) * cellCount)))
    : clampedUsed;
  const remaining = Math.max(0, cellCount - filled);
  const refundedCells = cap > cellCount
    ? refunded > 0 && remaining > 0
      ? Math.max(1, Math.min(remaining, Math.round((refunded / cap) * cellCount)))
      : 0
    : Math.min(remaining, Math.max(0, refunded));
  return { cellCount, filled, refunded: refundedCells };
}

export type AutoMergeCallout =
  | { kind: "disarmed"; disarm: FactoryDeliveryLoopAutoMergeDisarm }
  | { kind: "dry_run_disarm"; disarm: FactoryDeliveryLoopAutoMergeDisarm }
  | { kind: "armed"; prNumber: number; headOid: string }
  | { kind: "none" };

/**
 * What the Auto-merge section may claim. Only the issue's persisted disarm
 * proves auto-merge was disarmed: the runtime persists it after the disarm
 * succeeds, while the last tick keeps the planned disarm even when the call
 * failed. A planned disarm is shown only as what a dry run would have done.
 */
export function autoMergeCallout(
  issue: FactoryDeliveryLoopIssueInput | undefined,
  planned: Pick<FactoryDeliveryLoopPlannedAction, "autoMergeDisarmed"> | undefined,
  dryRun: boolean,
): AutoMergeCallout {
  if (issue?.autoMergeDisarmed) return { kind: "disarmed", disarm: issue.autoMergeDisarmed };
  if (dryRun && planned?.autoMergeDisarmed) return { kind: "dry_run_disarm", disarm: planned.autoMergeDisarmed };
  if (issue?.pr?.autoMergeArmed) return { kind: "armed", prNumber: issue.pr.number, headOid: issue.pr.headOid };
  return { kind: "none" };
}

function CapMeterRow(props: {
  label: string;
  used: number;
  cap: number;
  refunded: number;
  editing: boolean;
  disabled: boolean;
  onChangeCap: (next: number) => void;
}) {
  const near = props.used >= props.cap - 1 && props.used < props.cap;
  const hit = props.used >= props.cap;
  const meter = capMeterCells(props.used, props.cap, props.refunded);
  const cells = Array.from({ length: meter.cellCount }, (_, index) => index);
  const valueText = `${props.used} of ${props.cap}${props.refunded > 0 ? `, ${props.refunded} refunded` : ""}${hit ? ", escalates" : ""}`;

  return (
    <div className="factory-dl-cap" data-near={near} data-hit={hit}>
      <span className="factory-dl-cap__k">{props.label}</span>
      {props.editing ? (
        <span className="factory-dl-cap__step" role="group" aria-label={`${props.label} cap`}>
          <button
            type="button"
            aria-label={`Lower ${props.label} cap`}
            disabled={props.disabled || props.cap <= 1}
            onClick={() => props.onChangeCap(Math.max(1, props.cap - 1))}
          >
            −
          </button>
          <span aria-live="polite">{props.cap}</span>
          <button
            type="button"
            aria-label={`Raise ${props.label} cap`}
            disabled={props.disabled || props.cap >= 200}
            onClick={() => props.onChangeCap(Math.min(200, props.cap + 1))}
          >
            +
          </button>
        </span>
      ) : (
        <span className="factory-dl-cap__v">
          {props.used} / {props.cap}
          {hit ? " · escalates" : ""}
        </span>
      )}
      <span
        className="factory-dl-cap__bar"
        role="meter"
        aria-label={props.label}
        aria-valuemin={0}
        aria-valuemax={props.cap}
        aria-valuenow={Math.min(Math.max(props.used, 0), props.cap)}
        aria-valuetext={valueText}
      >
        {cells.map((index) => (
          <i
            key={index}
            data-on={index < meter.filled}
            data-refund={index >= meter.filled && index < meter.filled + meter.refunded}
          />
        ))}
      </span>
    </div>
  );
}

function commandError(result: DeliveryLoopCommandResult): string | undefined {
  if (result === false) return "Could not update delivery loop.";
  if (result && typeof result === "object" && !result.ok) return result.error;
  return undefined;
}

/**
 * The Delivery loop card's safeguards: per-issue budgets and the caps that
 * bound them, auto-merge state, trusted reviewers, and the pre-flight
 * comment. Collapsed by default; mount one per project (key it by project)
 * so a caps draft never carries over to another project.
 */
export function FactoryDeliveryLoopSafeguards(props: {
  snapshot: FactoryDeliveryLoopSnapshot;
  busy: boolean;
  expanded: boolean;
  onToggle: () => void;
  onCommand?: (command: FactoryDeliveryLoopCommand) => Promise<DeliveryLoopCommandResult>;
  /**
   * `panel` renders inside the Backlog's safeguards slideover: always open,
   * without its own disclosure button (the slideover owns open and close).
   */
  presentation?: "inline" | "panel";
}) {
  const { snapshot, onCommand, onToggle } = props;
  const panel = props.presentation === "panel";
  const expanded = panel || props.expanded;
  const { config, lastTick } = snapshot;
  const disabled = props.busy || !onCommand;
  const bodyId = useId();
  const loginInputId = useId();

  const issues = useMemo(() => deliveryLoopSafeguardIssues(snapshot.issues), [snapshot.issues]);
  const [selectedIssueId, setSelectedIssueId] = useState<string | undefined>(undefined);
  const [editingCaps, setEditingCaps] = useState(false);
  const [addingLogin, setAddingLogin] = useState(false);
  const [loginInput, setLoginInput] = useState("");
  const [loginError, setLoginError] = useState("");
  const [error, setError] = useState<string>();

  const savedCaps = useMemo<CapDraftFields>(() => ({
    implement: config.caps.implement,
    ciFix: config.caps.ciFix,
    reviewFix: config.caps.reviewFix,
    mergeQueueFix: config.caps.mergeQueueFix,
    noCiTicks: config.caps.noCiTicks,
    totalAttempts: config.caps.totalAttempts,
    infraFailures: config.caps.infraFailures,
  }), [
    config.caps.implement,
    config.caps.ciFix,
    config.caps.reviewFix,
    config.caps.mergeQueueFix,
    config.caps.noCiTicks,
    config.caps.totalAttempts,
    config.caps.infraFailures,
  ]);
  const capsDraft = useSettingsDraft<CapDraftFields>(savedCaps);

  const escalatedCount = snapshot.issues.filter((issue) => issue.state === "requires_human").length;
  const disarmedCount = snapshot.issues.filter((issue) => issue.autoMergeDisarmed).length;
  const trustSummary = config.ownerLogins.length === 0
    ? "Default reviewer trust"
    : `${config.ownerLogins.length} trusted ${config.ownerLogins.length === 1 ? "login" : "logins"}`;

  const selectedIssue = issues.find((issue) => issue.id === selectedIssueId) ?? issues[0];
  const selectedPlanned = selectedIssue
    ? lastTick?.actions.find((action) => action.issueId === selectedIssue.id)
    : undefined;
  const attempts = selectedIssue?.attempts;
  const callout = autoMergeCallout(selectedIssue, selectedPlanned, lastTick?.dryRun === true);
  const latestUntrustedComment: FactoryDeliveryLoopQuotedComment | undefined = (
    selectedPlanned?.quotedUntrustedComments[0]
    ?? selectedIssue?.untrustedComments?.[0]
    ?? lastTick?.actions.find((action) => action.quotedUntrustedComments.length > 0)?.quotedUntrustedComments[0]
  );

  async function run(command: FactoryDeliveryLoopCommand): Promise<boolean> {
    if (!onCommand) return false;
    setError(undefined);
    try {
      const failure = commandError(await onCommand(command));
      if (failure) {
        setError(failure);
        return false;
      }
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update delivery loop.");
      return false;
    }
  }

  async function saveCaps() {
    if (!capsDraft.dirty) {
      setEditingCaps(false);
      return;
    }
    const ok = await run({
      action: "update_caps",
      projectKey: snapshot.projectKey,
      caps: {
        implement: capsDraft.values.implement,
        ciFix: capsDraft.values.ciFix,
        reviewFix: capsDraft.values.reviewFix,
        mergeQueueFix: capsDraft.values.mergeQueueFix,
        noCiTicks: capsDraft.values.noCiTicks,
        totalAttempts: capsDraft.values.totalAttempts,
        infraFailures: capsDraft.values.infraFailures,
      },
    });
    if (!ok) return;
    capsDraft.discard();
    setEditingCaps(false);
  }

  function cancelCapsEdit() {
    capsDraft.discard();
    setEditingCaps(false);
  }

  async function submitOwnerLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleaned = loginInput.trim().replace(/^@/, "");
    if (!GITHUB_LOGIN_PATTERN.test(cleaned)) {
      setLoginError("Enter a valid GitHub login (letters, digits, or hyphens).");
      return;
    }
    setLoginError("");
    const ok = await run({
      action: "add_owner_login",
      projectKey: snapshot.projectKey,
      login: cleaned,
    });
    if (!ok) return;
    setLoginInput("");
    setAddingLogin(false);
  }

  function toggleExpanded() {
    // A command error belongs to the open session; collapsing dismisses it.
    if (expanded) setError(undefined);
    onToggle();
  }

  function closeLoginForm() {
    setAddingLogin(false);
    setLoginInput("");
    setLoginError("");
  }

  return (
    <div
      className="factory-loop-guard"
      data-testid="factory-delivery-loop-safeguards"
      data-presentation={panel ? "panel" : undefined}
    >
      <div className="factory-loop-guard__head">
        {panel ? null : <h3>Safeguards</h3>}
        <span>
          Pre-flight {config.preflightEnabled ? "on" : "off"} · {trustSummary}
        </span>
        {escalatedCount > 0 ? (
          <span className="factory-dl-chip" data-tone="accent">
            <UserIcon size={12} />
            <span className="factory-dl-chip__text">{escalatedCount} escalated</span>
          </span>
        ) : null}
        {disarmedCount > 0 ? (
          <span className="factory-dl-chip" data-tone="warning">
            <ShieldIcon size={12} />
            <span className="factory-dl-chip__text">{disarmedCount} auto-merge disarmed</span>
          </span>
        ) : null}
        {panel ? null : (
          <button
            type="button"
            className="button button--ghost factory-btn--sm"
            aria-expanded={expanded}
            aria-controls={bodyId}
            aria-label={expanded ? "Hide safeguards" : "Safeguards details"}
            onClick={toggleExpanded}
          >
            {expanded ? "Hide" : "Details"}
          </button>
        )}
      </div>

      {expanded ? (
        <div className="factory-loop-guard__body" id={bodyId}>
          {error ? <p className="factory-warning" role="alert">{error}</p> : null}

          <div className="factory-loop-guard__row">
            <span>
              Release gate: <strong>Backlog → Todo</strong> or label <code>{config.releaseLabel}</code>
            </span>
            <span className="factory-loop-guard__toggle">
              <button
                type="button"
                className="factory-switch"
                role="switch"
                aria-checked={config.preflightEnabled}
                aria-label="Pre-flight comment on new Backlog issues"
                disabled={disabled}
                onClick={() => void run({
                  action: "set_preflight",
                  projectKey: snapshot.projectKey,
                  enabled: !config.preflightEnabled,
                })}
              />
              <span>Pre-flight comment on new Backlog issues</span>
            </span>
          </div>

          <div className="factory-loop-guard__grid">
            <section className="factory-dl-sect" aria-label="Budgets">
              <div className="factory-dl-sect__h">
                <h4>Budgets</h4>
                {issues.length > 1 && selectedIssue ? (
                  <Select
                    className="factory-loop-guard__issue-select"
                    aria-label="Issue"
                    value={selectedIssue.id}
                    options={issues.map((issue) => ({ value: issue.id, label: `${issue.key} · ${issue.title}` }))}
                    onChange={setSelectedIssueId}
                  />
                ) : selectedIssue ? (
                  <span className="factory-dl-mono">{selectedIssue.key}</span>
                ) : null}
                {editingCaps ? (
                  <span className="factory-dl-sect__actions">
                    <button
                      type="button"
                      className="button button--primary factory-btn--sm"
                      disabled={disabled || !capsDraft.dirty}
                      onClick={() => void saveCaps()}
                    >
                      Save caps
                    </button>
                    <button
                      type="button"
                      className="button button--secondary factory-btn--sm"
                      disabled={props.busy}
                      onClick={cancelCapsEdit}
                    >
                      Cancel
                    </button>
                  </span>
                ) : (
                  <span className="factory-dl-sect__actions">
                    <button
                      type="button"
                      className="button button--ghost factory-btn--sm"
                      disabled={disabled}
                      onClick={() => setEditingCaps(true)}
                    >
                      Edit caps
                    </button>
                  </span>
                )}
              </div>
              <div className="factory-dl-caps">
                {CAP_ROWS.map((row) => (
                  <CapMeterRow
                    key={row.key}
                    label={row.label}
                    used={attempts ? attempts[row.attemptKey] : 0}
                    cap={capsDraft.values[row.key]}
                    refunded={attempts && row.refundKey ? (attempts.refundedBy[row.refundKey] ?? 0) : 0}
                    editing={editingCaps}
                    disabled={disabled}
                    onChangeCap={(value) => capsDraft.set(row.key, value)}
                  />
                ))}
              </div>
              <div className="factory-dl-caps factory-dl-caps--infra">
                <CapMeterRow
                  label={INFRA_CAP_LABEL}
                  used={attempts?.infra ?? 0}
                  cap={capsDraft.values.infraFailures}
                  refunded={0}
                  editing={editingCaps}
                  disabled={disabled}
                  onChangeCap={(value) => capsDraft.set("infraFailures", value)}
                />
                <span className="factory-dl-muted-note">
                  {(attempts?.refundedTotal ?? 0) > 0
                    ? `${attempts!.refundedTotal} functional ${attempts!.refundedTotal === 1 ? "attempt" : "attempts"} refunded. `
                    : ""}
                  Auth errors, rate limits, exhausted credits, and crashes under 3 minutes with no progress count here instead.
                </span>
              </div>
              {attempts && attempts.failureLog.length > 0 ? (
                <ul className="factory-dl-log" aria-label="Failure classification">
                  {attempts.failureLog.map((entry, index) => (
                    <li key={`${entry.taskId ?? entry.at}-${index}`}>
                      <span className="factory-dl-mono">{formatClockTime(entry.at)}</span>
                      <span>
                        {entry.reason} ·{" "}
                        <strong className="factory-dl-cls" data-cls={entry.classification}>
                          {entry.classification}
                        </strong>
                        {entry.refundedCategory ? ` · refunded ${formatCategoryLabel(entry.refundedCategory)}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : !selectedIssue || !hasAttemptHistory(selectedIssue) ? (
                <p className="factory-dl-muted-note">No attempts yet. Budgets start counting at the first dispatch.</p>
              ) : null}
            </section>

            <div className="factory-loop-guard__col">
              <section className="factory-dl-sect" aria-label="Auto-merge">
                <div className="factory-dl-sect__h">
                  <h4>Auto-merge</h4>
                </div>
                {callout.kind === "dry_run_disarm" ? (
                  <div className="factory-dl-callout" data-tone="info">
                    <ShieldIcon size={14} />
                    <span>
                      <strong>Dry run would disarm #{callout.disarm.prNumber}.</strong>{" "}
                      In live mode, Factory disarms auto-merge on head{" "}
                      <code>{callout.disarm.currentHeadOid.slice(0, 7)}</code> before dispatching the fix. Nothing was changed.
                    </span>
                  </div>
                ) : callout.kind === "disarmed" ? (
                  <div className="factory-dl-callout" data-tone="warning">
                    <ShieldIcon size={14} />
                    <span>
                      <strong>Disarmed on #{callout.disarm.prNumber}.</strong>{" "}
                      Factory disarmed auto-merge before dispatching the fix. New head{" "}
                      <code>{callout.disarm.currentHeadOid.slice(0, 7)}</code> must pass required CI and an independent agent review before it is re-armed.
                    </span>
                  </div>
                ) : callout.kind === "armed" ? (
                  <div className="factory-dl-callout" data-tone="info">
                    <ShieldIcon size={14} />
                    <span>
                      <strong>Armed on #{callout.prNumber}.</strong>{" "}
                      Bound to exact head <code>{callout.headOid.slice(0, 7)}</code>; disarmed automatically before any fix push.
                    </span>
                  </div>
                ) : (
                  <p className="factory-dl-muted-note">
                    Auto-merge arms only on an exact head that passed required CI, independent agent review, and trusted owner approval.
                  </p>
                )}
              </section>

              <section className="factory-dl-sect" aria-label="Trusted reviewers">
                <div className="factory-dl-sect__h">
                  <h4>Trusted reviewers</h4>
                  <span className="factory-dl-sect__aside">can trigger fixes and approve</span>
                </div>
                <div className="factory-dl-allow">
                  {config.ownerLogins.length === 0 ? (
                    ["Repo owners", "Org members", "Collaborators"].map((group) => (
                      <span key={group} className="factory-dl-chip">
                        <UserIcon size={12} />
                        <span className="factory-dl-chip__text">{group}</span>
                      </span>
                    ))
                  ) : (
                    config.ownerLogins.map((login) => (
                      <span key={login} className="factory-dl-chip factory-dl-chip--mono">
                        <UserIcon size={12} />
                        <span className="factory-dl-chip__text">{login}</span>
                        <button
                          type="button"
                          className="factory-dl-chip__remove"
                          aria-label={`Remove trusted reviewer ${login}`}
                          disabled={disabled}
                          onClick={() => void run({
                            action: "remove_owner_login",
                            projectKey: snapshot.projectKey,
                            login,
                          })}
                        >
                          <CloseIcon size={11} />
                        </button>
                      </span>
                    ))
                  )}
                  {!addingLogin ? (
                    <button
                      type="button"
                      className="button button--ghost factory-btn--sm"
                      disabled={disabled}
                      onClick={() => {
                        setAddingLogin(true);
                        setLoginError("");
                      }}
                    >
                      Add login
                    </button>
                  ) : null}
                </div>
                <p className="factory-dl-muted-note">
                  {config.ownerLogins.length === 0
                    ? "Repository owners, org members, and collaborators are trusted. Adding a login limits trust to the listed accounts."
                    : "Only these logins can trigger fixes or approve. Remove every login to trust repository owners, org members, and collaborators again."}
                </p>

                {addingLogin ? (
                  <form className="factory-dl-add-login" onSubmit={(event) => void submitOwnerLogin(event)}>
                    <label className="factory-sr" htmlFor={loginInputId}>GitHub login</label>
                    <input
                      id={loginInputId}
                      className="settings-input"
                      value={loginInput}
                      onChange={(event) => {
                        setLoginInput(event.target.value);
                        setLoginError("");
                      }}
                      placeholder="rivera-ops"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={40}
                    />
                    <button type="submit" className="button button--primary factory-btn--sm" disabled={disabled}>
                      Add
                    </button>
                    <button
                      type="button"
                      className="button button--secondary factory-btn--sm"
                      disabled={props.busy}
                      onClick={closeLoginForm}
                    >
                      Cancel
                    </button>
                    {loginError ? <span className="factory-warning" role="alert">{loginError}</span> : null}
                  </form>
                ) : null}

                {latestUntrustedComment ? (
                  <div className="factory-dl-quote">
                    <div className="factory-dl-quote__meta">
                      @{latestUntrustedComment.authorLogin}
                      {latestUntrustedComment.prNumber !== undefined ? ` on #${latestUntrustedComment.prNumber}` : ""}
                      {" · not on the list · quoted as data, nothing dispatched"}
                    </div>
                    <div className="factory-dl-quote__body">“{latestUntrustedComment.quotedBody}”</div>
                  </div>
                ) : (
                  <p className="factory-dl-muted-note">
                    Comments from accounts outside this list are quoted as data and never dispatch a coder.
                  </p>
                )}
              </section>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
