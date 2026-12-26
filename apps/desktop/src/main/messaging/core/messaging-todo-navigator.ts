import {
  CODEX_SPEED_LABELS,
  codexSpeedOptions,
  selectedCodexSpeed,
  type CodexSpeed,
} from "@pwragent/shared/codex-speed";
import { displayedReasoningEffort, reasoningEffortsForModel } from "@pwragent/shared/model-defaults";
import { resolveThreadTodoStartAccess } from "@pwragent/shared/thread-todo-access";
import {
  resolveThreadTodoMergeMethod,
  resolveThreadTodoModelSettings,
  resolveThreadTodoPlacement,
  threadTodoBlockingItems,
  threadTodoPrerequisites,
  threadTodoSteps,
  THREAD_TODO_MERGE_METHOD_LABELS,
  type ThreadTodo,
  type ThreadTodoAction,
  type ThreadTodoMergeMethodPreferences,
  type ThreadTodoPlacement,
  type ThreadTodoWorkMode,
} from "@pwragent/shared/contracts/thread-todos";
import type {
  AppServerBackendKind,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import { findModelOption } from "@pwragent/shared/model-context-variant";
import {
  applyActionCapabilityLimits,
  type MessagingBindingRecord,
  type MessagingCapabilityProfile,
  type MessagingConfirmationIntent,
  type MessagingJsonValue,
  type MessagingSingleSelectIntent,
  type MessagingStatusIntent,
  type MessagingSurfaceAction,
} from "@pwragent/messaging-interface";
import { buildMessagingModelMenuActions } from "./messaging-model-menu";
import {
  formatExecutionModeLabel,
  formatPermissionsActionDisplayLabel,
  formatPermissionsLineDisplayLabel,
} from "./messaging-status-card";

const TODO_DETAIL_MAX_LENGTH = 360;
const TODO_ITEM_DISPLAY_LIMIT = 6;
const TODO_ITEM_TEXT_DISPLAY_MAX = 100;

export type MessagingTodoSubmode =
  | "blockers"
  | "provider"
  | "model"
  | "reasoning"
  | "speed"
  | "machine"
  | "access"
  | "work_mode"
  | "placement"
  | "review"
  | "full_access_confirm";

export type MessagingTodoDraftConfig = {
  backend?: AppServerBackendKind;
  model?: string;
  reasoningEffort?: string;
  speed?: CodexSpeed;
  /** Explicit machine pick. Absent defaults to the binding's owning machine. */
  machineSelection?: {
    isLocal: boolean;
    instanceId?: string;
    instanceLabel: string;
  };
  /** Legacy draft field kept for direct callers/tests when machineSelection is absent. */
  instanceId?: string;
  instanceLabel?: string;
  executionMode?: ThreadExecutionMode;
  workMode?: ThreadTodoWorkMode;
  placement?: ThreadTodoPlacement;
  fullAccessConfirmedAt?: number;
  fullAccessConfirmedByActorId?: string;
};

export type MessagingTodoLaunchStatus = "starting" | "failed" | "unknown";

export type MessagingTodoLaunchRecord = {
  todoId: string;
  title: string;
  status: MessagingTodoLaunchStatus;
  operationId: string;
  startedAt: number;
  actorId: string;
  error?: string;
  reconciledOpen?: boolean;
  todoSnapshot?: ThreadTodo;
};

export type MessagingTodoCompletedLaunchSummary = {
  todoId: string;
  title: string;
  startedThreadLabel?: string;
  completedAt: number;
};

export type MessagingTodoNavigatorState = {
  selectedTodoId?: string;
  selectedIndex: number;
  activeSubmode?: MessagingTodoSubmode;
  activePendingIntentId?: string;
  lastRenderedFingerprint?: string;
  draftsByTodoId: Record<string, MessagingTodoDraftConfig>;
};

export type MessagingTodoMachineTarget = {
  instanceId?: string;
  label: string;
  isLocal: boolean;
};

export type MessagingResolvedTodoStartConfig = {
  backend: AppServerBackendKind;
  model?: string;
  reasoningEffort?: string;
  speed?: CodexSpeed;
  /** Target instance id for display/catalog lookups (undefined for local without known id). */
  instanceId?: string;
  /** Whether the selected target machine is the local messaging gateway machine. */
  targetIsLocal: boolean;
  /** Whether the selected target machine is the card's owning instance (local or remote). */
  targetIsOwner: boolean;
  /** Whether the selected target machine differs from the card's owning instance. */
  otherMachine: boolean;
  /** Instance id to pass as `startOnInstanceId` to `runAction` (only set when `!targetIsOwner`). */
  startOnInstanceId?: string;
  instanceLabel: string;
  executionMode: ThreadExecutionMode;
  availableExecutionModes: ThreadExecutionMode[];
  accessRefusedMessage?: string;
  workMode: ThreadTodoWorkMode;
  placement: ThreadTodoPlacement;
  placementLocked: boolean;
  placementLockReason?: "project" | "machine";
};

export function createEmptyTodoNavigatorState(): MessagingTodoNavigatorState {
  return {
    selectedTodoId: undefined,
    selectedIndex: 0,
    activeSubmode: undefined,
    draftsByTodoId: {},
  };
}

/**
 * Filter open to-dos to those currently actionable in the navigator. Cards with
 * an active in-flight `starting` launch are excluded so pending counts and
 * pagination advance immediately while startup runs in the background. Cards
 * in `failed` or `unknown` state stay actionable for retry or reconciliation.
 */
export function filterActionableTodos(
  openTodos: readonly ThreadTodo[],
  launchesByTodoId?: ReadonlyMap<string, MessagingTodoLaunchRecord>,
): ThreadTodo[] {
  if (!launchesByTodoId || launchesByTodoId.size === 0) {
    return [...openTodos];
  }
  return openTodos.filter(
    (todo) => launchesByTodoId.get(todo.id)?.status !== "starting",
  );
}

export function startingLaunchesList(
  launchesByTodoId?: ReadonlyMap<string, MessagingTodoLaunchRecord>,
): MessagingTodoLaunchRecord[] {
  if (!launchesByTodoId || launchesByTodoId.size === 0) {
    return [];
  }
  const starting: MessagingTodoLaunchRecord[] = [];
  for (const launch of launchesByTodoId.values()) {
    if (launch.status === "starting") {
      starting.push(launch);
    }
  }
  return starting.sort((a, b) => a.startedAt - b.startedAt);
}

/**
 * Reconcile the navigator's selected card and draft map against a fresh list
 * of actionable open to-dos for the bound thread. Keeps the operator's currently
 * viewed card stable across concurrent additions/updates/removals of other cards.
 */
export function reconcileTodoNavigatorSelection(
  state: MessagingTodoNavigatorState,
  openTodos: readonly ThreadTodo[],
  preservedDraftIds?: ReadonlySet<string>,
): MessagingTodoNavigatorState {
  const openIds = new Set(openTodos.map((todo) => todo.id));
  const draftsByTodoId: Record<string, MessagingTodoDraftConfig> = {};
  for (const [todoId, draft] of Object.entries(state.draftsByTodoId)) {
    if (openIds.has(todoId) || preservedDraftIds?.has(todoId)) {
      draftsByTodoId[todoId] = draft;
    }
  }

  if (openTodos.length === 0) {
    return {
      ...createEmptyTodoNavigatorState(),
      draftsByTodoId,
    };
  }

  if (state.selectedTodoId) {
    const existingIndex = openTodos.findIndex(
      (todo) => todo.id === state.selectedTodoId,
    );
    if (existingIndex !== -1) {
      return {
        selectedTodoId: state.selectedTodoId,
        selectedIndex: existingIndex,
        activeSubmode: state.activeSubmode,
        ...(state.activePendingIntentId
          ? { activePendingIntentId: state.activePendingIntentId }
          : {}),
        ...(state.lastRenderedFingerprint
          ? { lastRenderedFingerprint: state.lastRenderedFingerprint }
          : {}),
        draftsByTodoId,
      };
    }
  }

  const clampedIndex = Math.max(
    0,
    Math.min(state.selectedIndex, openTodos.length - 1),
  );
  return {
    selectedTodoId: openTodos[clampedIndex]!.id,
    selectedIndex: clampedIndex,
    activeSubmode: undefined,
    draftsByTodoId,
  };
}

export function stepTodoNavigator(
  state: MessagingTodoNavigatorState,
  openTodos: readonly ThreadTodo[],
  direction: "prev" | "next",
  preservedDraftIds?: ReadonlySet<string>,
): MessagingTodoNavigatorState {
  const reconciled = reconcileTodoNavigatorSelection(state, openTodos, preservedDraftIds);
  if (openTodos.length === 0) {
    return reconciled;
  }
  const nextIndex = direction === "prev"
    ? Math.max(0, reconciled.selectedIndex - 1)
    : Math.min(openTodos.length - 1, reconciled.selectedIndex + 1);
  return {
    ...reconciled,
    selectedIndex: nextIndex,
    selectedTodoId: openTodos[nextIndex]!.id,
    activeSubmode: undefined,
  };
}

export function selectTodoInNavigator(
  state: MessagingTodoNavigatorState,
  openTodos: readonly ThreadTodo[],
  todoId: string,
  preservedDraftIds?: ReadonlySet<string>,
): MessagingTodoNavigatorState {
  const reconciled = reconcileTodoNavigatorSelection(state, openTodos, preservedDraftIds);
  const index = openTodos.findIndex((todo) => todo.id === todoId);
  if (index === -1) {
    return reconciled;
  }
  return {
    ...reconciled,
    selectedIndex: index,
    selectedTodoId: todoId,
    activeSubmode: undefined,
  };
}

export function updateTodoNavigatorDraft(
  state: MessagingTodoNavigatorState,
  todoId: string,
  patch: Partial<MessagingTodoDraftConfig>,
): MessagingTodoNavigatorState {
  const previous = state.draftsByTodoId[todoId] ?? {};
  const next: MessagingTodoDraftConfig = {
    ...previous,
    ...patch,
  };
  return {
    ...state,
    draftsByTodoId: {
      ...state.draftsByTodoId,
      [todoId]: next,
    },
  };
}

export function resolveTodoCallbackTarget(
  openTodos: readonly ThreadTodo[],
  callbackTodoId: string | undefined,
): { stale: true } | { stale: false; todo: ThreadTodo; index: number } {
  if (!callbackTodoId) {
    return { stale: true };
  }
  const index = openTodos.findIndex(
    (todo) => todo.id === callbackTodoId && todo.status === "open",
  );
  if (index === -1) {
    return { stale: true };
  }
  return { stale: false, todo: openTodos[index]!, index };
}

export function resolveEffectiveTodoStartConfig(params: {
  todo: ThreadTodo;
  draft?: MessagingTodoDraftConfig;
  bindingBackend: AppServerBackendKind;
  ownerInstanceId?: string;
  ownerInstanceLabel?: string;
  destinationBackendSummary?: BackendSummary;
}): MessagingResolvedTodoStartConfig {
  const { todo, draft, bindingBackend, ownerInstanceId, ownerInstanceLabel, destinationBackendSummary } = params;
  const action = todo.action?.type === "start_thread" ? todo.action : undefined;
  const threadSettings = todo.dispatchDefaults?.thread ?? {
    backend: bindingBackend,
  };
  const resolvedBase = resolveThreadTodoModelSettings({
    thread: threadSettings,
    action,
    lastDispatch: todo.dispatchDefaults?.lastDispatch,
  }).settings;

  const backend = draft?.backend ?? resolvedBase.backend;
  const backendChanged = draft?.backend !== undefined
    && draft.backend !== resolvedBase.backend;
  const model = draft?.model !== undefined
    ? draft.model
    : backendChanged
      ? undefined
      : resolvedBase.model;
  const reasoningEffort = draft?.reasoningEffort !== undefined
    ? draft.reasoningEffort
    : backendChanged
      ? undefined
      : resolvedBase.reasoningEffort;

  // Derive target machine relative to the card's owning instance (local or
  // remote federated peer). Only pass `startOnInstanceId` and lock placement
  // to `top_level` when targeting a machine different from the card's owner.
  let targetIsLocal: boolean;
  let targetIsOwner: boolean;
  let instanceId: string | undefined;
  let instanceLabel: string;
  if (draft?.machineSelection) {
    targetIsLocal = draft.machineSelection.isLocal;
    instanceId = draft.machineSelection.instanceId;
    instanceLabel = draft.machineSelection.instanceLabel;
    targetIsOwner = ownerInstanceId
      ? !targetIsLocal && instanceId === ownerInstanceId
      : targetIsLocal;
  } else if (draft?.instanceId) {
    targetIsLocal = false;
    instanceId = draft.instanceId;
    instanceLabel = draft.instanceLabel ?? draft.instanceId;
    targetIsOwner = Boolean(ownerInstanceId && instanceId === ownerInstanceId);
  } else if (ownerInstanceId) {
    targetIsLocal = false;
    targetIsOwner = true;
    instanceId = ownerInstanceId;
    instanceLabel = ownerInstanceLabel ?? ownerInstanceId;
  } else {
    targetIsLocal = true;
    targetIsOwner = true;
    instanceId = undefined;
    instanceLabel = draft?.instanceLabel ?? "This machine";
  }
  const otherMachine = !targetIsOwner;
  const startOnInstanceId = otherMachine ? instanceId : undefined;

  const sameBackendAsSource = backend === todo.backend;
  const inheritedSpeed = sameBackendAsSource && todo.dispatchDefaults?.threadSpeed
    ? selectedCodexSpeed(todo.dispatchDefaults.threadSpeed)
    : undefined;
  const rawSpeed = draft?.speed ?? (backend === "codex" ? inheritedSpeed : undefined);
  const modelOption = findModelOption(destinationBackendSummary?.launchpadOptions?.models ?? [], model);
  const allowedSpeeds: CodexSpeed[] = backend === "codex"
    ? codexSpeedOptions(
        modelOption,
        destinationBackendSummary?.codexFastAllowed !== false,
      ).filter((candidate) => !(otherMachine && candidate === "ultrafast"))
    : [];
  let speed: CodexSpeed | undefined;
  if (backend === "codex" && rawSpeed) {
    const speedAllowed = destinationBackendSummary
      ? allowedSpeeds.includes(rawSpeed)
      : !(otherMachine && rawSpeed === "ultrafast");
    if (speedAllowed) {
      speed = rawSpeed;
    } else if (inheritedSpeed && inheritedSpeed !== "standard") {
      // Explicitly reset to standard so an owner never falls back to the
      // raising thread's incompatible fast/ultrafast speed.
      speed = "standard";
    }
  }

  const resolvedAccess = resolveThreadTodoStartAccess({
    card: {
      executionMode: draft?.executionMode ?? action?.executionMode,
      ...(draft?.executionMode !== undefined
        ? {}
        : action?.nativeAccessMode
          ? { nativeAccessMode: action.nativeAccessMode }
          : {}),
    },
    sourceBackend: todo.backend,
    sourceExecutionMode: todo.dispatchDefaults?.threadExecutionMode ?? "default",
    destination: destinationBackendSummary,
    destinationBackend: backend,
  });
  const availableExecutionModes: ThreadExecutionMode[] = destinationBackendSummary
    ? resolvedAccess.options
        .filter((option): option is Extract<typeof option, { kind: "mode" }> => option.kind === "mode")
        .map((option) => option.mode)
    : ["default", "auto", "full-access"];
  const executionMode = resolvedAccess.status === "ready"
    ? resolvedAccess.executionMode
    : resolvedAccess.wanted;
  const accessRefusedMessage = resolvedAccess.status === "refused"
    ? resolvedAccess.message
    : undefined;

  const workMode: ThreadTodoWorkMode =
    draft?.workMode ?? action?.workMode ?? "local";
  const placementResult = resolveThreadTodoPlacement({
    ...(draft?.placement ? { requested: draft.placement } : {}),
    ...(action?.placement ? { proposed: action.placement } : {}),
    crossProject: todo.targetProject !== undefined,
    otherMachine,
  });

  return {
    backend,
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(speed ? { speed } : {}),
    ...(instanceId ? { instanceId } : {}),
    targetIsLocal,
    targetIsOwner,
    otherMachine,
    ...(startOnInstanceId ? { startOnInstanceId } : {}),
    instanceLabel,
    executionMode,
    availableExecutionModes,
    ...(accessRefusedMessage ? { accessRefusedMessage } : {}),
    workMode,
    placement: placementResult.placement,
    placementLocked: placementResult.lock !== undefined,
    ...(placementResult.lock ? { placementLockReason: placementResult.lock } : {}),
  };
}

export function buildTodoNavigatorIntent(params: {
  id: string;
  binding: MessagingBindingRecord;
  todo: ThreadTodo;
  index: number;
  total: number;
  draft?: MessagingTodoDraftConfig;
  launchState?: MessagingTodoLaunchRecord;
  startingLaunches?: readonly MessagingTodoLaunchRecord[];
  justStartedTodoId?: string;
  justStartedTitle?: string;
  recentCompleted?: readonly MessagingTodoCompletedLaunchSummary[];
  destinationBackendSummary?: BackendSummary;
  availableBackends?: readonly BackendSummary[];
  machineTargets?: readonly MessagingTodoMachineTarget[];
  mergeMethods?: ThreadTodoMergeMethodPreferences;
  allowFullAccessEscalation?: boolean;
  canChooseMachine?: boolean;
  capabilityProfile?: MessagingCapabilityProfile;
  createdAt: number;
}): MessagingStatusIntent {
  const { todo, index, total, binding, launchState } = params;
  const blocking = threadTodoBlockingItems(todo);
  const ownerInstanceId = binding.federatedThread?.target.scope === "remote"
    ? binding.federatedThread.target.instanceId
    : undefined;
  const ownerInstanceLabel = ownerInstanceId
    ? (params.machineTargets?.find((target) => !target.isLocal && target.instanceId === ownerInstanceId)?.label
        ?? ownerInstanceId)
    : undefined;
  const startConfig = todo.action?.type === "start_thread"
    ? resolveEffectiveTodoStartConfig({
        todo,
        draft: params.draft,
        bindingBackend: binding.backend,
        ownerInstanceId,
        ownerInstanceLabel,
        destinationBackendSummary: params.destinationBackendSummary,
      })
    : undefined;
  const modelOption = startConfig
    ? findModelOption(params.destinationBackendSummary?.launchpadOptions?.models ?? [], startConfig.model)
    : undefined;
  const reasoningEfforts = startConfig
    ? reasoningEffortsForModel(
        params.destinationBackendSummary?.launchpadOptions,
        modelOption,
      )
    : [];
  const supportsReasoning = Boolean(
    startConfig
    && (
      !params.destinationBackendSummary
      || modelOption?.supportsReasoning
      || reasoningEfforts.length > 0
    ),
  );
  const displayedReasoning = startConfig && supportsReasoning
    ? displayedReasoningEffort(
        params.destinationBackendSummary?.launchpadOptions,
        modelOption,
        [startConfig.reasoningEffort],
      ) ?? startConfig.reasoningEffort
    : undefined;
  const speedChoices = startConfig?.backend === "codex"
    ? codexSpeedOptions(
        modelOption,
        params.destinationBackendSummary?.codexFastAllowed !== false,
      ).filter((speed) => !(startConfig.otherMachine && speed === "ultrafast"))
    : [];
  const supportsSpeed = Boolean(
    startConfig?.backend === "codex" && speedChoices.length > 1,
  );
  const effectiveSpeed: CodexSpeed | undefined = startConfig && supportsSpeed
    ? (startConfig.speed && speedChoices.includes(startConfig.speed)
        ? startConfig.speed
        : "standard")
    : undefined;
  const providerDisplayLabel = startConfig
    ? (params.destinationBackendSummary?.label
        ?? params.availableBackends?.find((candidate) => candidate.kind === startConfig.backend)?.label
        ?? startConfig.backend)
    : undefined;
  const hasMultipleProviders = (params.availableBackends?.length ?? 0) > 1;
  const hasRemoteMachines = (params.machineTargets?.some((target) => !target.isLocal) ?? false)
    || Boolean(ownerInstanceId)
    || Boolean(startConfig?.otherMachine);

  const startingLaunches = params.startingLaunches ?? [];
  const startingCount = startingLaunches.length;
  const lines: string[] = [];
  if (params.justStartedTitle) {
    lines.push(`Starting thread: ${params.justStartedTitle}`);
  }
  lines.push(
    startingCount > 0
      ? `To-do ${index + 1} of ${total} pending (${startingCount} starting) · ${todoActionKindLabel(todo.action)}`
      : `To-do ${index + 1} of ${total} · ${todoActionKindLabel(todo.action)}`,
  );
  if (startingCount > 0) {
    const otherStarting = params.justStartedTodoId
      ? startingLaunches.filter((entry) => entry.todoId !== params.justStartedTodoId)
      : params.justStartedTitle
        ? startingLaunches.filter((entry) => entry.title !== params.justStartedTitle)
        : startingLaunches;
    if (otherStarting.length > 0) {
      const shown = otherStarting.slice(0, 3).map((entry) => truncateTodoText(entry.title, 60));
      const overflow = otherStarting.length > shown.length
        ? ` (+${otherStarting.length - shown.length} more)`
        : "";
      lines.push(`Starting: ${shown.join(", ")}${overflow}`);
    }
  }
  if (params.recentCompleted && params.recentCompleted.length > 0) {
    for (const completed of params.recentCompleted.slice(-2)) {
      const suffix = completed.startedThreadLabel ? ` (${completed.startedThreadLabel})` : "";
      lines.push(`Started: ${truncateTodoText(completed.title, 60)}${suffix}`);
    }
  }
  lines.push(todo.title);
  if (todo.detail?.trim()) {
    lines.push(truncateTodoText(todo.detail.trim(), TODO_DETAIL_MAX_LENGTH));
  }
  if (todo.targetProject) {
    lines.push(`Project: ${todo.targetProject.label}`);
  }
  appendTodoItemsLines(lines, todo);
  if (startConfig) {
    lines.push(`Provider: ${providerDisplayLabel ?? startConfig.backend}`);
    lines.push(`Model: ${startConfig.model ?? "Default"}`);
    if (supportsReasoning) {
      lines.push(`Reasoning: ${displayedReasoning ?? "default"}`);
    }
    if (supportsSpeed && effectiveSpeed) {
      lines.push(`Speed: ${CODEX_SPEED_LABELS[effectiveSpeed]}`);
    }
    lines.push(`Machine: ${startConfig.instanceLabel}`);
    lines.push(
      `Permissions: ${formatPermissionsLineDisplayLabel({ current: startConfig.executionMode })}`,
    );
    if (startConfig.accessRefusedMessage) {
      lines.push(`Note: ${startConfig.accessRefusedMessage}`);
    }
    lines.push(`Workspace: ${formatWorkModeLabel(startConfig.workMode)}`);
    lines.push(
      `Placement: ${formatPlacementLabel(startConfig.placement)}${
        startConfig.placementLocked ? " (fixed)" : ""
      }`,
    );
  } else if (todo.action?.type === "send_message") {
    const targetLabel =
      todo.action.target.title
      ?? `${todo.action.target.backend}:${todo.action.target.threadId}`;
    const targetMachine = todo.action.target.instanceLabel
      ? ` on ${todo.action.target.instanceLabel}`
      : "";
    lines.push(`Target: ${targetLabel}${targetMachine}`);
  } else if (todo.action?.type === "merge_pull_request") {
    const method = resolveThreadTodoMergeMethod(todo, params.mergeMethods);
    lines.push(`PR: ${todo.action.pullRequest}`);
    lines.push(`Method: ${THREAD_TODO_MERGE_METHOD_LABELS[method].button}`);
  } else if (todo.action?.type === "start_review") {
    if (todo.action.pullRequest) {
      lines.push(`PR: ${todo.action.pullRequest}`);
    }
  } else if (todo.action?.type === "add_forge_hands_off_rule") {
    lines.push(
      todo.action.label
        ? `Rule: ${todo.action.repository} (label: ${todo.action.label})`
        : `Rule: ${todo.action.repository} (all PRs)`,
    );
  }
  if (blocking.length > 0) {
    lines.push(
      `${todo.action?.type === "start_thread" ? "Start Thread is blocked" : "Blocked"} by ${blocking.length} unchecked ${
        blocking.every((item) => item.prerequisite)
          ? blocking.length === 1 ? "prerequisite" : "prerequisites"
          : blocking.length === 1 ? "step" : "steps"
      }.`,
    );
  }
  if (launchState?.status === "unknown") {
    lines.push(
      `Start outcome unknown: ${truncateTodoText(
        launchState.error ?? "Could not confirm whether the thread started.",
        200,
      )}`,
    );
    lines.push("Check status before retrying to avoid creating a duplicate thread.");
  } else {
    const errorText = todo.error ?? (launchState?.status === "failed" ? launchState.error : undefined);
    if (errorText) {
      lines.push(`Last error: ${truncateTodoText(errorText, 200)}`);
    } else if (launchState?.reconciledOpen) {
      lines.push("Status checked: no started thread recorded. Safe to retry.");
    }
  }

  const actions = buildTodoNavigatorActions({
    todo,
    index,
    total,
    blockingCount: blocking.length,
    launchState,
    startConfig,
    providerDisplayLabel,
    effectiveSpeed,
    displayedReasoning,
    supportsReasoning,
    supportsSpeed,
    hasMultipleProviders,
    showMachineControl: Boolean(params.canChooseMachine && hasRemoteMachines),
    mergeMethods: params.mergeMethods,
    capabilityProfile: params.capabilityProfile,
  });

  const canEditInPlace = params.capabilityProfile?.text.supportsMessageEdit !== false;
  return {
    id: params.id,
    kind: "status",
    bindingId: binding.id,
    createdAt: params.createdAt,
    delivery: canEditInPlace
      ? {
          mode: binding.todoSurface ? "update" : "present",
          ...(binding.todoSurface ? { replaceMarkup: true } : {}),
          fallback: "present_new",
          pin: binding.pinnedTodoSurface ? undefined : true,
        }
      : {
          mode: "present",
          fallback: "present_new",
        },
    targetSurface: canEditInPlace ? binding.todoSurface : undefined,
    status: "idle",
    text: lines.join("\n"),
    actions,
  };
}

function buildTodoNavigatorActions(params: {
  todo: ThreadTodo;
  index: number;
  total: number;
  blockingCount: number;
  launchState?: MessagingTodoLaunchRecord;
  startConfig?: MessagingResolvedTodoStartConfig;
  providerDisplayLabel?: string;
  effectiveSpeed?: CodexSpeed;
  displayedReasoning?: string;
  supportsReasoning: boolean;
  supportsSpeed: boolean;
  hasMultipleProviders: boolean;
  showMachineControl: boolean;
  mergeMethods?: ThreadTodoMergeMethodPreferences;
  capabilityProfile?: MessagingCapabilityProfile;
}): MessagingSurfaceAction[] {
  const { todo, index, total, startConfig, launchState } = params;
  const baseValue = { todoId: todo.id };
  const actions: MessagingSurfaceAction[] = [];
  const isUnknownOutcome = launchState?.status === "unknown";

  // Primary dispatch / completion / reconcile action (highest priority). Omit while blocked
  // so no provider silently filters out a disabled action after it consumes a slot.
  if (isUnknownOutcome && todo.action?.type === "start_thread") {
    actions.push({
      id: "todo:reconcile:start_thread",
      label: "Check status",
      style: "primary",
      fallbackText: "check status",
      priority: 1,
      value: baseValue,
    });
  } else if (params.blockingCount > 0) {
    actions.push({
      id: "todo:blockers",
      label: `Review blockers (${params.blockingCount})`,
      style: "primary",
      fallbackText: "review blockers",
      priority: 1,
      value: baseValue,
    });
  } else if (todo.action && params.blockingCount === 0) {
    const primary = primaryDispatchAction(todo, params.mergeMethods, launchState);
    actions.push({
      ...primary,
      style: "primary",
      priority: 1,
      value: baseValue,
    });
  } else if (!todo.action && params.blockingCount === 0) {
    actions.push({
      id: "todo:done",
      label: "Mark done",
      style: "primary",
      fallbackText: "done",
      priority: 1,
      value: baseValue,
    });
  }

  // Pagination controls (second highest priority when multiple cards exist).
  if (total > 1) {
    if (index > 0) {
      actions.push({
        id: "todo:prev",
        label: "Previous",
        style: "navigation",
        fallbackText: "prev",
        priority: 2,
        value: baseValue,
      });
    }
    if (index < total - 1) {
      actions.push({
        id: "todo:next",
        label: "Next",
        style: "navigation",
        fallbackText: "next",
        priority: 2,
        value: baseValue,
      });
    }
  }

  actions.push({
    id: "todo:dismiss",
    label: "Dismiss",
    style: "danger",
    fallbackText: "dismiss",
    priority: 3,
    value: baseValue,
  });

  // Pre-dispatch configuration controls for start_thread cards (omitted while outcome is unknown).
  if (startConfig && !isUnknownOutcome) {
    actions.push({
      id: "todo:config:model",
      label: "Model",
      style: "secondary",
      fallbackText: "model",
      priority: 4,
      layout: { rowBreakBefore: true },
      value: baseValue,
    });
    actions.push({
      id: "todo:config:access",
      label: `Permissions: ${formatPermissionsActionDisplayLabel({ current: startConfig.executionMode })}`,
      style: "secondary",
      fallbackText: "permissions",
      priority: 5,
      value: baseValue,
    });
    if (params.supportsReasoning) {
      actions.push({
        id: "todo:config:reasoning",
        label: `Reasoning: ${params.displayedReasoning ?? "default"}`,
        style: "secondary",
        fallbackText: "reasoning",
        priority: 6,
        value: baseValue,
      });
    }
    if (params.showMachineControl) {
      actions.push({
        id: "todo:config:machine",
        label: `Machine: ${startConfig.instanceLabel}`,
        style: "secondary",
        fallbackText: "machine",
        priority: 7,
        value: baseValue,
      });
    }
    if (params.hasMultipleProviders) {
      actions.push({
        id: "todo:config:provider",
        label: `Provider: ${params.providerDisplayLabel ?? startConfig.backend}`,
        style: "secondary",
        fallbackText: "provider",
        priority: 8,
        value: baseValue,
      });
    }
    actions.push({
      id: "todo:config:work-mode",
      label: `Workspace: ${formatWorkModeLabel(startConfig.workMode)}`,
      style: "secondary",
      fallbackText: "workspace",
      priority: 9,
      value: baseValue,
    });
    if (!startConfig.placementLocked) {
      actions.push({
        id: "todo:config:placement",
        label: `Placement: ${formatPlacementLabel(startConfig.placement)}`,
        style: "secondary",
        fallbackText: "placement",
        priority: 10,
        value: baseValue,
      });
    }
    if (params.supportsSpeed && params.effectiveSpeed) {
      actions.push({
        id: "todo:config:speed",
        label: `Speed: ${CODEX_SPEED_LABELS[params.effectiveSpeed]}`,
        style: "secondary",
        fallbackText: "speed",
        priority: 11,
        value: baseValue,
      });
    }
  }

  actions.push({
    id: "todo:refresh",
    label: "Refresh",
    style: "secondary",
    fallbackText: "refresh",
    priority: 12,
    value: baseValue,
  });

  return applyActionCapabilityLimits(actions, params.capabilityProfile);
}

function primaryDispatchAction(
  todo: ThreadTodo,
  mergeMethods?: ThreadTodoMergeMethodPreferences,
  launchState?: MessagingTodoLaunchRecord,
): { id: string; label: string; fallbackText: string } {
  const action = todo.action;
  if (!action) {
    return { id: "todo:done", label: "Mark done", fallbackText: "done" };
  }
  switch (action.type) {
    case "start_thread": {
      const isRetry = Boolean(
        todo.error
        || launchState?.status === "failed"
        || launchState?.reconciledOpen,
      );
      return {
        id: "todo:dispatch:start_thread",
        label: isRetry ? "Retry start" : "Start thread",
        fallbackText: isRetry ? "retry" : "start",
      };
    }
    case "send_message":
      return {
        id: "todo:dispatch:send_message",
        label: "Send message",
        fallbackText: "send",
      };
    case "merge_pull_request": {
      const method = resolveThreadTodoMergeMethod(todo, mergeMethods);
      return {
        id: "todo:dispatch:merge_pull_request",
        label: THREAD_TODO_MERGE_METHOD_LABELS[method].button,
        fallbackText: "merge",
      };
    }
    case "start_review":
      return {
        id: "todo:dispatch:start_review",
        label: "Start review",
        fallbackText: "review",
      };
    case "add_forge_hands_off_rule":
      return {
        id: "todo:dispatch:add_forge_hands_off_rule",
        label: "Add rule",
        fallbackText: "add rule",
      };
    case "mark_dependency_done":
      return {
        id: "todo:dispatch:mark_dependency_done",
        label: "Release wait",
        fallbackText: "release wait",
      };
  }
}

export function buildTodoProviderPickerIntent(params: {
  id: string;
  binding: MessagingBindingRecord;
  todo: ThreadTodo;
  currentBackend: AppServerBackendKind;
  backends: readonly BackendSummary[];
  capabilityProfile?: MessagingCapabilityProfile;
  createdAt: number;
}): MessagingSingleSelectIntent {
  const actions: MessagingSurfaceAction[] = [
    ...params.backends.map((backend, index) => ({
      id: "todo:config:set-provider",
      label: `${backend.label}${backend.kind === params.currentBackend ? " (current)" : ""}`,
      fallbackText: String(index + 1),
      style: "secondary" as const,
      priority: 10 + index,
      value: { todoId: params.todo.id, backend: backend.kind },
    })),
    todoConfigBackAction(params.todo.id),
  ];

  const submode = todoSubmodeDelivery(params.binding, params.capabilityProfile);
  return {
    id: params.id,
    kind: "single_select",
    bindingId: params.binding.id,
    createdAt: params.createdAt,
    delivery: submode.delivery,
    targetSurface: submode.targetSurface,
    prompt: `Select provider for "${truncateTodoText(params.todo.title, 80)}"`,
    fallbackText: "Choose a provider or tap Back.",
    choices: applyActionCapabilityLimits(actions, params.capabilityProfile),
  };
}

export function buildTodoModelPickerIntent(params: {
  id: string;
  binding: MessagingBindingRecord;
  todo: ThreadTodo;
  destinationBackend: AppServerBackendKind;
  destinationBackendLabel?: string;
  currentModelId?: string;
  models: readonly BackendModelOption[];
  menuValue?: MessagingJsonValue;
  capabilityProfile?: MessagingCapabilityProfile;
  createdAt: number;
}): MessagingSingleSelectIntent {
  const rawActions = buildMessagingModelMenuActions({
    kind: params.destinationBackend,
    models: params.models,
    currentModelId: params.currentModelId,
    menuValue: params.menuValue,
    menuActionId: "todo:config:model",
    selectActionId: "todo:config:set-model",
    backAction: todoConfigBackAction(params.todo.id),
    capabilityProfile: params.capabilityProfile,
  });
  const actions = rawActions.map((action) => ({
    ...action,
    value: attachTodoIdToValue(action.value, params.todo.id),
  }));
  const submode = todoSubmodeDelivery(params.binding, params.capabilityProfile);
  return {
    id: params.id,
    kind: "single_select",
    bindingId: params.binding.id,
    createdAt: params.createdAt,
    delivery: submode.delivery,
    targetSurface: submode.targetSurface,
    prompt: `Select model (${params.destinationBackendLabel ?? params.destinationBackend}) for "${truncateTodoText(params.todo.title, 80)}"`,
    fallbackText: "Choose a model or tap Back.",
    choices: actions,
  };
}

export function buildTodoReasoningPickerIntent(params: {
  id: string;
  binding: MessagingBindingRecord;
  todo: ThreadTodo;
  currentReasoningEffort?: string;
  efforts: readonly string[];
  capabilityProfile?: MessagingCapabilityProfile;
  createdAt: number;
}): MessagingSingleSelectIntent {
  const actions: MessagingSurfaceAction[] = [
    ...params.efforts.map((effort, index) => ({
      id: "todo:config:set-reasoning",
      label: `${effort}${effort === params.currentReasoningEffort ? " (current)" : ""}`,
      fallbackText: String(index + 1),
      style: "secondary" as const,
      priority: 10 + index,
      value: { todoId: params.todo.id, reasoningEffort: effort },
    })),
    todoConfigBackAction(params.todo.id),
  ];
  const submode = todoSubmodeDelivery(params.binding, params.capabilityProfile);
  return {
    id: params.id,
    kind: "single_select",
    bindingId: params.binding.id,
    createdAt: params.createdAt,
    delivery: submode.delivery,
    targetSurface: submode.targetSurface,
    prompt: `Select reasoning effort for "${truncateTodoText(params.todo.title, 80)}"`,
    fallbackText: "Choose a reasoning effort or tap Back.",
    choices: applyActionCapabilityLimits(actions, params.capabilityProfile),
  };
}

export function buildTodoSpeedPickerIntent(params: {
  id: string;
  binding: MessagingBindingRecord;
  todo: ThreadTodo;
  currentSpeed: CodexSpeed;
  speeds: readonly CodexSpeed[];
  capabilityProfile?: MessagingCapabilityProfile;
  createdAt: number;
}): MessagingSingleSelectIntent {
  const actions: MessagingSurfaceAction[] = [
    ...params.speeds.map((speed, index) => ({
      id: "todo:config:set-speed",
      label: `${CODEX_SPEED_LABELS[speed]}${speed === params.currentSpeed ? " (current)" : ""}`,
      fallbackText: String(index + 1),
      style: "secondary" as const,
      priority: 10 + index,
      value: { todoId: params.todo.id, speed },
    })),
    todoConfigBackAction(params.todo.id),
  ];
  const submode = todoSubmodeDelivery(params.binding, params.capabilityProfile);
  return {
    id: params.id,
    kind: "single_select",
    bindingId: params.binding.id,
    createdAt: params.createdAt,
    delivery: submode.delivery,
    targetSurface: submode.targetSurface,
    prompt: `Select Codex speed for "${truncateTodoText(params.todo.title, 80)}"`,
    fallbackText: "Choose a speed or tap Back.",
    choices: applyActionCapabilityLimits(actions, params.capabilityProfile),
  };
}

export function buildTodoMachinePickerIntent(params: {
  id: string;
  binding: MessagingBindingRecord;
  todo: ThreadTodo;
  currentTargetIsLocal: boolean;
  currentInstanceId?: string;
  machines: readonly MessagingTodoMachineTarget[];
  capabilityProfile?: MessagingCapabilityProfile;
  createdAt: number;
}): MessagingSingleSelectIntent {
  const actions: MessagingSurfaceAction[] = [
    ...params.machines.map((machine, index) => {
      const selected = machine.isLocal
        ? params.currentTargetIsLocal
        : !params.currentTargetIsLocal && machine.instanceId === params.currentInstanceId;
      return {
        id: "todo:config:set-machine",
        label: `${machine.label}${selected ? " (current)" : ""}`,
        fallbackText: String(index + 1),
        style: "secondary" as const,
        priority: 10 + index,
        value: {
          todoId: params.todo.id,
          index,
          isLocal: machine.isLocal,
          ...(machine.instanceId ? { instanceId: machine.instanceId } : {}),
          instanceLabel: machine.label,
        },
      };
    }),
    todoConfigBackAction(params.todo.id),
  ];
  const submode = todoSubmodeDelivery(params.binding, params.capabilityProfile);
  return {
    id: params.id,
    kind: "single_select",
    bindingId: params.binding.id,
    createdAt: params.createdAt,
    delivery: submode.delivery,
    targetSurface: submode.targetSurface,
    prompt: `Select machine for "${truncateTodoText(params.todo.title, 80)}"`,
    fallbackText: "Choose a machine or tap Back.",
    choices: applyActionCapabilityLimits(actions, params.capabilityProfile),
  };
}

export function buildTodoAccessPickerIntent(params: {
  id: string;
  binding: MessagingBindingRecord;
  todo: ThreadTodo;
  currentMode: ThreadExecutionMode;
  availableModes?: readonly ThreadExecutionMode[];
  allowFullAccess: boolean;
  capabilityProfile?: MessagingCapabilityProfile;
  createdAt: number;
}): MessagingSingleSelectIntent {
  const baseModes: readonly ThreadExecutionMode[] = params.availableModes ?? [
    "default",
    "auto",
    "full-access",
  ];
  const modes = baseModes.filter(
    (mode) => mode !== "full-access" || params.allowFullAccess,
  );
  const actions: MessagingSurfaceAction[] = [
    ...modes.map((mode, index) => ({
      id: "todo:config:set-access",
      label: `${formatExecutionModeLabel(mode)}${mode === params.currentMode ? " (current)" : ""}`,
      fallbackText: String(index + 1),
      style: mode === "full-access" ? ("danger" as const) : ("secondary" as const),
      priority: 10 + index,
      value: { todoId: params.todo.id, executionMode: mode },
    })),
    todoConfigBackAction(params.todo.id),
  ];
  const submode = todoSubmodeDelivery(params.binding, params.capabilityProfile);
  return {
    id: params.id,
    kind: "single_select",
    bindingId: params.binding.id,
    createdAt: params.createdAt,
    delivery: submode.delivery,
    targetSurface: submode.targetSurface,
    prompt: `Select Permissions for "${truncateTodoText(params.todo.title, 80)}"`,
    fallbackText: "Choose a permissions level or tap Back.",
    choices: applyActionCapabilityLimits(actions, params.capabilityProfile),
  };
}

export function buildTodoWorkModePickerIntent(params: {
  id: string;
  binding: MessagingBindingRecord;
  todo: ThreadTodo;
  currentWorkMode: ThreadTodoWorkMode;
  capabilityProfile?: MessagingCapabilityProfile;
  createdAt: number;
}): MessagingSingleSelectIntent {
  const choices: ReadonlyArray<{ workMode: ThreadTodoWorkMode }> = [
    { workMode: "worktree" },
    { workMode: "local" },
  ];
  const actions: MessagingSurfaceAction[] = [
    ...choices.map(({ workMode }, index) => ({
      id: "todo:config:set-work-mode",
      label: `${formatWorkModeLabel(workMode)}${workMode === params.currentWorkMode ? " (current)" : ""}`,
      fallbackText: String(index + 1),
      style: "secondary" as const,
      priority: 10 + index,
      value: { todoId: params.todo.id, workMode },
    })),
    todoConfigBackAction(params.todo.id),
  ];
  const submode = todoSubmodeDelivery(params.binding, params.capabilityProfile);
  return {
    id: params.id,
    kind: "single_select",
    bindingId: params.binding.id,
    createdAt: params.createdAt,
    delivery: submode.delivery,
    targetSurface: submode.targetSurface,
    prompt: `Select workspace for "${truncateTodoText(params.todo.title, 80)}"`,
    fallbackText: "Choose Worktree or Local, or tap Back.",
    choices: applyActionCapabilityLimits(actions, params.capabilityProfile),
  };
}

export function buildTodoPlacementPickerIntent(params: {
  id: string;
  binding: MessagingBindingRecord;
  todo: ThreadTodo;
  currentPlacement: ThreadTodoPlacement;
  capabilityProfile?: MessagingCapabilityProfile;
  createdAt: number;
}): MessagingSingleSelectIntent {
  const choices: ThreadTodoPlacement[] = ["sibling", "sub_thread", "top_level"];
  const actions: MessagingSurfaceAction[] = [
    ...choices.map((placement, index) => ({
      id: "todo:config:set-placement",
      label: `${formatPlacementLabel(placement)}${placement === params.currentPlacement ? " (current)" : ""}`,
      fallbackText: String(index + 1),
      style: "secondary" as const,
      priority: 10 + index,
      value: { todoId: params.todo.id, placement },
    })),
    todoConfigBackAction(params.todo.id),
  ];
  const submode = todoSubmodeDelivery(params.binding, params.capabilityProfile);
  return {
    id: params.id,
    kind: "single_select",
    bindingId: params.binding.id,
    createdAt: params.createdAt,
    delivery: submode.delivery,
    targetSurface: submode.targetSurface,
    prompt: `Select thread placement for "${truncateTodoText(params.todo.title, 80)}"`,
    fallbackText: "Choose Sibling, Sub-thread, or Top-level, or tap Back.",
    choices: applyActionCapabilityLimits(actions, params.capabilityProfile),
  };
}

export function buildTodoFullAccessConfirmIntent(params: {
  id: string;
  binding: MessagingBindingRecord;
  todo: ThreadTodo;
  canDismiss: boolean;
  capabilityProfile?: MessagingCapabilityProfile;
  createdAt: number;
}): MessagingConfirmationIntent {
  const value = { todoId: params.todo.id };
  const actions: MessagingSurfaceAction[] = [
    {
      id: "todo:full-access:accept",
      label: "Yes",
      style: "primary",
      fallbackText: "yes",
      priority: 1,
      value,
    },
    ...(params.canDismiss
      ? [
          {
            id: "todo:full-access:dismiss",
            label: "Yes - and stop warning me",
            style: "primary" as const,
            fallbackText: "yes and stop warning me",
            priority: 2,
            value,
          },
        ]
      : []),
    {
      id: "todo:full-access:cancel",
      label: "Cancel",
      style: "secondary",
      fallbackText: "cancel",
      priority: 3,
      value,
    },
  ];

  const submode = todoSubmodeDelivery(params.binding, params.capabilityProfile);
  return {
    id: params.id,
    kind: "confirmation",
    bindingId: params.binding.id,
    createdAt: params.createdAt,
    delivery: submode.delivery,
    targetSurface: submode.targetSurface,
    title: "Enable Full Access?",
    body: [
      `To-do: ${params.todo.title}`,
      "Full Access allows network access and read/write access to almost all files on this machine.",
      "That means data can be exfiltrated unintentionally, or by malicious code the agent downloads and executes through a supply chain attack on npm, PyPI, Rust crates, Go modules, or a similar dependency source.",
    ].join("\n\n"),
    fallbackText: params.canDismiss
      ? "Reply Yes, Yes - and stop warning me, or Cancel."
      : "Reply Yes or Cancel.",
    actions: applyActionCapabilityLimits(actions, params.capabilityProfile),
  };
}

export function buildTodoStartingText(params: {
  startedTitle: string;
  otherStartingTitles?: readonly string[];
}): string {
  const lines = [`Starting thread: ${params.startedTitle}`];
  const others = (params.otherStartingTitles ?? []).filter(
    (title) => title.trim().length > 0,
  );
  if (others.length > 0) {
    const shown = others.slice(0, 3).map((title) => truncateTodoText(title, 60));
    const overflow = others.length > shown.length
      ? ` (+${others.length - shown.length} more)`
      : "";
    lines.push(`Also starting: ${shown.join(", ")}${overflow}`);
  }
  return lines.join("\n");
}

export function buildTodoStartingIntent(params: {
  id: string;
  binding: MessagingBindingRecord;
  createdAt: number;
  text: string;
  mode: "update" | "present";
  targetSurface?: MessagingBindingRecord["todoSurface"];
}): MessagingStatusIntent {
  return {
    id: params.id,
    kind: "status",
    bindingId: params.binding.id,
    createdAt: params.createdAt,
    delivery: params.mode === "update"
      ? {
          mode: "update",
          replaceMarkup: true,
          fallback: "fail",
        }
      : {
          mode: "present",
          fallback: "present_new",
        },
    targetSurface: params.mode === "update"
      ? (params.targetSurface ?? params.binding.todoSurface ?? params.binding.pinnedTodoSurface)
      : undefined,
    status: "working",
    text: params.text,
    actions: [],
  };
}

export function buildTodoRetiredIntent(params: {
  id: string;
  binding: MessagingBindingRecord;
  createdAt: number;
  text?: string;
  targetSurface?: MessagingBindingRecord["todoSurface"];
}): MessagingStatusIntent {
  return {
    id: params.id,
    kind: "status",
    bindingId: params.binding.id,
    createdAt: params.createdAt,
    delivery: {
      mode: "update",
      replaceMarkup: true,
      fallback: "fail",
    },
    targetSurface: params.targetSurface ?? params.binding.todoSurface ?? params.binding.pinnedTodoSurface,
    status: "idle",
    text: params.text ?? "To-dos: none ready for action.",
    actions: [],
  };
}

function todoSubmodeDelivery(
  binding: MessagingBindingRecord,
  capabilityProfile: MessagingCapabilityProfile | undefined,
): {
  delivery: MessagingSingleSelectIntent["delivery"];
  targetSurface: MessagingBindingRecord["todoSurface"];
} {
  const canEditInPlace = capabilityProfile?.text.supportsMessageEdit !== false;
  if (canEditInPlace && binding.todoSurface) {
    return {
      delivery: { mode: "update", replaceMarkup: true, fallback: "present_new" },
      targetSurface: binding.todoSurface,
    };
  }
  return {
    delivery: { mode: "present", fallback: "present_new" },
    targetSurface: undefined,
  };
}

function todoConfigBackAction(todoId: string): MessagingSurfaceAction {
  return {
    id: "todo:config:back",
    label: "Back",
    style: "secondary",
    fallbackText: "back",
    priority: 1,
    value: { todoId },
  };
}

function attachTodoIdToValue(
  value: MessagingJsonValue | undefined,
  todoId: string,
): MessagingJsonValue {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return { ...value, todoId };
  }
  return { todoId };
}

