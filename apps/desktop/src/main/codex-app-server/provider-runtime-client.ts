import {
  formatCodexProviderModelId,
  parseCodexProviderModelId,
  type CodexModelProviderSettings,
} from "@pwragent/shared/codex-model-providers";
import { assertOutpostCodexProvider } from "../owner-runtime-policy";
import type { CodexAppServerClient } from "./desktop-client";
import {
  combineCodexAppServerRolloverOutcomes,
  type CodexAppServerRolloverOutcome,
} from "@pwragent/owner-core/codex-app-server/app-server-installation";

export type CodexClientRoute =
  "primary" | "thread" | "threadId" | "model" | "subscribe" | "all" | "provider" | "reportedProvider";
type Route = CodexClientRoute;
// Exhaustive: adding a public client operation requires choosing its runtime ownership.
// The app server generation pool routes by the same table.
export const CODEX_CLIENT_ROUTES: Record<keyof CodexAppServerClient, Route> = {
  close: "all",
  getAppServerRestartStatus: "primary",
  // Every runtime registers the same bundled skill roots at its handshake.
  readSkillExtraRoots: "primary",
  onAppServerRestartStatusChanged: "primary",
  onAppServerUnexpectedExit: "subscribe",
  restartAppServer: "all",
  resetAppServerRestarts: "all",
  readAppServerProcessSample: "primary",
  getAppServerRecycleStatus: "primary",
  // A generation pool's own lifecycle; each runtime has one.
  readAppServerExecutable: "primary",
  hasAppServerProcess: "primary",
  threadDependsOnAppServer: "primary",
  hasPendingFirstTurn: "primary",
  releaseThread: "primary",
  retireAppServerWhenIdle: "primary",
  inspectAppServerSilentWatchdog: "primary",
  retireHungAppServer: "primary",
  // Each runtime owns a process; each decides from its own sample.
  maybeRecycleIdleAppServer: "all",
  getSubscribedThreadCount: "primary",
  // Each runtime keeps its own threads loaded and releases its own.
  unsubscribeIdleThreads: "all",
  recoverInvalidPersistedResponseMessageIds: "thread",
  onRealtimeEvent: "subscribe",
  onRealtimeDisconnect: "subscribe",
  startDirectorWorker: "model",
  isDirectorWorker: "primary",
  startRealtime: "thread",
  stopRealtime: "threadId",
  appendRealtimeText: "threadId",
  onNotification: "subscribe",
  onRequest: "subscribe",
  getInitializeResult: "primary",
  isTokenMiserActivationNegotiated: "primary",
  readServerCapabilities: "primary",
  readThreadGoal: "thread",
  setThreadGoal: "thread",
  clearThreadGoal: "thread",
  readCodexHome: "primary",
  trustProject: "primary",
  invalidateThreadListings: "all",
  shouldDeferArchivedThreadMetadataRefresh: "primary",
  scheduleArchivedThreadMetadataRefresh: "primary",
  checkPinnedNavigationArchiveDisplay: "primary",
  checkThreadLinkArchiveDisplay: "primary",
  listThreads: "primary",
  readArchivedThreadMembership: "primary",
  listNativeSubAgentThreads: "primary",
  listThreadsForMigration: "primary",
  listRecentThreadDirectories: "primary",
  readArchiveCleanupThreadSummary: "threadId",
  listArchiveCleanupThreadsPage: "primary",
  archiveCleanupRecencyReads: "primary",
  enrichArchiveCleanupThreads: "primary",
  enrichThreadDirectories: "primary",
  listSkills: "primary",
  readMcpApp: "thread",
  callMcpAppTool: "thread",
  listMcpServers: "thread",
  reloadMcpConfig: "all",
  startMcpServerOAuthLogin: "thread",
  removeMcpServer: "all",
  resolveHelperModelSelection: "model",
  listModels: "primary",
  listModelsIfRunning: "primary",
  readAccount: "primary",
  readRateLimits: "primary",
  readAccountUsage: "primary",
  modelProviderForThread: "provider",
  reportedModelProviderForThread: "reportedProvider",
  readThreadPricingSnapshot: "threadId",
  readThreadTurn: "thread",
  readThreadToolInvocation: "thread",
  readTurnRoot: "thread",
  readThreadActivity: "thread",
  readThreadName: "threadId",
  readThreadSummary: "threadId",
  readHistoryTail: "thread",
  listBackgroundTerminals: "threadId",
  terminateBackgroundTerminal: "threadId",
  cleanBackgroundTerminals: "threadId",
  approveGuardianDeniedAction: "threadId",
  listHooks: "primary",
  batchWriteConfig: "primary",
  readConfigRequirements: "primary",
  consumeRateLimitResetCredit: "primary",
  sampleThread: "thread",
  cancelThreadSample: "thread",
  readThread: "thread",
  readThreadCompletionDelta: "thread",
  readThreadProtocolResult: "thread",
  readThreadModelSettings: "thread",
  exportThreadForHandoff: "threadId",
  prepareFreshNativeVoiceThread: "thread",
  refreshThreadTools: "thread",
  resumeNativeVoiceThread: "thread",
  injectThreadItems: "thread",
  // Each runtime resumes its own threads, including one started later.
  provideThreadDeveloperInstructions: "subscribe",
  provideThreadSkillExclusions: "subscribe",
  replaceThreadDeveloperInstructions: "thread",
  startThread: "model",
  forkThread: "thread",
  startTurn: "thread",
  startFactoryBuilderTurn: "thread",
  generateTitle: "model",
  generateStructuredObject: "model",
  runHelperToolTurn: "model",
  readConfiguredMcpServerNames: "primary",
  startReview: "thread",
  setTurnApprovalReviewer: "thread",
  setThreadPermissions: "thread",
  archiveThread: "thread",
  retireReviewThread: "thread",
  discardUnusedThread: "thread",
  deleteThread: "thread",
  restoreThread: "thread",
  renameThread: "thread",
  updateThreadMetadata: "thread",
  updateThreadWorkspace: "thread",
  interruptTurn: "thread",
  revertThread: "thread",
  compactThread: "thread",
  steerTurn: "thread",
  isAuthenticationRequired: "primary",
};
const ROUTES = CODEX_CLIENT_ROUTES;

