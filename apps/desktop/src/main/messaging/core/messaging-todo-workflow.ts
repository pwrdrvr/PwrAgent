import { isDeepStrictEqual } from "node:util";
import { codexSpeedOptions, type CodexSpeed } from "@pwragent/shared/codex-speed";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { permissionForActionId, type MessagingPermissionId } from "@pwragent/shared/contracts/rbac";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";
import { displayedReasoningEffort, reasoningEffortsForModel } from "@pwragent/shared/model-defaults";
import {
  isThreadTodoPlacement,
  threadTodoBlockingItems,
  type ThreadTodo,
  type ThreadTodoMergeMethodPreferences,
  type ThreadTodosChangedEvent,
  type ThreadTodoStartedThread,
  type ThreadTodoWorkMode,
} from "@pwragent/shared/contracts/thread-todos";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { MessagingActivityStorage } from "@pwragent/owner-core/messaging-activity-storage";
import type {
  MessagingBindingRecord,
  MessagingCapabilityProfile,
  MessagingDeliveryResult,
  MessagingInboundCallbackEvent,
  MessagingInboundEvent,
  MessagingSurfaceIntent,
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
} from "./messaging-binding-helpers";
import type {
  FullAccessEscalationContext,
  FullAccessWarningResolution,
  MessagingFullAccessControls,
} from "./messaging-callback-helpers";
import { readStringValue } from "./messaging-command-helpers";
import { buildConfirmationIntent, buildErrorIntent } from "./messaging-renderer.js";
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
  buildTodoWorkModePickerIntent,
  createEmptyTodoNavigatorState,
  reconcileTodoNavigatorSelection,
  resolveEffectiveTodoStartConfig,
  resolveTodoCallbackTarget,
  selectTodoInNavigator,
  stepTodoNavigator,
  updateTodoNavigatorDraft,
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
  ) => Promise<void>;
  readonly attachStartedThreadToChildConversation: (params: {
    binding: MessagingBindingRecord;
    event: MessagingInboundEvent;
    startedThread: ThreadTodoStartedThread;
    title: string;
  }) => Promise<MessagingTodoChildAttachmentResult>;
  readonly desktopActivityLog: () => MessagingActivityStorage | undefined;
}

export interface MessagingTodoWorkflowContext {
  readonly store: Pick<
    MessagingStoreLike,
    | "findActiveBindingForChannel"
    | "findActiveBindings"
    | "findActiveBindingsForThread"
    | "getBinding"
    | "upsertBinding"
  >;
  readonly backend: Pick<
    MessagingBackendBridge,
    | "listBackends"
    | "listThreadTodos"
    | "listTodoMachineTargets"
    | "resolveThreadTodo"
    | "runThreadTodoAction"
    | "setThreadTodoAccess"
  >;
  readonly capabilityProfile: MessagingCapabilityProfile;
  readonly now: () => number;
  readonly logger: MessagingControllerLogger;
  readonly host: () => MessagingTodoWorkflowHost;
}

export class MessagingTodoWorkflow {
  private readonly renderLock = new PerKeyAsyncLock();
  private readonly stateByBindingId = new Map<string, MessagingTodoNavigatorState>();

  constructor(private readonly context: MessagingTodoWorkflowContext) {}

  async readOpenTodoCount(binding: MessagingBindingRecord): Promise<number> {
    if (!this.context.backend.listThreadTodos) return 0;
    try {
      const response = await this.listOpenTodosForBinding(binding);
      return response.todos.length;
    } catch {
      return 0;
    }
  }

