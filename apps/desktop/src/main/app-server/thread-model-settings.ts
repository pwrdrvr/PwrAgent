import { isMethodUnavailableError } from "@pwragent/owner-core/codex-app-server/client";
import { selectedCodexSpeed } from "@pwragent/shared/codex-speed";
import { isDaybreak, modelCyberPrograms } from "@pwragent/shared/codex-daybreak";
import { buildThreadIdentityKey, isAcpBackendId, type ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import {
  parseCodexProviderModelId,
  type CodexModelProviderSettings,
} from "@pwragent/shared/codex-model-providers";
import { providerPickerValue } from "@pwragent/shared/provider-picker";
import { formatUnavailableModelMessage } from "@pwragent/shared/unavailable-model";
import { type AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  type ApplyThreadModelMigrationRequest,
  type ApplyThreadModelMigrationResponse,
  type SetThreadModelSettingsRequest,
  type SetThreadModelSettingsResponse,
} from "@pwragent/shared/contracts/agent";
import {
  type DesktopProviderModelDefaults,
  type DesktopProviderThreadModelMigration,
} from "@pwragent/shared/contracts/settings";
import { findOfferedModelOption } from "@pwragent/shared/model-context-variant";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { findAcpModelConfigOption, findAcpThoughtLevelConfigOption, type AcpBackendAdapter } from "./acp-backend-adapter";
import type { BackendClient, ModelSettings } from "./backend-registry-types";
import type { RegistryContext, RegistryHost } from "./registry-context";
import type { RegistryHostPorts } from "./registry-host-ports";
import type { ThreadInfoStore } from "./thread-info-store";
import { assertThreadModelSettingsAvailable } from "./thread-model-admission";
import { ThreadSettingsConflict } from "./thread-settings-state";
import { buildActiveTurnKey, executionModeQueueKey } from "./thread-turn-keys";

export interface ThreadModelSettingsHost extends Pick<RegistryHostPorts,
  "findThreadForWorkspaceHandoff" | "getBackendLaunchpadOptions" | "resolveModelSettings" | "threadHasActiveTurn" | "getActiveTurnForThread"
> {
  readonly acpSessionPromptLocks: Pick<PerKeyAsyncLock, "run">;
  readonly threadInfoStore: Pick<ThreadInfoStore, "getSummary">;
}

type ThreadModelSettingsConfiguration = {
  resolveProviderModelDefaultsFn(): Record<string, DesktopProviderModelDefaults>;
  resolveProviderThreadModelMigrationsFn(): Record<string, DesktopProviderThreadModelMigration>;
  resolveCodexModelProvidersFn(): CodexModelProviderSettings[];
};

type ModelUpdateMetadata = Pick<ThreadOverlayState, "modelMigrationRevision" | "modelSettingsManuallyUpdatedAt">;

/** Owns the thread model mutation and migration queue. */
export class ThreadModelSettings {
  private readonly threadModelSettingsLocks = new PerKeyAsyncLock();
  private readonly manualSettingsDuringTurn = new Set<string>();

  hasPendingManualSettings(identity: { backend: AppServerBackendKind; threadId: string }): boolean {
    const active = this.host().getActiveTurnForThread(identity);
    return !!active && this.manualSettingsDuringTurn.has(buildActiveTurnKey(active.backend, active.threadId, active.turnId));
  }

  forgetPendingManualSettings(key: string): void { this.manualSettingsDuringTurn.delete(key); }

  constructor(
    private readonly overlayStore: Pick<RegistryContext["stores"]["threads"], "getThreadOverlayState" | "setThreadModelSettings">,
    private readonly codexClient: Pick<BackendClient, "updateThreadMetadata" | "modelProviderForThread" | "readThreadModelSettings" | "reportedModelProviderForThread">,
    private readonly acpBackend:
      Pick<AcpBackendAdapter, "acquireClientForSession" | "getInstalledAgent" | "getSession">
      & Partial<Pick<AcpBackendAdapter, "getLaunchpadOptions" | "upsertSession">>,
    private readonly configuration: ThreadModelSettingsConfiguration,
    private readonly emit: RegistryContext["emit"],
    private readonly host: RegistryHost<ThreadModelSettingsHost>,
  ) {}

  // Observations and accepted turn overrides also read/write the overlay and
  // broadcast thread/modelSettings/updated. Sharing the per-thread lock keeps
  // SQLite commits and renderer broadcasts strictly ordered.
  runWithLock<T>(
    identity: { backend: AppServerBackendKind; threadId: string },
    work: () => Promise<T>,
  ): Promise<T> {
    return this.threadModelSettingsLocks.run(buildThreadIdentityKey(identity.backend, identity.threadId), work);
  }

  runCodexSettingsObservation(threadId: string, observe: () => Promise<void>): Promise<void> {
    return this.runWithLock({ backend: "codex", threadId }, observe);
  }

  async setThreadModelSettings(
    params: SetThreadModelSettingsRequest,
    beforeApply?: () => Promise<void>,
    strict = false,
  ): Promise<SetThreadModelSettingsResponse> {
    if (params.resetCyberAccess && (params.backend !== "codex" || params.cyberAccessProgram !== undefined)) {
      throw new Error("Reset Cyber access separately from selecting a program on a Codex thread.");
    }
    const modelSettingsManuallyUpdatedAt =
      "model" in params || "reasoningEffort" in params || "cyberAccessProgram" in params || params.resetCyberAccess
        ? Date.now()
        : undefined;
    return await this.threadModelSettingsLocks.run(
      buildThreadIdentityKey(params.backend, params.threadId),
      async () => {
        await beforeApply?.();
        const observedCodexSettings = await this.assertRequestedThreadModelAvailable(params);
        return await this.setThreadModelSettingsInternal(
          params,
          modelSettingsManuallyUpdatedAt === undefined ? {} : { modelSettingsManuallyUpdatedAt },
          observedCodexSettings,
          beforeApply,
          strict,
        );
      },
    );
  }

  private async setThreadModelSettingsInternal(
    params: SetThreadModelSettingsRequest,
    metadata: ModelUpdateMetadata,
    observedCodexSettings?: { model?: string; reasoningEffort?: string },
    beforeApply?: () => Promise<void>,
    strict = false,
  ): Promise<SetThreadModelSettingsResponse> {
    const identity = {
      backend: params.backend,
      threadId: params.threadId,
    };
    const current = await this.overlayStore.getThreadOverlayState(identity);
    const acpBackend = isAcpBackendId(params.backend) ? params.backend : undefined;
    const requestedModel = params.model;
    const hasExplicitEffort = "reasoningEffort" in params;
    // Older or externally created threads may lack a PwrAgent model overlay.
    // An effort-only edit still needs the model against which to validate it.
    const needsProviderSettings = current?.model === undefined
      ? !hasExplicitEffort || requestedModel === undefined
      : !hasExplicitEffort && requestedModel !== undefined && requestedModel !== current.model
        && current.reasoningEffort === undefined;
    const liveCodexSettings = needsProviderSettings && params.backend === "codex"
      ? observedCodexSettings ?? await this.codexClient.readThreadModelSettings?.({ threadId: params.threadId })
        .catch(() => undefined)
      : undefined;
    const acpRuntime = needsProviderSettings && acpBackend
      ? this.acpBackend.getSession(acpBackend, params.threadId)?.acpRuntime
      : undefined;
    const acpCapabilities = acpRuntime && acpBackend
      ? this.acpBackend.getInstalledAgent(acpBackend)?.runtimeCapabilities
      : undefined;
    const acpModelOption = findAcpModelConfigOption(acpCapabilities);
    const acpEffortOption = findAcpThoughtLevelConfigOption(acpCapabilities);
    const cachedSettings = needsProviderSettings ? this.host().threadInfoStore.getSummary(identity) : undefined;
    const acpModel = (acpModelOption && acpRuntime?.configValues?.[acpModelOption.id])
      ?? acpRuntime?.currentModelId;
    const currentModel = current?.model
      ?? liveCodexSettings?.model
      ?? acpModel
      ?? cachedSettings?.model;
    // A provider can still report the previous model until the next turn.
    // Use an observed effort only if its source model matches the current one.
    const currentEffort = current?.reasoningEffort
      ?? (currentModel === undefined ? undefined
        : (liveCodexSettings?.model === currentModel ? liveCodexSettings.reasoningEffort : undefined)
          ?? (acpModel === currentModel
            ? (acpEffortOption && acpRuntime?.configValues?.[acpEffortOption.id]) ?? acpRuntime?.reasoningEffort
            : undefined)
          ?? (cachedSettings?.model === currentModel ? cachedSettings.reasoningEffort : undefined));
    const modelChanged =
      requestedModel !== undefined && requestedModel !== currentModel;
    let fallbackReasoningEfforts: ModelSettings["fallbackReasoningEfforts"];
    if (modelChanged && !hasExplicitEffort) {
      const providerKey = providerPickerValue(params.backend, requestedModel);
      const configured = this.configuration.resolveProviderModelDefaultsFn()[providerKey];
      fallbackReasoningEfforts = [
        configured?.reasoningEffortsByModel[requestedModel],
        currentEffort,
      ];
    }
    // A reset alone must work even when the catalog has dropped the model
    // itself. Do not substitute a new default or discard the saved effort.
    const resetOnly = params.resetCyberAccess && !("model" in params || "reasoningEffort" in params
      || "serviceTier" in params || "fastMode" in params);
    const modelSettings = resetOnly ? {
      model: current?.model,
      reasoningEffort: current?.reasoningEffort,
      serviceTier: current?.serviceTier,
      fastMode: current?.fastMode,
    } : await this.host().resolveModelSettings(
      params.backend,
      {
        model: "model" in params ? params.model : currentModel,
        reasoningEffort:
          hasExplicitEffort
            ? params.reasoningEffort
            : modelChanged
              ? undefined
              : currentEffort,
        reasoningEffortsByModel: current?.reasoningEffortsByModel,
        fallbackReasoningEfforts,
        serviceTier:
          "serviceTier" in params
            ? params.serviceTier
            : "fastMode" in params
              ? undefined
              : current?.serviceTier,
        fastMode: "fastMode" in params ? params.fastMode : current?.fastMode,
        cyberAccessProgram: params.resetCyberAccess ? undefined : params.cyberAccessProgram ?? current?.cyberAccessProgram,
      },
      "settings-refresh",
    );
    if (strict && (("model" in params && params.model !== modelSettings.model)
      || ("reasoningEffort" in params && params.reasoningEffort !== modelSettings.reasoningEffort)
      || (params.backend === "codex" && selectedCodexSpeed(current ?? {}) !== selectedCodexSpeed(modelSettings)))) {
      throw new ThreadSettingsConflict();
    }
    await beforeApply?.();
    return this.applyResolvedSettings(params, current, modelSettings, metadata, beforeApply);
  }

  private async applyResolvedSettings(
    params: SetThreadModelSettingsRequest,
    current: ThreadOverlayState | undefined,
    modelSettings: ModelSettings,
    metadata: ModelUpdateMetadata,
    beforeApply?: () => Promise<void>,
  ): Promise<SetThreadModelSettingsResponse> {
    const acpBackend = isAcpBackendId(params.backend) ? params.backend : undefined;
    const acpRuntimeModelChanged =
      modelSettings.model !== current?.model ||
      modelSettings.reasoningEffort !== current?.reasoningEffort;
    const persistModelSettings = async (): Promise<void> => {
      await beforeApply?.();
      if (params.resetCyberAccess && isDaybreak(current?.cyberAccessProgram)) {
        try {
          await this.codexClient.updateThreadMetadata?.({ threadId: params.threadId, daybreakEnabled: false });
        } catch (error) {
          // Older Codex builds can lack the method or just the Daybreak field.
          if (!isMethodUnavailableError(error, "thread/metadata/update")
            && !/unknown field.*daybreakEnabled/i.test(String(error))) throw error;
        }
      }
      if (params.backend === "codex" && params.cyberAccessProgram !== undefined
        && params.cyberAccessProgram !== current?.cyberAccessProgram) {
        if (!this.codexClient.updateThreadMetadata) throw new Error("This Codex version cannot save Daybreak settings.");
        await this.codexClient.updateThreadMetadata({
          threadId: params.threadId,
          daybreakEnabled: isDaybreak(params.cyberAccessProgram),
        });
      }
      await this.overlayStore.setThreadModelSettings({
        backend: params.backend,
        threadId: params.threadId,
        ...modelSettings,
        ...(params.resetCyberAccess ? { resetCyberAccess: true as const } : {}),
        ...metadata,
      });
      if (metadata.modelSettingsManuallyUpdatedAt !== undefined) {
        const active = this.host().getActiveTurnForThread(params);
        if (active) this.manualSettingsDuringTurn.add(buildActiveTurnKey(active.backend, active.threadId, active.turnId));
      }
    };
    if (acpBackend && modelSettings.model && acpRuntimeModelChanged) {
      const runtimeModel = modelSettings.model;
      await this.host().acpSessionPromptLocks.run(
        executionModeQueueKey(acpBackend, params.threadId),
        async () => {
          if (!this.host().threadHasActiveTurn(params.threadId, acpBackend)) {
            const session = this.acpBackend.getSession(
              acpBackend,
              params.threadId,
            );
            if (!session) {
              throw new Error(`ACP session not found: ${params.threadId}`);
            }
            using lease = await this.acpBackend.acquireClientForSession(
              acpBackend,
              params.threadId,
            );
            const { client } = lease;
            const priorAcpRuntime = session.acpRuntime;
            const restorePriorAcpRuntime = async (): Promise<void> => {
              const latest = this.acpBackend.getSession(acpBackend, params.threadId);
              if (latest && priorAcpRuntime) {
                this.acpBackend.upsertSession?.({
                  ...latest,
                  acpRuntime: priorAcpRuntime,
                });
                await this.emit({
                  backend: acpBackend,
                  notification: {
                    method: "thread/acpRuntime/updated",
                    params: {
                      threadId: params.threadId,
                      acpRuntime: priorAcpRuntime,
                    },
                  },
                });
              }
            };
            await client.ensureSession?.(session);
            const liveModelsAfterEnsure =
              this.acpBackend.getLaunchpadOptions?.(acpBackend)?.models ?? [];
            if (
              liveModelsAfterEnsure.length > 0
              && !liveModelsAfterEnsure.some((model) => model.id === runtimeModel)
            ) {
              await restorePriorAcpRuntime();
              throw new Error(formatUnavailableModelMessage({
                backend: acpBackend,
                model: runtimeModel,
                availableModels: liveModelsAfterEnsure.map((model) => model.id),
              }));
            }
            try {
              await beforeApply?.();
              await client.setRuntimeOption?.({
                sessionId: params.threadId,
                source: "model",
                optionId: "model",
                value: runtimeModel,
                reasoningEffort: modelSettings.reasoningEffort,
              });
            } catch (error) {
              await restorePriorAcpRuntime();
              const liveModelsAfterError =
                this.acpBackend.getLaunchpadOptions?.(acpBackend)?.models ?? [];
              if (
                liveModelsAfterError.length > 0
                && !liveModelsAfterError.some((model) => model.id === runtimeModel)
              ) {
                throw new Error(formatUnavailableModelMessage({
                  backend: acpBackend,
                  model: runtimeModel,
                  availableModels: liveModelsAfterError.map((model) => model.id),
                }), { cause: error });
              }
              throw error;
            }
          }
          await persistModelSettings();
        },
      );
    } else {
      await persistModelSettings();
    }

    await this.emit({
      backend: params.backend,
      notification: {
        method: "thread/modelSettings/updated",
        params: {
          threadId: params.threadId,
          ...modelSettings,
          ...(params.resetCyberAccess ? { cyberAccessProgram: null } : {}),
        },
      },
    });

    return {
      backend: params.backend,
      threadId: params.threadId,
      ...modelSettings,
    };
  }

  async applyThreadModelMigration(
    params: ApplyThreadModelMigrationRequest,
  ): Promise<ApplyThreadModelMigrationResponse> {
    // Keep the eligibility check and revision write in the same queue as
    // manual model settings, including speed changes that read the provider.
    return await this.threadModelSettingsLocks.run(
      buildThreadIdentityKey(params.backend, params.threadId),
      () => this.applyThreadModelMigrationInternal(params),
    );
  }

  private async applyThreadModelMigrationInternal(
    params: ApplyThreadModelMigrationRequest,
  ): Promise<ApplyThreadModelMigrationResponse> {
    const current = await this.overlayStore.getThreadOverlayState({
      backend: params.backend,
      threadId: params.threadId,
    });
    const migrations = this.configuration.resolveProviderThreadModelMigrationsFn();
    const providerSummary = params.backend === "codex"
      && !current?.model && !params.threadModel && Object.keys(migrations).length > 0
      ? await this.host().findThreadForWorkspaceHandoff({
          backend: params.backend, threadId: params.threadId, callerReason: "thread-model-migration",
        })
      : undefined;
    const providerKey = providerPickerValue(params.backend, current?.model ?? params.threadModel ?? providerSummary?.model);
    const migration = migrations[providerKey];
    if (!migration || providerPickerValue(params.backend, migration.model) !== providerKey) {
      return {
        backend: params.backend,
        threadId: params.threadId,
        status: "none",
      };
    }

    if (current?.modelMigrationRevision === migration.revision) {
      return {
        backend: params.backend,
        threadId: params.threadId,
        status: "already-applied",
        revision: migration.revision,
        model: current.model,
        reasoningEffort: current.reasoningEffort,
      };
    }

    if (
      current?.modelSettingsManuallyUpdatedAt !== undefined
      && current.modelSettingsManuallyUpdatedAt >= migration.createdAt
    ) {
      await this.overlayStore.setThreadModelSettings({
        backend: params.backend,
        threadId: params.threadId,
        model: current.model,
        reasoningEffort: current.reasoningEffort,
        serviceTier: current.serviceTier,
        fastMode: current.fastMode,
        modelMigrationRevision: migration.revision,
        modelSettingsManuallyUpdatedAt:
          current.modelSettingsManuallyUpdatedAt,
      });
      return {
        backend: params.backend,
        threadId: params.threadId,
        status: "acknowledged-manual-change",
        revision: migration.revision,
        model: current.model,
        reasoningEffort: current.reasoningEffort,
      };
    }

    const migrationUsesSourceFilter =
      migration.sourceModels !== undefined
      || migration.includeThreadsWithoutModel === true;
    const needsThreadSummary =
      params.threadCreatedAt === undefined
      || (
        migrationUsesSourceFilter
        && current?.model === undefined
        && params.threadModel === undefined
      );
    const threadSummary = providerSummary ?? (needsThreadSummary
      ? await this.host().findThreadForWorkspaceHandoff({
          backend: params.backend,
          callerReason: "thread-model-migration",
          threadId: params.threadId,
        })
      : undefined);
    const threadCreatedAt =
      params.threadCreatedAt ?? threadSummary?.createdAt;
    if (threadCreatedAt === undefined) {
      return {
        backend: params.backend,
        threadId: params.threadId,
        status: "metadata-unavailable",
        revision: migration.revision,
        model: current?.model,
        reasoningEffort: current?.reasoningEffort,
      };
    }

    if (threadCreatedAt > migration.createdAt) {
      await this.overlayStore.setThreadModelSettings({
        backend: params.backend,
        threadId: params.threadId,
        model: current?.model,
        reasoningEffort: current?.reasoningEffort,
        serviceTier: current?.serviceTier,
        fastMode: current?.fastMode,
        modelMigrationRevision: migration.revision,
      });
      return {
        backend: params.backend,
        threadId: params.threadId,
        status: "acknowledged-new-thread",
        revision: migration.revision,
        model: current?.model,
        reasoningEffort: current?.reasoningEffort,
      };
    }

    const sourceModel =
      current?.model
      ?? params.threadModel
      ?? threadSummary?.model;
    const sourceModelSelected =
      !migrationUsesSourceFilter
      || (
        sourceModel
          ? migration.sourceModels?.includes(sourceModel) === true
          : migration.includeThreadsWithoutModel === true
      );
    if (!sourceModelSelected) {
      await this.overlayStore.setThreadModelSettings({
        backend: params.backend,
        threadId: params.threadId,
        model: current?.model,
        reasoningEffort: current?.reasoningEffort,
        serviceTier: current?.serviceTier,
        fastMode: current?.fastMode,
        modelMigrationRevision: migration.revision,
      });
      return {
        backend: params.backend,
        threadId: params.threadId,
        status: "acknowledged-source-model",
        revision: migration.revision,
        model: current?.model ?? sourceModel,
        reasoningEffort: current?.reasoningEffort,
      };
    }

    const catalogOptions = await this.host().getBackendLaunchpadOptions(
      params.backend,
      "settings-refresh",
    );
    const catalogModels = catalogOptions?.models ?? [];
    const target = findOfferedModelOption(catalogModels, migration.model);
    // An automatic migration must not revoke access or block a turn that
    // can still run on the saved model. Leave the revision open for retry.
    if (
      (catalogModels.length > 0 && !target)
      || (current?.cyberAccessProgram !== undefined
        && !modelCyberPrograms(target).includes(current.cyberAccessProgram))
    ) {
      return {
        backend: params.backend,
        threadId: params.threadId,
        status: "unavailable",
        revision: migration.revision,
        model: migration.model,
        reasoningEffort: migration.reasoningEffort,
      };
    }

    // Resolve once against the snapshot we checked. Looking up the catalog
    // again at commit time could replace a vanished target with the default.
    const resolved = await this.host().resolveModelSettings(
      params.backend,
      {
        model: migration.model,
        reasoningEffort: migration.reasoningEffort,
        serviceTier: current?.serviceTier,
        fastMode: current?.fastMode,
        cyberAccessProgram: current?.cyberAccessProgram,
      },
      "settings-refresh",
      catalogOptions ?? {},
    );
    if (
      resolved.model !== migration.model
      || (
        migration.reasoningEffort !== undefined
        && resolved.reasoningEffort !== migration.reasoningEffort
      )
    ) {
      return {
        backend: params.backend,
        threadId: params.threadId,
        status: "unavailable",
        revision: migration.revision,
        model: migration.model,
        reasoningEffort: migration.reasoningEffort,
      };
    }

    const response = await this.applyResolvedSettings(
      { backend: params.backend, threadId: params.threadId },
      current,
      resolved,
      { modelMigrationRevision: migration.revision },
    );
    return {
      ...response,
      status: "applied",
      revision: migration.revision,
    };
  }

  async observeCodexThreadProvider(threadId: string) {
    if (this.configuration.resolveCodexModelProvidersFn().length > 0
      && this.codexClient.reportedModelProviderForThread
      && !this.codexClient.reportedModelProviderForThread(threadId)) {
      return await this.codexClient.readThreadModelSettings?.({ threadId }) ?? {};
    }
  }

  async assertRequestedThreadModelAvailable(params: {
    backend: AppServerBackendKind;
    threadId: string;
    model?: string;
  }): Promise<{ model?: string; reasoningEffort?: string } | undefined> {
    if (params.model === undefined) return;
    assertThreadModelSettingsAvailable(params.backend,
      await this.host().getBackendLaunchpadOptions(params.backend, "model-override-admission"),
      { model: params.model });
    if (params.backend === "codex") {
      const observedCodexSettings = await this.observeCodexThreadProvider(params.threadId);
      this.assertCodexModelKeepsThreadProvider(params.threadId, params.model);
      return observedCodexSettings;
    }
  }

  /**
   * Codex fixes a thread's model provider when the thread starts; turn/start
   * cannot change it. A model from another provider would fail on the next
   * turn, after the operator had moved on, so refuse it here with the way out.
   */
  private assertCodexModelKeepsThreadProvider(threadId: string, model: string): void {
    const threadProvider = this.codexClient.modelProviderForThread?.(threadId);
    const requestedProvider = parseCodexProviderModelId(model).providerId;
    if (threadProvider === requestedProvider) return;
    const providers = this.configuration.resolveCodexModelProvidersFn();
    const label = (id: string | undefined): string =>
      id ? providers.find((provider) => provider.id === id)?.name ?? id : "Codex's default provider";
    throw new Error(
      `This thread runs on ${label(threadProvider)}, so it cannot switch to a ${label(requestedProvider)} model. `
      + "Hand the thread off to a new thread to use that model.",
    );
  }
}
