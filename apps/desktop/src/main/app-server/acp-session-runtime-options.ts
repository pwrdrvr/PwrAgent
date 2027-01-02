import { randomUUID } from "node:crypto";
import {
  buildThreadIdentityKey,
  isAcpBackendId,
  type ThreadPermissionTransition,
} from "@pwragent/shared/contracts/navigation";
import {
  ACP_PERMISSION_MODE_OPTION_ID,
  acpNativeAccessLevel,
  acpRuntimeModeIsFullAccess,
  findAcpMirroredModeConfigOption,
  findAcpPermissionModeConfigOption,
  formatAcpRuntimeModeLabel,
} from "@pwragent/shared/acp-permission-mode";
import { threadExecutionModeRank } from "@pwragent/shared/thread-execution-mode";
import {
  type AcpBackendId,
  type AppServerBackendKind,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  type BackendAcpRuntimeOptionSource,
  type BackendAcpSessionRuntimeState,
} from "@pwragent/shared/contracts/backend";
import {
  type SetAcpSessionRuntimeOptionRequest,
  type SetAcpSessionRuntimeOptionResponse,
} from "@pwragent/shared/contracts/agent";
import { getMainLogger } from "../log";
import {
  mergeAcpRuntimeState,
  type AcpBackendAdapter,
  type AcpClientLease,
  type AcpRuntimeClient,
} from "./acp-backend-adapter";
import { MAX_QUEUE_FLUSH_ATTEMPTS } from "./backend-registry-runtime-helpers";
import { formatMidTurnAutoApprovalAuditNote } from "./mid-turn-approvals";
import type { BackendRegistryOverlayStoreLike } from "./backend-registry-types";
import type { RegistryContext, RegistryHost } from "./registry-context";
import type { RegistryHostPorts } from "./registry-host-ports";

const backendRegistryLog = getMainLogger("pwragent:backend-registry");

export interface AcpSessionRuntimeOptionsHost extends Pick<RegistryHostPorts, "threadHasActiveTurn"> {
  appendPermissionTransition(params: {
    backend?: AppServerBackendKind;
    threadId: string;
    transition: ThreadPermissionTransition;
  }): Promise<void>;
  onFullAccessOptionQueued?: (backend: AcpBackendId, threadId: string) => Promise<void> | void;
  onFullAccessOptionCancelled?: (backend: AcpBackendId, threadId: string) => Promise<void> | void;
}

type AcpRuntimeOptionProvider = Pick<AcpBackendAdapter, "getSession" | "getInstalledAgent" | "upsertSession"> & {
  acquireClientForSession(...args: Parameters<AcpBackendAdapter["acquireClientForSession"]>):
    Promise<AcpClientLease<Pick<AcpRuntimeClient, "ensureSession" | "setRuntimeOption">>>;
};

type QueuedAcpRuntimeOption = {
  source: BackendAcpRuntimeOptionSource;
  optionId: string;
  value: string;
  queuedAt: number;
  queueId: string;
  flushAttempts: number;
  autoApprovedCount?: number;
  fromValue?: string;
  fromLabel?: string;
  toLabel?: string;
};

const ACP_PERMISSION_MODE_QUEUE_SLOT = "__permission_mode__";

/** Owns the runtime selection and queued provider write for each ACP session. */
export class AcpSessionRuntimeOptions {
  constructor(
    private readonly acpBackend: AcpRuntimeOptionProvider,
    private readonly overlayStore: Pick<BackendRegistryOverlayStoreLike, "setThreadExecutionMode">,
    private readonly emit: RegistryContext["emit"],
    private readonly host: RegistryHost<AcpSessionRuntimeOptionsHost>,
  ) {}

  private readonly queuedAcpRuntimeOptions = new Map<string, Map<string, QueuedAcpRuntimeOption>>();
  private readonly inflightAcpRuntimeOptions = new Map<string, Map<string, QueuedAcpRuntimeOption>>();
  private readonly queuedAcpRuntimeOptionVersions = new Map<string, number>();
  private readonly queuedAcpRuntimeOptionFlushes = new Map<string, Promise<void>>();