type Method = keyof CodexAppServerClient;
type Callback = (...args: unknown[]) => unknown;
type Subscription = { method: Method; args: unknown[]; stops: Map<CodexAppServerClient, () => void> };
// Persisted reads and direct history edits do not need an inference catalog.
// A live provider runtime still owns these operations once it exists.
const PERSISTED_OPERATIONS = new Set<Method>([
  "readArchiveCleanupThreadSummary", "readThreadPricingSnapshot", "readThreadTurn", "readThreadActivity",
  "readThreadName", "readThreadSummary", "readThread", "readThreadCompletionDelta", "readThreadProtocolResult", "readThreadModelSettings", "exportThreadForHandoff",
  "listBackgroundTerminals",
  "readThreadToolInvocation", "readTurnRoot",
  "readThreadGoal", "setThreadGoal", "clearThreadGoal",
  "archiveThread", "renameThread", "restoreThread", "deleteThread", "updateThreadMetadata",
]);
const PROVIDER_WORK = new Set<Method>([
  "startThread", "forkThread", "startTurn", "steerTurn", "startReview", "compactThread",
  "startRealtime", "appendRealtimeText", "runHelperToolTurn", "startDirectorWorker",
]);

function providerAllowsModel(provider: CodexModelProviderSettings, model: string): boolean {
  return provider.toolDiscovery !== "portable"
    || provider.modelMetadata?.some((entry) => entry.id === model && entry.supportsPortableDiscovery === true) === true;
}

function selectTitleProvider(
  choices: readonly (string | undefined)[],
  resolveProviders: () => readonly CodexModelProviderSettings[],
): { provider: CodexModelProviderSettings; model: string } | undefined {
  for (const value of choices) {
    const choice = value?.trim();
    if (!choice) continue;
    const { providerId, model } = parseCodexProviderModelId(choice);
    // Leave an unqualified choice to the runtime's existing catalog resolver.
    if (!providerId) return undefined;
    const provider = resolveProviders().find((entry) => entry.id === providerId);
    if (provider && providerAllowsModel(provider, model)) return { provider, model };
  }
  return undefined;
}

