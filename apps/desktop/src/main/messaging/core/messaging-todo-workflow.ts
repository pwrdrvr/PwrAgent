import { applyActionCapabilityLimits } from "@pwragent/messaging-interface";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  codexSpeedOptions,
  selectedCodexSpeed,
  type CodexSpeed,
} from "@pwragent/shared/codex-speed";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { permissionForActionId, type MessagingPermissionId } from "@pwragent/shared/contracts/rbac";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";
import { displayedReasoningEffort, reasoningEffortsForModel } from "@pwragent/shared/model-defaults";
import {
  isThreadTodoPlacement,
  threadTodoBlockingItems,
  threadTodoSeenExecutionMode,
  threadTodoSeenNativeAccessMode,
  type ThreadTodo,
  type ThreadTodoMergeMethodPreferences,
  type ThreadTodosChangedEvent,
  type ThreadTodoStartedThread,
  type ThreadTodoWorkMode,
} from "@pwragent/shared/contracts/thread-todos";
import type { AppServerBackendKind, ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { StartReviewRequest } from "@pwragent/shared/contracts/agent";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import { findModelOption } from "@pwragent/shared/model-context-variant";
import type { MessagingActivityStorage } from "@pwragent/owner-core/messaging-activity-storage";
import type {
  MessagingBindingRecord,
  MessagingCapabilityProfile,
  MessagingDeliveryResult,
  MessagingInboundCallbackEvent,
  MessagingInboundEvent,
  MessagingPendingIntentRecord,
  MessagingSurfaceIntent,
  MessagingSurfaceRef,
} from "@pwragent/messaging-interface";
import { PerKeyAsyncLock } from "../../util/per-key-async-lock.js";
import type { MessagingBackendBridge } from "./messaging-adapter.js";
import {
  bindingMatchesFederationTarget,
  federationTargetForBinding,
  type MessagingControllerLogger,
  type MessagingDeliveryGuard,
} from "./messaging-backend-event-helpers";
import {
  isDefaultAgentRouteBinding,
  mergeRetiredBindingTodo,
  mergeUpdatedBindingTodoSurface,
} from "./messaging-binding-helpers";
import type {
  FullAccessEscalationContext,
  FullAccessWarningResolution,
  MessagingFullAccessControls,
} from "./messaging-callback-helpers";
import { readStringValue } from "./messaging-command-helpers";
import { buildConfirmationIntent, buildErrorIntent } from "./messaging-renderer.js";
import { isSameMessagingSurface } from "./messaging-callback-helpers.js";
import type { MessagingRequestSource, MessagingStoreLike } from "./messaging-storage";
import {
  buildTodoAccessPickerIntent,
  buildTodoFullAccessConfirmIntent,
  buildTodoMachinePickerIntent,
  buildTodoModelPickerIntent,
  buildTodoNavigatorIntent,
  buildTodoPlacementPickerIntent,
  buildTodoProviderPickerIntent,
  buildTodoReasoningPickerIntent,
  buildTodoRetiredIntent,
  buildTodoSpeedPickerIntent,
  buildTodoStartingIntent,
  buildTodoStartingText,
  buildTodoWorkModePickerIntent,
  createEmptyTodoNavigatorState,
  filterActionableTodos,
  reconcileTodoNavigatorSelection,
  resolveEffectiveTodoStartConfig,
  resolveTodoCallbackTarget,
  selectTodoInNavigator,
  startingLaunchesList,
  stepTodoNavigator,
  updateTodoNavigatorDraft,
  type MessagingResolvedTodoStartConfig,
  type MessagingTodoCompletedLaunchSummary,
  type MessagingTodoLaunchRecord,
  type MessagingTodoMachineTarget,
  type MessagingTodoNavigatorState,
} from "./messaging-todo-navigator.js";

export type MessagingTodoChildAttachmentResult =
  | {
      attached: true;
      conversationKind: string;
      conversationTitle?: string;
      conversationId: string;
    }
  | {
      attached: false;
      reason?: string;
    };

export interface MessagingTodoWorkflowHost {
  readonly filterBindingsForChannel: (
    bindings: MessagingBindingRecord[],
  ) => MessagingBindingRecord[];
  readonly deliver: (
    intent: MessagingSurfaceIntent,
    binding?: MessagingBindingRecord,
    event?: MessagingInboundEvent,
    guard?: MessagingDeliveryGuard,
  ) => Promise<MessagingDeliveryResult>;
  readonly storePendingIntent: (
    intent: MessagingSurfaceIntent,
    binding: MessagingBindingRecord | undefined,
    event: MessagingInboundEvent,
  ) => Promise<MessagingPendingIntentRecord>;
  readonly newIntentId: (prefix: string) => string;
  readonly getBackendSummary: (
    backend: AppServerBackendKind,
    federationTarget?: FederationTarget,
  ) => Promise<BackendSummary | undefined>;
  readonly requirePermission: (
    event: MessagingInboundEvent,
    permission: MessagingPermissionId,
    auditAction: string,
    opts?: { notify?: boolean },
  ) => Promise<boolean>;
  readonly actorHasPermission: (
    event: MessagingInboundEvent,
    permission: MessagingPermissionId,
  ) => boolean;
  readonly requireRemoteScope: (
    event: MessagingInboundEvent,
    target: FederationTarget | undefined,
    auditAction: string,
    opts?: { notify?: boolean },
  ) => Promise<boolean>;
  readonly requireRemoteScopeForBinding: (
    event: MessagingInboundEvent,
    binding: MessagingBindingRecord | undefined,
    auditAction: string,
    opts?: { notify?: boolean },
  ) => Promise<boolean>;
  readonly rememberHumanMessagingSource: (
    binding: MessagingBindingRecord,
    event: MessagingInboundEvent,
  ) => MessagingRequestSource | undefined;
  readonly resolveFullAccessControls: () =>
    | MessagingFullAccessControls
    | Promise<MessagingFullAccessControls>;
  readonly resolveFullAccessWarning: (
    controls: MessagingFullAccessControls,
    event: MessagingInboundEvent,
  ) => Promise<FullAccessWarningResolution>;
  readonly deliverFullAccessPolicyError: (
    binding: MessagingBindingRecord | undefined,
    event: MessagingInboundEvent | undefined,
    body: string,
  ) => Promise<void>;
  readonly recordFullAccessPolicyViolation: (
    context: FullAccessEscalationContext,
    event: MessagingInboundEvent,
  ) => Promise<void>;
  readonly presentReviewPicker: (
    binding: MessagingBindingRecord,
    event: MessagingInboundEvent,
    options?: { pullRequest?: string; todoId?: string; targetSurface?: MessagingSurfaceRef },
  ) => Promise<MessagingPendingIntentRecord | undefined>;
  readonly attachStartedThreadToChildConversation: (params: {
    binding: MessagingBindingRecord;
    event: MessagingInboundEvent;
    startedThread: ThreadTodoStartedThread;
    title: string;
    localInstanceId?: string;
  }) => Promise<MessagingTodoChildAttachmentResult>;
  readonly desktopActivityLog: () => MessagingActivityStorage | undefined;
}

export interface MessagingTodoWorkflowContext {
  readonly store: Pick<
    MessagingStoreLike,
    | "deletePendingIntent"
    | "findActiveBindingForChannel"
    | "findActiveBindings"
    | "findActiveBindingsForThread"
    | "findActivePendingIntentForChannel"
    | "getBinding"
    | "getPendingIntent"
    | "upsertBinding"
    | "upsertPendingIntent"
  >;
  readonly backend: Pick<
    MessagingBackendBridge,
    | "listBackends"
    | "createScheduledThreadAction"
    | "listScheduledThreadActions"
    | "listThreadTodos"
    | "listTodoMachineTargets"
    | "resolveThreadTodo"
    | "runThreadTodoAction"
    | "setThreadTodoAccess"
    | "setThreadTodoItemChecked"
  >;
  readonly capabilityProfile: MessagingCapabilityProfile;
  readonly now: () => number;
  readonly logger: MessagingControllerLogger;
  readonly host: () => MessagingTodoWorkflowHost;
}

class TodoOwnerReadUnavailable extends Error {}

type TodoNavigatorSyncOptions = {
  automatic: boolean;
  event?: MessagingInboundEvent;
  finishedReviewPickerId?: string;
};
type TodoReviewRestore = "restored" | "superseded" | "unavailable";

export class MessagingTodoWorkflow {
  private readonly renderLock = new PerKeyAsyncLock();
  private readonly stateByBindingId = new Map<string, MessagingTodoNavigatorState>();
  private readonly openCountByBindingId = new Map<string, number>();
  private readonly inFlightAutoSync = new Set<string>();
  private readonly queuedAutoSync = new Set<string>();
  private readonly inFlightDispatches = new Set<string>();
  private readonly admittingReviewBindings = new Set<string>();
  private readonly launchesByBindingId = new Map<string, Map<string, MessagingTodoLaunchRecord>>();
  private readonly recentCompletedByBindingId = new Map<string, MessagingTodoCompletedLaunchSummary[]>();
  private readonly inFlightLaunchPromises = new Set<Promise<void>>();
  private readonly pendingUnpinsByBindingId = new Map<string, Map<string, MessagingSurfaceRef>>();

  constructor(private readonly context: MessagingTodoWorkflowContext) {}

  async waitForInFlightDispatches(): Promise<void> {
    while (this.inFlightLaunchPromises.size > 0) {
      await Promise.allSettled([...this.inFlightLaunchPromises]);
    }
  }

  async readOpenTodoCount(binding: MessagingBindingRecord): Promise<number> {
    if (!this.context.backend.listThreadTodos) return 0;
    const cached = this.openCountByBindingId.get(binding.id);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const response = await this.listOpenTodosForBinding(binding);
      const actionable = filterActionableTodos(
        response.todos,
        this.launchesByBindingId.get(binding.id),
      );
      this.openCountByBindingId.set(binding.id, actionable.length);
      return actionable.length;
    } catch {
      return 0;
    }
  }

  async handleThreadTodosChanged(event: ThreadTodosChangedEvent): Promise<void> {
    if (event.viewerOnly) return;
    if (!this.context.backend.listThreadTodos) return;
    const isTargeted = Boolean(event.backend && event.threadId);
    const rawBindings = isTargeted
      ? await this.context.store.findActiveBindingsForThread({
          backend: event.backend!,
          threadId: event.threadId!,
        })
      : await this.context.store.findActiveBindings();
    const matchingBindings = this.context.host()
      .filterBindingsForChannel(rawBindings)
      .filter(
        (binding) =>
          !isDefaultAgentRouteBinding(binding)
          && bindingMatchesFederationTarget(binding, event.federationTarget),
      );
    for (const binding of matchingBindings) {
      this.openCountByBindingId.delete(binding.id);
    }
    // Untargeted invalidations (e.g. provider thread refresh) only re-sync
    // bindings that already have a live navigator surface so unrelated bindings
    // across a large profile never trigger an O(B) API storm.
    const bindingsToSync = isTargeted
      ? matchingBindings
      : matchingBindings.filter(
          (binding) => Boolean(binding.todoSurface || binding.pinnedTodoSurface),
        );
    await Promise.all(
      bindingsToSync.map((binding) => this.scheduleCoalescedAutoSync(binding)),
    );
  }

  private async scheduleCoalescedAutoSync(binding: MessagingBindingRecord): Promise<void> {
    if (this.inFlightAutoSync.has(binding.id)) {
      this.queuedAutoSync.add(binding.id);
      return;
    }
    this.inFlightAutoSync.add(binding.id);
    try {
      let current = binding;
      for (;;) {
        this.queuedAutoSync.delete(current.id);
        try {
          await this.syncBindingNavigator(current, { automatic: true });
        } catch (error) {
          this.context.logger.debug?.("messaging todo navigator sync failed", {
            bindingId: current.id,
            error: error instanceof Error ? error.message : String(error),
            threadId: current.threadId,
          });
        }
        if (!this.queuedAutoSync.has(current.id)) {
          break;
        }
        const refreshed = await this.context.store.getBinding(current.id);
        if (!refreshed || refreshed.revokedAt) {
          this.queuedAutoSync.delete(current.id);
          break;
        }
        current = refreshed;
      }
    } finally {
      this.inFlightAutoSync.delete(binding.id);
    }
  }

  async presentTodosCommand(event: MessagingInboundEvent): Promise<void> {
    const binding = await this.context.store.findActiveBindingForChannel(
      event.channel,
    );
    if (!binding) {
      await this.context.host().deliver(
        buildConfirmationIntent({
          id: this.context.host().newIntentId("todos-unbound"),
          capabilityProfile: this.context.capabilityProfile,
          createdAt: this.context.now(),
          title: "No thread bound",
          body: "Use /resume to choose a PwrAgent thread before viewing to-dos.",
          actions: [
            {
              id: "command:resume",
              label: "Resume",
              style: "primary",
              fallbackText: "/resume",
            },
          ],
        }),
        undefined,
        event,
      );
      return;
    }
    if (!this.context.backend.listThreadTodos) {
      await this.context.host().deliver(
        buildErrorIntent({
          id: this.context.host().newIntentId("todos-unavailable"),
          createdAt: this.context.now(),
          title: "To-dos unavailable",
          body: "This runtime does not expose thread to-dos over messaging.",
          recoverable: true,
        }),
        binding,
        event,
      );
      return;
    }

    await this.renderLock.run(binding.id, async () => {
      const currentBinding = (await this.context.store.getBinding(binding.id)) ?? binding;
      if (currentBinding.revokedAt) return;
      await this.flushPendingUnpinsUnlocked(currentBinding, event);
      const { todos, mergeMethods } = await this.listOpenTodosForBinding(currentBinding);
      this.pruneCompletedLaunchStates(currentBinding.id, todos);
      const launches = this.launchesByBindingId.get(currentBinding.id);
      const actionable = filterActionableTodos(todos, launches);
      const starting = startingLaunchesList(launches);
      this.openCountByBindingId.set(currentBinding.id, actionable.length);
      if (actionable.length === 0) {
        if (currentBinding.todoSurface || currentBinding.pinnedTodoSurface) {
          const startingText = this.buildActiveStartingRetirementText(starting);
          await this.retireBindingTodoUnlocked(
            currentBinding,
            event,
            startingText,
            startingText ? { startingMode: true, fallbackOnEditFailure: false } : undefined,
          );
        }
        this.resetNavigatorSelectionPreservingDrafts(currentBinding.id, launches);
        if (starting.length > 0) {
          await this.context.host().deliver(
            buildConfirmationIntent({
              id: this.context.host().newIntentId("todos-starting"),
              capabilityProfile: this.context.capabilityProfile,
              createdAt: this.context.now(),
              title: starting.length === 1 ? "Starting thread" : `Starting threads (${starting.length})`,
              body: starting.map((entry) => `Starting thread: ${entry.title}`).join("\n"),
            }),
            currentBinding,
            event,
          );
          return;
        }
        await this.context.host().deliver(
          buildConfirmationIntent({
            id: this.context.host().newIntentId("todos-empty"),
            capabilityProfile: this.context.capabilityProfile,
            createdAt: this.context.now(),
            title: "No actionable to-dos",
            body: "This thread has no to-do cards ready for action.",
          }),
          currentBinding,
          event,
        );
        return;
      }

      await this.clearActivePendingIntent(currentBinding.id);
      const retired = currentBinding.todoSurface || currentBinding.pinnedTodoSurface
        ? await this.retireBindingTodoUnlocked(currentBinding, event, "To-dos: moved below.")
        : currentBinding;
      const nextState = {
        ...reconcileTodoNavigatorSelection(
          this.getNavigatorState(retired.id),
          actionable,
          this.startingTodoIds(retired.id),
        ),
        activeSubmode: undefined,
        activePendingIntentId: undefined,
        lastRenderedFingerprint: undefined,
      };
      this.stateByBindingId.set(retired.id, nextState);
      await this.renderNavigatorUnlocked({
        binding: retired,
        event,
        todos: actionable,
        mergeMethods,
        state: nextState,
        automatic: false,
      });
    }).catch((error: unknown) => this.reportUnavailableTodoRead(binding, event, error));
  }

  async retireBindingTodo(
    binding: MessagingBindingRecord,
    event?: MessagingInboundEvent,
  ): Promise<MessagingBindingRecord> {
    return await this.renderLock.run(binding.id, async () => {
      const latest = (await this.context.store.getBinding(binding.id)) ?? binding;
      await this.clearActivePendingIntent(latest.id);
      this.stateByBindingId.delete(latest.id);
      this.openCountByBindingId.delete(latest.id);
      this.recentCompletedByBindingId.delete(latest.id);
      this.launchesByBindingId.delete(latest.id);
      const retired = latest.todoSurface || latest.pinnedTodoSurface
        ? await this.retireBindingTodoUnlocked(latest, event, undefined, { finalRetirement: true })
        : latest;
      await this.flushPendingUnpinsUnlocked(retired, event);
      this.pendingUnpinsByBindingId.delete(latest.id);
      return retired;
    });
  }

  async handleTodoCallback(
    event: MessagingInboundCallbackEvent,
    actionId: string,
  ): Promise<void> {
    const requiredPermission = permissionForActionId(actionId);
    if (
      requiredPermission
      && !(await this.context.host().requirePermission(
        event,
        requiredPermission,
        actionId,
      ))
    ) {
      return;
    }

    const binding = await this.context.store.findActiveBindingForChannel(
      event.channel,
    );
    if (
      !(await this.context.host().requireRemoteScopeForBinding(
        event,
        binding,
        `${actionId}:remote-instance`,
      ))
    ) {
      return;
    }
    if (!binding) {
      await this.context.host().deliver(
        buildErrorIntent({
          id: this.context.host().newIntentId("todo-expired"),
          createdAt: this.context.now(),
          title: "To-do action expired",
          body: "No active thread is bound to this conversation. Use /resume first.",
          recoverable: true,
        }),
        undefined,
        event,
      );
      return;
    }
    this.context.host().rememberHumanMessagingSource(binding, event);
    await this.handleBoundTodoCallback(binding, event, actionId)
      .catch((error: unknown) => this.reportUnavailableTodoRead(binding, event, error));
  }

  private async handleBoundTodoCallback(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    actionId: string,
  ): Promise<void> {
    if (await this.hasActiveReviewPicker(binding.id)) return;

    if (
      actionId === "todo:refresh"
      || actionId === "todo:back"
      || actionId === "todo:config:back"
    ) {
      await this.handleNavigationAction(binding, event, "refresh");
      return;
    }
    if (actionId === "todo:blockers" || actionId === "todo:item:complete") {
      await this.handleBlockerCallback(binding, event, actionId === "todo:item:complete");
      return;
    }
    if (actionId === "todo:prev") {
      await this.handleNavigationAction(binding, event, "prev");
      return;
    }
    if (actionId === "todo:next") {
      await this.handleNavigationAction(binding, event, "next");
      return;
    }
    if (actionId === "todo:dismiss" || actionId === "todo:done") {
      await this.handleLifecycleAction(
        binding,
        event,
        actionId === "todo:dismiss" ? "dismissed" : "done",
      );
      return;
    }
    if (actionId.startsWith("todo:config:")) {
      await this.handleConfigCallback(binding, event, actionId);
      return;
    }
    if (actionId.startsWith("todo:full-access:")) {
      await this.handleFullAccessCallback(binding, event, actionId);
      return;
    }
    if (actionId === "todo:reconcile:start_thread") {
      await this.handleReconcileStartCallback(binding, event);
      return;
    }
    if (actionId.startsWith("todo:dispatch:")) {
      await this.handleDispatchCallback(binding, event, actionId);
      return;
    }
  }

  private async syncBindingNavigator(
    binding: MessagingBindingRecord,
    options: TodoNavigatorSyncOptions,
  ): Promise<TodoReviewRestore | undefined> {
    return await this.renderLock.run(binding.id, async () => {
      const currentBinding = await this.context.store.getBinding(binding.id);
      if (!currentBinding || currentBinding.revokedAt) {
        await this.clearActivePendingIntent(binding.id);
        this.clearRevokedBindingState(binding.id);
        return;
      }
      // The scheduler can publish while create() is still deciding whether
      // admission succeeds. The submitting callback owns the picker then.
      if (options.automatic && this.admittingReviewBindings.has(binding.id)) return;
      if (options.finishedReviewPickerId) {
        // A replacement picker can finish rendering while cleanup waits here.
        const state = this.getNavigatorState(binding.id);
        if (state.activePendingIntentId && state.activePendingIntentId !== options.finishedReviewPickerId) return "superseded";
        this.stateByBindingId.set(binding.id, {
          ...state, activePendingIntentId: undefined, activeSubmode: undefined, lastRenderedFingerprint: undefined,
        });
      }
      await this.flushPendingUnpinsUnlocked(currentBinding, options.event);
      let todos: ThreadTodo[];
      let mergeMethods: ThreadTodoMergeMethodPreferences | undefined;
      try {
        const listed = await this.listOpenTodosForBinding(currentBinding);
        todos = listed.todos;
        mergeMethods = listed.mergeMethods;
        this.pruneCompletedLaunchStates(currentBinding.id, todos);
      } catch (error) {
        // When the card owner is temporarily unreachable after an uncertain
        // start, still render any held `unknown`-outcome cards so the operator
        // gets a `Check status` reconcile control instead of losing the card.
        const unknownSnapshots = this.unknownLaunchSnapshots(currentBinding.id);
        if (unknownSnapshots.length === 0) {
          throw error;
        }
        todos = unknownSnapshots;
        mergeMethods = undefined;
      }
      const launches = this.launchesByBindingId.get(currentBinding.id);
      const actionable = filterActionableTodos(todos, launches);
      const starting = startingLaunchesList(launches);
      this.openCountByBindingId.set(currentBinding.id, actionable.length);
      if (actionable.length === 0) {
        await this.clearActivePendingIntent(currentBinding.id);
        this.resetNavigatorSelectionPreservingDrafts(currentBinding.id, launches);
        if (starting.length === 0) {
          this.recentCompletedByBindingId.delete(currentBinding.id);
        }
        if (currentBinding.todoSurface || currentBinding.pinnedTodoSurface) {
          const startingText = this.buildActiveStartingRetirementText(starting);
          const retired = await this.retireBindingTodoUnlocked(
            currentBinding,
            options.event,
            startingText,
            startingText ? { startingMode: true, fallbackOnEditFailure: false } : undefined,
          );
          if (options.finishedReviewPickerId && (retired.todoSurface || retired.pinnedTodoSurface)) return "unavailable";
        }
        return "restored";
      }

      const previousState = this.getNavigatorState(currentBinding.id);
      const nextState = reconcileTodoNavigatorSelection(
        previousState,
        actionable,
        this.startingTodoIds(currentBinding.id),
      );
      if (previousState.activePendingIntentId && !nextState.activePendingIntentId) {
        await this.clearActivePendingIntent(currentBinding.id);
      }
      this.stateByBindingId.set(currentBinding.id, nextState);

      if (options.automatic && nextState.activeSubmode) {
        this.context.logger.debug?.(
          "messaging deferred automatic todo refresh during active submode",
          { bindingId: currentBinding.id, threadId: currentBinding.threadId },
        );
        return;
      }

      // On platforms without in-place message edits (e.g. LINE), post once when
      // a navigator first appears, then avoid spamming new messages on every
      // background todo update; explicit user interactions always render fresh.
      if (
        options.automatic
        && this.context.capabilityProfile.text.supportsMessageEdit === false
        && (currentBinding.todoSurface || currentBinding.pinnedTodoSurface)
      ) {
        return;
      }

      await this.renderNavigatorUnlocked({
        binding: currentBinding,
        event: options.event,
        todos: actionable,
        mergeMethods,
        state: nextState,
        automatic: options.automatic,
      });
      return this.getNavigatorState(currentBinding.id).lastRenderedFingerprint ? "restored" : "unavailable";
    });
  }

  private async handleNavigationAction(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    mode: "refresh" | "prev" | "next",
  ): Promise<void> {
    await this.renderLock.run(binding.id, async () => {
      const currentBinding = (await this.context.store.getBinding(binding.id)) ?? binding;
      if (currentBinding.revokedAt) return;
      if (await this.hasActiveReviewPicker(binding.id)) return;
      await this.flushPendingUnpinsUnlocked(currentBinding, event);
      const { todos, mergeMethods } = await this.listOpenTodosForBinding(currentBinding);
      this.pruneCompletedLaunchStates(currentBinding.id, todos);
      const launches = this.launchesByBindingId.get(currentBinding.id);
      const actionable = filterActionableTodos(todos, launches);
      const starting = startingLaunchesList(launches);
      this.openCountByBindingId.set(currentBinding.id, actionable.length);
      if (actionable.length === 0) {
        this.resetNavigatorSelectionPreservingDrafts(currentBinding.id, launches);
        if (currentBinding.todoSurface || currentBinding.pinnedTodoSurface) {
          const startingText = this.buildActiveStartingRetirementText(starting);
          await this.retireBindingTodoUnlocked(
            currentBinding,
            event,
            startingText,
            startingText ? { startingMode: true, fallbackOnEditFailure: false } : undefined,
          );
        }
        if (starting.length === 0) {
          await this.deliverStaleTodoNotice(currentBinding, event);
        }
        return;
      }
      await this.clearActivePendingIntent(currentBinding.id);
      const currentState = this.getNavigatorState(currentBinding.id);
      const callbackTodoId = readStringValue(event.value, "todoId");
      const startingIds = this.startingTodoIds(currentBinding.id);
      let anchoredState = callbackTodoId
        ? selectTodoInNavigator(currentState, actionable, callbackTodoId, startingIds)
        : reconcileTodoNavigatorSelection(
            currentState,
            actionable,
            startingIds,
          );
      if (mode === "prev" || mode === "next") {
        anchoredState = stepTodoNavigator(anchoredState, actionable, mode, startingIds);
      } else {
        anchoredState = { ...anchoredState, activeSubmode: undefined };
      }
      anchoredState = {
        ...anchoredState,
        activePendingIntentId: undefined,
        lastRenderedFingerprint: undefined,
      };
      this.stateByBindingId.set(currentBinding.id, anchoredState);
      await this.renderNavigatorUnlocked({
        binding: currentBinding,
        event,
        todos: actionable,
        mergeMethods,
        state: anchoredState,
        automatic: false,
      });
    });
  }

  private async handleBlockerCallback(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    complete: boolean,
  ): Promise<void> {
    const todoId = readStringValue(event.value, "todoId");
    if (todoId && ["starting", "unknown"].includes(this.getLaunchRecord(binding.id, todoId)?.status ?? "")) {
      await this.returnFromBlockerView(binding, event);
      return;
    }
    const { todos } = await this.listOpenTodosForBinding(binding);
    // The owner read may outlive an unbind or conversation rebind.
    if (await this.isBindingRevoked(binding.id)) {
      this.clearRevokedBindingState(binding.id);
      return;
    }
    const target = resolveTodoCallbackTarget(todos, todoId);
    if (target.stale) {
      await this.deliverStaleTodoNotice(binding, event);
      await this.returnFromBlockerView(binding, event);
      return;
    }
    const { todo } = target;
    const blocking = threadTodoBlockingItems(todo);
    const itemId = readStringValue(event.value, "itemId");
    const item = blocking.find((entry) => entry.id === itemId) ?? blocking[0];
    if (complete) {
      // Acknowledge exactly the requirement shown, never a replacement or an
      // automatically selected next blocker. Starting remains a separate action.
      if (!item || item.id !== itemId || !item.prerequisite
        || todo.action?.type !== "start_thread"
        || readStringValue(event.value, "seenText") !== item.text
        || readStringValue(event.value, "seenUpdatedAt") !== String(todo.updatedAt)) {
        await this.deliverStaleTodoNotice(binding, event);
      } else if (!this.context.backend.setThreadTodoItemChecked) {
        await this.deliverTodoActionError(binding, event, "Complete this prerequisite in the desktop To-dos panel, then Refresh.");
      } else {
        const federationTarget = federationTargetForBinding(binding);
        try {
          await this.context.backend.setThreadTodoItemChecked({
            id: todo.id, itemId: item.id, checked: true,
            prerequisiteAcknowledgement: { text: item.text, updatedAt: todo.updatedAt },
            ...(federationTarget?.scope === "remote" ? { federationTarget } : {}),
          });
          this.recordTodoAudit({ binding, event, todo, action: "todo:item:complete",
            summary: `Acknowledged completed prerequisite for to-do: ${todo.title}` });
        } catch (error) {
          await this.deliverTodoActionError(binding, event, error instanceof Error ? error.message : String(error));
        }
      }
      await this.returnFromBlockerView(binding, event);
      return;
    }
    if (!item) {
      await this.returnFromBlockerView(binding, event);
      return;
    }
    const eligible = todo.action?.type === "start_thread" && item.prerequisite
      && Boolean(this.context.backend.setThreadTodoItemChecked);
    const next = blocking[(blocking.indexOf(item) + 1) % blocking.length]!;
    const canEditInPlace = this.context.capabilityProfile.text.supportsMessageEdit !== false;
    await this.deliverSubmodeLocked(binding, event, todo.id, "blockers", (current) => ({
      id: this.context.host().newIntentId("todo-blocker"), kind: "status",
      bindingId: current.id, createdAt: this.context.now(), status: "idle",
      text: [
        `Blocker ${blocking.indexOf(item) + 1} of ${blocking.length}: ${todo.title}`,
        item.text,
        eligible
          ? "Complete this requirement first. Acknowledge only after you have completed it. This does not start the thread."
          : "Complete this requirement in the desktop To-dos panel, then Refresh.",
      ].join("\n\n"),
      delivery: canEditInPlace
        ? { mode: current.todoSurface ? "update" : "present", fallback: "present_new", replaceMarkup: true }
        : { mode: "present", fallback: "present_new" },
      targetSurface: canEditInPlace ? current.todoSurface : undefined,
      actions: applyActionCapabilityLimits([
        ...(eligible ? [{ id: "todo:item:complete", label: "I completed this prerequisite",
          style: "primary" as const, priority: 1,
          value: { todoId: todo.id, itemId: item.id, seenText: item.text, seenUpdatedAt: String(todo.updatedAt) } }] : []),
        ...(blocking.length > 1 ? [{ id: "todo:blockers", label: "Next blocker",
          priority: 2, value: { todoId: todo.id, itemId: next.id } }] : []),
        { id: "todo:refresh", label: "Back / Refresh", priority: 3, value: { todoId: todo.id } },
      ], this.context.capabilityProfile),
    }));
  }

  private async returnFromBlockerView(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
  ): Promise<void> {
    await this.renderLock.run(binding.id, async () => {
      if (this.getNavigatorState(binding.id).activeSubmode !== "blockers") return;
      await this.clearActivePendingIntent(binding.id);
      this.stateByBindingId.set(binding.id, {
        ...this.getNavigatorState(binding.id),
        activeSubmode: undefined,
        lastRenderedFingerprint: undefined,
      });
    });
    await this.syncBindingNavigator(binding, { automatic: false, event });
  }

  private async handleLifecycleAction(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    status: "dismissed" | "done",
  ): Promise<void> {
    if (!this.context.backend.resolveThreadTodo) {
      await this.deliverTodoActionError(
        binding,
        event,
        "Resolving to-do cards is not available on this runtime.",
      );
      return;
    }
    const callbackTodoId = readStringValue(event.value, "todoId");
    if (callbackTodoId && this.getLaunchRecord(binding.id, callbackTodoId)?.status === "starting") {
      return;
    }
    const { todos } = await this.listOpenTodosForBinding(binding);
    const resolvedTarget = resolveTodoCallbackTarget(todos, callbackTodoId);
    if (resolvedTarget.stale) {
      await this.deliverStaleTodoNotice(binding, event);
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }
    const { todo } = resolvedTarget;
    if (status === "done") {
      const blocking = threadTodoBlockingItems(todo);
      if (blocking.length > 0) {
        await this.deliverTodoActionError(
          binding,
          event,
          `Cannot mark "${todo.title}" done while ${blocking.length} blocking ${
            blocking.length === 1 ? "item remains" : "items remain"
          } unchecked.`,
        );
        return;
      }
    }

    try {
      const federationTarget = federationTargetForBinding(binding);
      await this.context.backend.resolveThreadTodo({
        id: todo.id,
        status,
        ...(federationTarget?.scope === "remote" ? { federationTarget } : {}),
      });
      this.deleteLaunchRecord(binding.id, todo.id);
      this.recordTodoAudit({
        binding,
        event,
        todo,
        action: status === "dismissed" ? "todo:dismiss" : "todo:done",
        summary: status === "dismissed"
          ? `Dismissed to-do: ${todo.title}`
          : `Marked to-do done: ${todo.title}`,
      });
      await this.syncBindingNavigator(binding, { automatic: false, event });
    } catch (error) {
      await this.deliverTodoActionError(
        binding,
        event,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async handleConfigCallback(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    actionId: string,
  ): Promise<void> {
    const callbackTodoId = readStringValue(event.value, "todoId");
    const activeLaunch = callbackTodoId
      ? this.getLaunchRecord(binding.id, callbackTodoId)
      : undefined;
    if (activeLaunch?.status === "starting") {
      return;
    }
    if (activeLaunch?.status === "unknown") {
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }
    const { todos } = await this.listOpenTodosForBinding(binding);
    const target = resolveTodoCallbackTarget(todos, callbackTodoId);
    if (target.stale || target.todo.action?.type !== "start_thread") {
      await this.deliverStaleTodoNotice(binding, event);
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }
    const { todo } = target;

    if (actionId === "todo:config:provider") {
      await this.presentProviderPicker(binding, event, todo);
      return;
    }
    if (actionId === "todo:config:set-provider") {
      const nextBackend = readStringValue(event.value, "backend");
      if (!nextBackend || !isAppServerBackendKind(nextBackend)) {
        await this.deliverTodoActionError(binding, event, "Invalid provider selection.");
        return;
      }
      const startConfig = this.startConfigFor(binding, todo);
      const availableBackends = await this.listAvailableBackends(
        this.targetFederationTargetFor(binding, startConfig),
      );
      if (
        availableBackends.length > 0
        && !availableBackends.some((candidate) => candidate.kind === nextBackend)
      ) {
        await this.deliverTodoActionError(binding, event, "Selected provider is unavailable.");
        return;
      }
      await this.applyDraftAndRender(binding, event, todo.id, {
        backend: nextBackend,
        model: undefined,
        reasoningEffort: undefined,
        speed: undefined,
      });
      return;
    }
    if (actionId === "todo:config:model" || actionId.startsWith("todo:config:model:")) {
      await this.presentModelPicker(binding, event, todo);
      return;
    }
    if (actionId === "todo:config:set-model") {
      const model = readStringValue(event.value, "model");
      if (!model) {
        await this.deliverTodoActionError(binding, event, "Invalid model selection.");
        return;
      }
      const baseConfig = this.startConfigFor(binding, todo);
      const summary = await this.destinationSummaryFor(binding, baseConfig);
      const startConfig = this.startConfigFor(binding, todo, summary);
      const modelOption = findModelOption(summary?.launchpadOptions?.models ?? [], model);
      const efforts = reasoningEffortsForModel(summary?.launchpadOptions, modelOption);
      const nextEffort = startConfig.reasoningEffort
        && (efforts.length === 0 || efforts.includes(startConfig.reasoningEffort))
        ? startConfig.reasoningEffort
        : undefined;
      const allowedSpeeds = startConfig.backend === "codex"
        ? codexSpeedOptions(modelOption, summary?.codexFastAllowed !== false)
            .filter((candidate) => !(startConfig.otherMachine && candidate === "ultrafast"))
        : [];
      const inheritedSpeed = startConfig.backend === todo.backend && todo.dispatchDefaults?.threadSpeed
        ? selectedCodexSpeed(todo.dispatchDefaults.threadSpeed)
        : undefined;
      const nextSpeed = startConfig.speed && allowedSpeeds.includes(startConfig.speed)
        ? startConfig.speed
        : inheritedSpeed && inheritedSpeed !== "standard"
          ? "standard"
          : undefined;
      await this.applyDraftAndRender(binding, event, todo.id, {
        model,
        reasoningEffort: nextEffort,
        speed: nextSpeed,
      });
      return;
    }
    if (actionId === "todo:config:reasoning") {
      await this.presentReasoningPicker(binding, event, todo);
      return;
    }
    if (actionId === "todo:config:set-reasoning") {
      const reasoningEffort = readStringValue(event.value, "reasoningEffort");
      if (!reasoningEffort) {
        await this.deliverTodoActionError(binding, event, "Invalid reasoning selection.");
        return;
      }
      await this.applyDraftAndRender(binding, event, todo.id, {
        reasoningEffort,
      });
      return;
    }
    if (actionId === "todo:config:speed") {
      await this.presentSpeedPicker(binding, event, todo);
      return;
    }
    if (actionId === "todo:config:set-speed") {
      const speed = readStringValue(event.value, "speed");
      if (speed !== "standard" && speed !== "fast" && speed !== "ultrafast") {
        await this.deliverTodoActionError(binding, event, "Invalid speed selection.");
        return;
      }
      await this.applyDraftAndRender(binding, event, todo.id, {
        speed,
      });
      return;
    }
    if (actionId === "todo:config:machine") {
      await this.presentMachinePicker(binding, event, todo);
      return;
    }
    if (actionId === "todo:config:set-machine") {
      const instanceId = readStringValue(event.value, "instanceId");
      const rawIsLocal = event.value && typeof event.value === "object" && !Array.isArray(event.value)
        ? event.value.isLocal
        : undefined;
      const isLocal = typeof rawIsLocal === "boolean" ? rawIsLocal : !instanceId;
      const instanceLabel = readStringValue(event.value, "instanceLabel")
        ?? (isLocal ? "This machine" : (instanceId ?? "This machine"));
      if (
        !isLocal
        && instanceId
        && !(await this.context.host().requireRemoteScope(
          event,
          { scope: "remote", instanceId },
          "todo:config:set-machine:remote-instance",
        ))
      ) {
        return;
      }
      const ownerInstanceId = binding.federatedThread?.target.scope === "remote"
        ? binding.federatedThread.target.instanceId
        : undefined;
      const targetIsOwner = ownerInstanceId
        ? !isLocal && instanceId === ownerInstanceId
        : isLocal;
      const otherMachine = !targetIsOwner;
      const startConfig = this.startConfigFor(binding, todo);
      const inheritedSpeed = startConfig.backend === todo.backend && todo.dispatchDefaults?.threadSpeed
        ? selectedCodexSpeed(todo.dispatchDefaults.threadSpeed)
        : undefined;
      const nextSpeed = otherMachine && startConfig.speed === "ultrafast"
        ? (inheritedSpeed && inheritedSpeed !== "standard" ? "standard" : undefined)
        : startConfig.speed;
      const patch: Partial<MessagingTodoNavigatorState["draftsByTodoId"][string]> = {
        machineSelection: {
          isLocal,
          ...(instanceId ? { instanceId } : {}),
          instanceLabel,
        },
        instanceId,
        instanceLabel,
        speed: nextSpeed,
        // Targeting another machine forces top_level; returning to the owning
        // machine clears the forced override so the card's placement is restored.
        placement: otherMachine ? "top_level" : undefined,
      };
      await this.applyDraftAndRender(binding, event, todo.id, patch);
      return;
    }
    if (actionId === "todo:config:access") {
      await this.presentAccessPicker(binding, event, todo);
      return;
    }
    if (actionId === "todo:config:set-access") {
      const mode = readStringValue(event.value, "executionMode");
      if (!mode || !isThreadExecutionMode(mode)) {
        await this.deliverTodoActionError(binding, event, "Invalid access selection.");
        return;
      }
      const baseConfig = this.startConfigFor(binding, todo);
      const summary = await this.destinationSummaryFor(binding, baseConfig);
      const resolvedConfig = this.startConfigFor(binding, todo, summary);
      if (
        summary
        && resolvedConfig.availableExecutionModes.length > 0
        && !resolvedConfig.availableExecutionModes.includes(mode)
      ) {
        await this.deliverTodoActionError(
          binding,
          event,
          `${summary.label} does not offer that access mode.`,
        );
        return;
      }
      if (mode === "full-access") {
        if (
          !(await this.context.host().requirePermission(
            event,
            "thread.execution.full_access",
            "todo:config:set-access:full-access",
          ))
        ) {
          return;
        }
        const controls = await this.context.host().resolveFullAccessControls();
        if (!controls.allowEscalation) {
          await this.context.host().recordFullAccessPolicyViolation(
            { backend: binding.backend, binding, kind: "thread", threadId: binding.threadId },
            event,
          );
          await this.context.host().deliverFullAccessPolicyError(
            binding,
            event,
            "Starting a Full Access thread from messaging is disabled in Settings.",
          );
          return;
        }
      }
      await this.applyDraftAndRender(binding, event, todo.id, {
        executionMode: mode,
        fullAccessConfirmedAt: undefined,
        fullAccessConfirmedByActorId: undefined,
      });
      return;
    }
    if (actionId === "todo:config:work-mode") {
      await this.presentWorkModePicker(binding, event, todo);
      return;
    }
    if (actionId === "todo:config:set-work-mode") {
      const workMode = readStringValue(event.value, "workMode");
      if (workMode !== "worktree" && workMode !== "local") {
        await this.deliverTodoActionError(binding, event, "Invalid work mode selection.");
        return;
      }
      await this.applyDraftAndRender(binding, event, todo.id, {
        workMode: workMode as ThreadTodoWorkMode,
      });
      return;
    }
    if (actionId === "todo:config:placement") {
      await this.presentPlacementPicker(binding, event, todo);
      return;
    }
    if (actionId === "todo:config:set-placement") {
      const placement = readStringValue(event.value, "placement");
      if (!placement || !isThreadTodoPlacement(placement)) {
        await this.deliverTodoActionError(binding, event, "Invalid placement selection.");
        return;
      }
      await this.applyDraftAndRender(binding, event, todo.id, {
        placement,
      });
    }
  }

  private async handleFullAccessCallback(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    actionId: string,
  ): Promise<void> {
    const callbackTodoId = readStringValue(event.value, "todoId");
    const activeLaunch = callbackTodoId
      ? this.getLaunchRecord(binding.id, callbackTodoId)
      : undefined;
    if (activeLaunch?.status === "starting") {
      return;
    }
    if (activeLaunch?.status === "unknown" && callbackTodoId) {
      await this.handleReconcileStartCallback(binding, event, callbackTodoId);
      return;
    }
    const { todos } = await this.listOpenTodosForBinding(binding);
    const target = resolveTodoCallbackTarget(todos, callbackTodoId);
    if (target.stale || target.todo.action?.type !== "start_thread") {
      if (target.stale && callbackTodoId) {
        const existing = await this.findTodoAcrossStatuses(binding, callbackTodoId);
        if (existing?.status === "done" && existing.startedThread) {
          await this.exposeAlreadyStartedTodo(binding, event, existing);
          return;
        }
      }
      await this.deliverStaleTodoNotice(binding, event);
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }
    if (actionId === "todo:full-access:cancel") {
      await this.clearActivePendingIntent(binding.id);
      const state = this.getNavigatorState(binding.id);
      this.stateByBindingId.set(binding.id, {
        ...state,
        activeSubmode: undefined,
        activePendingIntentId: undefined,
        lastRenderedFingerprint: undefined,
      });
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }

    if (
      !(await this.context.host().requirePermission(
        event,
        "thread.new",
        "todo:dispatch:start_thread",
      ))
    ) {
      return;
    }

    const baseConfig = this.startConfigFor(binding, target.todo);
    const destinationSummary = await this.destinationSummaryFor(binding, baseConfig);
    const startConfig = this.startConfigFor(binding, target.todo, destinationSummary);
    if (startConfig.executionMode !== "full-access") {
      await this.clearActivePendingIntent(binding.id);
      const state = this.getNavigatorState(binding.id);
      this.stateByBindingId.set(binding.id, {
        ...state,
        activeSubmode: undefined,
        activePendingIntentId: undefined,
        lastRenderedFingerprint: undefined,
      });
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }

    const controls = await this.context.host().resolveFullAccessControls();
    if (!controls.allowEscalation) {
      await this.context.host().recordFullAccessPolicyViolation(
        { backend: binding.backend, binding, kind: "thread", threadId: binding.threadId },
        event,
      );
      await this.context.host().deliverFullAccessPolicyError(
        binding,
        event,
        "Starting a Full Access thread from messaging is disabled in Settings.",
      );
      return;
    }
    if (actionId === "todo:full-access:dismiss") {
      const warning = await this.context.host().resolveFullAccessWarning(controls, event);
      if (warning.canDismiss) {
        await controls.dismissWarning?.({
          actorId: event.actor.platformUserId,
          channel: event.channel.channel,
        });
      }
    }

    await this.clearActivePendingIntent(binding.id);
    const state = updateTodoNavigatorDraft(
      this.getNavigatorState(binding.id),
      target.todo.id,
      {
        fullAccessConfirmedAt: this.context.now(),
        fullAccessConfirmedByActorId: event.actor.platformUserId,
      },
    );
    this.stateByBindingId.set(binding.id, {
      ...state,
      activeSubmode: undefined,
      activePendingIntentId: undefined,
      lastRenderedFingerprint: undefined,
    });
    await this.handleDispatchCallback(binding, event, "todo:dispatch:start_thread");
  }

  private async handleDispatchCallback(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    actionId: string,
  ): Promise<void> {
    const callbackTodoId = readStringValue(event.value, "todoId");
    if (actionId === "todo:dispatch:start_thread" && callbackTodoId) {
      const existingLaunch = this.getLaunchRecord(binding.id, callbackTodoId);
      if (existingLaunch?.status === "starting") {
        return;
      }
      if (existingLaunch?.status === "unknown") {
        await this.handleReconcileStartCallback(binding, event, callbackTodoId);
        return;
      }
    }
    const dispatchKey = callbackTodoId ? `${binding.id}:${callbackTodoId}` : undefined;
    if (dispatchKey && this.inFlightDispatches.has(dispatchKey)) {
      return;
    }
    if (dispatchKey) {
      this.inFlightDispatches.add(dispatchKey);
    }
    let handedOffToBackground = false;
    try {
      handedOffToBackground = await this.handleDispatchCallbackGuarded(
        binding,
        event,
        actionId,
        callbackTodoId,
        dispatchKey,
      );
    } finally {
      if (dispatchKey && !handedOffToBackground) {
        this.inFlightDispatches.delete(dispatchKey);
      }
    }
  }

  private async handleDispatchCallbackGuarded(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    actionId: string,
    callbackTodoId: string | undefined,
    dispatchKey: string | undefined,
  ): Promise<boolean> {
    const { todos } = await this.listOpenTodosForBinding(binding);
    const target = resolveTodoCallbackTarget(todos, callbackTodoId);
    if (target.stale) {
      if (actionId === "todo:dispatch:start_thread" && callbackTodoId) {
        const existing = await this.findTodoAcrossStatuses(binding, callbackTodoId);
        if (existing?.status === "done" && existing.startedThread) {
          await this.exposeAlreadyStartedTodo(binding, event, existing);
          return false;
        }
      }
      await this.deliverStaleTodoNotice(binding, event);
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return false;
    }
    const { todo } = target;
    const action = todo.action;
    if (!action) {
      await this.deliverStaleTodoNotice(binding, event);
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return false;
    }
    const expectedType = actionId.slice("todo:dispatch:".length);
    if (action.type !== expectedType) {
      await this.deliverStaleTodoNotice(binding, event);
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return false;
    }
    const blocking = threadTodoBlockingItems(todo);
    if (blocking.length > 0) {
      await this.deliverTodoActionError(
        binding,
        event,
        `Cannot dispatch "${todo.title}" while ${blocking.length} blocking ${
          blocking.length === 1 ? "item remains" : "items remain"
        } unchecked.`,
      );
      return false;
    }

    if (action.type === "start_review") {
      await this.renderLock.run(binding.id, async () => {
        const current = await this.context.store.getBinding(binding.id);
        if (!current || current.revokedAt) return;
        if (await this.hasActiveReviewPicker(binding.id)) return;
        const surface = current.todoSurface ?? current.pinnedTodoSurface;
        if (event.sourceSurface && !isSameMessagingSurface(event.sourceSurface, surface)) return;
        const pending = await this.context.host().presentReviewPicker(current, event, {
          pullRequest: action.pullRequest,
          todoId: todo.id,
          targetSurface: this.context.capabilityProfile.text.supportsMessageEdit ? surface : undefined,
        });
        if (!pending) return;
        this.stateByBindingId.set(current.id, {
          ...this.getNavigatorState(current.id),
          selectedTodoId: todo.id,
          activeSubmode: "review",
          activePendingIntentId: pending.id,
          lastRenderedFingerprint: undefined,
        });
        this.recordTodoAudit({
          binding: current,
          event,
          todo,
          action: actionId,
          summary: `Opened review picker for to-do: ${todo.title}`,
        });
      });
      return false;
    }

    if (!this.context.backend.runThreadTodoAction) {
      await this.deliverTodoActionError(
        binding,
        event,
        "Running thread to-do actions is not available on this runtime.",
      );
      return false;
    }

    const federationTarget = federationTargetForBinding(binding);
    const remoteTarget = federationTarget?.scope === "remote" ? federationTarget : undefined;

    if (action.type === "send_message") {
      if (
        action.target.instanceId
        && !(await this.context.host().requireRemoteScope(
          event,
          { scope: "remote", instanceId: action.target.instanceId },
          "todo:dispatch:send_message:remote-instance",
        ))
      ) {
        return false;
      }
      await this.executeSimpleDispatch(binding, event, todo, actionId, remoteTarget);
      return false;
    }

    if (
      action.type === "merge_pull_request"
      || action.type === "add_forge_hands_off_rule"
      || action.type === "mark_dependency_done"
    ) {
      await this.executeSimpleDispatch(binding, event, todo, actionId, remoteTarget);
      return false;
    }

    if (action.type !== "start_thread") {
      return false;
    }

    // start_thread dispatch admission (fast checks before claiming launch)
    const baseConfig = this.startConfigFor(binding, todo);
    const destinationSummary = await this.destinationSummaryFor(binding, baseConfig);
    const startConfig = this.startConfigFor(binding, todo, destinationSummary);
    if (startConfig.accessRefusedMessage) {
      await this.deliverTodoActionError(binding, event, startConfig.accessRefusedMessage);
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return false;
    }
    if (
      !startConfig.targetIsLocal
      && startConfig.instanceId
      && !(await this.context.host().requireRemoteScope(
        event,
        { scope: "remote", instanceId: startConfig.instanceId },
        "todo:dispatch:start_thread:remote-instance",
      ))
    ) {
      return false;
    }

    if (startConfig.executionMode === "full-access") {
      if (
        !(await this.context.host().requirePermission(
          event,
          "thread.execution.full_access",
          "todo:dispatch:start_thread:full-access",
        ))
      ) {
        return false;
      }
      const controls = await this.context.host().resolveFullAccessControls();
      if (!controls.allowEscalation) {
        await this.context.host().recordFullAccessPolicyViolation(
          { backend: binding.backend, binding, kind: "thread", threadId: binding.threadId },
          event,
        );
        await this.context.host().deliverFullAccessPolicyError(
          binding,
          event,
          "Starting a Full Access thread from messaging is disabled in Settings.",
        );
        return false;
      }
      const draft = this.getNavigatorState(binding.id).draftsByTodoId[todo.id];
      const confirmedBySameActor = Boolean(
        draft?.fullAccessConfirmedAt
        && draft.fullAccessConfirmedByActorId === event.actor.platformUserId,
      );
      const warning = await this.context.host().resolveFullAccessWarning(controls, event);
      if (warning.shouldWarn && !confirmedBySameActor) {
        await this.deliverSubmodeLocked(
          binding,
          event,
          todo.id,
          "full_access_confirm",
          (currentBinding) =>
            buildTodoFullAccessConfirmIntent({
              id: this.context.host().newIntentId("todo-full-access-confirm"),
              binding: currentBinding,
              todo,
              canDismiss: warning.canDismiss,
              capabilityProfile: this.context.capabilityProfile,
              createdAt: this.context.now(),
            }),
        );
        return false;
      }
      if (draft?.fullAccessConfirmedAt) {
        // Consume one-shot confirmation before starting the dispatch attempt so
        // a failed run cannot be replayed silently by another actor or later.
        this.stateByBindingId.set(
          binding.id,
          updateTodoNavigatorDraft(this.getNavigatorState(binding.id), todo.id, {
            fullAccessConfirmedAt: undefined,
            fullAccessConfirmedByActorId: undefined,
          }),
        );
      }
    }

    const draftExecutionMode = this.getNavigatorState(binding.id).draftsByTodoId[todo.id]?.executionMode;
    const operationId = `thread-todo:${todo.id}:${randomUUID()}`;
    this.setLaunchRecord(binding.id, {
      todoId: todo.id,
      title: todo.title,
      status: "starting",
      operationId,
      startedAt: this.context.now(),
      actorId: event.actor.platformUserId,
    });
    this.openCountByBindingId.delete(binding.id);

    // Immediately acknowledge in the visible navigator BEFORE slow worktree /
    // environment / provider startup: strip consumed card's launch buttons,
    // advance to the next pending card if any remain, or unpin & retire the
    // owned navigator if pending actionable count reached zero.
    let feedbackActive: boolean;
    try {
      feedbackActive = await this.presentImmediateStartFeedback({
        binding,
        event,
        startedTodo: todo,
      });
    } catch (error) {
      this.deleteLaunchRecord(binding.id, todo.id);
      this.openCountByBindingId.delete(binding.id);
      throw error;
    }
    if (!feedbackActive) {
      this.deleteLaunchRecord(binding.id, todo.id);
      this.openCountByBindingId.delete(binding.id);
      return false;
    }

    // Release callback ingress immediately so the user can inspect or start
    // the next pending card without waiting on worktree/environment creation.
    const launchPromise = this.runStartThreadLaunchInBackground({
      action,
      actionId,
      binding,
      dispatchKey,
      draftExecutionMode,
      event,
      operationId,
      remoteTarget,
      startConfig,
      todo,
    })
      .catch((error) => {
        this.context.logger.debug?.("messaging todo background start_thread failed", {
          bindingId: binding.id,
          error: error instanceof Error ? error.message : String(error),
          threadId: binding.threadId,
          todoId: todo.id,
        });
      })
      .finally(() => {
        this.inFlightLaunchPromises.delete(launchPromise);
      });
    this.inFlightLaunchPromises.add(launchPromise);
    return true;
  }

  private async presentImmediateStartFeedback(params: {
    binding: MessagingBindingRecord;
    event: MessagingInboundCallbackEvent;
    startedTodo: ThreadTodo;
  }): Promise<boolean> {
    const { binding, event, startedTodo } = params;
    return await this.renderLock.run(binding.id, async () => {
      const latestBinding = await this.context.store.getBinding(binding.id);
      if (latestBinding?.revokedAt) {
        await this.clearActivePendingIntent(binding.id);
        this.clearRevokedBindingState(binding.id);
        return false;
      }
      const currentBinding = latestBinding ?? binding;
      if (currentBinding.revokedAt) {
        await this.clearActivePendingIntent(currentBinding.id);
        this.clearRevokedBindingState(currentBinding.id);
        return false;
      }
      await this.flushPendingUnpinsUnlocked(currentBinding, event);
      const { todos, mergeMethods } = await this.listOpenTodosForBinding(currentBinding);
      this.pruneCompletedLaunchStates(currentBinding.id, todos);
      const launches = this.launchesByBindingId.get(currentBinding.id);
      const actionable = filterActionableTodos(todos, launches);
      const starting = startingLaunchesList(launches);
      this.openCountByBindingId.set(currentBinding.id, actionable.length);

      if (actionable.length === 0) {
        const startingText = buildTodoStartingText({
          startedTitle: startedTodo.title,
          otherStartingTitles: starting
            .filter((entry) => entry.todoId !== startedTodo.id)
            .map((entry) => entry.title),
        });
        this.resetNavigatorSelectionPreservingDrafts(currentBinding.id, launches);
        const retired = await this.retireBindingTodoUnlocked(currentBinding, event, startingText, {
          startingMode: true,
        });
        if (retired.revokedAt || (await this.isBindingRevoked(currentBinding.id))) {
          this.clearRevokedBindingState(currentBinding.id);
          return false;
        }
        return true;
      }

      await this.clearActivePendingIntent(currentBinding.id);
      const nextState: MessagingTodoNavigatorState = {
        ...reconcileTodoNavigatorSelection(
          this.getNavigatorState(currentBinding.id),
          actionable,
          this.startingTodoIds(currentBinding.id),
        ),
        activeSubmode: undefined,
        activePendingIntentId: undefined,
        lastRenderedFingerprint: undefined,
      };
      this.stateByBindingId.set(currentBinding.id, nextState);
      const rendered = await this.renderNavigatorUnlocked({
        binding: currentBinding,
        event,
        todos: actionable,
        mergeMethods,
        state: nextState,
        automatic: false,
        justStartedTodoId: startedTodo.id,
        justStartedTitle: startedTodo.title,
      });
      if (rendered.revokedAt || (await this.isBindingRevoked(currentBinding.id))) {
        this.clearRevokedBindingState(currentBinding.id);
        return false;
      }
      return true;
    });
  }

  private async runStartThreadLaunchInBackground(params: {
    binding: MessagingBindingRecord;
    event: MessagingInboundCallbackEvent;
    todo: ThreadTodo;
    action: Extract<NonNullable<ThreadTodo["action"]>, { type: "start_thread" }>;
    actionId: string;
    startConfig: MessagingResolvedTodoStartConfig;
    draftExecutionMode: ThreadExecutionMode | undefined;
    remoteTarget: Extract<FederationTarget, { scope: "remote" }> | undefined;
    operationId: string;
    dispatchKey: string | undefined;
  }): Promise<void> {
    const {
      binding,
      event,
      todo,
      action,
      actionId,
      startConfig,
      draftExecutionMode,
      remoteTarget,
      operationId,
      dispatchKey,
    } = params;
    try {
      let runActionInvoked = false;
      let mutation: Awaited<ReturnType<NonNullable<MessagingBackendBridge["runThreadTodoAction"]>>>;
      try {
        let accessUpdated = false;
        if (
          draftExecutionMode !== undefined
          && (action.executionMode !== startConfig.executionMode || action.nativeAccessMode !== undefined)
          && this.context.backend.setThreadTodoAccess
        ) {
          await this.context.backend.setThreadTodoAccess({
            id: todo.id,
            executionMode: startConfig.executionMode,
            ...(remoteTarget ? { federationTarget: remoteTarget } : {}),
          });
          accessUpdated = true;
        }
        const seenExecutionMode = accessUpdated
          ? startConfig.executionMode
          : threadTodoSeenExecutionMode(action);
        const seenNativeAccessMode = accessUpdated
          ? "none"
          : threadTodoSeenNativeAccessMode(action);
        runActionInvoked = true;
        mutation = await this.context.backend.runThreadTodoAction!({
          id: todo.id,
          ...(remoteTarget ? { federationTarget: remoteTarget } : {}),
          modelSettings: {
            backend: startConfig.backend,
            ...(startConfig.model ? { model: startConfig.model } : {}),
            ...(startConfig.reasoningEffort
              ? { reasoningEffort: startConfig.reasoningEffort }
              : {}),
          },
          workMode: startConfig.workMode,
          ...(!startConfig.placementLocked ? { placement: startConfig.placement } : {}),
          ...(startConfig.speed ? { speed: startConfig.speed } : {}),
          ...(startConfig.otherMachine && startConfig.startOnInstanceId
            ? { startOnInstanceId: startConfig.startOnInstanceId }
            : {}),
          seenExecutionMode,
          seenNativeAccessMode,
        });
      } catch (error) {
        if (await this.isBindingRevoked(binding.id)) {
          this.clearRevokedBindingState(binding.id);
          return;
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (!runActionInvoked || isKnownPreLaunchFailureMessage(errorMessage)) {
          this.setLaunchRecord(binding.id, {
            todoId: todo.id,
            title: todo.title,
            status: "failed",
            operationId,
            startedAt: this.context.now(),
            actorId: event.actor.platformUserId,
            error: errorMessage,
          });
          this.openCountByBindingId.delete(binding.id);
          await this.safeDeliverTodoActionError(binding, event, errorMessage);
          await this.safeSyncBindingNavigator(binding, { automatic: false, event });
          return;
        }

        // Transport/RPC/runtime error after runThreadTodoAction was invoked:
        // outcome is unknown, so reconcile against owner state before allowing retry.
        await this.reconcileUnknownStartOutcome({
          actionId,
          actionTitle: action.title,
          binding,
          errorMessage,
          event,
          operationId,
          todo,
        });
        return;
      }

      if (await this.isBindingRevoked(binding.id)) {
        this.clearRevokedBindingState(binding.id);
        return;
      }

      if (mutation.todo.error) {
        this.setLaunchRecord(binding.id, {
          todoId: todo.id,
          title: todo.title,
          status: "failed",
          operationId,
          startedAt: this.context.now(),
          actorId: event.actor.platformUserId,
          error: mutation.todo.error,
        });
        this.openCountByBindingId.delete(binding.id);
        await this.safeDeliverTodoActionError(binding, event, mutation.todo.error);
        await this.safeSyncBindingNavigator(binding, { automatic: false, event });
        return;
      }

      await this.completeStartedThreadLaunch({
        actionId,
        actionTitle: action.title,
        binding,
        completedTodo: mutation.todo,
        event,
        originalTodo: todo,
      });
    } finally {
      if (dispatchKey) {
        this.inFlightDispatches.delete(dispatchKey);
      }
    }
  }

  private async completeStartedThreadLaunch(params: {
    binding: MessagingBindingRecord;
    event: MessagingInboundEvent;
    originalTodo: ThreadTodo;
    completedTodo: ThreadTodo;
    actionId: string;
    actionTitle?: string;
    confirmationTitlePrefix?: string;
  }): Promise<void> {
    const {
      binding,
      event,
      originalTodo,
      completedTodo,
      actionId,
      actionTitle,
      confirmationTitlePrefix,
    } = params;
    const startedThread = completedTodo.startedThread;
    this.deleteLaunchRecord(binding.id, originalTodo.id);
    this.openCountByBindingId.delete(binding.id);
    this.recordRecentCompleted(binding.id, {
      todoId: originalTodo.id,
      title: originalTodo.title,
      ...(startedThread
        ? { startedThreadLabel: `${startedThread.backend}:${startedThread.threadId}` }
        : {}),
      completedAt: this.context.now(),
    });

    let attachment: MessagingTodoChildAttachmentResult = { attached: false };
    if (startedThread) {
      const machines = await this.listMachineTargets(binding);
      const localInstanceId = machines.find((machine) => machine.isLocal)?.instanceId;
      attachment = await this.tryAutoAttachStartedThread(
        binding,
        event,
        startedThread,
        actionTitle ?? originalTodo.title,
        localInstanceId,
      );
    }

    this.recordTodoAudit({
      binding,
      event,
      todo: originalTodo,
      action: actionId,
      summary: attachment.attached
        ? `Dispatched to-do "${originalTodo.title}" and attached child ${attachment.conversationKind} "${attachment.conversationTitle ?? attachment.conversationId}"`
        : `Dispatched to-do "${originalTodo.title}" (${completedTodo.result ?? "Started thread"})`,
    });

    const confirmationLines = [
      completedTodo.result ?? "Started thread.",
      ...(startedThread
        ? [
            `Thread: ${startedThread.backend}:${startedThread.threadId}${
              startedThread.instanceLabel ? ` (${startedThread.instanceLabel})` : ""
            }`,
          ]
        : []),
      ...(attachment.attached
        ? [
            `Attached ${attachment.conversationKind}: ${
              attachment.conversationTitle ?? attachment.conversationId
            }`,
          ]
        : []),
    ];

    await this.context.host().deliver(
      buildConfirmationIntent({
        id: this.context.host().newIntentId("todo-dispatched"),
        capabilityProfile: this.context.capabilityProfile,
        createdAt: this.context.now(),
        title: `${confirmationTitlePrefix ?? "Dispatched"}: ${originalTodo.title}`,
        body: confirmationLines.join("\n"),
      }),
      binding,
      event,
    );
    await this.safeSyncBindingNavigator(binding, { automatic: true, event });
  }

  private async reconcileUnknownStartOutcome(params: {
    binding: MessagingBindingRecord;
    event: MessagingInboundEvent;
    todo: ThreadTodo;
    actionId: string;
    actionTitle?: string;
    operationId: string;
    errorMessage: string;
  }): Promise<void> {
    const { binding, event, todo, actionId, actionTitle, operationId, errorMessage } = params;
    const isAlreadyRunningConflict = isAlreadyRunningMessage(errorMessage);
    if (!isAlreadyRunningConflict) {
      const reconciled = await this.tryFindTodoAcrossStatuses(binding, todo.id);
      if (await this.isBindingRevoked(binding.id)) {
        this.clearRevokedBindingState(binding.id);
        return;
      }
      if (reconciled.ok && reconciled.todo) {
        if (reconciled.todo.status === "done") {
          if (reconciled.todo.startedThread) {
            await this.completeStartedThreadLaunch({
              actionId,
              actionTitle,
              binding,
              completedTodo: reconciled.todo,
              event,
              originalTodo: todo,
            });
          } else {
            this.deleteLaunchRecord(binding.id, todo.id);
            this.openCountByBindingId.delete(binding.id);
            await this.safeSyncBindingNavigator(binding, { automatic: false, event });
          }
          return;
        }
        if (reconciled.todo.status === "dismissed") {
          this.deleteLaunchRecord(binding.id, todo.id);
          this.openCountByBindingId.delete(binding.id);
          await this.safeSyncBindingNavigator(binding, { automatic: false, event });
          return;
        }
        if (reconciled.todo.status === "open" && reconciled.todo.error) {
          this.setLaunchRecord(binding.id, {
            todoId: todo.id,
            title: todo.title,
            status: "failed",
            operationId,
            startedAt: this.context.now(),
            actorId: event.actor.platformUserId,
            error: reconciled.todo.error,
          });
          this.openCountByBindingId.delete(binding.id);
          await this.safeDeliverTodoActionError(binding, event, reconciled.todo.error);
          await this.safeSyncBindingNavigator(binding, { automatic: false, event });
          return;
        }
      }
    }

    if (await this.isBindingRevoked(binding.id)) {
      this.clearRevokedBindingState(binding.id);
      return;
    }

    // Outcome could not be confirmed: hold card in `unknown` state requiring
    // explicit reconciliation before any retry can launch another thread.
    this.setLaunchRecord(binding.id, {
      todoId: todo.id,
      title: todo.title,
      status: "unknown",
      operationId,
      startedAt: this.context.now(),
      actorId: event.actor.platformUserId,
      error: errorMessage,
      todoSnapshot: todo,
    });
    this.openCountByBindingId.delete(binding.id);
    await this.safeDeliverTodoActionError(
      binding,
      event,
      `Could not confirm whether "${todo.title}" started (${errorMessage}). Use Check status before retrying.`,
    );
    await this.safeSyncBindingNavigator(binding, { automatic: false, event });
  }

  private async handleReconcileStartCallback(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    explicitTodoId?: string,
  ): Promise<void> {
    const callbackTodoId = explicitTodoId ?? readStringValue(event.value, "todoId");
    if (!callbackTodoId) {
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }
    const dispatchKey = `${binding.id}:reconcile:${callbackTodoId}`;
    if (this.inFlightDispatches.has(dispatchKey)) {
      return;
    }
    this.inFlightDispatches.add(dispatchKey);
    try {
      const existingLaunch = this.getLaunchRecord(binding.id, callbackTodoId);
      const reconciled = await this.tryFindTodoAcrossStatuses(binding, callbackTodoId);
      if (!reconciled.ok) {
        await this.deliverTodoActionError(
          binding,
          event,
          `Could not reach the card owner to confirm status (${reconciled.error}). Try Check status again.`,
        );
        return;
      }
      const found = reconciled.todo;
      if (!found) {
        this.deleteLaunchRecord(binding.id, callbackTodoId);
        this.openCountByBindingId.delete(binding.id);
        await this.deliverStaleTodoNotice(binding, event);
        await this.syncBindingNavigator(binding, { automatic: false, event });
        return;
      }
      if (found.status === "done") {
        if (found.startedThread) {
          await this.exposeAlreadyStartedTodo(binding, event, found);
        } else {
          this.deleteLaunchRecord(binding.id, callbackTodoId);
          this.openCountByBindingId.delete(binding.id);
          await this.syncBindingNavigator(binding, { automatic: false, event });
        }
        return;
      }
      if (found.status === "dismissed") {
        this.deleteLaunchRecord(binding.id, callbackTodoId);
        this.openCountByBindingId.delete(binding.id);
        await this.deliverStaleTodoNotice(binding, event);
        await this.syncBindingNavigator(binding, { automatic: false, event });
        return;
      }

      // Owner confirmed card is still open with no completed start.
      this.setLaunchRecord(binding.id, {
        todoId: found.id,
        title: found.title,
        status: "failed",
        operationId: existingLaunch?.operationId ?? `thread-todo:${found.id}:${randomUUID()}`,
        startedAt: existingLaunch?.startedAt ?? this.context.now(),
        actorId: event.actor.platformUserId,
        ...(found.error ? { error: found.error } : { reconciledOpen: true }),
      });
      this.openCountByBindingId.delete(binding.id);
      await this.syncBindingNavigator(binding, { automatic: false, event });
    } finally {
      this.inFlightDispatches.delete(dispatchKey);
    }
  }

  private async exposeAlreadyStartedTodo(
    binding: MessagingBindingRecord,
    event: MessagingInboundEvent,
    todo: ThreadTodo,
  ): Promise<void> {
    const startedThread = todo.startedThread;
    this.deleteLaunchRecord(binding.id, todo.id);
    this.openCountByBindingId.delete(binding.id);
    const lines = [
      todo.result ?? "This to-do already started a thread.",
      ...(startedThread
        ? [
            `Thread: ${startedThread.backend}:${startedThread.threadId}${
              startedThread.instanceLabel ? ` (${startedThread.instanceLabel})` : ""
            }`,
          ]
        : []),
    ];
    await this.context.host().deliver(
      buildConfirmationIntent({
        id: this.context.host().newIntentId("todo-already-started"),
        capabilityProfile: this.context.capabilityProfile,
        createdAt: this.context.now(),
        title: `Already started: ${todo.title}`,
        body: lines.join("\n"),
      }),
      binding,
      event,
    );
    await this.syncBindingNavigator(binding, { automatic: false, event });
  }

  async admitTodoReview(
    binding: MessagingBindingRecord,
    todoId: string,
    request: StartReviewRequest,
  ): Promise<"started" | "scheduled"> {
    const backendBridge = this.context.backend;
    const create = backendBridge.createScheduledThreadAction?.bind(backendBridge);
    if (!create || !backendBridge.listScheduledThreadActions) {
      throw new Error("This owner does not support review to-do admission.");
    }
    const { backend, threadId, federationTarget, ...review } = request;
    this.admittingReviewBindings.add(binding.id);
    try {
      const { todos } = await this.listOpenTodosForBinding(binding, { requireReviewQueue: true });
      const todo = todos.find((candidate) => candidate.id === todoId);
      if (todo?.action?.type !== "start_review") {
        throw new Error("That review to-do is no longer available to start.");
      }
      if (threadTodoBlockingItems(todo).length > 0) {
        throw new Error("Check the remaining required items on the review to-do before starting it.");
      }
      const { action } = await create({
        backend,
        threadId,
        federationTarget,
        kind: "review",
        origin: "messaging",
        scheduledFor: this.context.now(),
        displayText: todo.title,
        review: { ...review, todo: { id: todoId } },
      });
      if (action.status === "failed" || action.status === "cancelled") {
        throw new Error(action.errorMessage ?? "The owner could not start the review.");
      }
      return action.status === "started" ? "started" : "scheduled";
    } finally {
      this.admittingReviewBindings.delete(binding.id);
    }
  }

  async finishTodoReviewSetup(
    binding: MessagingBindingRecord,
    event: MessagingInboundEvent,
    pendingIntentId: string,
  ): Promise<TodoReviewRestore> {
    return await this.safeSyncBindingNavigator(binding, { automatic: false, event, finishedReviewPickerId: pendingIntentId }) ?? "unavailable";
  }

  private async executeSimpleDispatch(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    todo: ThreadTodo,
    actionId: string,
    remoteTarget: Extract<FederationTarget, { scope: "remote" }> | undefined,
  ): Promise<void> {
    try {
      const mutation = await this.context.backend.runThreadTodoAction!({
        id: todo.id,
        ...(remoteTarget ? { federationTarget: remoteTarget } : {}),
      });
      if (mutation.todo.error) {
        await this.deliverTodoActionError(binding, event, mutation.todo.error);
        await this.syncBindingNavigator(binding, { automatic: false, event });
        return;
      }
      this.recordTodoAudit({
        binding,
        event,
        todo,
        action: actionId,
        summary: `Dispatched to-do "${todo.title}": ${mutation.todo.result ?? "Done"}`,
      });
      await this.context.host().deliver(
        buildConfirmationIntent({
          id: this.context.host().newIntentId("todo-dispatched"),
          capabilityProfile: this.context.capabilityProfile,
          createdAt: this.context.now(),
          title: `Dispatched: ${todo.title}`,
          body: mutation.todo.result ?? "Completed.",
        }),
        binding,
        event,
      );
      await this.syncBindingNavigator(binding, { automatic: false, event });
    } catch (error) {
      await this.deliverTodoActionError(
        binding,
        event,
        error instanceof Error ? error.message : String(error),
      );
      await this.syncBindingNavigator(binding, { automatic: false, event });
    }
  }

  private async tryAutoAttachStartedThread(
    binding: MessagingBindingRecord,
    event: MessagingInboundEvent,
    startedThread: ThreadTodoStartedThread,
    title: string,
    localInstanceId?: string,
  ): Promise<MessagingTodoChildAttachmentResult> {
    if (!this.context.host().actorHasPermission(event, "thread.resume")) {
      return { attached: false, reason: "actor lacks thread.resume" };
    }
    try {
      return await this.context.host().attachStartedThreadToChildConversation({
        binding,
        event,
        startedThread,
        title,
        ...(localInstanceId ? { localInstanceId } : {}),
      });
    } catch (error) {
      this.context.logger.debug?.("messaging todo auto-attach skipped", {
        bindingId: binding.id,
        error: error instanceof Error ? error.message : String(error),
        startedThreadId: startedThread.threadId,
      });
      return {
        attached: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async presentProviderPicker(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    todo: ThreadTodo,
  ): Promise<void> {
    const startConfig = this.startConfigFor(binding, todo);
    const backends = await this.listAvailableBackends(
      this.targetFederationTargetFor(binding, startConfig),
    );
    if (backends.length === 0) {
      await this.deliverTodoActionError(binding, event, "No providers are currently available.");
      return;
    }
    await this.deliverSubmodeLocked(binding, event, todo.id, "provider", (currentBinding) =>
      buildTodoProviderPickerIntent({
        id: this.context.host().newIntentId("todo-provider-picker"),
        binding: currentBinding,
        todo,
        currentBackend: startConfig.backend,
        backends,
        capabilityProfile: this.context.capabilityProfile,
        createdAt: this.context.now(),
      }),
    );
  }

  private async presentModelPicker(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    todo: ThreadTodo,
  ): Promise<void> {
    const startConfig = this.startConfigFor(binding, todo);
    const summary = await this.destinationSummaryFor(binding, startConfig);
    const models = summary?.launchpadOptions?.models ?? [];
    if (models.length === 0) {
      await this.deliverTodoActionError(
        binding,
        event,
        `Provider ${startConfig.backend} did not report model choices.`,
      );
      return;
    }
    await this.deliverSubmodeLocked(binding, event, todo.id, "model", (currentBinding) =>
      buildTodoModelPickerIntent({
        id: this.context.host().newIntentId("todo-model-picker"),
        binding: currentBinding,
        todo,
        destinationBackend: startConfig.backend,
        destinationBackendLabel: summary?.label,
        currentModelId: startConfig.model,
        models,
        menuValue: event.value,
        capabilityProfile: this.context.capabilityProfile,
        createdAt: this.context.now(),
      }),
    );
  }

  private async presentReasoningPicker(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    todo: ThreadTodo,
  ): Promise<void> {
    const startConfig = this.startConfigFor(binding, todo);
    const summary = await this.destinationSummaryFor(binding, startConfig);
    const modelOption = findModelOption(summary?.launchpadOptions?.models ?? [], startConfig.model);
    const efforts = reasoningEffortsForModel(summary?.launchpadOptions, modelOption);
    const choices = efforts.length > 0 ? efforts : ["low", "medium", "high"];
    const currentEffort = displayedReasoningEffort(
      summary?.launchpadOptions,
      modelOption,
      [startConfig.reasoningEffort],
    ) ?? startConfig.reasoningEffort;
    await this.deliverSubmodeLocked(binding, event, todo.id, "reasoning", (currentBinding) =>
      buildTodoReasoningPickerIntent({
        id: this.context.host().newIntentId("todo-reasoning-picker"),
        binding: currentBinding,
        todo,
        currentReasoningEffort: currentEffort,
        efforts: choices,
        capabilityProfile: this.context.capabilityProfile,
        createdAt: this.context.now(),
      }),
    );
  }

  private async presentSpeedPicker(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    todo: ThreadTodo,
  ): Promise<void> {
    const baseConfig = this.startConfigFor(binding, todo);
    const summary = await this.destinationSummaryFor(binding, baseConfig);
    const startConfig = this.startConfigFor(binding, todo, summary);
    const modelOption = findModelOption(summary?.launchpadOptions?.models ?? [], startConfig.model);
    const speeds: CodexSpeed[] = codexSpeedOptions(
      modelOption,
      summary?.codexFastAllowed !== false,
    ).filter((speed) => !(startConfig.otherMachine && speed === "ultrafast"));
    if (speeds.length <= 1) {
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }
    await this.deliverSubmodeLocked(binding, event, todo.id, "speed", (currentBinding) =>
      buildTodoSpeedPickerIntent({
        id: this.context.host().newIntentId("todo-speed-picker"),
        binding: currentBinding,
        todo,
        currentSpeed: startConfig.speed ?? "standard",
        speeds,
        capabilityProfile: this.context.capabilityProfile,
        createdAt: this.context.now(),
      }),
    );
  }

  private async presentMachinePicker(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    todo: ThreadTodo,
  ): Promise<void> {
    const startConfig = this.startConfigFor(binding, todo);
    const machines = await this.listMachineTargets(binding);
    await this.deliverSubmodeLocked(binding, event, todo.id, "machine", (currentBinding) =>
      buildTodoMachinePickerIntent({
        id: this.context.host().newIntentId("todo-machine-picker"),
        binding: currentBinding,
        todo,
        currentTargetIsLocal: startConfig.targetIsLocal,
        currentInstanceId: startConfig.instanceId,
        machines,
        capabilityProfile: this.context.capabilityProfile,
        createdAt: this.context.now(),
      }),
    );
  }

  private async presentAccessPicker(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    todo: ThreadTodo,
  ): Promise<void> {
    const baseConfig = this.startConfigFor(binding, todo);
    const summary = await this.destinationSummaryFor(binding, baseConfig);
    const startConfig = this.startConfigFor(binding, todo, summary);
    const controls = await this.context.host().resolveFullAccessControls();
    const allowFullAccess =
      controls.allowEscalation
      && this.context.host().actorHasPermission(event, "thread.execution.full_access");
    const offeredModes = startConfig.availableExecutionModes.filter(
      (mode) => mode !== "full-access" || allowFullAccess,
    );
    if (offeredModes.length === 0) {
      await this.deliverTodoActionError(
        binding,
        event,
        startConfig.accessRefusedMessage ?? "No access modes are available for this provider.",
      );
      return;
    }
    await this.deliverSubmodeLocked(binding, event, todo.id, "access", (currentBinding) =>
      buildTodoAccessPickerIntent({
        id: this.context.host().newIntentId("todo-access-picker"),
        binding: currentBinding,
        todo,
        currentMode: startConfig.executionMode,
        availableModes: startConfig.availableExecutionModes,
        allowFullAccess,
        capabilityProfile: this.context.capabilityProfile,
        createdAt: this.context.now(),
      }),
    );
  }

  private async presentWorkModePicker(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    todo: ThreadTodo,
  ): Promise<void> {
    const startConfig = this.startConfigFor(binding, todo);
    await this.deliverSubmodeLocked(binding, event, todo.id, "work_mode", (currentBinding) =>
      buildTodoWorkModePickerIntent({
        id: this.context.host().newIntentId("todo-work-mode-picker"),
        binding: currentBinding,
        todo,
        currentWorkMode: startConfig.workMode,
        capabilityProfile: this.context.capabilityProfile,
        createdAt: this.context.now(),
      }),
    );
  }

  private async presentPlacementPicker(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    todo: ThreadTodo,
  ): Promise<void> {
    const startConfig = this.startConfigFor(binding, todo);
    if (startConfig.placementLocked) {
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }
    await this.deliverSubmodeLocked(binding, event, todo.id, "placement", (currentBinding) =>
      buildTodoPlacementPickerIntent({
        id: this.context.host().newIntentId("todo-placement-picker"),
        binding: currentBinding,
        todo,
        currentPlacement: startConfig.placement,
        capabilityProfile: this.context.capabilityProfile,
        createdAt: this.context.now(),
      }),
    );
  }

  private async applyDraftAndRender(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    todoId: string,
    patch: Partial<MessagingTodoNavigatorState["draftsByTodoId"][string]>,
  ): Promise<void> {
    await this.renderLock.run(binding.id, async () => {
      const currentBinding = (await this.context.store.getBinding(binding.id)) ?? binding;
      if (currentBinding.revokedAt) return;
      await this.flushPendingUnpinsUnlocked(currentBinding, event);
      await this.clearActivePendingIntent(currentBinding.id);
      const { todos, mergeMethods } = await this.listOpenTodosForBinding(currentBinding);
      this.pruneCompletedLaunchStates(currentBinding.id, todos);
      const launches = this.launchesByBindingId.get(currentBinding.id);
      const actionable = filterActionableTodos(todos, launches);
      const starting = startingLaunchesList(launches);
      this.openCountByBindingId.set(currentBinding.id, actionable.length);
      if (actionable.length === 0) {
        this.resetNavigatorSelectionPreservingDrafts(currentBinding.id, launches);
        if (currentBinding.todoSurface || currentBinding.pinnedTodoSurface) {
          const startingText = this.buildActiveStartingRetirementText(starting);
          await this.retireBindingTodoUnlocked(
            currentBinding,
            event,
            startingText,
            startingText ? { startingMode: true, fallbackOnEditFailure: false } : undefined,
          );
        }
        if (starting.length === 0) {
          await this.deliverStaleTodoNotice(currentBinding, event);
        }
        return;
      }
      if (!actionable.some((todo) => todo.id === todoId)) {
        const reconciled = {
          ...reconcileTodoNavigatorSelection(
            this.getNavigatorState(currentBinding.id),
            actionable,
            this.startingTodoIds(currentBinding.id),
          ),
          activeSubmode: undefined,
          activePendingIntentId: undefined,
          lastRenderedFingerprint: undefined,
        };
        this.stateByBindingId.set(currentBinding.id, reconciled);
        await this.deliverStaleTodoNotice(currentBinding, event);
        await this.renderNavigatorUnlocked({
          binding: currentBinding,
          event,
          todos: actionable,
          mergeMethods,
          state: reconciled,
          automatic: false,
        });
        return;
      }
      const updated = updateTodoNavigatorDraft(
        reconcileTodoNavigatorSelection(
          this.getNavigatorState(currentBinding.id),
          actionable,
          this.startingTodoIds(currentBinding.id),
        ),
        todoId,
        patch,
      );
      const nextState: MessagingTodoNavigatorState = {
        ...updated,
        selectedTodoId: todoId,
        activeSubmode: undefined,
        activePendingIntentId: undefined,
        lastRenderedFingerprint: undefined,
      };
      this.stateByBindingId.set(currentBinding.id, nextState);
      await this.renderNavigatorUnlocked({
        binding: currentBinding,
        event,
        todos: actionable,
        mergeMethods,
        state: nextState,
        automatic: false,
      });
    });
  }

  private async deliverSubmodeLocked(
    binding: MessagingBindingRecord,
    event: MessagingInboundEvent,
    todoId: string,
    activeSubmode: MessagingTodoNavigatorState["activeSubmode"],
    buildIntent: (currentBinding: MessagingBindingRecord) => MessagingSurfaceIntent,
  ): Promise<void> {
    await this.renderLock.run(binding.id, async () => {
      const currentBinding = (await this.context.store.getBinding(binding.id)) ?? binding;
      if (currentBinding.revokedAt) return;
      await this.clearActivePendingIntent(currentBinding.id);
      const intent = buildIntent(currentBinding);
      const activeChannelIntent = await this.context.store.findActivePendingIntentForChannel({
        actorId: event.actor.platformUserId,
        channel: event.channel,
        now: this.context.now(),
      });
      if (
        activeChannelIntent
        && activeChannelIntent.id !== intent.id
        && activeChannelIntent.bindingId === currentBinding.id
        && !activeChannelIntent.intent.requestContext
      ) {
        await this.context.store.deletePendingIntent(activeChannelIntent.id);
      }
      const pendingIntent = await this.context.host().storePendingIntent(
        intent,
        currentBinding,
        event,
      );
      const current = this.getNavigatorState(currentBinding.id);
      this.stateByBindingId.set(currentBinding.id, {
        ...current,
        selectedTodoId: todoId,
        activeSubmode,
        activePendingIntentId: pendingIntent.id,
        lastRenderedFingerprint: undefined,
      });
      const result = await this.context.host().deliver(
        intent,
        currentBinding,
        event,
      );
      if (!result.surface) return;
      await this.context.store.upsertPendingIntent({
        ...pendingIntent,
        surface: result.surface,
      });
      if (!isDeepStrictEqual(result.surface, currentBinding.todoSurface)) {
        const latest = (await this.context.store.getBinding(currentBinding.id)) ?? currentBinding;
        if (!latest.revokedAt) {
          await this.context.store.upsertBinding(
            {
              ...latest,
              todoSurface: result.surface,
              updatedAt: this.context.now(),
            },
            {
              expectedActiveBinding: latest,
              mergeActiveBinding: mergeUpdatedBindingTodoSurface,
            },
          );
        }
      }
    });
  }

  private async renderNavigatorUnlocked(params: {
    binding: MessagingBindingRecord;
    event?: MessagingInboundEvent;
    todos: readonly ThreadTodo[];
    mergeMethods?: ThreadTodoMergeMethodPreferences;
    state: MessagingTodoNavigatorState;
    automatic: boolean;
    justStartedTodoId?: string;
    justStartedTitle?: string;
  }): Promise<MessagingBindingRecord> {
    const {
      binding,
      event,
      todos,
      mergeMethods,
      state,
      automatic,
      justStartedTodoId,
      justStartedTitle,
    } = params;
    const todo = todos[state.selectedIndex] ?? todos[0];
    if (!todo) return binding;

    const draft = state.draftsByTodoId[todo.id];
    const launches = this.launchesByBindingId.get(binding.id);
    const launchState = launches?.get(todo.id);
    const startingLaunches = startingLaunchesList(launches);
    const recentCompleted = this.recentCompletedByBindingId.get(binding.id);
    const startConfig = todo.action?.type === "start_thread"
      ? this.startConfigFor(binding, todo)
      : undefined;
    const [availableBackends, machineTargets, controls] = startConfig
      ? await Promise.all([
          this.listAvailableBackends(this.targetFederationTargetFor(binding, startConfig)),
          this.listMachineTargets(binding),
          Promise.resolve(this.context.host().resolveFullAccessControls()),
        ])
      : [undefined, undefined, undefined];
    const destinationBackendSummary = startConfig
      ? availableBackends?.find((candidate) => candidate.kind === startConfig.backend)
        ?? (availableBackends && availableBackends.length > 0
          ? undefined
          : await this.destinationSummaryFor(binding, startConfig))
      : undefined;
    const canChooseMachine = event
      ? this.context.host().actorHasPermission(event, "federation.remote_control")
      : true;

    const intent = buildTodoNavigatorIntent({
      id: this.context.host().newIntentId("todo-navigator"),
      binding,
      todo,
      index: state.selectedIndex,
      total: todos.length,
      draft,
      launchState,
      startingLaunches,
      justStartedTodoId,
      justStartedTitle,
      recentCompleted,
      destinationBackendSummary,
      availableBackends,
      machineTargets,
      mergeMethods,
      allowFullAccessEscalation: controls?.allowEscalation,
      canChooseMachine,
      capabilityProfile: this.context.capabilityProfile,
      createdAt: this.context.now(),
    });

    const canEditInPlace = this.context.capabilityProfile.text.supportsMessageEdit !== false;
    const fingerprint = JSON.stringify([
      binding.todoSurface?.id ?? null,
      intent.text,
      intent.actions ?? [],
    ]);
    if (
      automatic
      && canEditInPlace
      && binding.todoSurface
      && state.lastRenderedFingerprint === fingerprint
    ) {
      return binding;
    }

    const result = await this.context.host().deliver(intent, binding, event);
    const latestBinding = await this.context.store.getBinding(binding.id);
    if (latestBinding?.revokedAt) {
      return latestBinding;
    }
    const currentBinding = latestBinding ?? binding;
    if (!result.surface || result.outcome === "failed" || result.outcome === "discarded") {
      return currentBinding;
    }

    const updatedFingerprint = JSON.stringify([
      result.surface.id,
      intent.text,
      intent.actions ?? [],
    ]);
    const latestState = this.getNavigatorState(currentBinding.id);
    this.stateByBindingId.set(currentBinding.id, {
      ...latestState,
      lastRenderedFingerprint: canEditInPlace ? updatedFingerprint : undefined,
    });

    const replacedPinnedSurface =
      currentBinding.pinnedTodoSurface
      && result.surface.id !== currentBinding.pinnedTodoSurface.id
        ? currentBinding.pinnedTodoSurface
        : undefined;
    if (replacedPinnedSurface) {
      this.enqueuePendingUnpin(currentBinding.id, replacedPinnedSurface);
    }

    const nextPinned = result.outcome === "pinned"
      ? result.surface
      : replacedPinnedSurface
        ? undefined
        : currentBinding.pinnedTodoSurface;
    const surfaceUnchanged =
      isDeepStrictEqual(currentBinding.todoSurface, result.surface)
      && isDeepStrictEqual(currentBinding.pinnedTodoSurface, nextPinned);
    const updatedBinding = surfaceUnchanged
      ? currentBinding
      : await this.context.store.upsertBinding(
          {
            ...currentBinding,
            pinnedTodoSurface: nextPinned,
            todoSurface: result.surface,
            updatedAt: this.context.now(),
          },
          {
            expectedActiveBinding: currentBinding,
            mergeActiveBinding: mergeUpdatedBindingTodoSurface,
          },
        );
    await this.flushPendingUnpinsUnlocked(updatedBinding, event);
    return updatedBinding;
  }

  private async retireBindingTodoUnlocked(
    binding: MessagingBindingRecord,
    event?: MessagingInboundEvent,
    retiredText?: string,
    options?: { startingMode?: boolean; fallbackOnEditFailure?: boolean; finalRetirement?: boolean },
  ): Promise<MessagingBindingRecord> {
    await this.clearActivePendingIntent(binding.id);
    const ownedTodoSurface = binding.todoSurface;
    const ownedPinnedSurface = binding.pinnedTodoSurface;
    const primarySurface = ownedTodoSurface ?? ownedPinnedSurface;
    const canEditInPlace = this.context.capabilityProfile.text.supportsMessageEdit !== false;

    if (options?.startingMode) {
      const startingText = retiredText ?? "Starting thread…";
      let editedInPlace = false;
      if (canEditInPlace && primarySurface) {
        try {
          const editResult = await this.context.host().deliver(
            buildTodoStartingIntent({
              id: this.context.host().newIntentId("todo-starting"),
              binding,
              createdAt: this.context.now(),
              text: startingText,
              mode: "update",
              targetSurface: primarySurface,
            }),
            binding,
            event,
          );
          editedInPlace = editResult.outcome !== "failed" && editResult.outcome !== "discarded";
        } catch (error) {
          this.context.logger.debug?.("messaging todo starting update failed", {
            bindingId: binding.id,
            error: error instanceof Error ? error.message : String(error),
            threadId: binding.threadId,
          });
        }
      }
      if (!editedInPlace && options.fallbackOnEditFailure !== false) {
        try {
          await this.context.host().deliver(
            buildTodoStartingIntent({
              id: this.context.host().newIntentId("todo-starting"),
              binding,
              createdAt: this.context.now(),
              text: startingText,
              mode: "present",
            }),
            binding,
            event,
          );
        } catch (error) {
          this.context.logger.debug?.("messaging todo starting fallback delivery failed", {
            bindingId: binding.id,
            error: error instanceof Error ? error.message : String(error),
            threadId: binding.threadId,
          });
        }
      }
    } else if (primarySurface && canEditInPlace) {
      try {
        const result = await this.context.host().deliver(
          buildTodoRetiredIntent({
            id: this.context.host().newIntentId("todo-retire"),
            binding,
            createdAt: this.context.now(),
            text: retiredText,
            targetSurface: primarySurface,
          }),
          binding,
          event,
        );
        if (!options?.finalRetirement && !retiredText && result.failureReason !== "target_not_found"
          && (result.outcome === "failed" || result.outcome === "discarded")) return binding;
      } catch (error) {
        this.context.logger.debug?.("messaging todo retirement update failed", {
          bindingId: binding.id,
          error: error instanceof Error ? error.message : String(error),
          threadId: binding.threadId,
        });
        // Keep the owned surface so a later Refresh can strip its markup.
        if (!options?.finalRetirement && !retiredText) return binding;
      }
    }

    if (
      canEditInPlace
      && ownedPinnedSurface
      && ownedTodoSurface
      && ownedPinnedSurface.id !== ownedTodoSurface.id
    ) {
      try {
        await this.context.host().deliver(
          buildTodoRetiredIntent({
            id: this.context.host().newIntentId("todo-retire"),
            binding,
            createdAt: this.context.now(),
            text: retiredText,
            targetSurface: ownedPinnedSurface,
          }),
          binding,
          event,
        );
      } catch {
        // Best-effort markup strip on drifted pinned navigator surface.
      }
    }

    if (!primarySurface) {
      return binding;
    }

    if (ownedPinnedSurface) {
      await this.tryUnpinOwnedTodoSurface(binding, ownedPinnedSurface, event);
    }

    return await this.context.store.upsertBinding(
      {
        ...binding,
        pinnedTodoSurface: undefined,
        todoSurface: undefined,
        updatedAt: this.context.now(),
      },
      {
        expectedActiveBinding: binding,
        mergeActiveBinding: mergeRetiredBindingTodo,
      },
    );
  }

  private async tryUnpinOwnedTodoSurface(
    binding: MessagingBindingRecord,
    surface: MessagingSurfaceRef,
    event?: MessagingInboundEvent,
  ): Promise<boolean> {
    // Safety invariant: never unpin the binding's manager status surface.
    if (binding.pinnedStatusSurface && binding.pinnedStatusSurface.id === surface.id) {
      this.dequeuePendingUnpin(binding.id, surface.id);
      return true;
    }
    try {
      const result = await this.context.host().deliver(
        {
          id: this.context.host().newIntentId("todo-unpin"),
          kind: "dismiss",
          bindingId: binding.id,
          createdAt: this.context.now(),
          delivery: {
            mode: "dismiss",
            unpin: true,
          },
          reason: "todos_resolved",
          targetSurface: surface,
        },
        binding,
        event,
      );
      if (
        result.outcome === "unpinned"
        || result.outcome === "dismissed"
        || result.outcome === "unsupported"
        || isPermanentUnpinNotNeeded(result.errorMessage)
      ) {
        this.dequeuePendingUnpin(binding.id, surface.id);
        return true;
      }
      this.enqueuePendingUnpin(binding.id, surface);
      return false;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.context.logger.debug?.("messaging todo retirement unpin failed", {
        bindingId: binding.id,
        error: message,
        threadId: binding.threadId,
      });
      if (isPermanentUnpinNotNeeded(message)) {
        this.dequeuePendingUnpin(binding.id, surface.id);
        return true;
      }
      this.enqueuePendingUnpin(binding.id, surface);
      return false;
    }
  }

  private enqueuePendingUnpin(bindingId: string, surface: MessagingSurfaceRef): void {
    let pending = this.pendingUnpinsByBindingId.get(bindingId);
    if (!pending) {
      pending = new Map();
      this.pendingUnpinsByBindingId.set(bindingId, pending);
    }
    pending.set(surface.id, surface);
    // Keep retry buffer strictly bounded in memory.
    while (pending.size > 4) {
      const oldestKey = pending.keys().next().value;
      if (oldestKey === undefined) break;
      pending.delete(oldestKey);
    }
  }

  private dequeuePendingUnpin(bindingId: string, surfaceId: string): void {
    const pending = this.pendingUnpinsByBindingId.get(bindingId);
    if (!pending) return;
    pending.delete(surfaceId);
    if (pending.size === 0) {
      this.pendingUnpinsByBindingId.delete(bindingId);
    }
  }

  private async flushPendingUnpinsUnlocked(
    binding: MessagingBindingRecord,
    event?: MessagingInboundEvent,
  ): Promise<void> {
    const pending = this.pendingUnpinsByBindingId.get(binding.id);
    if (!pending || pending.size === 0) return;
    const surfaces = [...pending.values()];
    for (const surface of surfaces) {
      // Never unpin the currently active navigator or manager status message!
      if (
        binding.pinnedTodoSurface?.id === surface.id
        || binding.pinnedStatusSurface?.id === surface.id
      ) {
        this.dequeuePendingUnpin(binding.id, surface.id);
        continue;
      }
      await this.tryUnpinOwnedTodoSurface(binding, surface, event);
    }
  }

  private async findTodoAcrossStatuses(
    binding: MessagingBindingRecord,
    todoId: string,
  ): Promise<ThreadTodo | undefined> {
    const result = await this.tryFindTodoAcrossStatuses(binding, todoId);
    return result.ok ? result.todo : undefined;
  }

  private async tryFindTodoAcrossStatuses(
    binding: MessagingBindingRecord,
    todoId: string,
  ): Promise<{ ok: true; todo?: ThreadTodo } | { ok: false; error: string }> {
    if (!this.context.backend.listThreadTodos) {
      return { ok: true, todo: undefined };
    }
    try {
      const federationTarget = federationTargetForBinding(binding);
      const response = await this.context.backend.listThreadTodos({
        backend: binding.backend,
        threadId: binding.threadId,
        status: "all",
        ...(federationTarget?.scope === "remote" ? { federationTarget } : {}),
      });
      return {
        ok: true,
        todo: response.todos.find((todo) => todo.id === todoId),
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private getLaunchRecord(
    bindingId: string,
    todoId: string,
  ): MessagingTodoLaunchRecord | undefined {
    return this.launchesByBindingId.get(bindingId)?.get(todoId);
  }

  private setLaunchRecord(
    bindingId: string,
    record: MessagingTodoLaunchRecord,
  ): void {
    let launches = this.launchesByBindingId.get(bindingId);
    if (!launches) {
      launches = new Map();
      this.launchesByBindingId.set(bindingId, launches);
    }
    launches.set(record.todoId, record);
  }

  private deleteLaunchRecord(bindingId: string, todoId: string): void {
    const launches = this.launchesByBindingId.get(bindingId);
    if (!launches) return;
    launches.delete(todoId);
    if (launches.size === 0) {
      this.launchesByBindingId.delete(bindingId);
    }
  }

  private startingTodoIds(bindingId: string): ReadonlySet<string> | undefined {
    const launches = this.launchesByBindingId.get(bindingId);
    if (!launches || launches.size === 0) return undefined;
    const ids = new Set<string>();
    for (const [todoId, record] of launches) {
      if (record.status === "starting") {
        ids.add(todoId);
      }
    }
    return ids.size > 0 ? ids : undefined;
  }

  private unknownLaunchSnapshots(bindingId: string): ThreadTodo[] {
    const launches = this.launchesByBindingId.get(bindingId);
    if (!launches || launches.size === 0) return [];
    const snapshots: ThreadTodo[] = [];
    for (const record of launches.values()) {
      if (record.status === "unknown" && record.todoSnapshot) {
        snapshots.push(record.todoSnapshot);
      }
    }
    return snapshots;
  }

  private pruneCompletedLaunchStates(
    bindingId: string,
    openTodos: readonly ThreadTodo[],
  ): void {
    const launches = this.launchesByBindingId.get(bindingId);
    if (!launches || launches.size === 0) return;
    const openIds = new Set(openTodos.map((todo) => todo.id));
    for (const [todoId, record] of launches) {
      if (record.status !== "starting" && !openIds.has(todoId)) {
        launches.delete(todoId);
      }
    }
    if (launches.size === 0) {
      this.launchesByBindingId.delete(bindingId);
    }
  }

  private resetNavigatorSelectionPreservingDrafts(
    bindingId: string,
    launches?: ReadonlyMap<string, MessagingTodoLaunchRecord>,
  ): void {
    const startingIds = launches
      ? new Set(
          [...launches.values()]
            .filter((record) => record.status === "starting")
            .map((record) => record.todoId),
        )
      : undefined;
    if (!startingIds || startingIds.size === 0) {
      this.stateByBindingId.delete(bindingId);
      return;
    }
    const existing = this.stateByBindingId.get(bindingId);
    if (!existing) return;
    this.stateByBindingId.set(
      bindingId,
      reconcileTodoNavigatorSelection(existing, [], startingIds),
    );
  }

  private recordRecentCompleted(
    bindingId: string,
    summary: MessagingTodoCompletedLaunchSummary,
  ): void {
    const existing = this.recentCompletedByBindingId.get(bindingId) ?? [];
    const next = [...existing.filter((entry) => entry.todoId !== summary.todoId), summary].slice(-2);
    this.recentCompletedByBindingId.set(bindingId, next);
  }

  private clearRevokedBindingState(bindingId: string): void {
    this.stateByBindingId.delete(bindingId);
    this.openCountByBindingId.delete(bindingId);
    this.recentCompletedByBindingId.delete(bindingId);
    this.launchesByBindingId.delete(bindingId);
    this.pendingUnpinsByBindingId.delete(bindingId);
  }

  private async isBindingRevoked(bindingId: string): Promise<boolean> {
    const latest = await this.context.store.getBinding(bindingId);
    return Boolean(latest?.revokedAt);
  }

  private buildActiveStartingRetirementText(
    starting: readonly MessagingTodoLaunchRecord[],
  ): string | undefined {
    const primary = starting[0];
    if (!primary) return undefined;
    return buildTodoStartingText({
      startedTitle: primary.title,
      otherStartingTitles: starting.slice(1).map((entry) => entry.title),
    });
  }

  private async safeDeliverTodoActionError(
    binding: MessagingBindingRecord,
    event: MessagingInboundEvent,
    message: string,
  ): Promise<void> {
    try {
      await this.deliverTodoActionError(binding, event, message);
    } catch (error) {
      this.context.logger.debug?.("messaging todo error delivery failed", {
        bindingId: binding.id,
        error: error instanceof Error ? error.message : String(error),
        threadId: binding.threadId,
      });
    }
  }

  private async safeSyncBindingNavigator(
    binding: MessagingBindingRecord,
    options: TodoNavigatorSyncOptions,
  ): Promise<TodoReviewRestore | undefined> {
    try {
      return await this.syncBindingNavigator(binding, options);
    } catch (error) {
      this.context.logger.debug?.("messaging todo navigator sync failed", {
        bindingId: binding.id,
        error: error instanceof Error ? error.message : String(error),
        threadId: binding.threadId,
      });
    }
  }

  private async listOpenTodosForBinding(
    binding: MessagingBindingRecord,
    options?: { requireReviewQueue?: boolean },
  ): Promise<{
    todos: ThreadTodo[];
    mergeMethods?: ThreadTodoMergeMethodPreferences;
  }> {
    if (!this.context.backend.listThreadTodos) {
      return { todos: [] };
    }
    const federationTarget = federationTargetForBinding(binding);
    const response = await this.context.backend.listThreadTodos({
      backend: binding.backend,
      threadId: binding.threadId,
      status: "open",
      ...(federationTarget?.scope === "remote" ? { federationTarget } : {}),
    });
    if (response.unavailableInstances?.length || response.busyThreads?.length || response.errors?.length) {
      throw new TodoOwnerReadUnavailable("The thread owner could not return its to-dos. Try again when it is available.");
    }
    let todos = response.todos.filter((todo) => todo.status === "open");
    if (this.context.backend.listScheduledThreadActions && todos.some((todo) => todo.action?.type === "start_review")) {
      try {
        const { actions } = await this.context.backend.listScheduledThreadActions({
          kind: "review",
          backend: binding.backend,
          threadId: binding.threadId,
          federationTarget,
        });
        const admittedIds = new Set(actions.flatMap((action) =>
          action.review?.todo && (action.status === "scheduled" || action.status === "dispatching" || action.status === "queued" || action.status === "held")
            ? [action.review.todo.id] : [],
        ));
        todos = todos.filter((todo) => !admittedIds.has(todo.id));
      } catch (error) {
        if (options?.requireReviewQueue) throw error;
        this.context.logger.debug?.("messaging review queue projection unavailable", { bindingId: binding.id, error: String(error) });
      }
    }
    return { todos, mergeMethods: response.mergeMethods };
  }

  private targetFederationTargetFor(
    binding: MessagingBindingRecord,
    startConfig: { targetIsLocal: boolean; instanceId?: string },
  ): FederationTarget | undefined {
    if (startConfig.targetIsLocal) {
      return undefined;
    }
    if (startConfig.instanceId) {
      return { scope: "remote", instanceId: startConfig.instanceId };
    }
    return federationTargetForBinding(binding);
  }

  private async destinationSummaryFor(
    binding: MessagingBindingRecord,
    startConfig: { backend: AppServerBackendKind; targetIsLocal: boolean; instanceId?: string },
  ): Promise<BackendSummary | undefined> {
    const target = this.targetFederationTargetFor(binding, startConfig);
    return await this.context.host().getBackendSummary(startConfig.backend, target);
  }

  private async listAvailableBackends(
    target: FederationTarget | undefined,
  ): Promise<BackendSummary[]> {
    if (!this.context.backend.listBackends) return [];
    try {
      const listed = await this.context.backend.listBackends(
        target ? { federationTarget: target } : {},
      );
      return listed.backends.filter((backend) => backend.available !== false);
    } catch {
      return [];
    }
  }

  private async listMachineTargets(
    binding?: MessagingBindingRecord,
  ): Promise<MessagingTodoMachineTarget[]> {
    let targets: MessagingTodoMachineTarget[];
    if (!this.context.backend.listTodoMachineTargets) {
      targets = [{ label: "This machine", isLocal: true }];
    } else {
      try {
        targets = await this.context.backend.listTodoMachineTargets();
      } catch {
        targets = [{ label: "This machine", isLocal: true }];
      }
    }
    if (binding?.federatedThread?.target.scope === "remote") {
      const ownerId = binding.federatedThread.target.instanceId;
      if (!targets.some((candidate) => !candidate.isLocal && candidate.instanceId === ownerId)) {
        targets = [
          ...targets,
          {
            instanceId: ownerId,
            label: ownerId,
            isLocal: false,
          },
        ];
      }
    }
    return targets;
  }

  private startConfigFor(
    binding: MessagingBindingRecord,
    todo: ThreadTodo,
    destinationBackendSummary?: BackendSummary,
  ) {
    const draft = this.getNavigatorState(binding.id).draftsByTodoId[todo.id];
    const ownerInstanceId = binding.federatedThread?.target.scope === "remote"
      ? binding.federatedThread.target.instanceId
      : undefined;
    return resolveEffectiveTodoStartConfig({
      todo,
      draft,
      bindingBackend: binding.backend,
      ownerInstanceId,
      destinationBackendSummary,
    });
  }

  private async clearActivePendingIntent(bindingId: string): Promise<void> {
    const state = this.stateByBindingId.get(bindingId);
    const pendingId = state?.activePendingIntentId;
    if (!pendingId) return;
    this.stateByBindingId.set(bindingId, {
      ...state,
      activePendingIntentId: undefined,
    });
    try {
      await this.context.store.deletePendingIntent(pendingId);
    } catch {
      // Best-effort cleanup of already-deleted pending intents.
    }
  }

  private getNavigatorState(bindingId: string): MessagingTodoNavigatorState {
    return this.stateByBindingId.get(bindingId) ?? createEmptyTodoNavigatorState();
  }

  private async hasActiveReviewPicker(bindingId: string): Promise<boolean> {
    const state = this.getNavigatorState(bindingId);
    return state.activeSubmode === "review" && state.activePendingIntentId !== undefined
      && Boolean(await this.context.store.getPendingIntent(state.activePendingIntentId, { now: this.context.now() }));
  }

  private async deliverStaleTodoNotice(
    binding: MessagingBindingRecord,
    event: MessagingInboundEvent,
  ): Promise<void> {
    await this.context.host().deliver(
      buildErrorIntent({
        id: this.context.host().newIntentId("todo-stale"),
        createdAt: this.context.now(),
        title: "To-do unavailable",
        body: "That to-do card is no longer actionable. Use /todos to view current cards.",
        recoverable: true,
      }),
      binding,
      event,
    );
  }

  private async reportUnavailableTodoRead(
    binding: MessagingBindingRecord,
    event: MessagingInboundEvent,
    error: unknown,
  ): Promise<void> {
    if (!(error instanceof TodoOwnerReadUnavailable)) throw error;
    await this.deliverTodoActionError(binding, event, error.message);
  }

  private async deliverTodoActionError(
    binding: MessagingBindingRecord,
    event: MessagingInboundEvent,
    body: string,
  ): Promise<void> {
    await this.context.host().deliver(
      buildErrorIntent({
        id: this.context.host().newIntentId("todo-error"),
        createdAt: this.context.now(),
        title: "To-do action failed",
        body,
        recoverable: true,
      }),
      binding,
      event,
    );
  }

  private recordTodoAudit(params: {
    binding: MessagingBindingRecord;
    event: MessagingInboundEvent;
    todo: ThreadTodo;
    action: string;
    summary: string;
  }): void {
    try {
      const log = this.context.host().desktopActivityLog();
      if (!log) return;
      log.record({
        platform: params.event.channel.channel,
        kind: "outbound",
        backend: params.binding.backend,
        threadId: params.binding.threadId,
        bindingId: params.binding.id,
        conversationId: params.event.channel.conversation.id,
        conversationTitle: params.event.channel.conversation.title,
        actorId: params.event.actor.platformUserId,
        actorDisplayName: params.event.actor.displayName,
        summary: params.summary,
        createdAt: this.context.now(),
        payload: {
          action: params.action,
          todoId: params.todo.id,
          todoKind: params.todo.kind,
          todoActionType: params.todo.action?.type ?? null,
        },
      });
    } catch {
      // Activity log is best-effort observability.
    }
  }
}

function isKnownPreLaunchFailureMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("access changed after you saw it")
    || lower.includes("unchecked")
    || lower.includes("cannot be a sub-thread")
    || lower.includes("no registered backend")
    || lower.includes("model catalog is unavailable")
    || lower.includes("not available on this")
  );
}

function isAlreadyRunningMessage(message: string): boolean {
  return message.toLowerCase().includes("already running");
}

function isPermanentUnpinNotNeeded(errorMessage: string | undefined): boolean {
  if (!errorMessage) return false;
  const lower = errorMessage.toLowerCase();
  return (
    lower.includes("message to unpin not found")
    || lower.includes("message is not pinned")
    || lower.includes("chat_not_modified")
    || lower.includes("message_id_invalid")
    || lower.includes("unknown message")
  );
}