  /**
   * Returns the lowest queued or in-flight native permission mode value when a
   * permission mode change is waiting for an active turn to finish or flushing
   * on this ACP session. Grok's independent planning mode (`source === "mode"`)
   * and unrelated options (such as model or thought level) are excluded.
   */
  getQueuedModeOptionValue(
    backend: AcpBackendId,
    threadId: string,
  ): string | undefined {
    const queueKey = this.buildAcpRuntimeQueueKey(backend, threadId);
    const candidates = [
      this.queuedAcpRuntimeOptions.get(queueKey)?.get(ACP_PERMISSION_MODE_QUEUE_SLOT),
      this.inflightAcpRuntimeOptions.get(queueKey)?.get(ACP_PERMISSION_MODE_QUEUE_SLOT),
    ].filter((entry): entry is QueuedAcpRuntimeOption => entry !== undefined);
    if (candidates.length === 0) return undefined;
    let lowest = candidates[0]!.value;
    let lowestRank = threadExecutionModeRank(acpNativeAccessLevel(lowest) ?? "default");
    for (const candidate of candidates.slice(1)) {
      const rank = threadExecutionModeRank(acpNativeAccessLevel(candidate.value) ?? "default");
      if (rank < lowestRank) {
        lowest = candidate.value;
        lowestRank = rank;
      }
    }
    return lowest;
  }

  /**
   * Returns the queued native full-access (e.g. `yolo`) runtime mode entry
   * for this ACP thread, if one is currently queued for the next turn.
   */
  getQueuedFullAccessRuntimeOption(
    backend: AcpBackendId,
    threadId: string,
  ): { queueId: string; value: string; autoApprovedCount: number } | undefined {
    const entry = this.queuedAcpRuntimeOptions
      .get(this.buildAcpRuntimeQueueKey(backend, threadId))
      ?.get(ACP_PERMISSION_MODE_QUEUE_SLOT);
    if (!entry || !this.isAcpRuntimeExecutionModeOption({ backend, source: entry.source, optionId: entry.optionId })) {
      return undefined;
    }
    if (!acpRuntimeModeIsFullAccess(entry.value)) {
      return undefined;
    }
    return {
      queueId: entry.queueId,
      value: entry.value,
      autoApprovedCount: entry.autoApprovedCount ?? 0,
    };
  }

  /** Records one routine prompt auto-approved while a native full-access option is queued. */
  recordQueuedAutoApproved(backend: AcpBackendId, threadId: string): number {
    const entry = this.queuedAcpRuntimeOptions
      .get(this.buildAcpRuntimeQueueKey(backend, threadId))
      ?.get(ACP_PERMISSION_MODE_QUEUE_SLOT);
    if (!entry) return 0;
    entry.autoApprovedCount = (entry.autoApprovedCount ?? 0) + 1;
    return entry.autoApprovedCount;
  }