/** Independent clients own their processes, caches, turn state, recovery and RPC IDs. */
export function createProviderRuntimeClient(
  primary: CodexAppServerClient,
  options: {
    resolveProviders: () => readonly CodexModelProviderSettings[];
    create: (provider: CodexModelProviderSettings) => CodexAppServerClient;
    resolveTitleHelperModels?: () => readonly (string | undefined)[];
    openAiProviderEnabled?: boolean;
  },
): CodexAppServerClient {
  const runtimes = new Map<string, CodexAppServerClient>();
  const owners = new Map<string, string | undefined>();
  const subscriptions = new Set<Subscription>();
  let generation = 0;

  const invoke = (client: CodexAppServerClient, method: Method, args: unknown[]): unknown =>
    Reflect.apply(client[method] as Callback, client, args);
  const providerForThread = (threadId: string): string | undefined => {
    if (owners.has(threadId)) return owners.get(threadId);
    return primary.modelProviderForThread?.(threadId)
      ?? [...runtimes.values()].map((client) => client.modelProviderForThread?.(threadId)).find(Boolean);
  };
  // A runtime's threads run on its provider; the rest are as Codex reported.
  const reportedProviderForThread = (threadId: string): string | undefined =>
    owners.get(threadId)
      ?? primary.reportedModelProviderForThread?.(threadId)
      ?? [...runtimes.values()].map((client) => client.reportedModelProviderForThread?.(threadId)).find(Boolean);
  const observe = (value: unknown, runtimeProvider?: string): void => {
    const id = threadIdOf(value);
    if (id) owners.set(id, runtimeProvider ?? providerForThread(id));
  };
  const attach = (client: CodexAppServerClient, provider?: string): void => {
    client.onNotification((notification) => observe(notification.params, provider));
  };
  const subscribe = (subscription: Subscription, client: CodexAppServerClient, provider?: string): void => {
    const callback = subscription.args[0] as Callback;
    const realtime = subscription.method === "onRealtimeEvent" || subscription.method === "onRealtimeDisconnect";
    const args = realtime ? [(...values: unknown[]) => {
      const threadId = subscription.args[1];
      if (typeof threadId === "string") {
        const owner = providerForThread(threadId);
        if ((owner ? runtimes.get(owner) : undefined) !== (client === primary ? undefined : client)) return;
      }
      return callback(...values);
    }] : subscription.method === "onAppServerUnexpectedExit" ? [(threadIds?: ReadonlySet<string>) => {
      const ownedHere = (owner: string | undefined): boolean =>
        provider ? owner === provider : !owner || !runtimes.has(owner);
      // A generation pool names the threads of the one process that exited.
      const affected = threadIds
        ? new Set([...threadIds].filter((id) => ownedHere(owners.get(id))))
        : new Set([...owners].filter(([, owner]) => ownedHere(owner)).map(([id]) => id));
      return callback(affected);
    }] : subscription.method === "onRequest" && provider ? [(value: unknown) => {
      const request = record(value);
      const params = record(request?.params);
      return callback(request && params ? {
        ...request,
        params: { ...params, requestId: `${provider}:${params.requestId}` },
      } : value);
    }] : subscription.args;
    subscription.stops.set(client, invoke(client, subscription.method, args) as () => void);
  };
  const runtime = (providerId: string | undefined, selectedModel?: string): CodexAppServerClient => {
    // Settings changes defer shutdown while turns are active; their owner stays live.
    const existing = providerId ? runtimes.get(providerId) : undefined;
    if (existing) return existing;
    const provider = options.resolveProviders().find((entry) => entry.id === providerId);
    if (!provider) return primary;
    const selected = selectedModel && !provider.models?.includes(selectedModel)
      && !provider.modelMetadata?.some((model) => model.id === selectedModel)
      ? { ...provider, models: [...(provider.models ?? []), selectedModel] } : provider;
    const client = options.create(selected);
    runtimes.set(provider.id, client);
    attach(client, provider.id);
    for (const subscription of subscriptions) subscribe(subscription, client, provider.id);
    return client;
  };
  const dispatch = async (method: Method, route: Route, args: unknown[]): Promise<unknown> => {
    const startedAtGeneration = generation;
    const params = record(args[0]);
    if (method === "readHistoryTail" && typeof params?.threadId === "string") {
      // All runtimes can see persisted history. A passive read can use an
      // active owner but must not discover, create or remember a new one.
      const id = params.threadId;
      const existing = () => runtimes.get(providerForThread(id) ?? "") ?? primary;
      const client = existing();
      const result = await invoke(client, method, args);
      return generation === startedAtGeneration && client === existing()
        ? result : { kind: "unavailable", reason: "changed" };
    }
    const titleHelper = method === "generateTitle" || (method === "resolveHelperModelSelection" && params?.helper === "thread_titles");
    const configuredModel = typeof params?.model === "string" ? params.model : undefined;
    const selection = configuredModel ? parseCodexProviderModelId(configuredModel) : undefined;
    const titleSelection = titleHelper
      ? selectTitleProvider(
          [configuredModel, ...(options.resolveTitleHelperModels?.() ?? [])],
          options.resolveProviders,
        )
      : undefined;
    const requested = titleHelper ? titleSelection?.provider.id : selection?.providerId;
    // A title uses a new helper thread and may explicitly choose its own provider.
    const threadId = titleSelection ? undefined : route === "threadId" ? args[0] : params?.threadId;
    const openAiDisabled = options.openAiProviderEnabled === false;
    if (openAiDisabled && (method === "generateTitle" || method === "generateStructuredObject" || method === "resolveHelperModelSelection")
      && !titleSelection && !options.resolveProviders().some((provider) => provider.id === requested)) {
      return method === "resolveHelperModelSelection" ? { source: "backend_current", verified: false }
        : { status: "unavailable", reason: "codex_structured_generation_unavailable" };
    }
    const restricted = openAiDisabled && PROVIDER_WORK.has(method);
    if (restricted && selection) assertOutpostCodexProvider(selection.providerId);
    // A fork from a rollout path reads its history from that file. A thread
    // handoff passes another machine's thread ID, which this App Server has
    // never stored, so reading it here fails with "thread not loaded".
    const forksFromPath = method === "forkThread"
      && typeof params?.path === "string"
      && params.path.trim() !== "";
    let owner: string | undefined;
    if (typeof threadId === "string") {
      if (!owners.has(threadId) && !forksFromPath) {
        // A passive inspection must never wake the primary to discover the
        // owner, or repeat that same metadata read when it owns the result.
        const passive = method === "readThreadSummary" && record(args[1])?.ifRunning === true;
        const summary = passive ? await primary.readThreadSummary(threadId, { ifRunning: true })
          : await primary.readThreadSummary(threadId);
        const discovered = primary.modelProviderForThread(threadId);
        owners.set(threadId, discovered);
        if (passive && generation === startedAtGeneration && (!discovered || !runtimes.has(discovered))) return summary;
      }
      owner = providerForThread(threadId);
    }
    if (typeof threadId === "string" && requested && requested !== owner && method !== "forkThread") {
      throw new Error(`This thread runs on ${owner ?? "Codex's default provider"}. Hand it off to a new thread to change providers.`);
    }
    if (generation !== startedAtGeneration) throw new Error("Codex runtime pool closed during routing.");
    const provider = method === "forkThread" ? requested ?? owner : owner ?? requested;
    const settings = titleSelection?.provider ?? options.resolveProviders().find(entry => entry.id === provider);
    const exactProviderModel = method === "generateStructuredObject" && params?.requireExactModel === true && requested;
    if (exactProviderModel && !settings) return { status: "unavailable", reason: "configured_helper_provider_unavailable" };
    if (restricted) {
      assertOutpostCodexProvider(provider);
      if (!settings) throw new Error(`Codex model provider ${provider} is no longer configured on this Outpost.`);
    }
    const selectedModel = titleHelper ? titleSelection?.model : selection?.model;
    if (settings && selectedModel && !PERSISTED_OPERATIONS.has(method) && !providerAllowsModel(settings, selectedModel)) {
      throw new Error(`Test portable discovery for ${selectedModel} in Settings → Models and save before using it.`);
    }
    // Persisted history remains manageable when the inference server is offline.
    const client = provider && PERSISTED_OPERATIONS.has(method) && !runtimes.has(provider) ? primary : runtime(provider, selectedModel);
    // The qualifier selects the runtime. Its own model catalog contains upstream IDs.
    const result = await invoke(client, method, exactProviderModel || titleSelection
      ? [{ ...params, model: selectedModel }, ...args.slice(1)] : args);
    if (method !== "startDirectorWorker") observe(result, client === primary ? undefined : provider);
    if (titleHelper && settings) {
      const value = record(result);
      if (typeof value?.model === "string") {
        return { ...value, model: formatCodexProviderModelId(settings.id, value.model) };
      }
    }
    return result;
  };
  attach(primary);
  return new Proxy(primary, {
    get(target, property) {
      // A selection change moves every runtime's new work onto the selected
      // Codex (`app-server-generation-pool.ts`); it is applied once all have.
      if (property === "rolloverAppServer") {
        if (typeof Reflect.get(target, property, target) !== "function") return undefined;
        return async (params: { selection: number }): Promise<CodexAppServerRolloverOutcome> => {
          const outcomes = await Promise.all([primary, ...runtimes.values()].map((client) => {
            const rollover = Reflect.get(client, property, client) as
              | ((params: { selection: number }) => Promise<CodexAppServerRolloverOutcome>)
              | undefined;
            return rollover ? rollover.call(client, params) : Promise.resolve<CodexAppServerRolloverOutcome>({ kind: "current" });
          }));
          return combineCodexAppServerRolloverOutcomes(outcomes);
        };
      }
      if (property === "checkAppServerHealth") {
        if (typeof Reflect.get(target, property, target) !== "function") return undefined;
        return async (...args: unknown[]): Promise<void> => {
          await Promise.all([primary, ...runtimes.values()].map((client) => {
            const checkHealth = Reflect.get(client, property, client) as
              | ((...values: unknown[]) => Promise<void>)
              | undefined;
            return checkHealth ? checkHealth.apply(client, args) : Promise.resolve();
          }));
        };
      }
      if (typeof property !== "string" || !Object.hasOwn(ROUTES, property)
        || typeof Reflect.get(target, property, target) !== "function") return Reflect.get(target, property, target);
      const method = property as Method;
      const route = ROUTES[method];
      if (method === "hasPendingFirstTurn") return (threadId: string) => {
        const provider = providerForThread(threadId);
        const runtime = provider ? runtimes.get(provider) : primary;
        return runtime?.hasPendingFirstTurn(threadId) ?? false;
      };
      if (method === "isDirectorWorker") return (threadId: string) =>
        primary.isDirectorWorker(threadId) || [...runtimes.values()].some((client) => client.isDirectorWorker(threadId));
      if (route === "provider") return providerForThread;
      if (route === "reportedProvider") return reportedProviderForThread;
      if (route === "subscribe") return (...args: unknown[]) => {
        const subscription: Subscription = { method, args, stops: new Map() };
        subscriptions.add(subscription);
        subscribe(subscription, primary);
        for (const [provider, client] of runtimes) subscribe(subscription, client, provider);
        return () => {
          subscriptions.delete(subscription);
          for (const stop of subscription.stops.values()) stop();
        };
      };
      if (route === "all") return (...args: unknown[]) => {
        const clients = [primary, ...runtimes.values()];
        if (method === "close") {
          generation += 1;
          runtimes.clear();
          owners.clear();
          for (const subscription of subscriptions) {
            for (const [client, stop] of subscription.stops) {
              if (client !== primary) { stop(); subscription.stops.delete(client); }
            }
          }
        }
        const results = clients.map((client) => invoke(client, method, args));
        if (method === "resetAppServerRestarts" || method === "invalidateThreadListings") return;
        return Promise.allSettled(results).then((settled) => {
          const failed = settled.find((result) => result.status === "rejected");
          if (failed?.status === "rejected") throw failed.reason;
        });
      };
      if (route === "primary") return (...args: unknown[]) => invoke(primary, method, args);
      return (...args: unknown[]) => dispatch(method, route, args);
    },
  });
}

/** The thread a notification, request or result names, as `threadId` or `thread.id`. */
export function threadIdOf(value: unknown): string | undefined {
  const fields = record(value);
  const id = fields?.threadId ?? record(fields?.thread)?.id;
  return typeof id === "string" ? id : undefined;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}
