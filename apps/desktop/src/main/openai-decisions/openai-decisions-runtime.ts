import os from "node:os";
import path from "node:path";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { resolveDecisionModelSettings } from "@pwragent/shared/decision-models";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { resolveScratchProjectsRoots } from "../app-server/scratch-projects";
import { threadDecisionBatchDirectory } from "../app-server/thread-assets";
import {
  isDecisionProviderEnabled,
  readSystemOneTarget,
  resolveDefaultDecisionProvider,
  type DecisionSettingsReader,
} from "./decision-provider-targets";
import type { PwrAgentOpenAIDecisionsHandler } from "../agent-tools/pwragent-openai-decisions-agent-tools";
import { getMainLogger } from "../log";
import { resolveActiveProfileName, resolvePwragentRoot } from "../profile";
import type { OpenAIDecisionRegistryStorage } from "../storage/openai-decision-store";
import { createOpenAIDecisionStorage } from "../storage/desktop-runtime-storage";
import type { DecisionFileAccess } from "./decision-io-files";
import {
  OpenAIDecisionsService,
  type OpenAIDecisionsAttemptsUsage,
  type OpenAIDecisionsServiceOptions,
  type OpenAIDecisionsUsageRecorder,
  type SystemOneDecisionUsageRecord,
  type SystemOneDecisionUsageRecorder,
} from "./openai-decisions-service";

const openAIDecisionsLog = getMainLogger("pwragent:openai-decisions");

let flushPendingUsage: (() => Promise<void>) | undefined;
let flushUsageOnly: (() => Promise<void>) | undefined;
let recordExternalUsage: OpenAIDecisionsUsageRecorder | undefined;
let recordExternalSystemOneUsage: SystemOneDecisionUsageRecorder | undefined;

/**
 * What the thread's Decisions tab and Settings → AI Providers → Decisions
 * read and do, on this owner's decisions service.
 */
export type OpenAIDecisionsRail = Pick<
  OpenAIDecisionsService,
  | "railSnapshot"
  | "railActiveBatches"
  | "railBatchPage"
  | "operatorBatchAction"
  | "railResultsFile"
  | "profileDecisions"
  | "deleteProfileDecision"
  | "cancelThreadBatches"
  | "hasActiveBackgroundBatch"
  | "researchRunDecisionsSnapshot"
  | "researchRunBatchPage"
  | "researchRunBatchAction"
  | "researchRunResultsFile"
>;

let rail: OpenAIDecisionsRail | undefined;

/** The Decisions tab's view of this owner's decisions, once the handler is installed. */
export function getOpenAIDecisionsRail(): OpenAIDecisionsRail | undefined {
  return rail;
}

/**
 * Cancels running decision batches, then writes batched decision usage
 * before the profile database closes, and writes any request still in
 * flight as soon as it finishes.
 */
export async function flushOpenAIDecisionsUsage(): Promise<void> {
  await flushPendingUsage?.();
}

/**
 * Writes pending batched decision usage now without closing the batcher.
 * Useful in unit and write-budget tests that run multiple batched phases.
 */
export async function flushPendingOpenAIDecisionsUsage(): Promise<void> {
  await flushUsageOnly?.();
}

/** Whether this owner's shared OpenAI Decisions usage batcher is installed. */
export function hasOpenAIDecisionsUsageRuntime(): boolean {
  return recordExternalUsage !== undefined;
}

/**
 * Records OpenAI Decisions HTTP usage from internal host callers (such as
 * Factory or Token Miser command gates) through this owner's shared usage
 * batcher when initialized.
 */
export function recordOpenAIDecisionsAttemptsUsage(params: OpenAIDecisionsAttemptsUsage): void {
  recordExternalUsage?.(params);
}

/**
 * Records TypeSafe Jev System One HTTP usage from internal host callers (such as
 * Factory Tier-1 review triage) through this owner's shared usage batcher when initialized.
 */
export function recordSystemOneDecisionUsage(params: SystemOneDecisionUsageRecord): void {
  recordExternalSystemOneUsage?.(params);
}

export function disposeOpenAIDecisionsRuntime(): void {
  flushPendingUsage = undefined;
  flushUsageOnly = undefined;
  recordExternalUsage = undefined;
  recordExternalSystemOneUsage = undefined;
  rail = undefined;
}

/**
 * Builds the decisions tool handler for this owner. The key is read from the
 * settings secret store on each invoke, inside the service, after local
 * validation; nothing here holds it.
 */