  async setAcpSessionRuntimeOption(
    params: SetAcpSessionRuntimeOptionRequest,
  ): Promise<SetAcpSessionRuntimeOptionResponse> {
    if (!isAcpBackendId(params.backend)) {
      throw new Error("ACP runtime options are only available for ACP backends");
    }
    const session = this.acpBackend.getSession(params.backend, params.threadId);
    if (!session) {
      throw new Error(`ACP session not found: ${params.threadId}`);
    }

    const currentValue = this.readAcpRuntimeOptionValue(session.acpRuntime, params);
    const queueKey = this.buildAcpRuntimeQueueKey(params.backend, params.threadId);
    const slot = this.acpRuntimeOptionQueueSlot(params.backend, params.source, params.optionId);
    const inflightEntry = this.inflightAcpRuntimeOptions.get(queueKey)?.get(slot);
    if (currentValue === params.value && (!inflightEntry || inflightEntry.value === params.value)) {
      // Re-selecting the currently applied mode while a switch for the SAME
      // slot is queued cancels the pending queue synchronously so mid-turn
      // auto-approval stops immediately. Re-selecting an unrelated option
      // (e.g. model) must not cancel a queued permission mode.
      const threadQueue = this.queuedAcpRuntimeOptions.get(queueKey);
      const queued = threadQueue?.get(slot);
      if (queued) {
        threadQueue!.delete(slot);
        if (threadQueue!.size === 0) {
          this.queuedAcpRuntimeOptions.delete(queueKey);
        }
        const autoNote = formatMidTurnAutoApprovalAuditNote(queued.autoApprovedCount ?? 0);
        const antigravityAccess = params.backend === "acp:antigravity"
          ? session.executionMode : undefined;
        await this.host().appendPermissionTransition({
          backend: params.backend,
          threadId: params.threadId,
          transition: {
            id: randomUUID(),
            fromExecutionMode: antigravityAccess ?? (acpRuntimeModeIsFullAccess(currentValue) ? "full-access" : "default"),
            toExecutionMode: antigravityAccess ?? (acpRuntimeModeIsFullAccess(queued.value) ? "full-access" : "default"),
            ...(queued.fromLabel ? { fromLabel: queued.fromLabel } : {}),
            ...(queued.toLabel ? { toLabel: queued.toLabel } : {}),
            status: "cancelled",
            occurredAt: Date.now(),
            queueId: queued.queueId,
            ...(autoNote ? { note: autoNote } : {}),
          },
        });
        if (slot === ACP_PERMISSION_MODE_QUEUE_SLOT) {
          await this.emit({
            backend: params.backend,
            notification: {
              method: "thread/executionMode/queueCleared",
              params: {
                threadId: params.threadId,
                reason: "cancelled",
              },
            },
          });
        }
        const cancelledFullAccess =
          this.isAcpRuntimeExecutionModeOption({
            backend: params.backend,
            source: queued.source,
            optionId: queued.optionId,
          })
          && acpRuntimeModeIsFullAccess(queued.value);
        if (cancelledFullAccess) {
          await this.host().onFullAccessOptionCancelled?.(params.backend, params.threadId);
        }
      }
      return {
        backend: params.backend,
        threadId: params.threadId,
        runtimeState: session.acpRuntime,
      };
    }

    if (this.host().threadHasActiveTurn(params.threadId, params.backend) || inflightEntry) {
      await this.queueAcpSessionRuntimeOption(params, inflightEntry?.value ?? currentValue);
      return {
        backend: params.backend,
        threadId: params.threadId,
        runtimeState: session.acpRuntime,
      };
    }

    return await this.applyAcpSessionRuntimeOption(params);
  }

  private async queueAcpSessionRuntimeOption(
    params: SetAcpSessionRuntimeOptionRequest,
    fromValue: string | undefined,
  ): Promise<void> {
    if (!isAcpBackendId(params.backend)) {
      return;
    }
    const queuedAt = Date.now();
    const queueId = randomUUID();
    const queueKey = this.buildAcpRuntimeQueueKey(params.backend, params.threadId);
    const slot = this.acpRuntimeOptionQueueSlot(params.backend, params.source, params.optionId);
    let threadQueue = this.queuedAcpRuntimeOptions.get(queueKey);
    if (!threadQueue) {
      threadQueue = new Map();
      this.queuedAcpRuntimeOptions.set(queueKey, threadQueue);
    }
    const existingQueue = threadQueue.get(slot);
    const fromLabel = this.formatAcpRuntimeOptionLabel(params.backend, params, fromValue);
    const toLabel = this.formatAcpRuntimeOptionLabel(params.backend, params, params.value);
    const antigravityAccess = params.backend === "acp:antigravity"
      ? this.acpBackend.getSession(params.backend, params.threadId)?.executionMode : undefined;
    threadQueue.set(slot, {
      source: params.source,
      optionId: params.optionId,
      value: params.value,
      queuedAt,
      queueId,
      flushAttempts: 0,
      fromValue,
      fromLabel,
      toLabel,
      ...(existingQueue?.autoApprovedCount ? { autoApprovedCount: existingQueue.autoApprovedCount } : {}),
    });
    this.queuedAcpRuntimeOptionVersions.set(
      queueKey,
      (this.queuedAcpRuntimeOptionVersions.get(queueKey) ?? 0) + 1,
    );

    await this.host().appendPermissionTransition({
      backend: params.backend,
      threadId: params.threadId,
      transition: {
        id: randomUUID(),
        fromExecutionMode: antigravityAccess ?? (acpRuntimeModeIsFullAccess(fromValue) ? "full-access" : "default"),
        toExecutionMode: antigravityAccess ?? (acpRuntimeModeIsFullAccess(params.value) ? "full-access" : "default"),
        fromLabel,
        toLabel,
        status: "queued",
        occurredAt: queuedAt,
        queueId,
      },
    });

    backendRegistryLog.info("queued ACP runtime option change", {
      backend: params.backend,
      threadId: params.threadId,
      source: params.source,
      optionId: params.optionId,
      from: fromValue,
      to: params.value,
      queueId,
    });

    const replacedFullAccess =
      existingQueue !== undefined
      && this.isAcpRuntimeExecutionModeOption({
        backend: params.backend,
        source: existingQueue.source,
        optionId: existingQueue.optionId,
      })
      && acpRuntimeModeIsFullAccess(existingQueue.value);
    if (
      this.isAcpRuntimeExecutionModeOption(params)
      && acpRuntimeModeIsFullAccess(params.value)
    ) {
      await this.host().onFullAccessOptionQueued?.(params.backend, params.threadId);
    } else if (replacedFullAccess) {
      await this.host().onFullAccessOptionCancelled?.(params.backend, params.threadId);
    }
  }