  async handleThreadTodosChanged(event: ThreadTodosChangedEvent): Promise<void> {
    if (!this.context.backend.listThreadTodos) return;
    const rawBindings = event.backend && event.threadId
      ? await this.context.store.findActiveBindingsForThread({
          backend: event.backend,
          threadId: event.threadId,
        })
      : await this.context.store.findActiveBindings();
    const bindings = this.context.host()
      .filterBindingsForChannel(rawBindings)
      .filter(
        (binding) =>
          !isDefaultAgentRouteBinding(binding)
          && bindingMatchesFederationTarget(binding, event.federationTarget),
      );
    for (const binding of bindings) {
      try {
        await this.syncBindingNavigator(binding, { automatic: true });
      } catch (error) {
        this.context.logger.debug?.("messaging todo navigator sync failed", {
          bindingId: binding.id,
          error: error instanceof Error ? error.message : String(error),
          threadId: binding.threadId,
        });
      }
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
      const { todos, mergeMethods } = await this.listOpenTodosForBinding(currentBinding);
      if (todos.length === 0) {
        if (currentBinding.todoSurface || currentBinding.pinnedTodoSurface) {
          await this.retireBindingTodoUnlocked(currentBinding, event);
        }
        this.stateByBindingId.delete(currentBinding.id);
        await this.context.host().deliver(
          buildConfirmationIntent({
            id: this.context.host().newIntentId("todos-empty"),
            capabilityProfile: this.context.capabilityProfile,
            createdAt: this.context.now(),
            title: "No open to-dos",
            body: "This thread currently has no open to-do cards.",
          }),
          currentBinding,
          event,
        );
        return;
      }

      const retired = currentBinding.todoSurface || currentBinding.pinnedTodoSurface
        ? await this.retireBindingTodoUnlocked(currentBinding, event, "To-dos: moved below.")
        : currentBinding;
      const nextState = {
        ...reconcileTodoNavigatorSelection(
          this.getNavigatorState(retired.id),
          todos,
        ),
        activeSubmode: undefined,
      };
      this.stateByBindingId.set(retired.id, nextState);
      await this.renderNavigatorUnlocked({
        binding: retired,
        event,
        todos,
        mergeMethods,
        state: nextState,
      });
    });
  }

  async retireBindingTodo(
    binding: MessagingBindingRecord,
    event?: MessagingInboundEvent,
  ): Promise<MessagingBindingRecord> {
    return await this.renderLock.run(binding.id, async () => {
      const latest = (await this.context.store.getBinding(binding.id)) ?? binding;
      this.stateByBindingId.delete(latest.id);
      if (!latest.todoSurface && !latest.pinnedTodoSurface) {
        return latest;
      }
      return await this.retireBindingTodoUnlocked(latest, event);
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

    if (
      actionId === "todo:refresh"
      || actionId === "todo:back"
      || actionId === "todo:config:back"
    ) {
      await this.handleNavigationAction(binding, event, "refresh");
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
    if (actionId.startsWith("todo:dispatch:")) {
      await this.handleDispatchCallback(binding, event, actionId);
      return;
    }
  }

  private async syncBindingNavigator(
    binding: MessagingBindingRecord,
    options: { automatic: boolean; event?: MessagingInboundEvent },
  ): Promise<void> {
    await this.renderLock.run(binding.id, async () => {
      const currentBinding = await this.context.store.getBinding(binding.id);
      if (!currentBinding || currentBinding.revokedAt) {
        this.stateByBindingId.delete(binding.id);
        return;
      }
      const { todos, mergeMethods } = await this.listOpenTodosForBinding(currentBinding);
      if (todos.length === 0) {
        this.stateByBindingId.delete(currentBinding.id);
        if (currentBinding.todoSurface || currentBinding.pinnedTodoSurface) {
          await this.retireBindingTodoUnlocked(currentBinding, options.event);
        }
        return;
      }

      const previousState = this.getNavigatorState(currentBinding.id);
      const nextState = reconcileTodoNavigatorSelection(previousState, todos);
      this.stateByBindingId.set(currentBinding.id, nextState);

      if (options.automatic && nextState.activeSubmode) {
        this.context.logger.debug?.(
          "messaging deferred automatic todo refresh during active submode",
          { bindingId: currentBinding.id, threadId: currentBinding.threadId },
        );
        return;
      }

      await this.renderNavigatorUnlocked({
        binding: currentBinding,
        event: options.event,
        todos,
        mergeMethods,
        state: nextState,
      });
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
      const { todos, mergeMethods } = await this.listOpenTodosForBinding(currentBinding);
      if (todos.length === 0) {
        this.stateByBindingId.delete(currentBinding.id);
        if (currentBinding.todoSurface || currentBinding.pinnedTodoSurface) {
          await this.retireBindingTodoUnlocked(currentBinding, event);
        }
        await this.deliverStaleTodoNotice(currentBinding, event);
        return;
      }
      const currentState = this.getNavigatorState(currentBinding.id);
      const callbackTodoId = readStringValue(event.value, "todoId");
      let anchoredState = callbackTodoId
        ? selectTodoInNavigator(currentState, todos, callbackTodoId)
        : reconcileTodoNavigatorSelection(currentState, todos);
      if (mode === "prev" || mode === "next") {
        anchoredState = stepTodoNavigator(anchoredState, todos, mode);
      } else {
        anchoredState = { ...anchoredState, activeSubmode: undefined };
      }
      this.stateByBindingId.set(currentBinding.id, anchoredState);
      await this.renderNavigatorUnlocked({
        binding: currentBinding,
        event,
        todos,
        mergeMethods,
        state: anchoredState,
      });
    });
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
    const { todos, mergeMethods } = await this.listOpenTodosForBinding(binding);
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
      await this.applyDraftAndRender(binding, event, todo.id, todos, mergeMethods, {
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
      const startConfig = this.startConfigFor(binding, todo);
      const summary = await this.destinationSummaryFor(binding, startConfig);
      const modelOption = summary?.launchpadOptions?.models?.find(
        (candidate) => candidate.id === model,
      );
      const efforts = reasoningEffortsForModel(summary?.launchpadOptions, modelOption);
      const nextEffort = startConfig.reasoningEffort
        && (efforts.length === 0 || efforts.includes(startConfig.reasoningEffort))
        ? startConfig.reasoningEffort
        : undefined;
      await this.applyDraftAndRender(binding, event, todo.id, todos, mergeMethods, {
        model,
        reasoningEffort: nextEffort,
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
      await this.applyDraftAndRender(binding, event, todo.id, todos, mergeMethods, {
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
      await this.applyDraftAndRender(binding, event, todo.id, todos, mergeMethods, {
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
      const instanceLabel = readStringValue(event.value, "instanceLabel")
        ?? (instanceId ?? "This machine");
      if (
        instanceId
        && !(await this.context.host().requireRemoteScope(
          event,
          { scope: "remote", instanceId },
          "todo:config:set-machine:remote-instance",
        ))
      ) {
        return;
      }
      const patch: Partial<MessagingTodoNavigatorState["draftsByTodoId"][string]> = {
        instanceId,
        instanceLabel,
        ...(instanceId ? { placement: "top_level" } : {}),
      };
      await this.applyDraftAndRender(binding, event, todo.id, todos, mergeMethods, patch);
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
      await this.applyDraftAndRender(binding, event, todo.id, todos, mergeMethods, {
        executionMode: mode,
        fullAccessConfirmedAt: undefined,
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
      await this.applyDraftAndRender(binding, event, todo.id, todos, mergeMethods, {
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
      await this.applyDraftAndRender(binding, event, todo.id, todos, mergeMethods, {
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
    const { todos } = await this.listOpenTodosForBinding(binding);
    const target = resolveTodoCallbackTarget(todos, callbackTodoId);
    if (target.stale || target.todo.action?.type !== "start_thread") {
      await this.deliverStaleTodoNotice(binding, event);
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }
    if (actionId === "todo:full-access:cancel") {
      const state = this.getNavigatorState(binding.id);
      this.stateByBindingId.set(binding.id, { ...state, activeSubmode: undefined });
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

    const state = updateTodoNavigatorDraft(
      this.getNavigatorState(binding.id),
      target.todo.id,
      { fullAccessConfirmedAt: this.context.now() },
    );
    this.stateByBindingId.set(binding.id, { ...state, activeSubmode: undefined });
    await this.handleDispatchCallback(binding, event, "todo:dispatch:start_thread");
  }

  private async handleDispatchCallback(
    binding: MessagingBindingRecord,
    event: MessagingInboundCallbackEvent,
    actionId: string,
  ): Promise<void> {
    const callbackTodoId = readStringValue(event.value, "todoId");
    const { todos } = await this.listOpenTodosForBinding(binding);
    const target = resolveTodoCallbackTarget(todos, callbackTodoId);
    if (target.stale) {
      await this.deliverStaleTodoNotice(binding, event);
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }
    const { todo } = target;
    const action = todo.action;
    if (!action) {
      await this.deliverStaleTodoNotice(binding, event);
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }
    const expectedType = actionId.slice("todo:dispatch:".length);
    if (action.type !== expectedType) {
      await this.deliverStaleTodoNotice(binding, event);
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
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
      return;
    }

    if (action.type === "start_review") {
      this.recordTodoAudit({
        binding,
        event,
        todo,
        action: actionId,
        summary: `Opened review picker for to-do: ${todo.title}`,
      });
      await this.context.host().presentReviewPicker(binding, event);
      return;
    }

    if (!this.context.backend.runThreadTodoAction) {
      await this.deliverTodoActionError(
        binding,
        event,
        "Running thread to-do actions is not available on this runtime.",
      );
      return;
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
        return;
      }
      await this.executeSimpleDispatch(binding, event, todo, actionId, remoteTarget);
      return;
    }

    if (
      action.type === "merge_pull_request"
      || action.type === "add_forge_hands_off_rule"
    ) {
      await this.executeSimpleDispatch(binding, event, todo, actionId, remoteTarget);
      return;
    }

    if (action.type !== "start_thread") {
      return;
    }

    // start_thread dispatch
    const startConfig = this.startConfigFor(binding, todo);
    if (
      startConfig.instanceId
      && !(await this.context.host().requireRemoteScope(
        event,
        { scope: "remote", instanceId: startConfig.instanceId },
        "todo:dispatch:start_thread:remote-instance",
      ))
    ) {
      return;
    }

    if (startConfig.executionMode === "full-access") {
      if (
        !(await this.context.host().requirePermission(
          event,
          "thread.execution.full_access",
          "todo:dispatch:start_thread:full-access",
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
      const draft = this.getNavigatorState(binding.id).draftsByTodoId[todo.id];
      const warning = await this.context.host().resolveFullAccessWarning(controls, event);
      if (warning.shouldWarn && !draft?.fullAccessConfirmedAt) {
        const state = this.getNavigatorState(binding.id);
        this.stateByBindingId.set(binding.id, {
          ...state,
          selectedTodoId: todo.id,
          activeSubmode: "full_access_confirm",
        });
        await this.deliverSubmode(
          binding,
          event,
          buildTodoFullAccessConfirmIntent({
            id: this.context.host().newIntentId("todo-full-access-confirm"),
            binding,
            todo,
            canDismiss: warning.canDismiss,
            capabilityProfile: this.context.capabilityProfile,
            createdAt: this.context.now(),
          }),
        );
        return;
      }
    }

    try {
      const storedExecutionMode =
        action.executionMode ?? todo.dispatchDefaults?.threadExecutionMode ?? "default";
      if (
        startConfig.executionMode !== storedExecutionMode
        && this.context.backend.setThreadTodoAccess
      ) {
        await this.context.backend.setThreadTodoAccess({
          id: todo.id,
          executionMode: startConfig.executionMode,
          ...(remoteTarget ? { federationTarget: remoteTarget } : {}),
        });
      }
      const mutation = await this.context.backend.runThreadTodoAction({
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
        ...(startConfig.instanceId ? { startOnInstanceId: startConfig.instanceId } : {}),
        seenExecutionMode: startConfig.executionMode,
      });

      if (mutation.todo.error) {
        await this.deliverTodoActionError(binding, event, mutation.todo.error);
        await this.syncBindingNavigator(binding, { automatic: false, event });
        return;
      }

      const startedThread = mutation.todo.startedThread;
      let attachment: MessagingTodoChildAttachmentResult = { attached: false };
      if (startedThread) {
        attachment = await this.tryAutoAttachStartedThread(
          binding,
          event,
          startedThread,
          action.title ?? todo.title,
        );
      }

      this.recordTodoAudit({
        binding,
        event,
        todo,
        action: actionId,
        summary: attachment.attached
          ? `Dispatched to-do "${todo.title}" and attached child ${attachment.conversationKind} "${attachment.conversationTitle ?? attachment.conversationId}"`
          : `Dispatched to-do "${todo.title}" (${mutation.todo.result ?? "Started thread"})`,
      });

      const confirmationLines = [
        mutation.todo.result ?? "Started thread.",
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
          title: `Dispatched: ${todo.title}`,
          body: confirmationLines.join("\n"),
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
    const backends = await this.listAvailableBackends(binding, startConfig.instanceId);
    if (backends.length === 0) {
      await this.deliverTodoActionError(binding, event, "No providers are currently available.");
      return;
    }
    this.setSubmode(binding.id, todo.id, "provider");
    await this.deliverSubmode(
      binding,
      event,
      buildTodoProviderPickerIntent({
        id: this.context.host().newIntentId("todo-provider-picker"),
        binding,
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
    this.setSubmode(binding.id, todo.id, "model");
    await this.deliverSubmode(
      binding,
      event,
      buildTodoModelPickerIntent({
        id: this.context.host().newIntentId("todo-model-picker"),
        binding,
        todo,
        destinationBackend: startConfig.backend,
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
    const modelOption = summary?.launchpadOptions?.models?.find(
      (candidate) => candidate.id === startConfig.model,
    );
    const efforts = reasoningEffortsForModel(summary?.launchpadOptions, modelOption);
    const choices = efforts.length > 0 ? efforts : ["low", "medium", "high"];
    const currentEffort = displayedReasoningEffort(
      summary?.launchpadOptions,
      modelOption,
      [startConfig.reasoningEffort],
    ) ?? startConfig.reasoningEffort;
    this.setSubmode(binding.id, todo.id, "reasoning");
    await this.deliverSubmode(
      binding,
      event,
      buildTodoReasoningPickerIntent({
        id: this.context.host().newIntentId("todo-reasoning-picker"),
        binding,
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
    const startConfig = this.startConfigFor(binding, todo);
    const summary = await this.destinationSummaryFor(binding, startConfig);
    const modelOption = summary?.launchpadOptions?.models?.find(
      (candidate) => candidate.id === startConfig.model,
    );
    const speeds: CodexSpeed[] = codexSpeedOptions(
      modelOption,
      summary?.codexFastAllowed !== false,
    ).filter((speed) => !(startConfig.instanceId && speed === "ultrafast"));
    if (speeds.length <= 1) {
      await this.syncBindingNavigator(binding, { automatic: false, event });
      return;
    }
    this.setSubmode(binding.id, todo.id, "speed");
    await this.deliverSubmode(
      binding,
      event,
      buildTodoSpeedPickerIntent({
        id: this.context.host().newIntentId("todo-speed-picker"),
        binding,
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
    const machines = await this.listMachineTargets();
    this.setSubmode(binding.id, todo.id, "machine");
    await this.deliverSubmode(
      binding,
      event,
      buildTodoMachinePickerIntent({
        id: this.context.host().newIntentId("todo-machine-picker"),
        binding,
        todo,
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
    const startConfig = this.startConfigFor(binding, todo);
    const controls = await this.context.host().resolveFullAccessControls();
    const allowFullAccess =
      controls.allowEscalation
      && this.context.host().actorHasPermission(event, "thread.execution.full_access");
    this.setSubmode(binding.id, todo.id, "access");
    await this.deliverSubmode(
      binding,
      event,
      buildTodoAccessPickerIntent({
        id: this.context.host().newIntentId("todo-access-picker"),
        binding,
        todo,
        currentMode: startConfig.executionMode,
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
    this.setSubmode(binding.id, todo.id, "work_mode");
    await this.deliverSubmode(
      binding,
      event,
      buildTodoWorkModePickerIntent({
        id: this.context.host().newIntentId("todo-work-mode-picker"),
        binding,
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
    this.setSubmode(binding.id, todo.id, "placement");
    await this.deliverSubmode(
      binding,
      event,
      buildTodoPlacementPickerIntent({
        id: this.context.host().newIntentId("todo-placement-picker"),
        binding,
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
    todos: readonly ThreadTodo[],
    mergeMethods: ThreadTodoMergeMethodPreferences | undefined,
    patch: Partial<MessagingTodoNavigatorState["draftsByTodoId"][string]>,
  ): Promise<void> {
    await this.renderLock.run(binding.id, async () => {
      const currentBinding = (await this.context.store.getBinding(binding.id)) ?? binding;
      if (currentBinding.revokedAt) return;
      const updated = updateTodoNavigatorDraft(
        reconcileTodoNavigatorSelection(this.getNavigatorState(currentBinding.id), todos),
        todoId,
        patch,
      );
      const nextState: MessagingTodoNavigatorState = {
        ...updated,
        selectedTodoId: todoId,
        activeSubmode: undefined,
      };
      this.stateByBindingId.set(currentBinding.id, nextState);
      await this.renderNavigatorUnlocked({
        binding: currentBinding,
        event,
        todos,
        mergeMethods,
        state: nextState,
      });
    });
  }

  private async deliverSubmode(
    binding: MessagingBindingRecord,
    event: MessagingInboundEvent,
    intent: MessagingSurfaceIntent,
  ): Promise<void> {
    const result = await this.context.host().deliver(intent, binding, event);
    if (!result.surface) return;
    if (!isDeepStrictEqual(result.surface, binding.todoSurface)) {
      const latest = (await this.context.store.getBinding(binding.id)) ?? binding;
      if (!latest.revokedAt) {
        await this.context.store.upsertBinding({
          ...latest,
          todoSurface: result.surface,
          updatedAt: this.context.now(),
        });
      }
    }
  }

  private async renderNavigatorUnlocked(params: {
    binding: MessagingBindingRecord;
    event?: MessagingInboundEvent;
    todos: readonly ThreadTodo[];
    mergeMethods?: ThreadTodoMergeMethodPreferences;
    state: MessagingTodoNavigatorState;
  }): Promise<MessagingBindingRecord> {
    const { binding, event, todos, mergeMethods, state } = params;
    const todo = todos[state.selectedIndex] ?? todos[0];
    if (!todo) return binding;

    const draft = state.draftsByTodoId[todo.id];
    const startConfig = todo.action?.type === "start_thread"
      ? resolveEffectiveTodoStartConfig({
          todo,
          draft,
          bindingBackend: binding.backend,
        })
      : undefined;
    const [destinationBackendSummary, availableBackends, machineTargets, controls] =
      startConfig
        ? await Promise.all([
            this.destinationSummaryFor(binding, startConfig),
            this.listAvailableBackends(binding, startConfig.instanceId),
            this.listMachineTargets(),
            Promise.resolve(this.context.host().resolveFullAccessControls()),
          ])
        : [undefined, undefined, undefined, undefined];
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
      destinationBackendSummary,
      availableBackends,
      machineTargets,
      mergeMethods,
      allowFullAccessEscalation: controls?.allowEscalation,
      canChooseMachine,
      capabilityProfile: this.context.capabilityProfile,
      createdAt: this.context.now(),
    });

    const result = await this.context.host().deliver(intent, binding, event);
    const latestBinding = await this.context.store.getBinding(binding.id);
    if (latestBinding?.revokedAt) {
      return latestBinding;
    }
    const currentBinding = latestBinding ?? binding;
    if (!result.surface) {
      return currentBinding;
    }

    const nextPinned = result.outcome === "pinned"
      ? result.surface
      : currentBinding.pinnedTodoSurface;
    const surfaceUnchanged =
      isDeepStrictEqual(currentBinding.todoSurface, result.surface)
      && isDeepStrictEqual(currentBinding.pinnedTodoSurface, nextPinned);
    if (surfaceUnchanged) {
      return currentBinding;
    }

    return await this.context.store.upsertBinding({
      ...currentBinding,
      pinnedTodoSurface: nextPinned,
      todoSurface: result.surface,
      updatedAt: this.context.now(),
    });
  }

  private async retireBindingTodoUnlocked(
    binding: MessagingBindingRecord,
    event?: MessagingInboundEvent,
    retiredText?: string,
  ): Promise<MessagingBindingRecord> {
    const todoSurface = binding.todoSurface ?? binding.pinnedTodoSurface;
    if (!todoSurface) {
      return binding;
    }

    try {
      await this.context.host().deliver(
        buildTodoRetiredIntent({
          id: this.context.host().newIntentId("todo-retire"),
          binding,
          createdAt: this.context.now(),
          text: retiredText,
        }),
        binding,
        event,
      );
    } catch (error) {
      this.context.logger.debug?.("messaging todo retirement update failed", {
        bindingId: binding.id,
        error: error instanceof Error ? error.message : String(error),
        threadId: binding.threadId,
      });
    }

    if (binding.pinnedTodoSurface) {
      try {
        await this.context.host().deliver(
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
            targetSurface: binding.pinnedTodoSurface,
          },
          binding,
          event,
        );
      } catch (error) {
        this.context.logger.debug?.("messaging todo retirement unpin failed", {
          bindingId: binding.id,
          error: error instanceof Error ? error.message : String(error),
          threadId: binding.threadId,
        });
      }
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

  private async listOpenTodosForBinding(binding: MessagingBindingRecord): Promise<{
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
    return {
      todos: response.todos.filter((todo) => todo.status === "open"),
      mergeMethods: response.mergeMethods,
    };
  }

  private async destinationSummaryFor(
    binding: MessagingBindingRecord,
    startConfig: { backend: AppServerBackendKind; instanceId?: string },
  ): Promise<BackendSummary | undefined> {
    const target: FederationTarget | undefined = startConfig.instanceId
      ? { scope: "remote", instanceId: startConfig.instanceId }
      : federationTargetForBinding(binding);
    return await this.context.host().getBackendSummary(startConfig.backend, target);
  }

  private async listAvailableBackends(
    binding: MessagingBindingRecord,
    instanceId?: string,
  ): Promise<BackendSummary[]> {
    if (!this.context.backend.listBackends) return [];
    try {
      const target: FederationTarget | undefined = instanceId
        ? { scope: "remote", instanceId }
        : federationTargetForBinding(binding);
      const listed = await this.context.backend.listBackends(
        target ? { federationTarget: target } : {},
      );
      return listed.backends.filter((backend) => backend.available !== false);
    } catch {
      return [];
    }
  }

  private async listMachineTargets(): Promise<MessagingTodoMachineTarget[]> {
    if (!this.context.backend.listTodoMachineTargets) {
      return [{ label: "This machine", isLocal: true }];
    }
    try {
      return await this.context.backend.listTodoMachineTargets();
    } catch {
      return [{ label: "This machine", isLocal: true }];
    }
  }

  private startConfigFor(binding: MessagingBindingRecord, todo: ThreadTodo) {
    const draft = this.getNavigatorState(binding.id).draftsByTodoId[todo.id];
    return resolveEffectiveTodoStartConfig({
      todo,
      draft,
      bindingBackend: binding.backend,
    });
  }

  private getNavigatorState(bindingId: string): MessagingTodoNavigatorState {
    return this.stateByBindingId.get(bindingId) ?? createEmptyTodoNavigatorState();
  }

  private setSubmode(
    bindingId: string,
    todoId: string,
    activeSubmode: MessagingTodoNavigatorState["activeSubmode"],
  ): void {
    const current = this.getNavigatorState(bindingId);
    this.stateByBindingId.set(bindingId, {
      ...current,
      selectedTodoId: todoId,
      activeSubmode,
    });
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
        body: "That to-do card is no longer open. Use /todos to view current cards.",
        recoverable: true,
      }),
      binding,
      event,
    );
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
