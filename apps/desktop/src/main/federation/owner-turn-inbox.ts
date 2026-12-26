import { authenticateMessageOrigin, type ResolvedSourceInstance } from "@pwragent/federation/federation-message-origin";
import { DurableTurnRequestService, DurableTurnRequestError } from "@pwragent/owner-core/durable-turn-request-service";
import type { DurableTurnRequestStorage } from "@pwragent/owner-core/durable-turn-request-storage";
import type { TurnInputSource } from "@pwragent/owner-core/turn-input-source";
import { resolveDurableFederationCallerOrigin, resolveFederatedCallerOrigin } from "@pwragent/shared/provider-automation-policy";
import type { StartTurnResponse } from "@pwragent/shared/contracts/agent";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { getOwnerHostServices } from "../owner-host";
import { assertDesktopProviderAutomationAllowed } from "../settings/provider-automation-policy-service";
import { federationTurnInputSource, type FederationBackendOperations } from "./federation-backend-bridge";
import type { FederationStartTurnRequest } from "./federation-turn-ingress";
import { startTurnInputOutcome, steerInputOutcome, type TurnInputViewers } from "./turn-input-viewers";

export async function startOwnerTurn(registry: DesktopBackendRegistry, request: FederationStartTurnRequest,
  turnInputSource?: TurnInputSource): Promise<StartTurnResponse> {
  // A peer agent's message into a paused project here is refused, as a
  // local agent's is; a remote operator's composer is not.
  registry.assertProjectAcceptsThreadMessage(request);
  assertDesktopProviderAutomationAllowed({
    provider: request.backend,
    callerOrigin: resolveFederatedCallerOrigin(request.messageOrigin),
  });
  const submitted = await registry.submitTurn({
    ...request,
    origin: "manual",
  }, turnInputSource);
  const turnError = submitted.status === "started"
    ? registry.getTurnError(request.backend, request.threadId, submitted.turnId) : undefined;
  return submitted.status === "started"
    ? {
        ...(turnError ? { turnError } : {}),
        backend: submitted.entry.backend,
        threadId: submitted.entry.threadId,
        turnId: submitted.turnId,
        queueStatus: "started",
        queueEntryId: submitted.entry.id,
      }
    : {
        backend: submitted.entry.backend,
        threadId: submitted.entry.threadId,
        turnId: submitted.entry.id,
        queueStatus: "queued",
        queueEntryId: submitted.entry.id,
        position: submitted.position,
        ...(submitted.sendPosition === undefined ? {} : { sendPosition: submitted.sendPosition }),
        ...(submitted.queueBlocker ? { queueBlocker: submitted.queueBlocker } : {}),
      };
}

/** How long a steer's answer waits for the running turn to take it. */
const steerJoinMs = 2_000;