  async applyAcpSessionRuntimeOptionNow(
    params: SetAcpSessionRuntimeOptionRequest,
    options?: {
      fromQueue?: boolean;
      queueId?: string;
      fromValue?: string;
      fromLabel?: string;
      toLabel?: string;
      note?: string;
    },
  ): Promise<SetAcpSessionRuntimeOptionResponse> {
    return await this.applyAcpSessionRuntimeOption(params, options);
  }

  private async applyAcpSessionRuntimeOption(
    params: SetAcpSessionRuntimeOptionRequest,
    options?: {
      fromQueue?: boolean;
      queueId?: string;
      fromValue?: string;
      fromLabel?: string;
      toLabel?: string;
      note?: string;
    },
  ): Promise<SetAcpSessionRuntimeOptionResponse> {
    if (!isAcpBackendId(params.backend)) {
      throw new Error("ACP runtime options are only available for ACP backends");
    }
    using lease = await this.acpBackend.acquireClientForSession(
      params.backend,
      params.threadId,
    );
    const { client } = lease;
    const session = this.acpBackend.getSession(params.backend, params.threadId);
    if (!session) {
      throw new Error(`ACP session not found: ${params.threadId}`);
    }
    const selectsAntigravityMode = params.backend === "acp:antigravity"
      && params.source === "configOption" && params.optionId === "mode";
    if (!selectsAntigravityMode) await client.ensureSession?.(session);
    const fromValue =
      options?.fromValue ?? this.readAcpRuntimeOptionValue(session.acpRuntime, params);
    const runtimeState = this.normalizeAcpRuntimeSelectionState(
      params,
      await client.setRuntimeOption?.({
        sessionId: params.threadId,
        source: params.source,
        optionId: params.optionId,
        value: params.value,
        ...(selectsAntigravityMode ? { antigravityModeSession: session } : {}),
        // Below, the requested value is recorded and broadcast as applied.
        // A thought level the client skipped was never sent, so it must fail
        // here instead, as the agent's own refusal did.
        rejectUnofferedThoughtLevel: true,
      }),
    );
    const current = params.backend === "acp:antigravity"
      ? this.acpBackend.getSession(params.backend, params.threadId) ?? session : session;
    const mergedRuntime = mergeAcpRuntimeState(current.acpRuntime, runtimeState);
    const changesExecutionMode = this.isAcpRuntimeExecutionModeOption(params);
    const nextExecutionMode = changesExecutionMode
      ? acpRuntimeModeIsFullAccess(params.value)
        ? "full-access"
        : "default"
      : current.executionMode;
    const updatedAt = Math.max(
      current.updatedAt,
      runtimeState?.updatedAt ?? Date.now(),
    );
    this.acpBackend.upsertSession({
      ...current,
      acpRuntime: mergedRuntime,
      executionMode: nextExecutionMode,
      updatedAt,
    });
    if (changesExecutionMode) {
      await this.overlayStore.setThreadExecutionMode({
        backend: params.backend,
        threadId: params.threadId,
        executionMode: nextExecutionMode ?? "default",
        updatedAt,
      });
    }

    const fromLabel =
      options?.fromLabel ??
      this.formatAcpRuntimeOptionLabel(params.backend, params, fromValue);
    const toLabel =
      options?.toLabel ??
      this.formatAcpRuntimeOptionLabel(params.backend, params, params.value);
    await this.host().appendPermissionTransition({
      backend: params.backend,
      threadId: params.threadId,
      transition: {
        id: randomUUID(),
        fromExecutionMode: changesExecutionMode
          ? acpRuntimeModeIsFullAccess(fromValue) ? "full-access" : "default"
          : current.executionMode ?? "default",
        toExecutionMode: nextExecutionMode ?? "default",
        fromLabel,
        toLabel,
        status: "applied",
        occurredAt: Date.now(),
        queueId: options?.queueId,
        ...(options?.note ? { note: options.note } : {}),
      },
    });

    await this.emit({
      backend: params.backend,
      notification: {
        method: "thread/acpRuntime/updated",
        params: {
          threadId: params.threadId,
          acpRuntime: mergedRuntime,
        },
      },
    });
    if (nextExecutionMode !== session.executionMode) {
      await this.emit({
        backend: params.backend,
        notification: {
          method: "thread/executionMode/updated",
          params: {
            threadId: params.threadId,
            executionMode: nextExecutionMode,
          },
        },
      });
    }

    return {
      backend: params.backend,
      threadId: params.threadId,
      runtimeState: mergedRuntime,
    };
  }

