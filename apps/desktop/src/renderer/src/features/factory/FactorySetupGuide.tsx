import { verifyEnvironmentLabel } from "./FactoryVerifyEnvironment";
import { WorktreePoolSizeStepper } from "./FactoryWarmWorktreePool";
import { FactoryAtlassianSetupScope, type AtlassianScopeSelection } from "./FactoryAtlassianScope";
import type { FactoryAtlassianPrdScope } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryConnectTracker } from "@pwragent/shared/factory-settings-return";
import { FactoryLinearScopeFields, FactoryLinearScopeWarning, isWholeTeamScope, useLinearScopeOptions, type LinearScopeSelection } from "./FactoryLinearScope";
import { useEffect, useId, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { FactoryAutopilotMode } from "@pwragent/shared/factory-autopilot";
import type { FactoryFederationHostPolicyEntry } from "@pwragent/shared/factory-refinery";
import { type localModeControls, modeLabels } from "./factory-mode-controls";
import { FACTORY_OPEN_PR_AUTHORITY_LABELS, type FactoryOpenPrAuthority } from "@pwragent/shared/factory-workflow";
import { formatLocalBranchRef } from "@pwragent/shared/git-branch-ref";
import { FactoryOpenPrAuthorityField, OPEN_PR_HELP } from "./FactoryOpenPrAuthorityField";
import {
  deriveFactoryAuthorityGrants,
  formatFactoryAuthoritySaveLabel,
  formatFactoryAgeCompact,
  formatFactoryClockTime,
  type FactoryAuthoritySummary as FactoryAuthoritySummaryModel,
  type FactoryDryRunPlan as FactoryDryRunPlanModel,
  type FactoryLandingGate,
  type FactorySetupProgress,
  type FactorySetupReceipt as FactorySetupReceiptModel,
  type FactorySetupStepId,
} from "@pwragent/shared/factory-guided-setup";
import {
  ChevronRightIcon,
  CloseIcon,
  GitHubIcon,
  LightningIcon,
  PlanIcon,
  RefreshIcon,
  TodoIcon,
} from "../../icons";
import {
  FactoryAuthoritySummary,
  FactoryDiagnostics,
  FactoryGrantTable,
  FactoryOwnerChip,
  FactoryStatusMark,
} from "./FactoryAuthoritySummary";
import type { ReactNode } from "react";
import { FactoryDryRunPlan } from "./FactoryDryRunPlan";

const STEP_META: Record<FactorySetupStepId, { title: string; currentHint: string; todoHint: string; localHint?: string }> = {
  track: {
    title: "Track repo",
    currentHint: "Confirm repo and branch",
    todoHint: "Confirm repo and branch",
  },
  workflow: {
    title: "Choose workflow and intake",
    currentHint: "PR timing and sources",
    todoHint: "PR timing and sources",
    // A local-only checkout has no pull requests to time.
    localHint: "Workflow and sources",
  },
  "dry-run": {
    title: "Review a dry-run plan",
    currentHint: "Nothing runs",
    todoHint: "Nothing runs",
  },
  "first-work": { title: "First work", currentHint: "Start the first item", todoHint: "Start the first item" },
  authority: {
    title: "Enable scoped authority",
    currentHint: "Off, Observe or Semi-auto",
    todoHint: "Off, Observe or Semi-auto",
  },
};

/** Names the local branch Local delivery lands into, never as a raw Git ref. */
function baseBranchLabel(ref: string | undefined): string {
  return (ref && formatLocalBranchRef(ref)) || "main";
}

/** One quiet line for every tracker that is not connected, instead of a card each. */
function formatUnconnectedIntake(sources: readonly FactorySetupIntakeOption[]): string {
  const labels = sources.map((source) => source.label);
  const named = labels.length <= 2 ? labels.join(" and ") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
  return `${named} ${labels.length === 1 ? "isn't" : "aren't"} connected.`;
}

const LOCAL_DELIVERY_STEPS = ["Commit", "Verify", "/review", "Rebase", "Land locally"] as const;

// ---------------------------------------------------------------------------
// Titlebar Setup Pill (§3.1)
// ---------------------------------------------------------------------------

export function FactorySetupPill(props: {
  progress: FactorySetupProgress;
  projectName: string;
  onOpen: () => void;
}) {
  const { progress, projectName, onOpen } = props;
  if (progress.doneCount >= progress.steps.length) return null;

  return (
    <button
      type="button"
      className="factory-setup-pill"
      data-testid="factory-setup-pill"
      aria-label={`Setup ${progress.doneCount}/${progress.steps.length} for ${projectName}`}
      onClick={onOpen}
    >
      <span className="factory-setup-pill__meter" aria-hidden="true">
        {progress.steps.map((step) => (
          <i
            key={step.id}
            data-on={step.state === "done" ? "true" : undefined}
            data-current={step.state === "current" ? "true" : undefined}
          />
        ))}
      </span>
      <span className="factory-setup-pill__word">Setup </span>
      <span>
        {progress.doneCount}/{progress.steps.length}
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Rail Setup Checklist Card (§3.1–3.4)
// ---------------------------------------------------------------------------

export function FactorySetupChecklist(props: {
  progress: FactorySetupProgress;
  projectName: string;
  selectedStep: FactorySetupStepId;
  remoteOwnerLabel?: string;
  localOnly?: boolean;
  onSelectStep: (stepId: FactorySetupStepId) => void;
}) {
  const { progress, projectName, selectedStep, remoteOwnerLabel, localOnly, onSelectStep } = props;
  const titleId = useId();

  return (
    <section
      className="factory-setup"
      aria-labelledby={titleId}
      data-testid="factory-setup-checklist"
    >
      <header className="factory-setup__head">
        <h3 id={titleId}>Get {projectName} running</h3>
        <span className="factory-setup__count">
          {progress.doneCount} of {progress.steps.length}
        </span>
      </header>
      <div className="factory-setup__meter" aria-hidden="true">
        {progress.steps.map((step) => (
          <i
            key={step.id}
            data-on={step.state === "done" ? "true" : undefined}
            data-current={step.id === selectedStep && step.state !== "done" ? "true" : undefined}
            data-attention={step.state === "attention" ? "true" : undefined}
          />
        ))}
      </div>
      <ol className="factory-setup__steps" aria-label="Setup steps">
        {progress.steps.map((step, index) => {
          const meta = STEP_META[step.id];
          const isRemoteStep = Boolean(remoteOwnerLabel && step.id !== "track");
          const subText = step.state === "attention"
            ? (step.attentionReason ?? "Needs attention")
            : step.state === "done"
              ? (step.doneSummary ?? "Done")
              : isRemoteStep
                ? `Saved to ${remoteOwnerLabel}`
                : localOnly && meta.localHint
                  ? meta.localHint
                  : step.state === "current"
                    ? meta.currentHint
                    : meta.todoHint;

          return (
            <li key={step.id}>
              <button
                type="button"
                className="factory-setup__step"
                data-state={step.state}
                aria-current={step.id === selectedStep ? "step" : undefined}
                onClick={() => onSelectStep(step.id)}
              >
                <FactoryStatusMark tone={step.state} />
                <span className="factory-setup__steptext">
                  <span className="factory-setup__steptitle">
                    <span className="factory-setup__n">{index + 1}</span>{" "}
                    <span>{meta.title}</span>
                  </span>{" "}
                  <span className="factory-setup__stepsub">{subText}</span>
                </span>
                <ChevronRightIcon size={12} className="factory-setup__chev" />
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Collapsed 40px rail strip once queue rows flow (§3.4)
// ---------------------------------------------------------------------------

export function FactorySetupCollapsed(props: {
  progress: FactorySetupProgress;
  onReview: (nextStepId: FactorySetupStepId) => void;
  onDismiss: () => void;
}) {
  const { progress, onReview, onDismiss } = props;
  const nextStep = progress.steps.find((s) => s.state === "attention" || s.state === "current" || s.state === "todo");
  if (!nextStep || progress.doneCount >= progress.steps.length) return null;

  return (
    <div
      className="factory-setup--collapsed"
      role="region"
      aria-label="Setup progress"
      data-testid="factory-setup-collapsed"
    >
      <span className="factory-setup-pill__meter" aria-hidden="true">
        {progress.steps.map((step) => (
          <i key={step.id} data-on={step.state === "done" ? "true" : undefined} />
        ))}
      </span>
      <span className="factory-setup--collapsed__text">
        <b>Next:</b> {STEP_META[nextStep.id].title}
      </span>
      <button
        type="button"
        className="button button--secondary factory-btn--sm"
        onClick={() => onReview(nextStep.id)}
      >
        Review
      </button>
      <button
        type="button"
        className="button button--ghost factory-setup-dismiss-btn"
        aria-label="Hide setup until something changes"
        onClick={onDismiss}
      >
        <CloseIcon size={12} />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Step 1 Setup Receipt (§3.7)
// ---------------------------------------------------------------------------

export function FactorySetupReceipt(props: {
  receipt: FactorySetupReceiptModel;
  now?: number;
  onRetry?: () => void;
  onCopyDiagnostics?: (text: string) => void;
  onOpenFullLog?: (logRef?: string) => void;
}) {
  const { receipt, now, onRetry, onCopyDiagnostics, onOpenFullLog } = props;
  const titleId = useId();
  const effectiveNow = now ?? receipt.firstReadAt;
  const readyIntake = receipt.intake.filter((s) => s.state === "ready");
  const missingIntake = receipt.intake.filter((s) => s.state !== "ready");

  if (receipt.status === "failed") {
    return (
      <section
        className="factory-setup-receipt"
        aria-labelledby={titleId}
        data-testid="factory-setup-receipt"
        data-status="failed"
      >
        <header className="factory-setup-receipt__head">
          <FactoryStatusMark tone="warn" />
          <h3 id={titleId}>
            Couldn&apos;t read <span className="factory-mono">{receipt.repo}</span>
          </h3>
        </header>
        <div className="factory-setup-receipt__failbody">
          <p className="factory-setup-step__lede">
            {receipt.failure?.reason ?? "Factory couldn't read this checkout yet."}
          </p>
          <div className="factory-setup-step__actions">
            {onRetry ? (
              <button
                type="button"
                className="button button--primary factory-btn--sm factory-btn--icon"
                onClick={onRetry}
              >
                <RefreshIcon size={12} />
                Retry
              </button>
            ) : null}
          </div>
          {receipt.diagnostics ? (
            <FactoryDiagnostics
              diagnostics={receipt.diagnostics}
              reason={receipt.failure?.reason}
              onCopy={onCopyDiagnostics}
              onOpenFullLog={onOpenFullLog}
            />
          ) : null}
        </div>
      </section>
    );
  }

  const worktreeText = receipt.checkout.worktree === "clean"
    ? "Worktree clean."
    : `Worktree ${receipt.checkout.worktree.changes} local ${receipt.checkout.worktree.changes === 1 ? "change" : "changes"}.`;

  const foundParts = [
    ...(receipt.localOnly ? [] : [`${receipt.found.openPrs} open ${receipt.found.openPrs === 1 ? "PR" : "PRs"}`]),
    `${receipt.found.prePrThreads} ${receipt.localOnly ? "local" : "pre-PR"} ${receipt.found.prePrThreads === 1 ? "thread" : "threads"}`,
    receipt.found.waitingOnYou === 0
      ? "none waiting on you"
      : `${receipt.found.waitingOnYou} waiting on you`,
  ].join(" · ");

  return (
    <section
      className="factory-setup-receipt"
      aria-labelledby={titleId}
      data-testid="factory-setup-receipt"
      data-status={receipt.status}
    >
      <header className="factory-setup-receipt__head">
        {receipt.status === "reading" ? (
          <RefreshIcon size={13} className="factory-fgs-spin" />
        ) : (
          <FactoryStatusMark tone="done" />
        )}
        <h3 id={titleId}>
          {receipt.status === "reading" ? "Reading " : "Tracking "}
          <span className="factory-mono">{receipt.repo}</span>
          {receipt.status === "reading" ? "…" : null}
        </h3>
        {receipt.status === "ok" ? (
          <span className="factory-setup-receipt__when">
            First read {formatFactoryClockTime(receipt.firstReadAt)} · {formatFactoryAgeCompact(receipt.firstReadAt, effectiveNow)} ago
          </span>
        ) : null}
      </header>
      <dl className="factory-setup-receipt__grid">
        {receipt.localOnly && <><dt>Origin</dt><dd>Local only · no GitHub remote</dd></>}
        <dt>Checkout</dt>
        <dd>
          <span className="factory-setup-receipt__line">
            <span className="factory-mono">
              {receipt.checkout.path} · {receipt.checkout.branch}
            </span>
            <FactoryOwnerChip host={receipt.owner} now={effectiveNow} />
          </span>
          <span className="factory-setup-receipt__sub">
            {receipt.remote
              ? `Lives on ${receipt.owner.label}. This Mac reads it through the peer. `
              : ""}
            {receipt.status === "reading" ? "Reading git status…" : worktreeText}
          </span>
        </dd>
        <dt>Policy</dt>
        <dd>
          <span className="factory-setup-receipt__line">
            <b>{receipt.policy.label}</b>
          </span>
          <span className="factory-setup-receipt__sub">{receipt.policy.detail}</span>
        </dd>
        <dt>Intake</dt>
        <dd>
          <ul className="factory-setup-receipt__intake" aria-label="Intake sources">
            {readyIntake.map((item) => (
              <li key={item.id} data-state="ready">
                <FactoryStatusMark tone="done" />
                <span>{item.label}</span>{" "}
                <span className="factory-setup-receipt__n">
                  {item.count ? `${item.count} ready` : "nothing open"}
                </span>
              </li>
            ))}
            {missingIntake.map((item) => (
              <li key={item.id} data-state="missing">
                <FactoryStatusMark tone="todo" />
                <span>{item.label}</span>{" "}
                <span className="factory-setup-receipt__n">{item.reason ?? "not connected"}</span>
              </li>
            ))}
          </ul>
        </dd>
        <dt>Found</dt>
        <dd>{receipt.status === "reading" ? "Reading repository inventory…" : foundParts}</dd>
      </dl>
      <footer className="factory-setup-receipt__next">
        <span className="factory-setup-receipt__nextlabel">Next</span>
        <span className="factory-setup-receipt__nexttext">
          <b>{receipt.next.label}</b>
          <span>{receipt.next.detail}</span>
        </span>
      </footer>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Step Panes 1–4 (§3.2, §4.3, §4.5)
// ---------------------------------------------------------------------------

export interface FactorySetupIntakeOption {
  id: string;
  kind: "todo" | "github" | "github-ci" | "linear" | "atlassian";
  label: string;
  detail: string;
  connected: boolean;
  enabled: boolean;
}

export interface FactorySetupStepPaneProps {
  stepId: FactorySetupStepId;
  projectName: string;
  ownerLabel: string;
  receipt: FactorySetupReceiptModel;
  prTiming: "early" | "late";
  localOnly?: boolean;
  openPrAuthority?: FactoryOpenPrAuthority;
  openPrCeiling?: FactoryOpenPrAuthority;
  openPrRequest?: FactoryOpenPrAuthority;
  localBaseBranch?: string;
  verifyPolicy?: import("@pwragent/shared/factory-autopilot").FactoryPolicy["verify"];
  verifyCommands?: readonly string[];
  resolveOpenPrAuthority?: (ceiling: FactoryOpenPrAuthority) => FactoryOpenPrAuthority;
  intakeSources: readonly FactorySetupIntakeOption[];
  connectionReceipt?: string;
  worktreePoolSize?: number;
  linearScope?: LinearScopeSelection;
  linearScopeFromRepo?: boolean;
  /** Present only on a machine with an Atlassian Rovo MCP connection. */
  atlassianScope?: AtlassianScopeSelection;
  atlassianScopeFromRepo?: boolean;
  atlassianPrdScope?: FactoryAtlassianPrdScope;
  plan: FactoryDryRunPlanModel;
  gates: readonly FactoryLandingGate[];
  planBusy?: boolean;
  saving?: boolean;
  autopilotMode: FactoryAutopilotMode;
  onChoosePeer?: () => void;
  peerHosts?: readonly FactoryFederationHostPolicyEntry[];
  modeControls?: ReturnType<typeof localModeControls>;
  authorityDisabled?: boolean;
  loopLive: boolean;
  wipCap: number;
  stageWipCap?: number;
  authority?: FactoryAuthoritySummaryModel;
  firstWork?: ReactNode;
  now?: number;
  onAdvanceStep: (next: FactorySetupStepId) => void;
  onUseAnotherCheckout?: () => void;
  onRetryFirstRead?: () => void;
  onSaveWorkflowAndIntake: (params: {
    prTiming: "early" | "late";
    enabledSourceIds: string[];
    worktreePoolSize?: number;
    linearScope?: LinearScopeSelection;
    atlassianScope?: AtlassianScopeSelection;
  }) => void;
  onEditWorkflow?: () => void;
  onRerunPlan?: () => void;
  onApprovePlan: () => void;
  onSaveAuthority: (params: { wipCap: number; mode?: "off" | "observe" | "semi_auto"; loopLive: boolean; openPrAuthority?: FactoryOpenPrAuthority }) => void;
  onCopyDiagnostics?: (text: string) => void;
  onOpenFullLog?: (logRef?: string) => void;
  /** Opens the Settings section that connects `tracker`, with a way back here. */
  onConnectTracker?: (tracker: FactoryConnectTracker) => void;
}

/** The tracker a Connect button sets up for an intake option, if it has one. */
function connectTrackerFor(kind: FactorySetupIntakeOption["kind"]): FactoryConnectTracker | undefined {
  if (kind === "linear" || kind === "atlassian") return kind;
  if (kind === "github") return "github";
  return undefined;
}

const LADDER_RUNGS: readonly {
  id: "off" | "observe" | "semi_auto";
  label: string;
  line: string;
}[] = [
  { id: "off", label: "Off", line: "Factory only shows status." },
  { id: "observe", label: "Observe", line: "Reads, plans and suggests. Records what it would do." },
  { id: "semi_auto", label: "Semi-auto", line: "Runs authorized steps on this Mac." },
];

export function FactorySetupStepPane(props: FactorySetupStepPaneProps) {
  const {
    stepId,
    projectName,
    ownerLabel,
    receipt,
    intakeSources,
    plan,
    gates,
    planBusy,
    saving = false,
    wipCap,
    now,
    onAdvanceStep,
    onUseAnotherCheckout,
    onRetryFirstRead,
    onSaveWorkflowAndIntake,
    onEditWorkflow,
    onRerunPlan,
    onApprovePlan,
    onSaveAuthority,
    onCopyDiagnostics,
    onOpenFullLog,
  } = props;

  const [poolSizeDraft, setPoolSizeDraft] = useState<number>();
  const poolSize = poolSizeDraft ?? props.worktreePoolSize;
  const [editedLinearScope, setEditedLinearScope] = useState<LinearScopeSelection>();
  const [editedAtlassianScope, setEditedAtlassianScope] = useState<AtlassianScopeSelection>();
  const linearScope = editedLinearScope ?? props.linearScope;
  const setupLinearOptions = useLinearScopeOptions(
    // Linear metadata is read only through a connected Linear: an unconnected
    // tracker has no lists to offer and no failure to report.
    stepId === "workflow" && Boolean(linearScope && intakeSources.some((source) => source.kind === "linear" && source.connected)),
    linearScope?.linearTeamKey ?? null,
  );
  const connectedIntake = intakeSources.filter((source) => source.connected);
  const unconnectedIntake = intakeSources.filter((source) => !source.connected);
  const [timing, setTiming] = useState<"early" | "late">(props.prTiming);
  const [enabledMap, setEnabledMap] = useState<Record<string, boolean>>({});
  const [modeDraft, setModeDraft] = useState<"off" | "observe" | "semi_auto">();
  const savedMode = props.modeControls ? props.modeControls.saved : props.autopilotMode;
  const available = LADDER_RUNGS.filter(({ id }) => !props.modeControls || props.modeControls.allowed.includes(id));
  const perMachine = Boolean(props.onChoosePeer);
  const draft = !perMachine && available.some(({ id }) => id === modeDraft) ? modeDraft : undefined;
  const selectedMode = draft ?? savedMode;
  const changedMode = draft !== savedMode ? draft : undefined;
  const [wipCapDraft, setWipCapDraft] = useState<number>();
  const [loopLive, setLoopLive] = useState<boolean>(props.loopLive);
  const [openPrDraft, setOpenPrDraft] = useState<FactoryOpenPrAuthority>();
  const openPrCeiling = openPrDraft ?? props.openPrCeiling ?? "ask";
  const effectiveOpenPr = openPrDraft === undefined ? props.openPrAuthority ?? "ask"
    : props.resolveOpenPrAuthority?.(openPrDraft) ?? openPrDraft;
  const openPrHelpId = useId();

  // Keep form controls synchronized when async policy/loop snapshots resolve or project changes.
  useEffect(() => {
    setTiming(props.prTiming);
  }, [props.prTiming]);

  useEffect(() => {
    if (stepId !== "workflow") setEnabledMap({});
  }, [stepId]);

  useEffect(() => {
    setModeDraft(undefined);
  }, [savedMode, props.autopilotMode, perMachine]);

  useEffect(() => {
    setLoopLive(props.loopLive);
  }, [props.loopLive]);

  const handleLadderKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (saving || props.authorityDisabled || !available.length) return;
    const index = available.findIndex((rung) => rung.id === selectedMode);
    const last = available.length - 1;
    const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? last
      : event.key === "ArrowDown" || event.key === "ArrowRight" ? (index + 1) % available.length
      : event.key === "ArrowUp" || event.key === "ArrowLeft" ? (index <= 0 ? last : index - 1)
      : undefined;
    if (nextIndex === undefined) return;
    event.preventDefault();
    const target = available[nextIndex]!;
    setModeDraft(target.id);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[LADDER_RUNGS.indexOf(target)]?.focus();
  };


  if (stepId === "track") {
    return (
      <div className="factory-setup-step" data-testid="factory-setup-step-track">
        <header className="factory-setup-step__head">
          <span className="factory-eyebrow">Step 1 of 5</span>
          <h2>Track repo</h2>
          <p className="factory-setup-step__lede">
            {receipt.remote
              ? `Factory read this checkout through ${receipt.owner.label}. Tracking reads repository status.`
              : "Factory read this checkout. Tracking reads repository status."}
          </p>
        </header>
        <FactorySetupReceipt
          receipt={receipt}
          now={now}
          onRetry={onRetryFirstRead}
          onCopyDiagnostics={onCopyDiagnostics}
          onOpenFullLog={onOpenFullLog}
        />
        <div className="factory-setup-step__actions">
          <button
            type="button"
            className="button button--primary"
            onClick={() => onAdvanceStep("workflow")}
          >
            {receipt.remote ? `Continue · saves to ${receipt.owner.label}` : "Continue to workflow"}
          </button>
          {onUseAnotherCheckout ? (
            <button
              type="button"
              className="button button--ghost"
              onClick={onUseAnotherCheckout}
            >
              {receipt.remote ? "Track a checkout on this Mac instead" : "Use another checkout"}
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  if (stepId === "workflow") {
    return (
      <div className="factory-setup-step" data-testid="factory-setup-step-workflow">
        <header className="factory-setup-step__head">
          <span className="factory-eyebrow">Step 2 of 5</span>
          <h2>Choose workflow and intake</h2>
          <p className="factory-setup-step__lede">
            {props.localOnly ? "Choose where Factory finds work for this checkout." : "Pick when a pull request opens, then where Factory finds work."}
          </p>
        </header>
        {receipt.status === "ok" ? (
          <div className="factory-setup-receipt factory-setup-receipt--compact" data-testid="factory-workflow-tracking-receipt">
            <div className="factory-setup-receipt__head">
              <FactoryStatusMark tone="done" />
              <strong>Tracking {projectName}</strong>
            </div>
            <div className="factory-setup-receipt__line">
              <span className="factory-mono">{receipt.checkout.path} · {receipt.checkout.branch}</span>
              <span>{props.localOnly ? "Local delivery" : "GitHub pull requests"} · {ownerLabel}</span>
            </div>
            {props.connectionReceipt ? <p role="status">{props.connectionReceipt}</p> : null}
          </div>
        ) : null}
        {props.localOnly ? (
          <div className="factory-field factory-field--wide" data-testid="factory-local-delivery">
            <div className="factory-field__row">
              <span className="factory-field__label">Local delivery</span>
              {onEditWorkflow ? (
                <button type="button" className="button button--ghost factory-btn--sm" onClick={onEditWorkflow}>
                  Edit workflow
                </button>
              ) : null}
            </div>
            <ol className="factory-local-chain" aria-label="Local delivery steps">
              {LOCAL_DELIVERY_STEPS.map((label, index) => (
                <li key={label}>
                  {index > 0 ? <ChevronRightIcon size={12} className="factory-local-chain__sep" /> : null}
                  <span>{label === "Rebase" ? `Rebase onto ${baseBranchLabel(props.localBaseBranch)}` : label}</span>
                </li>
              ))}
            </ol>
            <p className="factory-field__help">
              This checkout has no GitHub remote, so finished work lands into {baseBranchLabel(props.localBaseBranch)} on
              this Mac, when you choose.{" "}
              {props.verifyPolicy?.environmentError ? "Verify is on hold. Check the environment in Factory policy. "
                : props.verifyPolicy?.environment ? "Verify first runs setup from " + verifyEnvironmentLabel(props.verifyPolicy) + ". " : null}
              {props.verifyCommands?.length ? (
                <>Verify runs {props.verifyCommands.map((command, index) => (
                  <span key={`${index}:${command}`}>{index > 0 ? " then " : null}<code>{command}</code></span>
                ))}.</>
              ) : <>Set verify.commands in .pwragent/FACTORY.md to choose what Verify runs.</>}
            </p>
          </div>
        ) : <div className="factory-field">
          <span className="factory-field__label">Pull request timing</span>
          <div className="factory-segmented" role="tablist" aria-label="Pull request timing">
            <button
              type="button"
              role="tab"
              aria-selected={timing === "early"}
              onClick={() => setTiming("early")}
            >
              PR Early
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={timing === "late"}
              onClick={() => setTiming("late")}
            >
              PR Late
            </button>
          </div>
          <p className="factory-field__help">
            {timing === "early"
              ? "Open a draft PR after the first commit. Review and CI run on every push."
              : "Commit and review locally. Open the PR when the branch is ready to land."}
          </p>
        </div>}

        {poolSize !== undefined ? (
          <div className="factory-field factory-field--wide">
            <span className="factory-field__label">Warm worktrees</span>
            <div className="factory-setup-pool">
              <span className="factory-setup-pool__text">
                <b>{poolSize === 0 ? "Every item starts in a fresh worktree" : "Finished worktrees wait for the next item"}</b>
                <span>Reuse finished worktrees to keep ignored build caches. Each slot is a separate checkout.</span>
              </span>
              <WorktreePoolSizeStepper size={poolSize} disabled={saving} onChange={setPoolSizeDraft} />
            </div>
          </div>
        ) : null}

        <div className="factory-field factory-field--wide">
          <span className="factory-field__label">Intake sources</span>
          {connectedIntake.length ? (
            <ul className="factory-intake-sources">
              {connectedIntake.map((src) => {
                const checked = enabledMap[src.id] ?? src.enabled;
                return (
                  <li key={src.id} className="factory-intake-source" data-state="ready">
                    <span className="factory-intake-source__icon" aria-hidden="true">
                      {src.kind === "todo" ? (
                        <TodoIcon size={14} />
                      ) : src.kind === "linear" ? (
                        <LightningIcon size={14} />
                      ) : src.kind === "atlassian" ? (
                        <PlanIcon size={14} />
                      ) : (
                        <GitHubIcon size={14} />
                      )}
                    </span>
                    <span className="factory-intake-source__text">
                      <b>{src.label}</b>
                      <span>{src.detail}</span>
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={checked}
                      className="factory-switch"
                      aria-label={`Watch ${src.label}`}
                      onClick={() => setEnabledMap((prev) => ({ ...prev, [src.id]: !checked }))}
                    />
                    {src.kind === "linear" && checked && linearScope ? (
                      <div className="factory-intake-source__scope">
                        <FactoryLinearScopeFields selection={linearScope} options={setupLinearOptions}
                          onChange={setEditedLinearScope} disabled={saving} />
                        {!editedLinearScope && props.linearScopeFromRepo ? (
                          <span className="factory-context">From .pwragent/FACTORY.md</span>
                        ) : null}
                        {linearScope.linearTeamKey && isWholeTeamScope(linearScope, setupLinearOptions) ? (
                          <FactoryLinearScopeWarning teamKey={linearScope.linearTeamKey} />
                        ) : null}
                      </div>
                    ) : null}
                    {src.kind === "atlassian" && checked && props.atlassianScope ? (
                      <FactoryAtlassianSetupScope selection={editedAtlassianScope ?? props.atlassianScope}
                        prdScope={props.atlassianPrdScope} fromRepo={!editedAtlassianScope && props.atlassianScopeFromRepo}
                        disabled={saving} onChange={setEditedAtlassianScope} />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {unconnectedIntake.length ? (
            <div className="factory-intake-unconnected">
              <p className="factory-field__help" data-testid="factory-intake-unconnected">
                {formatUnconnectedIntake(unconnectedIntake)} Connect a tracker in Settings to pull its work here.
              </p>
              {props.onConnectTracker ? (
                <div className="factory-intake-unconnected__actions">
                  {unconnectedIntake.flatMap((source) => {
                    const tracker = connectTrackerFor(source.kind);
                    if (!tracker) return [];
                    return [
                      <button
                        key={source.id}
                        type="button"
                        className="button button--secondary"
                        data-testid={`factory-connect-${tracker}`}
                        onClick={() => props.onConnectTracker?.(tracker)}
                      >
                        Connect {source.label}
                      </button>,
                    ];
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="factory-setup-step__actions">
          <button
            type="button"
            className="button button--primary"
            disabled={saving}
            onClick={() => {
              const enabledIds = intakeSources
                .filter((s) => s.connected && (enabledMap[s.id] ?? s.enabled))
                .map((s) => s.id);
              onSaveWorkflowAndIntake({
                prTiming: timing, enabledSourceIds: enabledIds, linearScope: editedLinearScope,
                atlassianScope: editedAtlassianScope,
                ...(poolSizeDraft !== undefined ? { worktreePoolSize: poolSizeDraft } : {}),
              });
            }}
          >
            {saving ? "Saving…" : "Save and preview a dry run"}
          </button>
          <span className="factory-setup-step__hint">You can change both later in Autopilot.</span>
        </div>
      </div>
    );
  }

  if (stepId === "dry-run") {
    return (
      <div className="factory-setup-step factory-setup-step--wide" data-testid="factory-setup-step-dry-run">
        <header className="factory-setup-step__head">
          <span className="factory-eyebrow">Step 3 of 5</span>
          <h2>Review a dry-run plan</h2>
          <p className="factory-setup-step__lede">
            This is what the loop would do right now. Nothing was dispatched.
          </p>
        </header>
        <FactoryDryRunPlan
          plan={plan}
          gates={gates}
          authority={props.authority}
          verifyPolicy={props.verifyPolicy}
          verifyCommands={props.verifyCommands}
          localBaseBranch={baseBranchLabel(props.localBaseBranch)}
          variant="setup"
          busy={planBusy}
          now={now}
          onRerun={onRerunPlan}
        />
        <div className="factory-setup-step__actions">
          <button
            type="button"
            className="button button--primary"
            onClick={() => {
              onApprovePlan();
              onAdvanceStep("authority");
            }}
          >
            Looks right · continue
          </button>
          <button
            type="button"
            className="button button--ghost"
            onClick={() => onAdvanceStep("workflow")}
          >
            Change intake
          </button>
        </div>
      </div>
    );
  }

  if (stepId === "first-work") {
    return (
      <div className="factory-setup-step" data-testid="factory-setup-step-first-work">
        {props.firstWork}
      </div>
    );
  }

  const peers = props.peerHosts?.filter((host) => !host.isLocal && host.hasCheckout);
  // Only a newly selected, allowed mode changes the owner's effective preview.
  const controls = {
    live: loopLive, wipCap: props.stageWipCap ?? wipCapDraft ?? wipCap, autopilotMode: changedMode ?? props.autopilotMode,
    openPrAuthority: props.localOnly || receipt.remote ? undefined : effectiveOpenPr,
  };

  return (
    <div className="factory-setup-step factory-setup-step--authority" data-testid="factory-setup-step-authority">
      <header className="factory-setup-step__head">
        <span className="factory-eyebrow">Step 4 of 5</span>
        <h2>Enable scoped authority</h2>
        <p className="factory-setup-step__lede">
          Grant only what this repo needs. You can step down any time.
        </p>
      </header>

      {props.onChoosePeer ? (
        <div className="factory-field">
          {peers?.map((peer) => (
            <div key={peer.instanceId}>{peer.instanceLabel} · {peer.effectiveMode ? modeLabels[peer.effectiveMode] : "Unknown"}</div>
          ))}
          <p>Each machine keeps its own mode. Saving setup leaves peer modes unchanged.</p>
          <button type="button" className="button button--secondary" onClick={props.onChoosePeer}>
            Choose a peer in Autopilot
          </button>
        </div>
      ) : (
        <div
          className="factory-ap-ladder"
          role="radiogroup"
          aria-label={`Autopilot mode for ${projectName}`}
          onKeyDown={handleLadderKeyDown}
        >
          {LADDER_RUNGS.map((rung, index) => (
            <button
              key={rung.id}
              type="button"
              role="radio"
              aria-checked={selectedMode === rung.id}
              aria-disabled={saving || props.authorityDisabled || !available.includes(rung)}
              disabled={!available.includes(rung) && selectedMode !== rung.id}
              tabIndex={(selectedMode && selectedMode !== "enforce" ? selectedMode : "off") === rung.id ? 0 : -1}
              className="factory-ap-ladder__rung"
              onClick={() => {
                if (!saving && !props.authorityDisabled && available.includes(rung)) setModeDraft(rung.id);
              }}
            >
              <span className="factory-ap-ladder__step" aria-hidden="true">
                {index}
              </span>
              <span className="factory-ap-ladder__text">
                <b>{rung.label}</b>
                <span>{rung.line}</span>
              </span>
              <span className="factory-ap-radio" aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
      {props.modeControls && (
        <p className="factory-field__help">
          Local profile · {savedMode ? modeLabels[savedMode] : savedMode === null ? "Not set" : "Unknown"}
          {" · "}Effective mode · {modeLabels[props.autopilotMode]}
          {available.length < LADDER_RUNGS.length && " · Repository policy limits the available modes."}
        </p>
      )}

      <div className="factory-toggle-row">
        <span className="factory-toggle-row__text">
          <b>Delivery loop: Live</b>
          <span>Start ready items from Backlog.</span>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={loopLive}
          className="factory-switch"
          aria-label="Delivery loop live"
          onClick={() => setLoopLive((v) => !v)}
        />
      </div>

      {!receipt.remote ? (
        <label className="factory-setup-wip">
          <span>{props.stageWipCap === undefined ? "WIP cap" : "Starts per tick"}</span>
          <input type="number" min={1} max={200} value={wipCapDraft ?? wipCap} disabled={saving}
            onChange={(event) => {
              const value = event.currentTarget.valueAsNumber;
              if (Number.isInteger(value) && value >= 1 && value <= 200) setWipCapDraft(value);
            }} />
        </label>
      ) : null}

      {!props.localOnly && props.resolveOpenPrAuthority ? (
        <div className="factory-field">
          <span className="factory-field__label">Open PR</span>
          <FactoryOpenPrAuthorityField value={openPrCeiling} disabled={saving}
            describedBy={openPrHelpId} onChange={setOpenPrDraft} />
          <p id={openPrHelpId} className="factory-field__help">{OPEN_PR_HELP[openPrCeiling]}</p>
          {props.openPrRequest && props.openPrRequest !== openPrCeiling && (
            <p className="factory-field__help" role="note"><b>Effective {FACTORY_OPEN_PR_AUTHORITY_LABELS[effectiveOpenPr]}.</b>{" "}
              FACTORY.md asks for {FACTORY_OPEN_PR_AUTHORITY_LABELS[props.openPrRequest]}. This profile allows up to {FACTORY_OPEN_PR_AUTHORITY_LABELS[openPrCeiling]}.
            </p>
          )}
        </div>
      ) : null}

      <FactoryGrantTable grants={deriveFactoryAuthorityGrants(controls).map((grant) =>
        props.onChoosePeer && grant.id === "plan"
          ? { ...grant, answer: "Check Peers", source: "Per machine" }
          : grant)} />

      <div className="factory-setup-step__actions factory-setup-step__actions--pinned">
        <button
          type="button"
          className="button button--primary"
          disabled={saving || props.authorityDisabled}
          onClick={() => onSaveAuthority({ mode: changedMode, loopLive, wipCap: wipCapDraft ?? wipCap, ...(openPrDraft ? { openPrAuthority: openPrDraft } : {}) })}
        >
          {saving ? "Saving…" : props.onChoosePeer ? "Save setup" : formatFactoryAuthoritySaveLabel(controls)}
        </button>
        <span className="factory-setup-step__hint">Scope: this repo, {ownerLabel}.</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4/4 Empty State — WatchingSummary (§3.5)
// ---------------------------------------------------------------------------

export function FactoryWatchingSummary(props: {
  sources: readonly FactorySetupIntakeOption[];
  authority: FactoryAuthoritySummaryModel;
  lastReadAt?: number;
  now?: number;
  onOpenBacklog: () => void;
}) {
  const { sources, authority, lastReadAt, now, onOpenBacklog } = props;
  const activeSources = sources.filter((s) => s.connected && s.enabled);
  const ageText = lastReadAt && now ? `read ${formatFactoryAgeCompact(lastReadAt, now)} ago` : "watching";

  return (
    <div className="factory-setup-step" data-testid="factory-watching-summary">
      <header className="factory-setup-step__head">
        <span className="factory-eyebrow">Nothing waiting on you</span>
        <h2>
          Factory is watching {activeSources.length}{" "}
          {activeSources.length === 1 ? "source" : "sources"}
        </h2>
      </header>
      <ul className="factory-intake-sources">
        {activeSources.map((src) => (
          <li key={src.id} className="factory-intake-source">
            <span className="factory-intake-source__icon" aria-hidden="true">
              {src.kind === "todo" ? (
                <TodoIcon size={14} />
              ) : src.kind === "linear" ? (
                <LightningIcon size={14} />
              ) : src.kind === "atlassian" ? (
                <PlanIcon size={14} />
              ) : (
                <GitHubIcon size={14} />
              )}
            </span>
            <span className="factory-intake-source__text">
              <b>{src.label}</b>
              <span>{src.detail}</span>
            </span>
            <span className="factory-intake-source__age">{ageText}</span>
          </li>
        ))}
      </ul>
      <FactoryAuthoritySummary summary={authority} compact title="Who acts" now={now} />
      <div className="factory-setup-step__actions">
        <button
          type="button"
          className="button button--secondary factory-btn--sm"
          onClick={onOpenBacklog}
        >
          Open Backlog
        </button>
      </div>
    </div>
  );
}