function todoActionKindLabel(action: ThreadTodoAction | undefined): string {
  if (!action) return "Reminder";
  switch (action.type) {
    case "start_thread":
      return "Start thread";
    case "send_message":
      return "Send message";
    case "merge_pull_request":
      return "Merge PR";
    case "start_review":
      return "Start review";
    case "add_forge_hands_off_rule":
      return "Hands-off rule";
    case "mark_dependency_done":
      return "Waiting on you";
  }
}

function appendTodoItemsLines(lines: string[], todo: ThreadTodo): void {
  const prerequisites = threadTodoPrerequisites(todo);
  const steps = threadTodoSteps(todo);
  const combined = [
    ...prerequisites.map((item) => ({
      checked: item.checked,
      prefix: "Prerequisite: ",
      text: item.text,
    })),
    ...steps.map((item) => ({
      checked: item.checked,
      prefix: "",
      text: item.text,
    })),
  ];
  if (combined.length === 0) return;
  const shown = combined.slice(0, TODO_ITEM_DISPLAY_LIMIT);
  for (const entry of shown) {
    const marker = entry.checked ? "[x]" : "[ ]";
    lines.push(
      `${marker} ${entry.prefix}${truncateTodoText(entry.text, TODO_ITEM_TEXT_DISPLAY_MAX)}`,
    );
  }
  if (combined.length > shown.length) {
    lines.push(`… +${combined.length - shown.length} more`);
  }
}

function formatWorkModeLabel(workMode: ThreadTodoWorkMode): string {
  return workMode === "worktree" ? "Worktree" : "Local";
}

function formatPlacementLabel(placement: ThreadTodoPlacement): string {
  switch (placement) {
    case "sibling":
      return "Sibling";
    case "sub_thread":
      return "Sub-thread";
    case "top_level":
      return "Top-level";
  }
}

function truncateTodoText(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}