  async flushQueuedAcpRuntimeOptionIfPresent(
    backend: AcpBackendId,
    threadId: string,
  ): Promise<void> {
    const queueKey = this.buildAcpRuntimeQueueKey(backend, threadId);
    for (;;) {
      const activeFlush = this.queuedAcpRuntimeOptionFlushes.get(queueKey);
      if (activeFlush) {
        const versionAtStart = this.queuedAcpRuntimeOptionVersions.get(queueKey) ?? 0;
        await activeFlush;
        // Coalesced callers return unless new entries were queued after the
        // in-flight flush started.
        const versionAfter = this.queuedAcpRuntimeOptionVersions.get(queueKey) ?? 0;
        if (versionAfter === versionAtStart || !this.queuedAcpRuntimeOptions.has(queueKey)) {
          return;
        }
        continue;
      }
      const threadQueue = this.queuedAcpRuntimeOptions.get(queueKey);
      if (!threadQueue || threadQueue.size === 0) {
        return;
      }
      const claimed = [...threadQueue.entries()].sort(([slotA], [slotB]) => {
        if (slotA === ACP_PERMISSION_MODE_QUEUE_SLOT && slotB !== ACP_PERMISSION_MODE_QUEUE_SLOT) return -1;
        if (slotB === ACP_PERMISSION_MODE_QUEUE_SLOT && slotA !== ACP_PERMISSION_MODE_QUEUE_SLOT) return 1;
        return 0;
      });
      const versionAtClaim = this.queuedAcpRuntimeOptionVersions.get(queueKey) ?? 0;
      this.queuedAcpRuntimeOptions.delete(queueKey);
      const inflight = new Map(claimed);
      this.inflightAcpRuntimeOptions.set(queueKey, inflight);
      const flush = this.applyClaimedQueuedAcpRuntimeOptions(
        backend,
        threadId,
        queueKey,
        claimed,
        inflight,
      );
      this.queuedAcpRuntimeOptionFlushes.set(queueKey, flush);
      try {
        await flush;
      } finally {
        if (this.inflightAcpRuntimeOptions.get(queueKey) === inflight) {
          this.inflightAcpRuntimeOptions.delete(queueKey);
        }
        if (this.queuedAcpRuntimeOptionFlushes.get(queueKey) === flush) {
          this.queuedAcpRuntimeOptionFlushes.delete(queueKey);
        }
      }
      if (
        (this.queuedAcpRuntimeOptionVersions.get(queueKey) ?? 0) !== versionAtClaim
        && this.queuedAcpRuntimeOptions.has(queueKey)
        && !this.host().threadHasActiveTurn(threadId, backend)
      ) {
        continue;
      }
      return;
    }
  }

  private async applyClaimedQueuedAcpRuntimeOptions(
    backend: AcpBackendId,
    threadId: string,
    queueKey: string,
    claimed: ReadonlyArray<readonly [string, QueuedAcpRuntimeOption]>,
    inflight: Map<string, QueuedAcpRuntimeOption>,
  ): Promise<void> {
    for (const [slot, queue] of claimed) {
      try {
        await this.applyClaimedQueuedAcpRuntimeOption(backend, threadId, queueKey, slot, queue);
      } finally {
        inflight.delete(slot);
      }
    }
  }