// One registry listener and inbox per owner, shared by both hosts and all carriers.
export function bindOwnerTurnInbox(owner: string, registry: DesktopBackendRegistry,
  backend: Pick<FederationBackendOperations, "controlActiveTurn">, viewers: TurnInputViewers,
  storage: DurableTurnRequestStorage, resolveSourceInstance: (id: string) => ResolvedSourceInstance | undefined) {
  // Only scopes constructed by durableFederationCallerScope reach these ports.
  const caller = (scope: string) => JSON.parse(scope) as ["federation", string, string];
  const joining = new Map<string, () => void>();
  // Dispatch passes over paused messages. Summaries copy text, so stop at the first other one.
  const isDue = (thread: Pick<StartTurnResponse, "backend" | "threadId">, queueEntryId: string) => {
    for (const entry of registry.iterateQueuedTurnSummaries(thread)) {
      if (!entry.paused) return entry.queueEntryId === queueEntryId && !entry.manualReleaseRequired;
    }
    return false;
  };
  const service = new DurableTurnRequestService({
    storage,
    ownerInstanceId: owner,
    admitTurn: async (request, scope) => {
      const [, sourceInstanceId, callerScope] = caller(scope);
      const messageOrigin = authenticateMessageOrigin({
        messageOrigin: request.messageOrigin,
        sourceInstanceId,
        resolveSourceInstance,
      });
      assertDesktopProviderAutomationAllowed({
        provider: request.backend,
        callerOrigin: resolveDurableFederationCallerOrigin({
          callerScope,
          messageOrigin,
        }),
      });
      if (getOwnerHostServices().runtimePolicy?.codexOpenAiProviderEnabled === false) {
        await registry.assertThreadCodexInferenceAvailable(request);
      }
    },
    admitSteer: async (request, scope) => {
      const [, , callerScope] = caller(scope);
      assertDesktopProviderAutomationAllowed({
        provider: request.backend,
        callerOrigin: resolveDurableFederationCallerOrigin({ callerScope }),
      });
    },
    authorize: async (_scope, request) => {
      const thread = await registry.resolveThread(
        { backend: request.backend, threadId: request.threadId },
        "durable-turn-ownership",
      );
      if (!thread) throw new DurableTurnRequestError("request_destination_unavailable");
    },
    dispatch: async (request, scope) => {
      const [, sourceInstanceId] = caller(scope);
      const messageOrigin = authenticateMessageOrigin({
        messageOrigin: request.messageOrigin,
        sourceInstanceId,
        resolveSourceInstance,
      });
      const submit = () => startOwnerTurn(registry, {
        ...request,
        messageOrigin,
      }, sourceInstanceId === owner ? "unknown"
        : federationTurnInputSource(sourceInstanceId, messageOrigin, true));
      if (request.delivery !== "steer") return submit();
      // The queue admits a steer first and hands it to the turn right after.
      // Answer with what became of it, so the sender does not take a
      // delivered message for a waiting one. The event below settles the receipt.
      const { queueEntryId } = request, { promise, resolve } = Promise.withResolvers<void>();
      joining.set(queueEntryId, resolve);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const response = await submit();
        // A steer that left the queue is on its way. One still in it is due when
        // it is first. Behind another message, or held, it really waits.
        if (response.queueStatus === "queued"
          && (!registry.hasQueuedTurn({ ...response, queueEntryId }) || isDue(response, queueEntryId))) {
          timer = setTimeout(resolve, steerJoinMs);
          await promise;
        }
        return response;
      } finally {
        clearTimeout(timer);
        joining.delete(queueEntryId);
      }
    },
    onTurnAccepted: (scope, response) => {
      const [, sourceInstanceId] = caller(scope);
      viewers.accepted(sourceInstanceId, { backend: response.backend, threadId: response.threadId },
        startTurnInputOutcome(response));
    },
    // A message on its way to the provider is outside the queue, and goes back
    // if a turn cannot take it. Only one the queue does not know at all is lost.
    isQueued: async (receipt) => registry.hasQueuedTurn(receipt)
      || registry.locateQueuedEntry(receipt.queueEntryId)?.admitted !== undefined,
    steer: async (request, scope) => {
      const [, sourceInstanceId] = caller(scope);
      const response = await backend.controlActiveTurn!({
        ...request,
        operation: "steer",
      });
      viewers.accepted(sourceInstanceId,
        { backend: response.backend, threadId: response.threadId }, steerInputOutcome(response));
      return response;
    },
  });
  const unsubscribe = registry.onEvent((event) => {
    if (!event.federationTarget && event.notification.method === "thread/turnQueue/updated") {
      const params = event.notification.params as {
        threadId: string; queueEntryId: string; status: string; turnId?: string; terminalStatus?: string;
      };
      service.observeQueueEvent({ backend: event.backend, ...params });
      viewers.queueEntryChanged({ backend: event.backend, ...params });
      if (params.status !== "queued") joining.get(params.queueEntryId)?.();
    }
  });
  return { service, unsubscribe };
}
