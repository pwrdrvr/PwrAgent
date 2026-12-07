import { useEffect, useId, useLayoutEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  AppServerBackendKind,
  ThreadExecutionMode,
  ThreadGitWorkingState,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ThreadHandoffContinuationChoice,
  ThreadHandoffRunningPolicy,
  ThreadHandoffSummaryMode,
} from "@pwragent/shared/contracts/thread-instance-handoff";
import { Select, type SelectOption } from "../../components/Select";
import { CelestialIcon, ChevronRightIcon, MinimizeIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { flyBetween } from "../../lib/fly-between";
import type { ProjectIdentity } from "../../lib/federation-project-match";
import { useExecutionModeSelection } from "../../lib/useExecutionModeSelection";
import { useModalDialog } from "../../lib/useModalDialog";
import { listedFederationPeerTargets } from "../chrome/federation-thread-targets";
import { InstanceGlyph } from "./InstanceGlyph";
import { threadHandoffCancelBlockedReason, threadHandoffVerb } from "./thread-handoff-copy";
import type {
  ThreadHandoffChoice,
  ThreadHandoffOperation,
  ThreadHandoffTransfer,
} from "./thread-handoff-transfer";
import { ThreadHandoffSteps } from "./ThreadHandoffProgress";
import {
  describeThreadHandoffTargetAvailability,
  THREAD_HANDOFF_TARGET_STATE_LABEL,
  type ThreadHandoffTarget,
} from "./thread-handoff-targets";

export type { ThreadHandoffOperation } from "./thread-handoff-transfer";

/** The receiver's checkout for this thread's project, as its index reports it. */
export type ThreadHandoffRepositoryMatch = {
  path: string;
  /** Which rule found it: origin, another configured remote, or project name. */
  matchedBy: "origin" | "remote" | "name";
};

export type FindThreadHandoffRepository = (
  instanceId: string,
  project: ProjectIdentity,
) => Promise<ThreadHandoffRepositoryMatch | undefined>;

/** The agents a receiver offers, with their models, efforts and access levels. */
export type LoadThreadHandoffTargetBackends = (instanceId: string) => Promise<BackendSummary[]>;

export type SendThreadToMachineRequest = ThreadHandoffChoice;

export type SendThreadToMachineSource = {
  title: string;
  /** The thread's agent. The continuation starts on it unless the operator changes it. */
  backend: AppServerBackendKind;
  /** The agent's name here, for the summary and "Switching from" lines. */
  backendLabel?: string;
  /**
   * False when the thread's agent cannot run here (signed out, not set up),
   * so it cannot write the summary and PwrAgent builds a transcript digest.
   */
  backendAvailable?: boolean;
  executionMode: ThreadExecutionMode;
  model?: string;
  reasoningEffort?: string;
  /** The thread's Git project. Non-Git workspaces travel as an archive. */
  project?: ProjectIdentity;
  gitBranch?: string;
  gitWorkingState?: ThreadGitWorkingState;
  /**
   * A turn is running. The dialog asks what to do with it: wrap up, wait for
   * it, or stop it.
   */
  busy?: boolean;
};

type RepositoryLookup =
  | { state: "checking" }
  | { state: "found"; match: ThreadHandoffRepositoryMatch }
  | { state: "missing" };

type BackendLookup =
  | { state: "checking" }
  | { state: "ready"; backends: BackendSummary[] }
  | { state: "failed" };

/** What the operator changed in "Continue with". Anything unset follows the defaults. */
type ContinuationPicks = {
  backend?: AppServerBackendKind;
  model?: string;
  reasoningEffort?: string;
  executionMode?: ThreadExecutionMode;
};

/** The longest note the next agent's first prompt carries. */
export const THREAD_HANDOFF_INSTRUCTIONS_MAX_LENGTH = 2000;

const WRAP_UP_UNSUPPORTED = "This agent can't take a message mid-turn. Choose Wait or Stop now.";

const RUNNING_POLICIES: readonly { policy: ThreadHandoffRunningPolicy; title: string; body: string }[] = [
  { policy: "wrap_up", title: "Wrap up", body: "Ask the agent to finish its step and write the summary" },
  { policy: "wait", title: "Wait", body: "Send after the turn ends on its own" },
  { policy: "stop", title: "Stop now", body: "Stop the turn and send what it has" },
];

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** ACP agents take no message mid-turn, so they cannot be asked to wrap up. */
function isAcpBackend(backend: AppServerBackendKind): boolean {
  return backend.startsWith("acp:");
}

/**
 * What the transfer carries, from the row's last Git probe. No Git read runs
 * before the operator confirms; the backend captures the real state.
 */
function describeSent(source: SendThreadToMachineSource): string {
  const parts = ["History summary"];
  const state = source.gitWorkingState;
  if (state) {
    if (state.unpushedCommits > 0) {
      parts.push(plural(state.unpushedCommits, "unpushed commit", "unpushed commits"));
    }
    if (state.dirtyFiles > 0) {
      parts.push(plural(state.dirtyFiles, "changed file", "changed files"));
    }
    if (state.untrackedFiles > 0) {
      parts.push(plural(state.untrackedFiles, "untracked file", "untracked files"));
    }
  } else {
    parts.push("commits the receiver lacks, staged, unstaged and untracked files");
  }
  const list = parts.length > 1
    ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`
    : `${parts[0]} and the current commit`;
  return source.gitBranch ? `${list} on ${source.gitBranch}` : list;
}

function TargetMark(props: { target: ThreadHandoffTarget }) {
  return props.target.celestialIcon ? (
    <CelestialIcon icon={props.target.celestialIcon} size={13} />
  ) : (
    <InstanceGlyph instanceId={props.target.instanceId} size={13} />
  );
}

function capitalize(value: string): string {
  return value ? `${value[0]!.toUpperCase()}${value.slice(1)}` : value;
}

function modelLabel(model: BackendModelOption): string {
  return model.label ?? model.id;
}

/** The efforts a model offers, else its backend's list. */
function modelEfforts(backend: BackendSummary, model: BackendModelOption | undefined): string[] {
  return model?.reasoningEfforts ?? backend.launchpadOptions?.reasoningEfforts ?? [];
}

type ResolvedContinuation = {
  backend: AppServerBackendKind;
  summary?: BackendSummary;
  model?: string;
  reasoningEffort?: string;
  executionMode?: ThreadExecutionMode;
  models: BackendModelOption[];
  efforts: string[];
  modes: BackendSummary["executionModes"];
};

/**
 * The continuation the dialog shows: each pick the receiver still offers,
 * else the source thread's setting when the receiver offers it, else the
 * receiver's own default. Derived on every render, so a pick that a new
 * machine or backend no longer offers falls back without an effect.
 */
function resolveContinuation(
  source: SendThreadToMachineSource,
  backends: readonly BackendSummary[] | undefined,
  picks: ContinuationPicks,
): ResolvedContinuation {
  if (!backends) {
    // The receiver's catalog is unknown: send the source's settings and let
    // the receiver check them.
    return {
      backend: picks.backend ?? source.backend,
      ...(picks.model ?? source.model ? { model: picks.model ?? source.model } : {}),
      ...(picks.reasoningEffort ?? source.reasoningEffort
        ? { reasoningEffort: picks.reasoningEffort ?? source.reasoningEffort }
        : {}),
      executionMode: picks.executionMode ?? source.executionMode,
      models: [],
      efforts: [],
      modes: [],
    };
  }
  const usable = (kind: AppServerBackendKind | undefined) =>
    kind === undefined ? undefined : backends.find((backend) => backend.kind === kind && backend.available);
  const summary = usable(picks.backend) ?? usable(source.backend) ?? backends.find((backend) => backend.available);
  if (!summary) {
    return { backend: picks.backend ?? source.backend, models: [], efforts: [], modes: [] };
  }
  const sameBackend = summary.kind === source.backend;
  const models = summary.launchpadOptions?.models ?? [];
  const findModel = (id: string | undefined) =>
    id === undefined ? undefined : models.find((model) => model.id === id);
  const model = findModel(picks.model)
    ?? (sameBackend ? findModel(source.model) : undefined)
    ?? findModel(summary.modelDefaults?.model)
    ?? models.find((candidate) => candidate.current)
    ?? models[0];
  const efforts = modelEfforts(summary, model);
  const pickEffort = (effort: string | undefined) =>
    effort !== undefined && efforts.includes(effort) ? effort : undefined;
  const reasoningEffort = efforts.length === 0
    ? undefined
    : pickEffort(picks.reasoningEffort)
      ?? pickEffort(source.reasoningEffort)
      ?? pickEffort(model ? summary.modelDefaults?.reasoningEffortsByModel[model.id] : undefined)
      ?? pickEffort(model?.defaultReasoningEffort)
      ?? pickEffort("medium")
      ?? efforts[0];
  const modes = summary.executionModes;
  const pickMode = (mode: ThreadExecutionMode | undefined) =>
    mode !== undefined && modes.some((candidate) => candidate.mode === mode && candidate.available)
      ? mode
      : undefined;
  const executionMode = pickMode(picks.executionMode)
    ?? pickMode(source.executionMode)
    ?? pickMode(summary.modelDefaults?.executionMode)
    ?? pickMode(modes.find((candidate) => candidate.isDefault)?.mode)
    ?? modes.find((candidate) => candidate.available)?.mode;
  return {
    backend: summary.kind,
    summary,
    ...(model ? { model: model.id } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(executionMode !== undefined ? { executionMode } : {}),
    models,
    efforts,
    modes,
  };
}

/** "Codex · GPT-5.5": an agent and its model, as the "Switching from" line names them. */
function describeAgent(agent: string, model: string | undefined): string {
  return model ? `${agent} · ${model}` : agent;
}

/**
 * Copy or move a thread this machine owns to another PwrAgent. The receiver
 * starts a fresh thread, on whichever agent the operator picks, from a
 * handoff summary of this one, with the Git working state alongside. The
 * desktop face of the `handoff_instance_thread` agent tool: the same backend
 * call, with the machine, repository, agent and operation picked from what
 * this window already knows instead of instance ids and native paths typed
 * into a prompt.
 *
 * The transfer itself lives above the dialog, in the window. While it runs,
 * the dialog lists its steps, and Minimise, Escape and a click outside all
 * send it to the toast stack instead of closing: closing would hide a
 * transfer that is still holding the thread. Once it settles, a failure or a
 * cancel comes back here with the operator's choices kept for a retry.
 */
export function SendThreadToMachineDialog(props: {
  source: SendThreadToMachineSource;
  targets: readonly ThreadHandoffTarget[];
  findRepository?: FindThreadHandoffRepository;
  /** The receiver's agents. Without it, the continuation keeps this thread's settings. */
  loadTargetBackends?: LoadThreadHandoffTargetBackends;
  /** For the Full Access gate's dismissed-forever preference. */
  desktopApi?: DesktopApi;
  fullAccessWarningDismissed?: boolean;
  onDismissFullAccessWarning?: () => Promise<void>;
  /** This thread's latest handoff from this window, running or settled. */
  transfer?: ThreadHandoffTransfer;
  /** Choices to start from, as when Retry reopens a failed send. */
  initialChoice?: ThreadHandoffChoice;
  /** The rect to fly in from, when the dialog reopens from a toast. */
  flyFrom?: DOMRect;
  onSend: (request: SendThreadToMachineRequest) => void;
  /** Sends a running transfer to the toast stack, from this rect. */
  onMinimise?: (from: DOMRect | undefined) => void;
  onCancelTransfer?: () => void;
  onRetryNow?: () => void;
  onClose: () => void;
}) {
  const { source, targets, findRepository, loadTargetBackends, transfer } = props;
  const project = source.project;
  const startChoice = transfer?.choice ?? props.initialChoice;
  const startContinuation = startChoice?.continuation;
  const idPrefix = useId();
  const [targetId, setTargetId] = useState<string | undefined>(
    () => startChoice?.targetInstanceId
      ?? targets.find((target) => target.availability === "available")?.instanceId,
  );
  const [operation, setOperation] = useState<ThreadHandoffOperation>(
    () => startChoice?.operation ?? "copy",
  );
  const [lookups, setLookups] = useState<Record<string, RepositoryLookup>>({});
  const [backendLookups, setBackendLookups] = useState<Record<string, BackendLookup>>({});
  // Paths the operator typed, per machine, so a late lookup never overwrites one.
  const [typedPaths, setTypedPaths] = useState<Record<string, string>>(() =>
    startChoice?.targetRepositoryPath
      ? { [startChoice.targetInstanceId]: startChoice.targetRepositoryPath }
      : {});
  const [picks, setPicks] = useState<ContinuationPicks>(() => ({
    ...(startContinuation?.backend ? { backend: startContinuation.backend } : {}),
    ...(startContinuation?.model ? { model: startContinuation.model } : {}),
    ...(startContinuation?.reasoningEffort ? { reasoningEffort: startContinuation.reasoningEffort } : {}),
    ...(startContinuation?.executionMode ? { executionMode: startContinuation.executionMode } : {}),
  }));
  const agentUnavailable = source.backendAvailable === false;
  const [summaryMode, setSummaryMode] = useState<ThreadHandoffSummaryMode>(
    () => agentUnavailable ? "digest" : startContinuation?.summaryMode ?? "agent",
  );
  const [instructions, setInstructions] = useState(() => startContinuation?.instructions ?? "");
  const [instructionsOpen, setInstructionsOpen] = useState(() => Boolean(startContinuation?.instructions));
  const wrapUpUnsupported = isAcpBackend(source.backend);
  const [runningPolicy, setRunningPolicy] = useState<ThreadHandoffRunningPolicy>(() => {
    const start = startContinuation?.runningPolicy;
    if (start && !(start === "wrap_up" && wrapUpUnsupported)) return start;
    return wrapUpUnsupported ? "wait" : "wrap_up";
  });
  const sending = transfer?.status === "running";
  const error = transfer?.status === "failed" ? transfer.error : undefined;

  const availableIds = useMemo(
    () => targets
      .filter((target) => target.availability === "available")
      .map((target) => target.instanceId)
      .join("\n"),
    [targets],
  );
  const projectKind = project?.kind;
  const projectLabel = project?.label;
  const projectPath = project?.path;
  const projectRepositoryKey = project?.repositoryKey;
  const projectRepositoryKeys = project?.repositoryKeys?.join("\n");
  useEffect(() => {
    if (!findRepository || !projectKind || projectLabel === undefined || !availableIds) {
      return;
    }
    const lookupProject: ProjectIdentity = {
      kind: projectKind,
      label: projectLabel,
      ...(projectPath !== undefined ? { path: projectPath } : {}),
      ...(projectRepositoryKey !== undefined ? { repositoryKey: projectRepositoryKey } : {}),
      ...(projectRepositoryKeys !== undefined ? { repositoryKeys: projectRepositoryKeys.split("\n") } : {}),
    };
    const ids = availableIds.split("\n");
    let cancelled = false;
    setLookups(Object.fromEntries(ids.map((id) => [id, { state: "checking" } as const])));
    for (const id of ids) {
      void findRepository(id, lookupProject)
        .then((match): RepositoryLookup =>
          match ? { state: "found", match } : { state: "missing" })
        .catch((): RepositoryLookup => ({ state: "missing" }))
        .then((lookup) => {
          if (!cancelled) setLookups((current) => ({ ...current, [id]: lookup }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [availableIds, findRepository, projectKind, projectLabel, projectPath, projectRepositoryKey, projectRepositoryKeys]);

  const target = targets.find((candidate) => candidate.instanceId === targetId);
  const targetAvailable = target?.availability === "available";
  // The chosen machine's agents, read once per machine for this dialog.
  const backendLookupState = targetId ? backendLookups[targetId]?.state : undefined;
  useEffect(() => {
    if (!loadTargetBackends || !targetId || !targetAvailable || backendLookupState !== undefined) return;
    setBackendLookups((current) => ({ ...current, [targetId]: { state: "checking" } }));
    void loadTargetBackends(targetId)
      .then((backends): BackendLookup => ({ state: "ready", backends }))
      .catch((): BackendLookup => ({ state: "failed" }))
      .then((lookup) => {
        setBackendLookups((current) => ({ ...current, [targetId]: lookup }));
      });
  }, [backendLookupState, loadTargetBackends, targetAvailable, targetId]);

  const minimise = (): void => {
    props.onMinimise?.(dialogRef.current?.getBoundingClientRect());
  };
  const dialogRef = useModalDialog({
    onClose: () => {
      if (sending) minimise();
      else props.onClose();
    },
  });
  const flyFrom = props.flyFrom;
  useLayoutEffect(() => {
    if (flyFrom && dialogRef.current) flyBetween(flyFrom, dialogRef.current);
  }, [dialogRef, flyFrom]);
  // Starting or settling a send swaps the dialog's contents, and the control
  // that held focus goes with them. Keep focus inside, on the dialog itself.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) dialog.focus();
  }, [dialogRef, sending]);

  // Raising the continuation to Full Access asks first, as every other
  // access control does. The source thread's own mode is the baseline.
  const { fullAccessRiskDialog, requestExecutionModeSelection } = useExecutionModeSelection({
    applyExecutionMode: (executionMode) => setPicks((current) => ({ ...current, executionMode })),
    currentExecutionMode: source.executionMode,
    ...(props.desktopApi ? { desktopApi: props.desktopApi } : {}),
    ...(props.fullAccessWarningDismissed !== undefined ? { dismissed: props.fullAccessWarningDismissed } : {}),
    ...(props.onDismissFullAccessWarning ? { onDismiss: props.onDismissFullAccessWarning } : {}),
  });

  // Connected machines only, plus the chosen one even after it disconnects,
  // so a running transfer still names where it is going.
  const listedTargets = useMemo(
    () => listedFederationPeerTargets(targets, targetId),
    [targetId, targets],
  );
  const lookup = targetId ? lookups[targetId] : undefined;
  const backendLookup = targetId ? backendLookups[targetId] : undefined;
  const targetBackends = backendLookup?.state === "ready" ? backendLookup.backends : undefined;
  const checkingBackends = Boolean(loadTargetBackends) && targetAvailable && backendLookup?.state !== "ready"
    && backendLookup?.state !== "failed";
  const resolved = resolveContinuation(source, targetBackends, picks);
  const backendMissing = targetBackends !== undefined && !resolved.summary;
  const repositoryPath = targetId === undefined
    ? ""
    : typedPaths[targetId]
      ?? (lookup?.state === "found" ? lookup.match.path : "");
  const verb = operation === "copy" ? "Copy" : "Move";
  const canSend =
    !sending
    && targetAvailable
    && !checkingBackends
    && !backendMissing
    && (!project || repositoryPath.trim().length > 0);

  const agentLabel = source.backendLabel
    ?? targetBackends?.find((backend) => backend.kind === source.backend)?.label
    ?? source.backend;
  // The receiver's catalog names the source model too, when it offers the same agent.
  const sourceModelLabel = source.model === undefined
    ? undefined
    : targetBackends
      ?.find((backend) => backend.kind === source.backend)
      ?.launchpadOptions?.models
      ?.find((model) => model.id === source.model)
      ?.label ?? source.model;
  const resolvedModelLabel = resolved.model === undefined
    ? undefined
    : resolved.models.find((model) => model.id === resolved.model)?.label ?? resolved.model;
  const switching = resolved.backend !== source.backend
    || (resolved.model !== undefined && resolved.model !== source.model);
  const continueHint = switching
    ? `Switching from ${describeAgent(agentLabel, sourceModelLabel)} to ${
      describeAgent(resolved.summary?.label ?? resolved.backend, resolvedModelLabel)
    }.`
    : "Same as this thread unless you change it.";

  const continuation = (): ThreadHandoffContinuationChoice => {
    const note = instructions.trim();
    return {
      backend: resolved.backend,
      ...(resolved.model !== undefined ? { model: resolved.model } : {}),
      ...(resolved.reasoningEffort !== undefined ? { reasoningEffort: resolved.reasoningEffort } : {}),
      ...(resolved.executionMode !== undefined ? { executionMode: resolved.executionMode } : {}),
      summaryMode,
      ...(note ? { instructions: note } : {}),
      ...(source.busy ? { runningPolicy } : {}),
    };
  };

  const send = (): void => {
    if (!canSend || !targetId) return;
    props.onSend({
      targetInstanceId: targetId,
      operation,
      ...(project ? { targetRepositoryPath: repositoryPath.trim() } : {}),
      continuation: continuation(),
    });
  };

  const describeRow = (candidate: ThreadHandoffTarget): string | undefined => {
    if (candidate.availability !== "available") {
      return THREAD_HANDOFF_TARGET_STATE_LABEL[candidate.availability];
    }
    if (!project) return undefined;
    const rowLookup = lookups[candidate.instanceId];
    if (rowLookup?.state === "checking") return "Checking…";
    if (rowLookup?.state === "missing") return "No matching project";
    return rowLookup?.state === "found" ? project.label : undefined;
  };

  const repositoryHint = !target || target.availability !== "available"
    ? undefined
    : lookup?.state === "checking"
      ? `Looking for ${project?.label ?? "this project"} on ${target.label}…`
      : lookup?.state === "found"
        ? `${lookup.match.matchedBy === "origin" && project?.repositoryKey
          ? `Matched by origin ${project.repositoryKey}.`
          : lookup.match.matchedBy === "remote"
            ? "Matched by a configured Git remote."
            : "Matched by project name. Check that it is a clone of the same repository."
        } A new worktree uses the source branch when available, or starts detached at the source commit.`
        : `${target.label} has no project ${
          project?.repositoryKey ? "with this origin" : `named ${project?.label ?? "like this one"}`
        }. Enter the path of a clone there that shares this repository's history.`;
  // A Git project with no known remote bundles its whole history.
  const noRemoteHint = project && !project.repositoryKey && !project.repositoryKeys?.length
    ? "This repository has no remote. Its full history travels with the thread."
    : undefined;

  // Why Send is off, under the actions.
  const blockedReason = sending
    ? undefined
    : target?.availability === "needs-update"
      ? `Update PwrAgent on ${target.label} to continue threads there.`
      : !targets.some((candidate) => candidate.availability === "available")
        ? "Connect another PwrAgent to send this thread."
        : !target || !targetAvailable
          ? undefined
          : backendMissing
            ? `${agentLabel} is not set up on ${target.label}.`
            : project && lookup?.state !== "checking" && repositoryPath.trim().length === 0
              ? `Enter the repository path on ${target.label}.`
              : undefined;

  if (sending && transfer) {
    const noun = transfer.choice.operation === "move" ? "Move" : "Copy";
    const blocked = threadHandoffCancelBlockedReason(transfer);
    return createPortal(
      <div
        className="workspace-handoff-modal"
        onMouseDown={(event) => {
          // A click on the scrim minimises; the dialog keeps its own clicks.
          if (event.target === event.currentTarget) minimise();
        }}
      >
        <div
          ref={dialogRef}
          aria-label="Send to Another Machine"
          aria-modal="true"
          aria-busy="true"
          className="workspace-handoff-dialog thread-handoff-dialog"
          role="dialog"
          tabIndex={-1}
        >
          <div className="thread-handoff-dialog__head">
            <h2>{threadHandoffVerb(transfer)} to {transfer.targetLabel}</h2>
            <button
              aria-label="Minimise"
              className="thread-handoff-dialog__minimise tooltip-target"
              data-tooltip={`Keep working. The ${noun.toLowerCase()} continues in a toast.`}
              type="button"
              onClick={minimise}
            >
              <MinimizeIcon size={14} />
            </button>
          </div>
          <p>
            &ldquo;{source.title}&rdquo; continues there. This thread takes no new turns
            until the {noun.toLowerCase()} finishes.
          </p>
          <div role="status" aria-live="polite">
            <ThreadHandoffSteps
              transfer={transfer}
              {...(props.desktopApi?.stopThreadHandoffWait
                ? { onStopWait: () => void props.desktopApi?.stopThreadHandoffWait?.({ handoffId: transfer.handoffId }) }
                : {})}
            />
          </div>
          {transfer.link === "waiting" ? (
            <p className="workspace-handoff-dialog__note">
              The connection to {transfer.targetLabel} dropped. The {noun.toLowerCase()}{" "}
              continues when it reconnects, and nothing it already has is sent again.
            </p>
          ) : null}
          <div className="workspace-handoff-dialog__actions thread-handoff-dialog__actions">
            <button className="button button--ghost" type="button" onClick={minimise}>
              Run in Background
            </button>
            {transfer.link === "waiting" ? (
              <button className="button button--ghost" type="button" onClick={props.onRetryNow}>
                Retry Now
              </button>
            ) : null}
            <button
              className={`button button--ghost${blocked ? " tooltip-target" : ""}`}
              data-tooltip={blocked}
              disabled={!transfer.cancelable || transfer.cancelRequested}
              type="button"
              onClick={props.onCancelTransfer}
            >
              {transfer.cancelRequested ? "Cancelling…" : `Cancel ${noun}`}
            </button>
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  const backendOptions: SelectOption<AppServerBackendKind>[] = (targetBackends ?? []).map((backend) => ({
    value: backend.kind,
    label: backend.label,
    ...(backend.available ? {} : { disabled: true, description: `Not set up on ${target?.label ?? "that machine"}` }),
  }));
  const modelOptions: SelectOption[] = resolved.models.map((model) => ({
    value: model.id,
    label: modelLabel(model),
  }));
  const effortOptions: SelectOption[] = resolved.efforts.map((effort) => ({
    value: effort,
    label: capitalize(effort),
  }));
  const accessOptions: SelectOption<ThreadExecutionMode>[] = resolved.modes.map((mode) => ({
    value: mode.mode,
    label: mode.label,
    ...(mode.available
      ? {}
      : { disabled: true, ...(mode.unavailableReason ? { description: mode.unavailableReason } : {}) }),
  }));
  const continueLabelId = `${idPrefix}-continue`;
  const continueHintId = `${idPrefix}-continue-hint`;
  const summaryLabelId = `${idPrefix}-summary`;
  const runningLabelId = `${idPrefix}-running`;
  const instructionsId = `${idPrefix}-instructions`;
  const blockedId = `${idPrefix}-blocked`;
  const agentUnavailableReason = `${agentLabel} isn't available here, so PwrAgent builds a transcript digest.`;
  const primaryLabel = !target
    ? verb
    : source.busy && runningPolicy === "wrap_up" && operation === "move"
      ? `Wrap Up and Move to ${target.label}`
      : `${verb} to ${target.label}`;

  return createPortal(
    <div className="workspace-handoff-modal">
      <div
        ref={dialogRef}
        aria-label="Send to Another Machine"
        aria-modal="true"
        className="workspace-handoff-dialog thread-handoff-dialog"
        role="dialog"
        tabIndex={-1}
      >
        <h2>Send to Another Machine</h2>
        <p>
          Continue &ldquo;{source.title}&rdquo; on another PwrAgent with a handoff summary
          {project ? " and its uncommitted work" : ""}.
        </p>
        <div className="workspace-handoff-dialog__field">
          <span id="thread-handoff-machine-label">Machine</span>
          <div
            aria-labelledby="thread-handoff-machine-label"
            className="thread-handoff-dialog__machines"
            role="radiogroup"
          >
            {listedTargets.map((candidate) => {
              const state = describeRow(candidate);
              const unavailable = candidate.availability !== "available";
              return (
                <button
                  key={candidate.instanceId}
                  aria-checked={candidate.instanceId === targetId}
                  className="thread-handoff-dialog__machine"
                  disabled={unavailable}
                  role="radio"
                  title={[candidate.shortLabel ? candidate.label : undefined,
                    describeThreadHandoffTargetAvailability(candidate)].filter(Boolean).join(" · ") || undefined}
                  type="button"
                  onClick={() => setTargetId(candidate.instanceId)}
                >
                  <span aria-hidden="true" className="thread-handoff-dialog__machine-mark">
                    <TargetMark target={candidate} />
                  </span>
                  <span className="thread-handoff-dialog__machine-label">
                    {candidate.shortLabel ?? candidate.label}
                  </span>
                  {state ? (
                    <span className="thread-handoff-dialog__machine-state">{state}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
        {project && target ? (
          <div className="workspace-handoff-dialog__field">
            <label htmlFor="thread-handoff-repository">
              Repository on {target.label}
            </label>
            <input
              aria-describedby={repositoryHint ? "thread-handoff-repository-hint" : undefined}
              className="workspace-handoff-dialog__text-input thread-handoff-dialog__path"
              disabled={target.availability !== "available"}
              id="thread-handoff-repository"
              placeholder={`Absolute path to an existing clone on ${target.label}`}
              spellCheck={false}
              type="text"
              value={repositoryPath}
              onChange={(event) => {
                const value = event.target.value;
                setTypedPaths((current) => ({ ...current, [target.instanceId]: value }));
              }}
            />
            {repositoryHint ? (
              <span
                className="thread-handoff-dialog__hint"
                id="thread-handoff-repository-hint"
              >
                {repositoryHint}
              </span>
            ) : null}
            {noRemoteHint ? (
              <span className="thread-handoff-dialog__hint">{noRemoteHint}</span>
            ) : null}
          </div>
        ) : null}
        {!project ? (
          <p className="workspace-handoff-dialog__note">
            This thread has no Git project. It continues in a new workspace
            {target ? ` on ${target.label}` : ""}. Any available workspace is also
            copied, including hidden files. Remove sensitive files before sending.
            Symlinks pointing outside the workspace are omitted; all symlinks are
            omitted when Windows is involved.
          </p>
        ) : null}
        <div
          aria-label="Copy or move"
          className="workspace-handoff-dialog__strategy-list thread-handoff-dialog__operations"
          role="radiogroup"
        >
          <button
            aria-checked={operation === "copy"}
            className="workspace-handoff-dialog__strategy"
            role="radio"
            type="button"
            onClick={() => setOperation("copy")}
          >
            <span className="workspace-handoff-dialog__strategy-title">Copy</span>
            <span>
              Keep this thread. A new thread continues on {target?.label ?? "the other machine"}.
            </span>
          </button>
          <button
            aria-checked={operation === "move"}
            className="workspace-handoff-dialog__strategy"
            role="radio"
            type="button"
            onClick={() => setOperation("move")}
          >
            <span className="workspace-handoff-dialog__strategy-title">Move</span>
            <span>
              Lock and settle this thread once {target?.label ?? "the other machine"} has it.
            </span>
          </button>
        </div>
        {targetAvailable ? (
          <div className="workspace-handoff-dialog__field">
            <span id={continueLabelId}>Continue with</span>
            {checkingBackends ? (
              <span className="thread-handoff-dialog__hint" role="status">
                Checking agents on {target.label}…
              </span>
            ) : (
              <>
                {targetBackends && resolved.summary ? (
                  <div
                    aria-describedby={continueHintId}
                    aria-labelledby={continueLabelId}
                    className="thread-handoff-dialog__continue"
                    role="group"
                  >
                    <Select
                      aria-label="Agent"
                      className="thread-handoff-dialog__select"
                      options={backendOptions}
                      value={resolved.backend}
                      onChange={(backend) => setPicks((current) => ({ ...current, backend }))}
                    />
                    {modelOptions.length > 0 && resolved.model !== undefined ? (
                      <Select
                        aria-label="Model"
                        className="thread-handoff-dialog__select"
                        options={modelOptions}
                        value={resolved.model}
                        onChange={(model) => setPicks((current) => ({ ...current, model }))}
                      />
                    ) : null}
                    {effortOptions.length > 0 && resolved.reasoningEffort !== undefined ? (
                      <Select
                        aria-label="Effort"
                        className="thread-handoff-dialog__select"
                        options={effortOptions}
                        value={resolved.reasoningEffort}
                        onChange={(reasoningEffort) => setPicks((current) => ({ ...current, reasoningEffort }))}
                      />
                    ) : null}
                    {accessOptions.length > 0 && resolved.executionMode !== undefined ? (
                      <Select
                        aria-label="Access"
                        className="thread-handoff-dialog__select"
                        options={accessOptions}
                        value={resolved.executionMode}
                        onChange={requestExecutionModeSelection}
                      />
                    ) : null}
                  </div>
                ) : null}
                <span className="thread-handoff-dialog__hint" id={continueHintId}>
                  {backendMissing ? `${agentLabel} is not set up on ${target.label}.` : continueHint}
                </span>
              </>
            )}
          </div>
        ) : null}
        <div className="workspace-handoff-dialog__field">
          <span id={summaryLabelId}>Handoff summary</span>
          <div
            aria-labelledby={summaryLabelId}
            className="thread-handoff-dialog__choices"
            role="radiogroup"
          >
            <button
              aria-checked={summaryMode === "agent"}
              aria-disabled={agentUnavailable || undefined}
              className={`thread-handoff-dialog__choice${agentUnavailable ? " tooltip-target" : ""}`}
              data-tooltip={agentUnavailable ? agentUnavailableReason : undefined}
              role="radio"
              type="button"
              onClick={() => {
                if (!agentUnavailable) setSummaryMode("agent");
              }}
            >
              Agent writes it
            </button>
            <button
              aria-checked={summaryMode === "digest"}
              className="thread-handoff-dialog__choice"
              role="radio"
              type="button"
              onClick={() => setSummaryMode("digest")}
            >
              Transcript digest
            </button>
          </div>
          <button
            aria-controls={instructionsId}
            aria-expanded={instructionsOpen}
            className="thread-handoff-dialog__disclosure"
            type="button"
            onClick={() => setInstructionsOpen((open) => !open)}
          >
            <ChevronRightIcon aria-hidden="true" size={12} />
            Add instructions for the next agent
          </button>
          {instructionsOpen ? (
            <textarea
              aria-label="Instructions for the next agent"
              className="workspace-handoff-dialog__text-input thread-handoff-dialog__instructions"
              id={instructionsId}
              maxLength={THREAD_HANDOFF_INSTRUCTIONS_MAX_LENGTH}
              rows={4}
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
            />
          ) : null}
        </div>
        {source.busy ? (
          <div className="workspace-handoff-dialog__field">
            <span id={runningLabelId}>Current turn</span>
            <div
              aria-labelledby={runningLabelId}
              className="workspace-handoff-dialog__strategy-list thread-handoff-dialog__running"
              role="radiogroup"
            >
              {RUNNING_POLICIES.map((option) => {
                const unsupported = option.policy === "wrap_up" && wrapUpUnsupported;
                return (
                  <button
                    key={option.policy}
                    aria-checked={runningPolicy === option.policy}
                    aria-disabled={unsupported || undefined}
                    className={`workspace-handoff-dialog__strategy thread-handoff-dialog__policy${
                      unsupported ? " tooltip-target" : ""
                    }`}
                    data-tooltip={unsupported ? WRAP_UP_UNSUPPORTED : undefined}
                    role="radio"
                    type="button"
                    onClick={() => {
                      if (!unsupported) setRunningPolicy(option.policy);
                    }}
                  >
                    <span className="workspace-handoff-dialog__strategy-title">{option.title}</span>
                    <span>{option.body}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
        {project ? (
          <dl className="thread-handoff-dialog__carry">
            <div>
              <dt>Sent</dt>
              <dd>{describeSent(source)}</dd>
            </div>
            <div>
              <dt>Stays here</dt>
              <dd>Pull request link, schedules, messaging bindings, ignored files</dd>
            </div>
          </dl>
        ) : null}
        {transfer?.status === "cancelled" ? (
          <p className="workspace-handoff-dialog__note" role="status">
            {transfer.choice.operation === "move" ? "Move" : "Copy"} cancelled. Nothing
            was created on {transfer.targetLabel}.
          </p>
        ) : null}
        {error ? (
          <p className="workspace-handoff-dialog__error" role="alert">{error}</p>
        ) : null}
        <div className="workspace-handoff-dialog__actions">
          <button
            className="button button--ghost"
            type="button"
            onClick={props.onClose}
          >
            Cancel
          </button>
          <button
            aria-describedby={blockedReason ? blockedId : undefined}
            className="button button--primary"
            disabled={!canSend}
            type="button"
            onClick={send}
          >
            {primaryLabel}
          </button>
        </div>
        <p
          className="workspace-handoff-dialog__note thread-handoff-dialog__blocked"
          id={blockedId}
          role="status"
        >
          {blockedReason ?? ""}
        </p>
      </div>
      {fullAccessRiskDialog}
    </div>,
    document.body,
  );
}
