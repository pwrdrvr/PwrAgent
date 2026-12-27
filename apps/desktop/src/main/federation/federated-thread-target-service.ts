import type {
  AppServerBackendKind,
  AppServerThreadSummary,
  ThreadIdentifier,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  FederationCapability,
  FederationHealthStatus,
  FederationInstanceId,
  FederationRemoteTarget,
} from "@pwragent/shared/contracts/federation";
import { formatFederationPeerDisplayLabel } from "@pwragent/shared/contracts/federation";
import { getMainLogger } from "../log";
import type { RemoteThreadTargetStore } from "../storage/remote-thread-target-store";
import type { NativeThreadMetadata } from "./native-thread-metadata";
import type { ThreadToolBackend } from "./owner-access";
import { hasFederationErrorCode } from "./federation-rpc";
import { lookupFederationArchivedThreads } from "./federation-collection-client";
import { IterableMapper } from "@shutterstock/p-map-iterable";
import type { FederationRpcRequestOptions } from "./federation-rpc";

type Lookup = Pick<ThreadToolBackend, "resolveThread" | "lookupArchivedThreads">;

export type FederatedThreadTargetRuntime<B extends Lookup = ThreadToolBackend> = {
  connectedPeerTargets(): Array<{
    target: FederationRemoteTarget;
    label: string;
    capabilities: FederationCapability[];
  }>;
  health(): Promise<FederationHealthStatus>;
  remoteBackend(target: FederationRemoteTarget): B;
};

export type FederatedThreadTargetRequest = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  instanceId?: FederationInstanceId;
  resolutionMode?: "remembered_only" | "discover_only";
};

export type ResolvedFederatedThreadTarget<B extends Lookup = ThreadToolBackend> = {
  backend: B;
  peer: {
    target: FederationRemoteTarget;
    label: string;
    capabilities: FederationCapability[];
  };
  thread: AppServerThreadSummary;
  archived: boolean;
  inspection?: NativeThreadMetadata;
};

export class FederatedThreadTargetError extends Error {
  constructor(
    readonly code: "peer_unavailable",
    message: string,
  ) {
    super(message);
    this.name = "FederatedThreadTargetError";
  }
}

const log = getMainLogger("pwragent:federated-thread-target");

export async function resolveFederatedThreadTarget<B extends Lookup>(params: {
  runtime: FederatedThreadTargetRuntime<B>;
  targetStore?: RemoteThreadTargetStore;
  request: FederatedThreadTargetRequest;
  remember?: boolean;
  /** An exact read can establish ownership and supply the requested facts in one operation. */
  inspect?: (peer: ResolvedFederatedThreadTarget["peer"], options: FederationRpcRequestOptions) =>
    Promise<{ assertCurrent: () => void; match?: ResolvedFederatedThreadTarget<B> }>;
}): Promise<ResolvedFederatedThreadTarget<B> | undefined> {
  const { request, runtime, targetStore } = params;
  const rpcOptions = { deadlineAt: Date.now() + 10_000 };
  const checks: Array<() => void> = [];
  const resolve = async (peer: ResolvedFederatedThreadTarget["peer"]) => {
    if (!params.inspect) return resolveThreadOnPeer(runtime, peer, request, rpcOptions);
    const result = await params.inspect(peer, rpcOptions);
    // A negative result also contributes to the proof of unique ownership.
    checks.push(result.assertCurrent);
    return result.match;
  };
  const connectedPeers = runtime.connectedPeerTargets();
  const rememberedTargets = request.instanceId
    || request.resolutionMode === "discover_only"
    ? []
    : await readRememberedTargets(targetStore, request);
  if (rememberedTargets.length > 1) {
    throw new Error(
      `Thread ${request.threadId} has multiple remembered federation owners: ${rememberedTargets
        .map((target) => target.instanceLabel)
        .join(", ")}. Pass instanceId to select the intended target.`,
    );
  }
  const targetInstanceId = request.instanceId ?? rememberedTargets[0]?.instanceId;
  if (targetInstanceId) {
    const peer = connectedPeers.find(
      (candidate) => candidate.target.instanceId === targetInstanceId,
    );
    if (!peer) {
      const health = await runtime.health();
      const knownPeer = health.peers.find(
        (candidate) => candidate.id === targetInstanceId,
      );
      const instanceLabel = knownPeer
        ? formatFederationPeerDisplayLabel(knownPeer)
        : rememberedTargets[0]?.instanceLabel ?? targetInstanceId;
      const status = knownPeer?.status ?? "not enrolled";
      throw new FederatedThreadTargetError(
        "peer_unavailable",
        `Federation instance ${instanceLabel}, the known owner of thread ${request.threadId}, is ${status}.`,
      );
    }
    if (!params.inspect && !peer.capabilities.includes("thread_navigation")) {
      throw new Error(
        `Federation instance ${peer.label} owns thread ${request.threadId} but does not grant thread_navigation.`,
      );
    }
    const match = await resolve(peer);
    for (const check of checks) check();
    if (!match) {
      if (
        rememberedTargets.length > 0
        && request.resolutionMode === "remembered_only"
      ) {
        throw new Error(
          `Thread ${request.threadId} was not found on its remembered federation owner ${peer.label}.`,
        );
      }
      return undefined;
    }
    if (params.remember !== false) await rememberTarget(targetStore, match, request);
    return match;
  }

  if (request.resolutionMode === "remembered_only") {
    return undefined;
  }

  const peers = connectedPeers.filter((peer) =>
    peer.capabilities.includes("thread_navigation"),
  );
  const failures: Array<{ label: string; message: string; error: unknown }> = [];
  // Discovery must finish to detect duplicate owners. Bound its concurrency
  // and one shared deadline; never turn the first reply into permission to
  // operate on an arbitrary owner. Remembered/explicit owners skip fan-out.
  const matches: ResolvedFederatedThreadTarget<B>[] = [];
  const results = new IterableMapper(peers, async (peer) => {
    try {
      return { match: await resolve(peer) };
    } catch (error) {
      failures.push({
        error,
        label: peer.label,
        message: error instanceof Error ? error.message : String(error),
      });
      return { match: undefined };
    }
  }, { concurrency: 8, maxUnread: 8 });
  for await (const result of results) {
    if (result.match) matches.push(result.match);
  }

  if (matches.length > 1) {
    throw new Error(
      `Thread ${request.threadId} was reported by multiple federation instances: ${matches
        .map((match) => match.peer.label)
        .join(", ")}.`,
    );
  }
  // A failed inspection cannot exclude another owner. Preserve the typed
  // refusal instead of remembering a possibly ambiguous success.
  if (params.inspect && failures.length) throw failures[0]!.error;
  for (const check of checks) check();
  const match = matches[0];
  if (!match) {
    if (failures.length > 0) {
      throw new Error(
        `Could not resolve thread ${request.threadId} because federation lookup failed on ${failures
          .map((failure) => `${failure.label}: ${failure.message}`)
          .join("; ")}.`,
      );
    }
    return undefined;
  }
  if (params.remember !== false) await rememberTarget(targetStore, match, request);
  for (const check of checks) check();
  return match;
}