export function createOpenAIDecisionsAgentToolsHandler(params: {
  settings: DecisionSettingsReader;
  routing?: import("../turn-routing").TurnRoutingService;
  recordUsageLines: (lines: ThreadUsageLineRecord[]) => Promise<void>;
  /** Tells the calling thread's windows a batch moved. */
  announceBatch?: OpenAIDecisionsServiceOptions["announceBatch"];
  /** Wakes the calling thread when its background batch ends. */
  wakeThread?: OpenAIDecisionsServiceOptions["wakeThread"];
  /** Workspace directories linked to the calling thread for `inputsFile`/`outputFile`. */
  resolveThreadRoots?: (caller: { backend: AppServerBackendKind; threadId: string }) => Promise<readonly string[]>;
  /** Private storage roots that `inputsFile` and `outputFile` may never touch. */
  privateStorageRoots?: () => readonly string[];
  /** Research runs a thread belongs to, for research_run-scoped decisions and batch visibility. */
  resolveCallerResearchRuns?: OpenAIDecisionsServiceOptions["resolveCallerResearchRuns"];
  /** Research run participant lookup when the caller is a member. */
  resolveResearchRunContext?: OpenAIDecisionsServiceOptions["resolveResearchRunContext"];
  /** Called when a background batch settles; `woken` is false when no wake-up turn was delivered. */
  onBackgroundBatchSettled?: OpenAIDecisionsServiceOptions["onBackgroundBatchSettled"];
}): PwrAgentOpenAIDecisionsHandler & Pick<OpenAIDecisionsService, "invoke" | "invokeFactoryAssessment"> {
  // Opened on first tool call, so installing the handler never touches the
  // profile database during boot.
  let store: OpenAIDecisionRegistryStorage | undefined;
  const lazyStore = (): OpenAIDecisionRegistryStorage => (store ??= createOpenAIDecisionStorage());
  const service = new OpenAIDecisionsService({
    store: {
      insertFirstVersion: (record) => lazyStore().insertFirstVersion(record),
      insertNextVersion: (record) => lazyStore().insertNextVersion(record),
      softDelete: (decisionId) => lazyStore().softDelete(decisionId),
      getVersion: (decisionId, version) => lazyStore().getVersion(decisionId, version),
      getActive: (decisionId) => lazyStore().getActive(decisionId),
      findActiveByName: (name, caller) => lazyStore().findActiveByName(name, caller),
      listVisible: (caller) => lazyStore().listVisible(caller),
      listActiveForResearchRun: (researchRunId) => lazyStore().listActiveForResearchRun?.(researchRunId) ?? [],
      listActiveProfile: () => lazyStore().listActiveProfile(),
      hasDeletedName: (name, caller) => lazyStore().hasDeletedName(name, caller),
    },
    readApiKey: async () => await params.settings.resolveOpenAIDecisionsApiKey(),
    readApiKeyWithSource: async (caller) => {
      const routed = await params.routing?.decisionKey(caller.threadId);
      if (routed) return routed;
      if (params.settings.resolveOpenAIDecisionsApiKeyWithSource) {
        const resolved = await params.settings.resolveOpenAIDecisionsApiKeyWithSource();
        return {
          ...(resolved.value ? { value: resolved.value } : {}),
          ...(resolved.source === "vault" && resolved.apiKeyId ? { apiKeyId: resolved.apiKeyId } : {}),
        };
      }
      const value = await params.settings.resolveOpenAIDecisionsApiKey();
      return value ? { value } : {};
    },
    readAccountSettings: (apiKeyId) => {
      const { organizationId, projectId } = params.settings.resolveOpenAIDecisionsSettings(apiKeyId);
      return { ...(organizationId ? { organizationId } : {}), ...(projectId ? { projectId } : {}) };
    },
    onCredentialRejected: ({ apiKeyId, status, detail }) => {
      if (!apiKeyId || !params.settings.recordApiKeyAuthError) return;
      params.settings.recordApiKeyAuthError(apiKeyId, {
        message: detail || `Provider rejected this API key${status ? ` (HTTP ${status})` : ""}.`,
        ...(status ? { statusCode: status } : {}),
      });
    },
    readSystemOneTarget: async (provider) => await readSystemOneTarget(params.settings, provider),
    readProviderModel: (provider) => {
      const settings = resolveDecisionModelSettings(params.settings.resolveDecisionModelSettings());
      return provider === "local" ? settings.localModel : provider === "jev" ? settings.jevModel : undefined;
    },
    resolveDefaultProvider: async () => await resolveDefaultDecisionProvider(params.settings),
    isProviderEnabled: (provider) => isDecisionProviderEnabled(params.settings, provider),
    profileId: () => resolveActiveProfileName(),
    recordUsageLines: params.recordUsageLines,
    ...(params.announceBatch ? { announceBatch: params.announceBatch } : {}),
    ...(params.wakeThread ? { wakeThread: params.wakeThread } : {}),
    ...(params.resolveCallerResearchRuns ? { resolveCallerResearchRuns: params.resolveCallerResearchRuns } : {}),
    ...(params.resolveResearchRunContext ? { resolveResearchRunContext: params.resolveResearchRunContext } : {}),
    ...(params.onBackgroundBatchSettled ? { onBackgroundBatchSettled: params.onBackgroundBatchSettled } : {}),
    // Each batch's answers as JSONL in its thread's storage, removed with the thread.
    batchResultsDirectory: (caller) => threadDecisionBatchDirectory({
      backend: caller.backend as AppServerBackendKind,
      threadId: caller.threadId,
    }),
    resolveCallerFileAccess: async (caller): Promise<DecisionFileAccess> => {
      const threadRoots = params.resolveThreadRoots
        ? await params.resolveThreadRoots({
            backend: caller.backend as AppServerBackendKind,
            threadId: caller.threadId,
          }).catch(() => [] as readonly string[])
        : [];
      const antigravityScratch = antigravityThreadScratchRoot(caller);
      return {
        allowedRoots: [
          ...threadRoots,
          ...resolveScratchProjectsRoots(),
          os.tmpdir(),
          ...(antigravityScratch ? [antigravityScratch] : []),
        ],
        privateStorageRoots: [
          ...(params.privateStorageRoots?.() ?? []),
          resolvePwragentRoot(),
        ],
      };
    },
    log: {
      info: (message, fields) => openAIDecisionsLog.info(message, fields),
      warn: (message, fields) => openAIDecisionsLog.warn(message, fields),
    },
  });
  flushPendingUsage = async () => await service.close();
  flushUsageOnly = async () => await service.flushUsage();
  recordExternalUsage = (usageParams) => service.recordAttemptsUsage(usageParams);
  recordExternalSystemOneUsage = (usageParams) => service.recordSystemOneUsage(usageParams);
  rail = {
    railSnapshot: async (caller) => await service.railSnapshot(caller),
    railActiveBatches: (caller) => service.railActiveBatches(caller),
    railBatchPage: async (caller, params) => await service.railBatchPage(caller, params),
    operatorBatchAction: async (caller, batchId, action) => await service.operatorBatchAction(caller, batchId, action),
    railResultsFile: async (caller, batchId) => await service.railResultsFile(caller, batchId),
    profileDecisions: () => service.profileDecisions(),
    deleteProfileDecision: (decisionId) => service.deleteProfileDecision(decisionId),
    cancelThreadBatches: async (caller, reason, options) => await service.cancelThreadBatches(caller, reason, options),
    hasActiveBackgroundBatch: (caller, researchRunId) => service.hasActiveBackgroundBatch(caller, researchRunId),
    researchRunDecisionsSnapshot: async (ctx, readiness) => await service.researchRunDecisionsSnapshot(ctx, readiness),
    researchRunBatchPage: async (ctx, params) => await service.researchRunBatchPage(ctx, params),
    researchRunBatchAction: async (ctx, batchId, action) => await service.researchRunBatchAction(ctx, batchId, action),
    researchRunResultsFile: async (ctx, batchId) => await service.researchRunResultsFile(ctx, batchId),
  };
  return {
    register: (caller, args) => service.register(caller, args),
    list: (caller, args) => service.list(caller, args),
    invoke: (...args: Parameters<OpenAIDecisionsService["invoke"]>) => service.invoke(...args),
    invokeFactoryAssessment: (caller, authority, input, signal) => service.invokeFactoryAssessment(caller, authority, input, signal),
    update: (caller, args) => service.update(caller, args),
    delete: (caller, args) => service.delete(caller, args),
    batchResults: async (caller, args) => await service.batchResults(caller, args),
    cancelBatch: async (caller, args) => await service.cancelBatch(caller, args),
  };
}

/** Antigravity's per-conversation brain directory, scoped strictly to this thread id. */
function antigravityThreadScratchRoot(caller: { backend: string; threadId: string }): string | undefined {
  if (caller.backend !== "acp:antigravity" || !/^[A-Za-z0-9_-]{1,128}$/u.test(caller.threadId)) {
    return undefined;
  }
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "brain", caller.threadId);
}