  private async applyClaimedQueuedAcpRuntimeOption(
    backend: AcpBackendId,
    threadId: string,
    queueKey: string,
    slot: string,
    queue: QueuedAcpRuntimeOption,
  ): Promise<void> {
    const autoNote = formatMidTurnAutoApprovalAuditNote(queue.autoApprovedCount ?? 0);
    try {
      await this.applyAcpSessionRuntimeOption(
        {
          backend,
          threadId,
          source: queue.source,
          optionId: queue.optionId,
          value: queue.value,
        },
        {
          fromQueue: true,
          queueId: queue.queueId,
          fromValue: queue.fromValue,
          fromLabel: queue.fromLabel,
          toLabel: queue.toLabel,
          ...(autoNote ? { note: autoNote } : {}),
        },
      );
    } catch (error) {
      const attempts = queue.flushAttempts + 1;
      if (attempts >= MAX_QUEUE_FLUSH_ATTEMPTS) {
        const failureNote = `auto-cancelled after ${MAX_QUEUE_FLUSH_ATTEMPTS} failed flush attempts`;
        await this.host().appendPermissionTransition({
          backend,
          threadId,
          transition: {
            id: randomUUID(),
            fromExecutionMode: acpRuntimeModeIsFullAccess(queue.fromValue)
              ? "full-access"
              : "default",
            toExecutionMode: acpRuntimeModeIsFullAccess(queue.value)
              ? "full-access"
              : "default",
            fromLabel: queue.fromLabel,
            toLabel: queue.toLabel,
            status: "cancelled",
            occurredAt: Date.now(),
            queueId: queue.queueId,
            note: autoNote ? `${failureNote} (${autoNote})` : failureNote,
          },
        });
        backendRegistryLog.error(
          "auto-cancelling queued ACP runtime option change after repeated failures",
          {
            backend,
            threadId,
            queueId: queue.queueId,
            attempts,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return;
      }
      const existingThreadQueue = this.queuedAcpRuntimeOptions.get(queueKey);
      if (existingThreadQueue?.has(slot)) {
        // A newer choice for the same slot was queued while we were mid-flush.
        return;
      }
      const nextThreadQueue = existingThreadQueue ?? new Map<string, QueuedAcpRuntimeOption>();
      nextThreadQueue.set(slot, {
        ...queue,
        queuedAt: Date.now(),
        flushAttempts: attempts,
      });
      if (!existingThreadQueue) {
        this.queuedAcpRuntimeOptions.set(queueKey, nextThreadQueue);
      }
      backendRegistryLog.warn("queued ACP runtime option flush failed; will retry", {
        backend,
        threadId,
        queueId: queue.queueId,
        attempts,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private isAcpPermissionModeOption(
    backend: AcpBackendId,
    source: BackendAcpRuntimeOptionSource,
    optionId: string,
  ): boolean {
    const agent = this.acpBackend.getInstalledAgent(backend);
    if (backend === "acp:grok" || agent?.registryId === "grok") {
      const permissionOptionId =
        findAcpPermissionModeConfigOption(agent?.runtimeCapabilities)?.id
        ?? ACP_PERMISSION_MODE_OPTION_ID;
      return source === "configOption" && optionId === permissionOptionId;
    }
    if (source === "mode") {
      return true;
    }
    if (source === "configOption") {
      if (this.isAcpRuntimeModeConfigOption(backend, optionId)) {
        return true;
      }
      if (
        !agent?.runtimeCapabilities?.configOptions?.length
        && (optionId === "mode"
          || optionId === "approval-mode"
          || optionId === "approval_mode")
      ) {
        return true;
      }
    }
    return false;
  }

  private acpRuntimeOptionQueueSlot(
    backend: AcpBackendId,
    source: BackendAcpRuntimeOptionSource,
    optionId: string,
  ): string {
    return this.isAcpPermissionModeOption(backend, source, optionId)
      ? ACP_PERMISSION_MODE_QUEUE_SLOT
      : `${source}:${optionId}`;
  }

  private buildAcpRuntimeQueueKey(backend: AcpBackendId, threadId: string): string {
    return buildThreadIdentityKey(backend, threadId);
  }

  private readAcpRuntimeOptionValue(
    runtime: BackendAcpSessionRuntimeState | undefined,
    params: Pick<SetAcpSessionRuntimeOptionRequest, "backend" | "source" | "optionId">,
  ): string | undefined {
    if (
      params.source === "configOption" &&
      runtime?.currentModeId &&
      this.acpRuntimeConfigOptionMirrorsMode(params.backend, params.optionId)
    ) {
      return runtime.currentModeId;
    }
    if (params.source === "configOption") {
      return runtime?.configValues?.[params.optionId];
    }
    return params.source === "mode"
      ? runtime?.currentModeId
      : runtime?.currentModelId;
  }

  private normalizeAcpRuntimeSelectionState(
    params: SetAcpSessionRuntimeOptionRequest,
    runtimeState: BackendAcpSessionRuntimeState | undefined,
  ): BackendAcpSessionRuntimeState {
    const updatedAt = runtimeState?.updatedAt ?? Date.now();
    const selectedState: BackendAcpSessionRuntimeState =
      params.source === "model"
        ? {
            currentModelId: params.value,
            updatedAt,
          }
        : params.source === "mode" ||
            this.acpRuntimeConfigOptionMirrorsMode(params.backend, params.optionId)
          ? {
              configValues:
                params.source === "configOption"
                  ? { [params.optionId]: params.value }
                  : runtimeState?.configValues,
              currentModeId: params.value,
              updatedAt,
            }
          : {
              configValues: { [params.optionId]: params.value },
              updatedAt,
            };
    return mergeAcpRuntimeState(runtimeState, selectedState) ?? selectedState;
  }

  private isAcpRuntimeModeConfigOption(
    backend: AppServerBackendKind,
    optionId: string,
  ): boolean {
    if (!isAcpBackendId(backend)) {
      return false;
    }
    const agent = this.acpBackend.getInstalledAgent(backend);
    return (
      agent?.runtimeCapabilities?.configOptions?.some(
        (option) => option.id === optionId && option.category === "mode",
      ) ?? false
    );
  }

  private acpRuntimeConfigOptionMirrorsMode(
    backend: AppServerBackendKind,
    optionId: string,
  ): boolean {
    const capabilities = isAcpBackendId(backend)
      ? this.acpBackend.getInstalledAgent(backend)?.runtimeCapabilities
      : undefined;
    return findAcpMirroredModeConfigOption(capabilities)?.id === optionId;
  }

  private isAcpRuntimeExecutionModeOption(
    params: Pick<SetAcpSessionRuntimeOptionRequest, "backend" | "source" | "optionId">,
  ): boolean {
    if (params.backend === "acp:antigravity") return false;
    const agent = isAcpBackendId(params.backend)
      ? this.acpBackend.getInstalledAgent(params.backend)
      : undefined;
    if (agent?.registryId === "grok") {
      return params.source === "configOption"
        && params.optionId === findAcpPermissionModeConfigOption(agent.runtimeCapabilities)?.id;
    }
    return (
      params.source === "mode" ||
      this.isAcpRuntimeModeConfigOption(params.backend, params.optionId)
    );
  }

  private formatAcpRuntimeOptionLabel(
    backend: AcpBackendId,
    params: Pick<SetAcpSessionRuntimeOptionRequest, "source" | "optionId">,
    value: string | undefined,
  ): string | undefined {
    if (!value) {
      return undefined;
    }
    const runtime = this.acpBackend.getInstalledAgent(backend)?.runtimeCapabilities;
    if (params.source === "configOption") {
      const option = runtime?.configOptions?.find((item) => item.id === params.optionId);
      const label = option?.values.find((item) => item.value === value)?.label;
      return formatAcpRuntimeModeLabel(label ?? value);
    }
    if (params.source === "model") {
      const label = runtime?.models?.availableModels.find((model) => model.id === value)?.label;
      return formatAcpRuntimeModeLabel(label ?? value);
    }
    const label = runtime?.modes?.availableModes.find((mode) => mode.id === value)?.label;
    return formatAcpRuntimeModeLabel(label ?? value);
  }
}