async function resolveThreadOnPeer<B extends Lookup>(
  runtime: FederatedThreadTargetRuntime<B>,
  peer: ResolvedFederatedThreadTarget["peer"],
  request: FederatedThreadTargetRequest,
  rpcOptions: FederationRpcRequestOptions,
): Promise<ResolvedFederatedThreadTarget<B> | undefined> {
  const checkDeadline = (): void => {
    if (rpcOptions.deadlineAt !== undefined && Date.now() >= rpcOptions.deadlineAt) {
      throw new Error("Federation owner resolution deadline expired.");
    }
  };
  checkDeadline();
  const backend = runtime.remoteBackend(peer.target);
  let thread: AppServerThreadSummary | undefined;
  try {
    thread = (
      await backend.resolveThread({
        backend: request.backend,
        threadId: request.threadId,
      }, rpcOptions)
    ).thread;
  } catch (error) {
    if (!hasFederationErrorCode(error, "method_not_found")) {
      throw error;
    }
    throw new Error("Upgrade this PwrAgent peer and its gateways: bounded exact thread resolution is required.");
  }
  let archived = false;
  if (!thread) {
    checkDeadline();
    thread = (await lookupFederationArchivedThreads(
      backend,
      request.backend,
      [request.threadId],
      rpcOptions,
    )).find((candidate) => candidate.id === request.threadId);
    archived = thread !== undefined;
  }
  return thread ? { backend, peer, thread, archived } : undefined;
}

async function readRememberedTargets(
  targetStore: RemoteThreadTargetStore | undefined,
  request: FederatedThreadTargetRequest,
) {
  if (!targetStore) {
    return [];
  }
  try {
    return await targetStore.listRemoteThreadTargets({
      backend: request.backend,
      threadId: request.threadId,
    });
  } catch (error) {
    log.warn("failed to read remote thread target", {
      backend: request.backend,
      error: error instanceof Error ? error.message : String(error),
      threadId: request.threadId,
    });
    return [];
  }
}

async function rememberTarget(
  targetStore: RemoteThreadTargetStore | undefined,
  match: ResolvedFederatedThreadTarget<Lookup>,
  request: FederatedThreadTargetRequest,
): Promise<void> {
  if (!targetStore) {
    return;
  }
  try {
    await targetStore.rememberRemoteThreadTarget({
      instanceId: match.peer.target.instanceId,
      instanceLabel: match.peer.label,
      backend: request.backend,
      threadId: request.threadId,
    });
  } catch (error) {
    log.warn("failed to remember remote thread target", {
      backend: request.backend,
      error: error instanceof Error ? error.message : String(error),
      instanceId: match.peer.target.instanceId,
      threadId: request.threadId,
    });
  }
}
