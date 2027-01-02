import { SAVED_VISUALIZATION_TYPE } from "./federation-file-pull";
import { REVIEW_STEP_ON_OWNER } from "@pwragent/shared/contracts/review-continuation";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { OwnerEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { ForgeReadError, validateForgeReadArgs } from "../pr-status/forge-tool-contract";
import { dependency, dependencyMetadata, dependencyMutation, dependencySelection } from "@pwragent/shared/contracts/pwf3-dependencies";
import { projectChildSummary } from "../app-server/pwf3-owner-projections";
import { buildDesktopPlatformServices, readCheckoutViews, type DesktopEngineServices } from "./pwf3-desktop-owner-bindings";
import { startsFor } from "./connect-start-admission";
import { ConnectInbox } from "./connect-inbox";
import type { FederationNavigationPagePatch, NavigationRow } from "@pwragent/shared/contracts/navigation";
import { collections, commands, fullRow, queries, scheduleMetadata, type scheduleSelection } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import {
  PWF3_EARLIER_TURNS_VERSION,
  PWF3_LAUNCH_ORIGIN_VERSION,
  PWF3_MCP_AUTHORIZATION_FAILURES_VERSION,
  PWF3_MCP_EVENT_DISCOVERY_VERSION,
  PWF3_PIN_PAGE_VERSION,
  PWF3_USAGE_TIMELINE_VERSION,
  PWF3_REVIEW_CONTINUATION_VERSION,
  PWF3_WINDOW_MESSAGE_ORIGIN_VERSION,
  PWF3_WINDOW_SUMMARY_VERSION,
  Pwf3CollectionId as Id,
} from "@pwragent/shared/contracts/pwf3";
import { normalizeThreadSearchLimit, type ThreadSearchResponse } from "@pwragent/shared/contracts/thread-search";
import { Pwf3DesktopNavigation, type Reader } from "./pwf3-desktop-navigation";
const emptyRev = () => new Uint8Array(16);
import type { EngineResolver, TurnEngine } from "./federation-coordinator";
import { createHistoryJournal } from "./pwf3-history-journal";
import { countHistory } from "./pwf3-telemetry";
import { durableFileGrants, durableFileLayout, receiveDurableFiles } from "./pwf3-durable-turn";
import { withAcpReplayReadScope } from "../diagnostics/acp-replay-diagnostics";
import { ownerCapabilities } from "../app-server/owner-capabilities";
import { readOwnerWindow } from "./pwf3-owner-window";
import { requestHistoryWindow, ViewerHistory } from "@pwragent/federation/pwf3-client/history";
import type { VerifiedWindow } from "@pwragent/federation/pwf3-client/history";
import { fillEarlierHistory, fillHistoryScreen } from "@pwragent/federation/pwf3-client/history-screen";
import { REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE } from "@pwragent/shared/contracts/remote-projects";
import { steerInputOutcome } from "./turn-input-viewers";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { basename, isAbsolute, join, posix, win32 } from "node:path";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { checkHostFilePathSafety } from "../host-path-safety";
import type { FederationPtyExitParams, FederationRemotePtyOperations } from "./federation-pty-service";
import type { OwnerContext, QueryResult } from "../app-server/pwf3-domain-dispatch";
import { FederationServices } from "./federation-services";
import { encodeCbor, failure } from "@pwragent/federation/pwf3/cbor";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { deliverCommand, prepareCommand, threadCreation } from "@pwragent/federation/pwf3-client/commands";
import { messageCommand, messageDecision, type Delivery } from "@pwragent/federation/pwf3-client/messages";
import { phoneGit } from "@pwragent/shared/contracts/pwf3-phone";
import { viewerWorkspaces } from "./pwf3-git-workspace";
import { gitOperations, type GitInterest } from "@pwragent/federation/pwf3-client/git";
import { terminalOperations } from "@pwragent/federation/pwf3-client/terminal";
import { CommandError, commandHash, commandWireOwner, type CommandReceiptStore } from "@pwragent/owner-core/pwf3-command-receipts";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { canonicalDurableSteerRequest, canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import {
  FACTORY_ADMISSION_CALLER_SCOPE, DURABLE_TURN_REQUEST_RETENTION_MS, DurableTurnRequestError, durableFederationCallerScope,
  type DurableSteerReceipt, type DurableTurnReceipt,
} from "@pwragent/shared/contracts/durable-turn-requests";
import type { FederationCapability, FederationReceiverPermissions } from "@pwragent/shared/contracts/federation";
import {
  MESSAGING_BINDING_REVOKE_FORBIDDEN_MESSAGE, MESSAGING_BINDING_REVOKE_UNCONFIRMED_MESSAGE, MESSAGING_BINDING_REVOKE_UNSUPPORTED_MESSAGE,
} from "@pwragent/shared/contracts/messaging-binding-revoke";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { Pwf3CoreFeature, Pwf3GrantScope, Pwf3ProfileId, PWF3_GIT_WORKSPACE_VERSION, WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { type Dispatch, type DomainRead, type Lookup, type Receipt, type ReplayCursor, type ResourceRef, type SubscriptionChange, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import type { AppServerThreadEntry, AppServerThreadMessage, AppServerThreadMessageOrigin, ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { qualifyThreadUrlsInText } from "@pwragent/shared/contracts/thread-link";
import { MCP_RESOURCE_IMAGE_MIME_TYPES } from "@pwragent/shared/transcript-image-sources";
import type { HistorySegment, HistorySnapshot, HistoryWindow } from "../app-server/pwf3-history-projection";
import { parseRemoteProjectRequest } from "./remote-project-input";
import { FederationRemoteBackendClient, MERGE_THREAD_PULL_REQUEST_TIMEOUT_MS, type DesktopCommand } from "./federation-backend-bridge";
import { FederationPeerUnavailableError } from "./federation-peer-unavailable-error";
import { federationReadThreadDedupKey } from "./federation-thread-read";
import { unconfirmedCreation } from "./pwf3-command-outcome";
import { pickFederatedForkThreadIngress, pickFederatedStartThreadIngress, pickFederatedStartTurnIngress } from "./federation-turn-ingress";
import { prepareDesktopTurnInput, prepareDurableFiles } from "./federation-turn-input-attachments";
import { getNavigationDirectorySetAnnouncer, loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { createPwf3CommandReceiptStore } from "../storage/desktop-federation-storage";
import { bindApplication } from "./pwf3-application";
import { createDesktopDomainDispatcher, local, omitUndefinedFields, revision, page as desktopPage } from "./pwf3-desktop-domain-adapter";
import { REPLACEMENT_MAX_PAGES } from "@pwragent/federation/federation-replacement-receiver";
import { createDesktopEventPublisher } from "./pwf3-desktop-event-publisher";
import { readImageDimensions } from "../image-dimensions";
import { parseSupportedImageDataUrl } from "../transcript-images";
import { decodeEntry, installImages, replayImages, validateImageSlots } from "./pwf3-history-entry";
import { fillHistoryTurn } from "./pwf3-history-search-rpc";
import { createDesktopHistoryAdapter } from "./pwf3-desktop-history-adapter";
import { setTimeout as waitForReceipt } from "node:timers/promises";
import { allowsAgentTurnPermissions, allowsRequestedAccess, FULL_ACCESS_THREADS_VERSION, requestedAccess, wireAccess } from "./pwf3-full-access";
import { checkoutCommand } from "./pwf3-checkout-operations";
import { isDeepStrictEqual } from "node:util";
import { terminalScreen, boundedBody, operatorText, policy as policyState, createDesktopPlatformHandlers, type DesktopPlatformServices } from "./pwf3-desktop-platform-handlers";
import {
  createDesktopResourceAdapter, desktopFilePush, desktopHistoryMedia, desktopMessagingAttachment, desktopThreadFileInput,
  desktopTransfers, desktopTurnInput,
} from "./pwf3-desktop-resource-adapter";
import { createContactQueueTracker, type ContactQueueWatchClient } from "./pwf3-contact-queue-outcomes";
import { factoryPeerCapabilities } from "./pwf3-directory";
import { gatewayOffer, nativeScopes } from "./pwf3-production-policy";
import { START_TURN_TIMEOUT_MS } from "./start-turn-timeout";

type Binding = Parameters<typeof bindApplication>;
type Host = Binding[2];
type Application = ReturnType<typeof bindApplication>;
type Destination = Extract<Dispatch, { tag: "messaging.upload" }>["target"];

type Handoff = Pick<import("./thread-instance-handoff-service").ThreadInstanceHandoffService, "send" | "prepare" | "receive">;

type Services = Omit<DesktopEngineServices, "launchpadAuthority">;

type DesktopHost = Omit<Host, "domain" | "nativeScopes" | "historySearch" | "resources" | "routing" | "permissions"> & {
  routing: NonNullable<Host["routing"]>;
  permissions(): FederationReceiverPermissions & ReturnType<Host["permissions"]>;
  exited?(peer: string, event: FederationPtyExitParams): void;
  queueOutcome?(event: AgentEvent): void;
  routedThreadsVersion?(peer: string, via: string): number | undefined;
  routedHistory?(peer: string, via: string): { features: bigint; revision: string } | undefined;
  routedTcpVersion?(peer: string, via: string): number | undefined;
  routedGitVersion?(peer: string, via: string): number | undefined;
  draining?(): boolean;
  allowPeerAdmin?: (viewer: string, target: string) => boolean;
  /** The access levels this owner's configuration allows. Undefined allows all. */
  executionModes?(): readonly ThreadExecutionMode[] | undefined;
  desktop: Services;
};

function unsupported(): never {
  throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
}

function unwrap<T>(result: Pwf3IpcResult<T>) {
  if (!result.ok) throw Object.assign(new Error("PWF3 request failed (" + result.error.code + ")"), result.error);
  return result.value;
}

export function authorizeAdminRequest(
  request: DomainRead | Dispatch | Lookup,
  context: { authenticatedOrigin: string; callerNamespace?: string; grants: bigint },
  caps: readonly FederationCapability[],
  owner: string,
  allowPeerAdmin?: (viewer: string, target: string) => boolean,
): boolean {
  if ("selector" in request) {
    if ((request.tag === "admin.capture" || request.tag === "admin.load" || request.tag === "admin.applications")
      && request.selector.observation === true
      && request.selector.viewer === true) {
      if (context.callerNamespace) return false;
      if (request.tag === "admin.capture") {
        return (context.grants & 3n) === 3n && caps.includes("pwrsnap_connection");
      }
      if (request.tag === "admin.applications") {
        return (context.grants & 3n) === 3n && caps.includes("remote_window");
      }
      return (context.grants & 1n) === 1n && caps.includes("thread_navigation");
    }
    if (request.tag === "admin.workspace" && request.selector.viewer === true) {
      if (context.callerNamespace) return false;
      return (context.grants & 3n) === 3n && caps.includes("remote_window");
    }
  } else if ("viewer" in request.target && request.target.viewer === true) {
    if (context.callerNamespace) return false;
    if (request.tag === "admin.launch") {
      return (!("typedInput" in request) || Boolean(request.typedInput.launch))
        && (context.grants & 4n) === 4n && caps.includes("remote_window");
    }
    if (request.tag === "admin.reloadMcp") {
      return (!("typedInput" in request) || Boolean(request.typedInput.reloadThread))
        && (context.grants & 4n) === 4n && caps.includes("turn_control");
    }
    if (request.tag === "admin.icon" || request.tag === "admin.name") {
      return (!("typedInput" in request) || Boolean(request.typedInput.assignment))
        && (context.grants & 4n) === 4n && caps.includes("thread_navigation");
    }
    if (request.tag === "admin.intake") {
      const needsBlob = "typedInput" in request && Boolean(request.typedInput.resources?.length);
      const requiredScope = needsBlob ? (4n | 512n) : 4n;
      return (!("typedInput" in request) || Boolean(request.typedInput.intake))
        && (context.grants & requiredScope) === requiredScope && caps.includes("environment_actions");
    }
  }
  return allowPeerAdmin?.(context.authenticatedOrigin, owner) === true
    && (context.grants & Pwf3GrantScope.SCOPE_PEER_ADMIN) === Pwf3GrantScope.SCOPE_PEER_ADMIN;
}

// Read selectors that accept AppServerBackendScope ("all" or a concrete backend).
// Concrete-thread queries and all commands still require an AppServerBackendKind.
const allBackendScopeReadTags: ReadonlySet<string> = new Set<keyof typeof queries>([
  "search.metadata",
  "navigation.workspace",
]);

export function allowsTargetBackend(
  tag: (DomainRead | Dispatch | Lookup)["tag"],
  backend: unknown,
): boolean {
  if (typeof backend !== "string") return false;
  if (isAppServerBackendKind(backend)) return true;
  return backend === "all" && allBackendScopeReadTags.has(tag);
}

// A command here changes a thread, so a viewer without broader authority may
// send it only for a thread its own origin created. The names are typed
// because an unknown one would silently fence nothing.
const originFencedTags: ReadonlySet<string> = new Set<keyof typeof commands>([
  "review.start", "review.pr", "review.extended", "review.messaging",
  "thread.fork", "handoff.send", "agent.stop", "thread.rename", "thread.hibernate", "thread.lock",
  "thread.tokenMiser", "thread.model", "agent.writeMemory", "mcp.configure", "thread.archive",
  "thread.restore", "thread.undoArchive", "thread.undoPlacement", "thread.mount", "thread.parent",
  "thread.order", "thread.collapse", "thread.settle", "thread.snooze", "thread.seen", "thread.pin", "thread.reaction",
  "thread.compact", "thread.rewind", "thread.undoRewind", "thread.agent", "thread.jobMonitor", "agent.dismissFailed", "schedule.upsert",
  "schedule.cancel", "schedule.run", "execution.set", "execution.queue", "execution.cancel",
  "runtime.option", "approval.decide", "approval.guardian", "dependency.write",
  "git.handoff", "git.newWorktree", "git.remove", "git.recreate", "git.moveMain",
  "directory.attach", "directory.detach", "git.detach", "messaging.unbind",
  "operator.reply", "notifications.seen", "notifications.dismiss", "notifications.manage",
]);

// Each of these does to every thread in a project what the fence refuses for
// one, so only a caller that the fence does not hold may send it.
const projectWideTags: ReadonlySet<string> = new Set<keyof typeof commands>([
  "directory.archive", "directory.settle", "directory.seen", "thread.reorderPins",
]);

export function desktopGatewayGrants(migrated: bigint, manage: bigint) {
  const operations = Pwf3GrantScope.SCOPE_THREAD_MANAGE | Pwf3GrantScope.SCOPE_THREAD_OPERATE
    | Pwf3GrantScope.SCOPE_MESSAGING_MANAGE;
  // Carry migrated Factory and Git write authority in both directions on a
  // full-peer link that advertised them.
  const bidirectional = migrated & (Pwf3GrantScope.SCOPE_FACTORY_OPERATE | Pwf3GrantScope.SCOPE_GIT_WRITE);
  return {
    pinScopes: gatewayOffer | manage | (migrated & operations) | bidirectional,
    requestScopes: gatewayOffer | operations | bidirectional,
  };
}

export function bindDesktopEngine(policy: Binding[0], carrier: Binding[1], host: DesktopHost) {
  const { desktop, routing } = host;
  const { registry } = desktop;
  const owner = routing.local;
  const scopedPermissions = () => ({ ...host.permissions(), peerAdmin: host.allowPeerAdmin });
  const links = new Map<string, { session: Session; upstream: boolean }>();
  const roleSequences = new WeakMap<Session, { sent: number; received: number }>();
  function roleSequence(session: Session) {
    const sequence = roleSequences.get(session) ?? { sent: 0, received: 0 };
    roleSequences.set(session, sequence);
    return sequence;
  }
  const ingress = (viewer: string) => {
    const hop = links.has(viewer) ? viewer : routing.next(viewer);
    return hop ? links.get(hop)?.session : undefined;
  };
  function capabilities(viewer: string): FederationCapability[] {
    const link = ingress(viewer);
    const via = link?.peer;
    if (!via || !link || link.signal.aborted || !host.full(viewer) || !host.full(via)
      || routing.revoked(viewer) || routing.revoked(via)) return [];
    return (via === viewer ? host.capabilities(via, !!links.get(via)?.upstream) : routing.source(viewer, via)) ?? [];
  }
  // A card or review ID stands for the thread it is on. An ID this owner does
  // not hold gives no thread, which a fenced caller may not change either.
  const changedThreads = ({ kind, value }: Extract<Dispatch, { tag: "todo.change" }>["typedInput"]): (ThreadKey | undefined)[] => {
    if ("threadId" in value) return [value];
    const ids = "items" in value ? value.items.map(item => item.id) : [value.id];
    return ids.map(id => {
      const reviewId = kind === "updateReview" ? id : id.startsWith("review:") ? id.slice("review:".length) : undefined;
      if (reviewId !== undefined) return desktop.readReview(reviewId);
      try {
        return desktop.reviewedStart.get(id);
      } catch {
        return undefined;
      }
    });
  };
  const visible = (viewer: string, thread: ThreadKey) =>
    isAppServerBackendKind(thread.backend) && !!thread.threadId && capabilities(viewer).includes("thread_detail");
  const access = {
    registry, inbox: desktop.inbox,
    canRead: (viewer: string, thread: ThreadKey) => visible(viewer, thread)
      && host.permissions().filePull === true && capabilities(viewer).includes("file_pull"),
  };

  const key = (backend: string, id: string) => JSON.stringify([backend, id]);
  const journal = createHistoryJournal(thread => registry.getActiveTurnForThread?.(thread)?.turnId);
  const cursor = (thread: ThreadKey) => journal.cursor(thread);
  const media = desktopHistoryMedia(owner, access);
  const projections = createDesktopHistoryAdapter({
    registry, history: ownerCapabilities(registry).history, cursor, visible, media, retryLive: false,
    earlierRevision: thread => journal.earlierRevision(thread),
  });
  // Install a viewer-specific producer before the read. Keep the history
  // index's invalidation cursor separate from the subscription replay log.
  type ThreadFeed = ReturnType<ReturnType<typeof createDesktopEventPublisher>["thread"]>;
  type Feed = Pick<ThreadFeed, "cursor" | "close">;
  type Producer = ThreadFeed & {
    users: number;
    liveEdge?: { epoch: ReplayCursor["epoch"]; turnId: string; previous: string };
    lastCut?: { cursor: ReplayCursor; history: ReplayCursor; snapshotId: string; active?: string };
  };
  type Producers = { all: Map<string, Producer>; idle: Set<string> };
  const feeds = new Map<string, Producers>();
  // Only idle replay logs enter the eviction queue. Captures and subscribers
  // pin the producer until the read settles or the subscription ends.
  function retain(group: Producers, id: string, producer: Producer) {
    group.idle.delete(id);
    producer.users++;
    return () => {
      if (--producer.users || group.all.get(id) !== producer) return;
      group.idle.add(id);
      if (group.idle.size > 4) {
        const oldest = group.idle.values().next().value!;
        group.idle.delete(oldest);
        group.all.get(oldest)?.close();
      }
    };
  }
  const sessions = new Map<string, Session>();
  function acquire(viewer: string, thread: ThreadKey) {
    const link = ingress(viewer);
    if (!link || !visible(viewer, thread) || !isAppServerBackendKind(thread.backend)) return;
    if (sessions.get(viewer) !== link) {
      for (const old of feeds.get(viewer)?.all.values() ?? []) old.close();
      feeds.delete(viewer);
      sessions.set(viewer, link);
      link.signal.addEventListener("abort", () => {
        if (sessions.get(viewer) === link) {
          sessions.delete(viewer);
          feeds.delete(viewer);
        }
      }, { once: true });
    }
    const id = key(thread.backend, thread.threadId);
    const group = feeds.get(viewer) ?? { all: new Map<string, Producer>(), idle: new Set<string>() };
    feeds.set(viewer, group);
    const active = registry.getActiveTurnForThread?.({ backend: thread.backend, threadId: thread.threadId })?.turnId;
    const feed: Producer = group.all.get(id) ?? { ...publisher.thread(viewer, thread, link.signal, active, (link.profiles?.get(2) ?? 0) >= 5), users: 0 };
    group.all.set(id, feed);
    const release = retain(group, id, feed);
    return { link, group, feed, release, id };
  }
  const historySearch: NonNullable<Host["historySearch"]> = viewer => {
    const source = projections(viewer);
    if (!source) return;
    return {
      async threads(request, signal, consume) {
        if (!desktop.backend.searchThreadContent) unsupported();
        const { backend, ...filters } = request.filters;
        if (backend !== undefined && backend !== "all" && !isAppServerBackendKind(backend)) throw new CommandError(E.ERR_INVALID_REQUEST);
        const response = await desktop.backend.searchThreadContent({
          searchId: randomUUID(), request: { ...request, filters: { ...filters, backend: backend || undefined } },
        }, { signal, requesterInstanceId: viewer });
        const { results, remoteInstances: _peers, backend: _backend, ...summary } = response;
        const allowed = () => capabilities(viewer).includes("federated_search") && capabilities(viewer).includes("thread_detail");
        if (!allowed() || results.some(hit => !visible(viewer, hit) || hit.federation)) throw new CommandError(E.ERR_SCOPE_DENIED);
        for (const hit of results) {
          signal.throwIfAborted();
          if (!allowed()) throw new CommandError(E.ERR_SCOPE_DENIED);
          await consume(omitUndefinedFields({
            ...hit, score: String(hit.score), matchReasons: hit.matchReasons.map(reason => ({
              ...reason, weight: reason.weight === undefined ? undefined : String(reason.weight),
            })),
          }));
        }
        if (!allowed()) throw new CommandError(E.ERR_SCOPE_DENIED);
        return { ok: true, value: omitUndefinedFields({ ...summary, count: results.length }) };
      },
      async *index(request, signal) {
        if (request.scope.kind === "thread") return yield* source.index(request, signal);
        // Desktop project results count threads, not matching items. The
        // stream projection stops pulling at the requested distinct limit.
        const seen = new Set<string>();
        for await (const hit of source.index({ ...request, limit: Number.MAX_SAFE_INTEGER }, signal)) {
          const id = key(hit.thread.backend, hit.thread.threadId);
          if (seen.has(id)) continue;
          seen.add(id);
          yield hit;
          if (seen.size === request.limit) return;
        }
      },
      async window(request, signal) {
        return await withAcpReplayReadScope(
          { caller: "pwf3-window", resource: "window" },
          async () => {
        const { thread } = request;
        const lease = acquire(viewer, thread);
        if (!lease || !isAppServerBackendKind(thread.backend)) return failure(E.ERR_SCOPE_DENIED);
        const { link, group, feed, id, release } = lease;
        const { backend, threadId } = thread;
        const turn = () => registry.getActiveTurnForThread?.({ backend, threadId })?.turnId;
        try {
          for (let attempt = 0; ; attempt++) {
            const epoch = feed.cursor().epoch;
            const start = cursor(thread);
            const active = !request.before && !request.at && turn();
            const finish = attempt === 1 && active ? feed.finishRead(active) : undefined;
            const completes = () => !!active && turn() === active && journal.completionsOnly(thread, start, active);
            try {
              const result = await readOwnerWindow(ownerCapabilities(registry).history.windows, request, signal, {
                session: link.signal,
                current() {
                  if (ingress(viewer) !== link || !visible(viewer, thread) || group.all.get(id) !== feed
                    || (link.receiveScopes & 3n) !== 3n) return;
                  // Fence live head reads with the full thread cursor, while
                  // binding `before` continuations to `beforeCursorRevision` so
                  // normal head turn progression never invalidates older-page
                  // cursors while rewinds and earlier-turn edits still do.
                  const value = finish && completes() ? start : cursor(thread);
                  const beforeCursor = journal.beforeCursorRevision(thread);
                  const currentEpoch = feed.cursor().epoch;
                  const stableEpoch = currentEpoch === finish?.epoch ? epoch : currentEpoch;
                  // Mid-turn tool completions rotate `feed.cursor().epoch` to
                  // notify head subscribers, without mutating earlier history.
                  // Bind `before` cursors to `journal.beforeCursorRevision` so
                  // loading earlier pages succeeds across active turns and new
                  // sends while still rejecting rewinds and earlier-turn edits.
                  const cursorRevision = String(beforeCursor.epoch) + "/" + beforeCursor.seq;
                  const revision = request.before || request.at
                    ? cursorRevision
                    : String(value.epoch) + "/" + value.seq + "/" + stableEpoch;
                  return {
                    subject: viewer,
                    generation: String(link.receiveScopes),
                    projection: "transcript",
                    revision,
                    cursorRevision,
                  };
                },
                join(rows) {
                  if (feed.cursor().epoch !== (finish?.epoch ?? epoch)) throw new CommandError(E.ERR_CURSOR_EXPIRED);
                  return feed.join(rows, turn());
                },
              });
              if (!attempt && !result.ok && result.error.code === E.ERR_CURSOR_EXPIRED && !signal.aborted
                && !link.signal.aborted && cursor(thread).seq !== start.seq && completes()) continue;
              return result;
            } finally {
              finish?.release();
            }
          }
        } finally {
          release();
        }
          },
          { overrideCaller: true },
        );
      },
      async capture(thread, signal, latestLimit, selection) {
        return await withAcpReplayReadScope(
          { caller: "pwf3-history", resource: "history" },
          async () => {
        const lease = acquire(viewer, thread);
        if (!lease || !isAppServerBackendKind(thread.backend)) return;
        const { link, group, feed, release, id } = lease;
        try {
          const maxLiveRetries = 1;
          for (let attempt = 0; ; attempt++) {
            const snapshot = feed.cursor();
            const historyBefore = { ...cursor(thread) };
            const key = { backend: thread.backend, threadId: thread.threadId };
            const active = registry.getActiveTurnForThread?.(key)?.turnId;
            const continuation = selection?.beforeTurnId || selection?.gap;
            const live = !!active && !continuation;
            const finish = attempt === maxLiveRetries && latestLimit && live ? feed.finishRead(active) : undefined;
            const completes = (since: ReplayCursor) => !!active && journal.completionsOnly(thread, since, active)
              && registry.getActiveTurnForThread?.(key)?.turnId === active;
            const cut = continuation && feed.lastCut;
            const retained = cut && cut.active === active && cut.cursor.epoch === snapshot.epoch && completes(cut.history)
              ? { snapshot: cut.history, snapshotId: cut.snapshotId } : undefined;
            const options = finish ? { ...selection, completing: () => completes(historyBefore) }
              : retained ? { ...selection, retained } : selection;
            const edge = feed.liveEdge?.epoch === snapshot.epoch && feed.liveEdge.turnId === selection?.beforeTurnId
              ? feed.liveEdge : undefined;
            let result: HistorySnapshot | undefined;
            try {
              result = edge
                ? await source.capture(thread, signal, latestLimit && latestLimit + 1, { ...selection, beforeTurnId: undefined })
                : await source.capture(thread, signal, latestLimit, options);
              if (result) {
                const latest = cursor(thread);
                const fromCut = retained && cut === feed.lastCut && retained.snapshotId === result.snapshotId
                  && retained.snapshot.epoch === result.snapshot.epoch && retained.snapshot.seq === result.snapshot.seq;
                if (latest.epoch !== result.snapshot.epoch || (latest.seq !== result.snapshot.seq
                  && !((finish || fromCut) && completes(result.snapshot)))) throw new CommandError(E.ERR_CONFLICT);
              }
            } catch (error) {
              const isConflict = error instanceof Error && "code" in error && error.code === E.ERR_CONFLICT;
              const historyAfter = cursor(thread);
              // Coordinate live re-capture with feed.cursor().epoch so a
              // mid-turn rotation refreshes both cursors in one retry instead
              // of discarding the owner re-capture with ERR_CURSOR_EXPIRED.
              if (live && attempt < maxLiveRetries && isConflict && !signal.aborted
                && historyBefore.epoch === historyAfter.epoch && historyBefore.seq !== historyAfter.seq
                && !link.signal.aborted && ingress(viewer) === link && group.all.get(id) === feed) {
                continue;
              }
              throw error;
            } finally {
              finish?.release();
            }
            signal.throwIfAborted();
            if (link.signal.aborted || ingress(viewer) !== link || group.all.get(id) !== feed || !result
              || !visible(viewer, thread) || !isAppServerBackendKind(thread.backend)) return;
            if (feed.cursor().epoch !== (finish?.epoch ?? snapshot.epoch)) {
              if (live && attempt < maxLiveRetries && !signal.aborted) continue;
              throw new CommandError(E.ERR_CURSOR_EXPIRED);
            }
            // A prior page cannot establish or advance a live baseline. Keep the
            // latest live cut's cursor while only active-turn streaming deltas
            // have moved feed.cursor().seq on the same epoch and history seq.
            if (selection?.beforeTurnId) {
              const liveCut = feed.lastCut
                && feed.lastCut.cursor.epoch === feed.cursor().epoch
                && feed.lastCut.history.epoch === result.snapshot.epoch
                && feed.lastCut.history.seq === result.snapshot.seq
                ? feed.lastCut.cursor : undefined;
              const prior = { ...result, snapshot: liveCut ? { ...liveCut } : feed.cursor() };
              if (!edge || prior.indexOf(edge.turnId) >= 0) return prior;
              // A committed turn can precede its first provider row. Only
              // reuse the exact predecessor observed at that live cut.
              if (!prior.length || prior.at(prior.length - 1).turnId !== edge.previous) throw new CommandError(E.ERR_CURSOR_EXPIRED);
              return { ...prior, indexOf: (id: string) => id === edge.turnId ? prior.length : prior.indexOf(id) };
            }
            // Re-read the active turn after source.capture so a turn that ended
            // while reading is never resurrected in the thread feed.
            const currentActive = registry.getActiveTurnForThread?.({ backend: thread.backend, threadId: thread.threadId })?.turnId;
            const joined = feed.capture(result, currentActive, result.snapshot.seq !== cursor(thread).seq);
            if (!selection?.gap) {
              feed.lastCut = { cursor: { ...joined.snapshot }, history: { ...result.snapshot }, snapshotId: result.snapshotId, active: currentActive };
            }
            if (result.length && joined.length > result.length) {
              feed.liveEdge = { epoch: joined.snapshot.epoch, turnId: joined.at(result.length).turnId,
                previous: result.at(result.length - 1).turnId };
            }
            return joined;
          }
        } finally {
          release();
        }
          },
          { overrideCaller: true },
        );
      },
    };
  };
  const turn = desktopTurnInput({ redeemTurn: (...args) => app.resources.redeemTurn(...args) }, ingress);
  const inbox = desktopThreadFileInput({ threadPrompt: (...args) => app.resources.threadPrompt(...args) }, ingress);
  const attachment = desktopMessagingAttachment({ redeemUpload: (...args) => app.resources.redeemUpload(...args) }, ingress);
  // Only a successful owner lookup can establish a command feed. Index
  // it by the receipt store's caller-specific key, never requestId alone.
  const commands = new Map<string, { session: Session; feed: Feed; changed(): void; followers: number }>();
  function observe(store: CommandReceiptStore): CommandReceiptStore {
    // Drain each commit before the next queue event can advance the
    // durable cursor. Publishing from write() exposes uncommitted data,
    // while a microtask can skip an entire intermediate receipt.
    let pending: Set<string> | undefined;
    return {
      transaction(run) {
        if (pending) return store.transaction(run);
        const changed = new Set<string>();
        pending = changed;
        let result;
        try { result = store.transaction(run); }
        finally { pending = undefined; }
        for (const id of changed) {
          const watch = commands.get(id);
          if (!watch) continue;
          try { watch.changed(); }
          catch { watch.feed.close(); }
        }
        return result;
      },
      read: key => store.read(key),
      readLegacy: (...args) => store.readLegacy(...args),
      writeLegacy: (...args) => store.writeLegacy(...args),
      snapshot: (...args) => store.snapshot(...args),
      advance: (...args) => store.advance(...args),
      pruneExpired: now => store.pruneExpired(now),
      write(id, record) {
        store.write(id, record);
        if (commands.has(id)) pending?.add(id);
      },
    };
  }
  const filePush = desktop.push && desktopFilePush({
    deliverFilePush: (...args) => app.resources.deliverFilePush(...args),
  }, ingress, desktop.push);
  const filePushEnabled = (viewer: string, caps: readonly FederationCapability[] = capabilities(viewer)) => !!filePush
    && host.permissions().filePush && caps.includes("file_push");
  const terminalIngress = (viewer: string): Session | undefined =>
    app.operations.source(viewer) ? app.operations.terminal(viewer) : ingress(viewer);
  const terminals = terminalLeases(host, terminalIngress, () => publisher);
  // The adapter shares one lease table across commands and asks for
  // threads(viewer) during admission. Scope the lookup to this dispatch
  // across asynchronous receipt handling, including concurrent leases.
  const leaseTarget = new AsyncLocalStorage<string>();
  let acknowledge: ReturnType<typeof createDesktopPlatformHandlers>["acknowledgePty"];
  // A direct phone knows the paired host ID. A routed phone, like a
  // desktop, addresses the selected computer by its federation ID.
  function reviewOwner(context: OwnerContext) {
    const session = app.operations.source(context.authenticatedOrigin)?.session;
    if (!session?.authenticatedConnectIngress) return owner;
    if (!app.operations.authorized(context)) throw new CommandError(E.ERR_SCOPE_DENIED);
    return session.localId;
  }
  function dispatcher() {
    const source = host.connectThreads?.threads;
    const decisions = source?.inbox && source.todos ? new ConnectInbox(source.inbox, source.todos, signal => source.index(signal)) : undefined;
    const ports = buildDesktopPlatformServices({
      owner, desktop: { ...desktop, decisions, launchpadAuthority: app.origins, starts: host.connectBridge && startsFor(host.connectBridge) }, services: host.services(),
      reviewOwner, workspaceSession: viewer => ingress(viewer)?.signal,
      isThreadServices: (service): service is DesktopThreadServices => service instanceof DesktopThreadServices,
      pty: terminals.ports, leaseTarget,
      input: (caller, thread, text, refs) => refs.every(ref => ref.purpose === "threadFile")
        ? inbox(caller, thread, text, refs) : turn(caller, thread, text, refs),
      upload: async ({ ref, ...destination }, caller) => {
        if (!host.permissions().filePush) return false;
        const bytes = attachment(caller, destination, ref);
        return desktop.receiveAttachment(caller.authenticatedOrigin, destination, bytes);
      },
    });
    ports.filePush = filePush;
    ports.launchpadInput = turn;
    ports.replaceQueuedMessage = desktop.backend.replaceQueuedMessage?.bind(desktop.backend);
    ports.recordCreation = (authority, thread) => app.origins.created(authority, thread.backend, thread.threadId);
    ports.snapshots = desktopSnapshots(desktop, ports, publisher, viewer => ingress(viewer)?.signal, owner);
    const handlers = createDesktopPlatformHandlers(ports);
    acknowledge = handlers.acknowledgePty.bind(handlers);
    handlers.writes.threadPin = async (thread, { enabled, rank }) => {
      const { pinnedRank } = await desktop.backend.setThreadPin({
        ...local(thread), ...(rank === undefined ? { pinned: enabled } : { pinnedRank: rank }),
      });
      return { state: "completed", outcome: "completed", result: pinnedRank === undefined ? {} : { pinnedRank } };
    };
    handlers.writes.threadReaction = async (thread, { reaction, present }) => {
      const { reactions } = await desktop.backend.setThreadReaction({ ...local(thread), emoji: reaction, present: present ?? true });
      return { state: "completed", outcome: "completed", result: { reactions } };
    };
    terminals.ports.open = async ({ thread, columns, rows, streamId, resumeSessionId, dirId }, { authenticatedOrigin: viewer }) => {
      const session = terminalIngress(viewer);
      if (!session?.peer || !streamId || (!thread && dirId === undefined)) throw new CommandError(E.ERR_INVALID_REQUEST);
      let resolved = thread;
      if (!resolved && dirId !== undefined) {
        const index = await loadLocalNavigationQueryIndex({ callerReason: "pwf3-navigation", registry, signal: AbortSignal.timeout(5000), reuseSettledLive: true });
        const row = index.threads.find(item => !item.federation && (item.projectKey === dirId || item.linkedDirectories.some(d => d.id === dirId || d.path === dirId)));
        if (!row || !isAppServerBackendKind(row.source)) throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
        resolved = { backend: row.source, threadId: row.id };
      }
      if (!resolved) throw new CommandError(E.ERR_INVALID_REQUEST);
      const result = await app.openRaw(viewer, {
        ...local(resolved), cols: columns, rows, pwf3StreamId: streamId, resumeSessionId,
      }, session.peer);
      if (!result.snapshot || session !== terminalIngress(viewer)) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      const running = result.status !== "exited";
      if (running) terminals.attach(viewer, session, streamId, result.sessionId, result.snapshot);
      const lease = running ? terminals.lease(viewer, result.sessionId, streamId) : terminals.history(viewer, result.sessionId, session);
      if (!lease) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      const { cols, rows: height, seq } = result.snapshot;
      return omitUndefinedFields({
        sessionId: result.sessionId, lease, columns: cols, rows: height, outputSeq: BigInt(seq),
        thread: resolved, cwd: result.cwd, shell: result.shell, status: result.status, foregroundCommand: result.foregroundCommand,
      });
    };
    handlers.writes.ptyReattach = async ({ sessionId }, { streamId, lease, lastOutputSeq }, { authenticatedOrigin: viewer }) => {
      const session = terminalIngress(viewer);
      if (!session?.peer || (lease && !terminals.ports.owns(viewer, sessionId, lease))) throw new CommandError(E.ERR_SCOPE_DENIED);
      // A surviving process has no live lease on a new connection. Only
      // snapshot(viewer, id) can prove ownership and install a new writer.
      const result = await app.openRaw(viewer, { sessionId, pwf3StreamId: streamId }, session.peer);
      if (!result.snapshot || session !== terminalIngress(viewer) || result.sessionId !== sessionId) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      const { cols, rows, data, pendingEscape, seq, timestamp, truncated } = result.snapshot;
      const { screen, clipped } = terminalScreen(data, pendingEscape);
      if (result.status === "running") terminals.attach(viewer, session, streamId, sessionId, result.snapshot);
      const next = result.status === "running" ? terminals.lease(viewer, sessionId, streamId) : terminals.history(viewer, sessionId, session);
      if (!next) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      return { state: "completed", outcome: "completed", result: {
        session: omitUndefinedFields({ sessionId, lease: next, columns: cols, rows, thread: result.thread, outputSeq: BigInt(seq), cwd: result.cwd,
          shell: result.shell, status: result.status, foregroundCommand: result.foregroundCommand }),
        screen, reset: lastOutputSeq !== BigInt(seq), timestamp, truncated: clipped || truncated, ...(pendingEscape !== undefined && { pendingEscape }),
      } };
    };
    terminals.ports.detach = async ({ sessionId }, { authenticatedOrigin }) => {
      app.terminalExited(authenticatedOrigin, sessionId, "owner");
      return true;
    };
    terminals.ports.terminateBackground = request => {
      if (!desktop.backend.terminateBackgroundTerminal) throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
      return desktop.backend.terminateBackgroundTerminal(request);
    };
    const list = handlers.reads.ptyList;
    handlers.reads.ptyList = async (selector, context) => {
      const viewer = context.authenticatedOrigin;
      if (selector.background) {
        if (!selector.thread || !desktop.backend.listBackgroundTerminals) throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
        const { supported, terminals } = await desktop.backend.listBackgroundTerminals(local(selector.thread));
        const { items, nextCursor } = desktopPage(terminals, selector);
        return omitUndefinedFields({ items: [], nextCursor, inventory: { supported, terminals: items } });
      }
      if (selector.thread) {
        const session = terminalIngress(viewer);
        const service = host.pty();
        if (!session || !service) throw new CommandError(E.ERR_PEER_DISCONNECTED);
        const thread = local(selector.thread);
        const items: Terminal[] = [];
        const page = desktopPage(await service.list(viewer, thread), selector);
        for (const summary of page.items) {
          context.signal.throwIfAborted();
          if (summary.threadKey !== thread.backend + ":" + thread.threadId) throw new CommandError(E.ERR_SCOPE_DENIED);
          const { sessionId, createdAt, shell, cwd, status, panelHidden, exitCode, pid, name } = summary;
          const { snapshot } = service.describe(viewer, { sessionId });
          if (!snapshot || session !== terminalIngress(viewer)) throw new CommandError(E.ERR_CURSOR_EXPIRED);
          const lease = terminals.current(viewer, sessionId) ?? terminals.history(viewer, sessionId, session);
          items.push(omitUndefinedFields({ thread, sessionId, lease, createdAt, shell, cwd, status, panelHidden,
            exitCode: exitCode ?? undefined, ...(exitCode === null && { unknownExit: true as const }), pid, name, columns: snapshot.cols, rows: snapshot.rows, outputSeq: BigInt(snapshot.seq) }));
        }
        return { ...page, items };
      }
      const page = await list(selector, context);
      for (const item of page.items) {
        context.signal.throwIfAborted();
        const { sessionId, lease } = item;
        if (!terminals.ports.owns(viewer, sessionId, lease)) throw new CommandError(E.ERR_CURSOR_EXPIRED);
        const current = host.pty()?.describe(viewer, { sessionId });
        if (!current?.snapshot || current.sessionId !== sessionId || !terminals.ports.owns(viewer, sessionId, lease)) {
          throw new CommandError(E.ERR_CURSOR_EXPIRED);
        }
        const { cols, rows, seq } = current.snapshot;
        Object.assign(item, omitUndefinedFields({ columns: cols, rows, outputSeq: BigInt(seq),
          shell: current.shell, cwd: current.cwd, status: current.status, foregroundCommand: current.foregroundCommand }));
      }
      return page;
    };
    const assign = handlers.writes.adminPeerPolicy;
    handlers.writes.adminPeerPolicy = async (target, input, context, work) => {
      const session = links.get(context.authenticatedOrigin)?.session;
      if (!session || !input.sequence) throw new CommandError(E.ERR_SCOPE_DENIED);
      const state = roleSequence(session);
      if (state.received >= input.sequence) throw new CommandError(E.ERR_CONFLICT);
      state.received = input.sequence;
      return assign(target, input, context, work);
    };
    handlers.reads.ptyState = async ({ sessionId, lease }, context) =>
      terminals.ports.state(context.authenticatedOrigin, sessionId, lease);
    return createDesktopDomainDispatcher({
      ...ports, ...handlers, owner, capabilities, gitRefresh: desktop.backend, workspaceGit,
      threadService: ownerCapabilities(desktop.registry).threads,
      turnService: ownerCapabilities(desktop.registry).turns,
      accepted: (...args) => desktop.turnViewers.accepted(...args),
      origin: ({ backend, threadId }) => app.origins.get(backend, threadId),
      listProviders: request => desktop.backend.listBackends?.(request) ?? unsupported(),
      async admissionState(selector) {
        const target = local(selector);
        const state = await desktop.backend.resolveThreadAdmissionState?.(target) ?? unsupported();
        const { thread, pendingRequest, activeTurn, factoryBuilderIsolation, threadStatus } = state;
        if ((thread && (thread.source !== target.backend || thread.id !== target.threadId))
          || (activeTurn && (activeTurn.backend !== target.backend || activeTurn.threadId !== target.threadId))
          || (pendingRequest && pendingRequest.params.threadId !== target.threadId)) throw new CommandError(E.ERR_SCOPE_DENIED);
        const status = threadStatus ?? (activeTurn ? "active" : "idle");
        const params = pendingRequest?.params;
        const holdWarning = params?.midTurnHoldReason
          ? `Still asking: ${params.midTurnHoldReason}`
          : undefined;
        const projectedSecurityWarning = params?.securityWarning && holdWarning
          ? (params.securityWarning.includes(holdWarning)
            ? params.securityWarning
            : `${params.securityWarning}\n${holdWarning}`)
          : params?.securityWarning ?? holdWarning;
        const admissionState = omitUndefinedFields({
          activeTurn, threadStatus, factoryBuilderIsolation, thread: thread && projectChildSummary(thread),
          pendingRequest: pendingRequest && params && { method: pendingRequest.method, params: {
            threadId: params.threadId, requestId: params.requestId, prompt: params.prompt, options: params.options,
            ...(params.turnId === null ? { nullTurn: true as const } : { turnId: params.turnId }),
            bypassSandbox: params.bypassSandbox, blockedPath: params.blockedPath, securityWarning: projectedSecurityWarning,
            justification: params.justification, acpMcpToolName: params.acpMcpToolName, acpMcpToolDetail: params.acpMcpToolDetail,
            subAgent: params.subAgent,
          } },
        });
        return { id: target.threadId, status, revision: revision([target, admissionState]), admissionState };
      },
      launchDirectoryExists: path => desktop.backend.applicationWorkspaceExists(path),
      admitSteer: (...args) => desktop.backend.steerTurn(...args),
      store: observe(desktop.store ?? createPwf3CommandReceiptStore()),
      allowExecutionOverrides(context, request, caps) {
        if (!("typedInput" in request)) return false;
        if (request.tag === "launchpad.materialize") return !context.callerNamespace && caps.includes("turn_control");
        if (request.tag === "thread.create" || request.tag === "thread.fork") {
          const { approvalPolicy, sandbox } = request.typedInput;
          return !context.callerNamespace && !approvalPolicy && !sandbox
            && caps.includes("turn_control");
        }
        if (request.tag !== "turn.start") return false;
        const { executionMode, sandbox, approvalPolicy, boundedStart } = request.typedInput;
        if (boundedStart) return !!(context.grants & Pwf3GrantScope.SCOPE_FACTORY_OPERATE)
          && caps.includes("factory_federation_v2")
          && executionMode === "auto" && sandbox === "workspace-write" && approvalPolicy === "never";
        return !context.callerNamespace && caps.includes("turn_control")
          && allowsAgentTurnPermissions(request.target.backend, request.typedInput);
      },
      authorize(context, request, caps) {
        // Do not reserve a command receipt for an unsupported operation.
        // Throwing inside the admitted effect would record it as uncertain.
        if ("typedInput" in request && (request.tag === "tcp.open" || request.tag === "tcp.close"
          || request.tag === "todo.ack" || request.tag === "todo.deploy" || request.tag === "research.work"
          || request.tag === "research.prepare" || request.tag === "research.update"
          || request.tag === "research.harnessStart"
          || ((request.tag === "research.withdraw" || request.tag === "research.harnessReconcile") && !desktop.resolveResearchThread)
          // The checkout authority acts only on a versioned operation.
          || (request.tag.startsWith("checkout.") && !("authorityAction" in request.typedInput && request.typedInput.authorityAction))
          )) unsupported();
        if (!allowsRequestedAccess(request, context.callerNamespace, host.executionModes?.())) return false;
        if (request.tag === "owner.watch") {
          return !context.callerNamespace && publisher.visible(context.authenticatedOrigin, { topic: "owner", scope: request.selector });
        }
        if (request.tag === "admin.peerPolicy" || request.tag === "admin.membership") {
          const viewer = context.authenticatedOrigin;
          const direct = links.get(viewer)?.session;
          if (!direct?.sessionBindingId || direct.signal.aborted || context.callerNamespace
            || (context.route && (context.route.length !== 1 || context.route[0] !== viewer))) return false;
          if ("typedInput" in request) {
            if (request.typedInput.peerId !== viewer) return false;
            if (request.tag === "admin.membership") {
              if (!request.typedInput.member || !request.typedInput.declaredRole) return false;
            } else {
              const { sequence, assignedRole, role, revision: expected } = request.typedInput;
              if (!sequence || !assignedRole || role !== direct.peerRole
                || !revision([direct.sessionBindingId, sequence, assignedRole]).equals(expected)) return false;
            }
          }
        }
        if ((request.tag === "outpost.update" || request.tag === "outpost.modelSync" || request.tag === "outpost.shutdown")
          && (context.callerNamespace || (context.route && (context.route.length !== 1
            || context.route[0] !== context.authenticatedOrigin)))) return false;
        if (request.tag.startsWith("admin.") || request.tag.startsWith("outpost.")) {
          if (!authorizeAdminRequest(request, context, caps, owner, host.allowPeerAdmin)) {
            return false;
          }
          if (request.tag === "admin.reloadMcp" && "target" in request
            && "viewer" in request.target && request.target.viewer === true
            && "typedInput" in request && request.typedInput.reloadThread) {
            const { backend, threadId } = request.typedInput.reloadThread;
            if (!context.threadAuthority?.allows(() => [app.origins.get(backend, threadId)])) {
              throw new CommandError(E.ERR_LINK_ORIGIN_FENCED);
            }
          }
        }
        if (request.tag === "files.recent" && request.selector.references && !caps.includes("remote_window")) return false;
        if (request.tag === "thread.skills" && request.selector.skillRequest && !caps.includes("thread_detail")) return false;
        if ((request.tag === "thread.skills" || request.tag.startsWith("files.")) && !host.permissions().filePull) return false;
        if (request.tag === "git.forge" && request.selector.forgeRead) {
          const { forgeRead, projectKey, limit, cursor } = request.selector;
          if (context.callerNamespace || !caps.includes("thread_detail") || projectKey !== forgeRead.threadId
            || limit !== undefined || cursor !== undefined || !visible(context.authenticatedOrigin, forgeRead)) return false;
        }
        if (request.tag === "git.review") {
          const target = request.selector.target;
          if (context.callerNamespace || target.owner !== reviewOwner(context) || !caps.includes("thread_detail")
            || !canWatchGit(context.authenticatedOrigin, target.thread)) return false;
        }
        if ((request.tag === "git.workingState" || request.tag === "git.diff") && "selected" in request.selector) {
          const { thread } = request.selector;
          if (context.callerNamespace || !isAppServerBackendKind(thread.backend) || !caps.includes("thread_detail")
            || !canWatchGit(context.authenticatedOrigin, thread)) return false;
        }
        if ((request.tag === "git.commits" || request.tag === "git.diff") && "unpublished" in request.selector && request.selector.unpublished
          && (context.callerNamespace || !visible(context.authenticatedOrigin, request.selector.unpublished.thread))) return false;
        if ((request.tag === "mcp.call" || request.tag === "mcp.app") && (!caps.includes("thread_detail") || context.callerNamespace)) return false;
        if (request.tag === "mcp.configure" && context.callerNamespace) return false;
        if (request.tag.startsWith("schedule.") && context.callerNamespace) return false;
        if (request.tag === "schedule.upsert" && "typedInput" in request) {
          const write = request.typedInput.scheduleWrite;
          if (write?.operation === "create" && write.origin === "agent") return false;
          const turn = write?.turn;
          if (turn && (turn.sandbox !== undefined || turn.approvalPolicy !== undefined || turn.steerFallbackInputSource)) return false;
          if (write?.operation === "create" && write.origin === "messaging" && write.review?.todo
            && !caps.includes("messaging_route")) return false;
        }
        if ("typedInput" in request && "factoryAction" in request.typedInput) {
          if (context.callerNamespace || !caps.includes("turn_control")) return false;
          const action = request.typedInput.factoryAction;
          if ("verifyRetry" in action && action.verifyRetry) {
            if (!caps.includes("pending_request_control")) return false;
            const origin = context.authenticatedOrigin;
            const self = context.route?.length === 1 && context.route[0] === origin
              ? app.navigation(origin)?.directory?.peers.get(origin) : undefined;
            if (!factoryPeerCapabilities(origin, caps, self).includes("factory_verify_retry")) return false;
          }
          if ("threadId" in action && !context.threadAuthority?.allows(() => [app.origins.get(action.backend, action.threadId)])) return false;
        }
        const fleetRead = request.tag === "factory.policies" && request.selector.fleet;
        const fleetWrite = "typedInput" in request && (
          (request.tag === "factory.step" && "dispatch" in request.typedInput && request.typedInput.dispatch)
          || (request.tag === "factory.autopilot" && "configure" in request.typedInput && request.typedInput.configure)
        );
        if (fleetRead || fleetWrite) {
          if (context.callerNamespace || !caps.includes(fleetRead ? "thread_navigation" : "turn_control")) return false;
          // A relay cannot attest fleet support for its caller. Use the live
          // session only at this gate, including the pre-execution recheck.
          const origin = context.authenticatedOrigin;
          const self = context.route?.length === 1 && context.route[0] === origin
            ? app.navigation(origin)?.directory?.peers.get(origin) : undefined;
          if (!factoryPeerCapabilities(origin, caps, self).includes("factory_federation_v3")) return false;
        }
        if (request.tag.startsWith("checkout.")) {
          if (context.callerNamespace) return false;
          if ("target" in request && "authority" in request.target && request.target.authority !== owner) return false;
          if ("typedInput" in request && "authorityAction" in request.typedInput && request.typedInput.authorityAction) {
            const expected = checkoutCommand(owner, context.authenticatedOrigin, request.typedInput.authorityAction);
            if (expected.tag !== request.tag || !isDeepStrictEqual(expected.target, request.target)
              || !isDeepStrictEqual(expected.typedInput, request.typedInput)) return false;
          }
        }
        if (request.tag === "messaging.deliver" && "typedInput" in request && request.typedInput.delivery) {
          if (!caps.includes("messaging_destinations")) return false;
          if (request.typedInput.delivery.action.kind === "send_messaging_file"
            && (!caps.includes("messaging_files") || !host.permissions().filePush)) return false;
        }
        if (request.tag === "messaging.unbind") {
          if (!desktop.backend.revokeThreadMessagingBindingV1) unsupported();
          if (context.callerNamespace) return false;
        }
        if (request.tag.startsWith("pty.") && !host.permissions().remoteShells) return false;
        if (request.tag === "pty.list" && request.selector.background && (context.callerNamespace
          || !request.selector.thread || !visible(context.authenticatedOrigin, request.selector.thread))) return false;
        if (request.tag === "pty.close" && "typedInput" in request && "backgroundThread" in request.typedInput) {
          const { backend, threadId } = request.typedInput.backgroundThread;
          if (context.callerNamespace || !caps.includes("turn_control")
            || !context.threadAuthority?.allows(() => [app.origins.get(backend, threadId)])) return false;
        }
        if (request.tag.startsWith("tcp.") && !host.permissions().portForwarding) return false;
        if (request.tag === "tcp.servers"
          && (context.callerNamespace || !visible(context.authenticatedOrigin, request.selector))) return false;
        if ((request.tag === "tcp.declareLink" || request.tag === "tcp.stopServer")
          && (context.callerNamespace || !visible(context.authenticatedOrigin, request.target))) return false;
        if (request.tag.startsWith("handoff.")) {
          if ((request.tag === "handoff.import" && !context.threadAuthority)
            || context.callerNamespace || !desktop.handoff() || !caps.includes("turn_control") || !caps.includes("environment_actions")
            || (request.tag !== "handoff.send" && !filePushEnabled(context.authenticatedOrigin, caps))) return false;
        }
        if (request.tag === "file.push" && !filePushEnabled(context.authenticatedOrigin, caps)) return false;
        if ((request.tag === "messaging.originals" || request.tag === "messaging.exportOriginal")
          && (!caps.includes("messaging_original_attachments_v1") || !caps.includes("messaging_route") || !caps.includes("thread_navigation"))) {
          return false;
        }
        if (request.tag === "todo.cards" || request.tag === "research.records"
          || request.tag === "notifications.inbox" || request.tag === "operator.queue") {
          if (context.callerNamespace || !caps.includes("thread_detail")) return false;
          if (request.tag === "operator.queue" && request.selector.kind === "listPending"
            && !caps.includes("pending_request_control")) return false;
          const value = request.selector.value;
          if ("additionalThreads" in value && value.additionalThreads?.some(t => !visible(context.authenticatedOrigin, t))) return false;
          if ("threadId" in value && value.threadId && (!value.backend
            || !visible(context.authenticatedOrigin, { backend: value.backend, threadId: value.threadId }))) return false;
        }
        if (request.tag === "setup.proposals") {
          if (context.callerNamespace || !caps.includes("setup_proposals")
            || !caps.includes("thread_detail") || !caps.includes("pending_request_control")) return false;
        }
        if (request.tag === "setup.decide") {
          if (context.callerNamespace || request.target.owner !== owner || !caps.includes("setup_proposals")
            || !caps.includes("pending_request_control") || !caps.includes("turn_control")) return false;
        }
        if (request.tag === "todo.change" || request.tag === "research.apply"
          || request.tag === "notifications.change" || request.tag === "operator.respond") {
          if (context.callerNamespace || request.target.owner !== commandWireOwner(owner, context, request)) return false;
          if (request.tag === "operator.respond" && "typedInput" in request
            && request.target.operatorAction !== request.typedInput.kind) return false;
          if (request.tag === "operator.respond" && request.target.operatorAction === "decide") {
            const { backend, threadId } = request.target.thread;
            if (!decisions || !caps.includes("thread_detail") || !caps.includes("turn_control")
              || !context.threadAuthority?.allows(() => [app.origins.get(backend, threadId)])) return false;
          }
          if ("typedInput" in request) {
            const { kind, value } = request.typedInput;
            if (!caps.includes(kind === "markSeen" ? "thread_detail" : "turn_control")) return false;
            if (kind === "reply" && value.input.some(item => item.type !== "text")
              && (!caps.includes("turn_input_blobs") || !(context.grants & 512n))) return false;
            if ("threadId" in value && value.threadId && !context.threadAuthority?.allows(() =>
              [app.origins.get(value.backend, value.threadId)])) return false;
            if (request.tag === "todo.change") {
              const change = request.typedInput;
              if (!context.threadAuthority?.allows(() => changedThreads(change).map(thread =>
                thread && app.origins.get(thread.backend, thread.threadId)))) return false;
            }
          }
        }
        if ((request.tag === "operator.requests" || request.tag === "operator.state" || request.tag === "operator.reply")
          && !caps.includes("pending_request_control")) return false;
        if (request.tag === "todo.review" || request.tag === "todo.autoFix" || request.tag === "todo.environment") {
          if (!caps.includes("thread_detail")) return false;
        }
        const viewer = context.authenticatedOrigin;
        const authority = context.threadAuthority;
        const target = "selector" in request ? request.selector : request.target;
        if ((request.tag === "git.heldWakes" || request.tag === "git.resolveWake" || request.tag === "git.automation")
          && (context.callerNamespace || !caps.includes("project_forge_automation") || !caps.includes("turn_control"))) return false;
        if (request.tag === "thread.mount" && "typedInput" in request && request.typedInput.mount
          && (request.typedInput.owner !== viewer || request.typedInput.mount.summary.parentThreadInstanceId !== owner)) return false;
        if (request.tag === "git.remove" && "typedInput" in request && "gitAction" in request.typedInput) {
          const entries = request.typedInput.gitAction;
          if (context.callerNamespace || !authority?.allows(() => entries.map(entry => app.origins.get(entry.backend, entry.threadId)))) {
            throw new CommandError(E.ERR_LINK_ORIGIN_FENCED);
          }
        }
        if ("gitThread" in target) {
          if (!target.gitThread || typeof target.gitThread !== "object" || !("backend" in target.gitThread)
            || !("threadId" in target.gitThread) || typeof target.gitThread.threadId !== "string" || typeof target.gitThread.backend !== "string") return false;
          const { backend, threadId } = target.gitThread;
          if (context.callerNamespace || !isAppServerBackendKind(backend) || !caps.includes("turn_control")) return false;
          const merge = request.tag === "git.merge" || (request.tag === "git.preflight" && "proposal" in target && target.proposal);
          if (merge && (!caps.includes("thread_git_actions_v1") || !caps.includes("thread_pull_request_merge_v1")
            || !caps.includes("thread_detail"))) return false;
          if ("selector" in request) {
            const capability = request.tag === "git.preflight" ? "thread_pull_request_merge_v1" : "thread_git_actions_v1";
            if (!caps.includes(capability)) return false;
            if (merge && app.operations.source(viewer)) {
              if (!authority?.allows(() => [app.origins.get(backend, threadId)])) return false;
            } else if (!visible(viewer, { backend, threadId })) return false;
          } else if (!authority?.allows(() => [app.origins.get(backend, threadId)])) {
            throw new CommandError(E.ERR_LINK_ORIGIN_FENCED);
          }
          if ("prKey" in target && !caps.includes("thread_pull_request_auto_fix_v1")) return false;
        }
        if ("backend" in target && !allowsTargetBackend(request.tag, target.backend)) return false;
        if ("thread" in target && (!target.thread || typeof target.thread !== "object" || !("backend" in target.thread)
          || typeof target.thread.backend !== "string" || !isAppServerBackendKind(target.thread.backend))) return false;
        if (request.tag === "queue.edit" && "typedInput" in request && "replacement" in request.typedInput
          && (!ports.replaceQueuedMessage || context.callerNamespace || request.typedInput.replacement.kind !== "agent"
            || !request.typedInput.replacement.sourceThread)) return false;
        if (request.tag === "launchpad.ensure" && "typedInput" in request) {
          const ensure = request.typedInput.ensure;
          if (!ensure || context.callerNamespace || !caps.includes("turn_control")
            || (ensure.parentThreadInstanceId && ensure.parentThreadInstanceId !== viewer)
            || [ensure.directoryPath, ensure.gitStatusSourcePath].some(path => path && !checkHostFilePathSafety(path).ok)) return false;
        }
        if (request.tag === "directory.attach" && "typedInput" in request && !checkHostFilePathSafety(request.typedInput.dirId).ok) return false;
        if (request.tag === "launchpad.materialize" && "typedInput" in request) {
          const { launchpad, parentThreadInstanceId, scheduledFor, voiceStart } = request.typedInput;
          if (voiceStart && (voiceStart.operation !== request.requestId || voiceStart.operation !== request.typedInput.operationId
            || voiceStart.destination !== owner || voiceStart.source !== viewer || !host.connectBridge)) return false;
          if (context.callerNamespace || !caps.includes("turn_control")
            || (scheduledFor !== undefined && !caps.includes("scheduled_actions"))
            || (parentThreadInstanceId && parentThreadInstanceId !== viewer)
            || (launchpad?.parentThreadInstanceId && launchpad.parentThreadInstanceId !== viewer)
            || (launchpad?.directoryPath && !checkHostFilePathSafety(launchpad.directoryPath).ok)) return false;
          if (!authority) return false;
          // Keep checking explicit draft references, even when the outer request
          // overrides one. The owner checks the final pair after loading defaults.
          if (launchpad) app.origins.guardCreation(authority, launchpad.backend, launchpad);
          if (request.typedInput.parentThreadId && (launchpad || request.typedInput.parentThreadBackend)) {
            app.origins.guardCreation(authority, launchpad?.backend ?? "codex", request.typedInput);
          }
        }
        if ((request.tag === "thread.create" || request.tag === "thread.fork") && "typedInput" in request) {
          const input = request.typedInput;
          if (input.parentThreadInstanceId && input.parentThreadInstanceId !== viewer) return false;
          const path = request.tag === "thread.create" ? request.typedInput.cwd : request.typedInput.directoryPath;
          if (path && (!isAbsolute(path) || !checkHostFilePathSafety(path).ok
            || !caps.includes("remote_project_management_v1"))) return false;
          if (!authority) return false;
          if (request.tag === "thread.fork") {
            app.origins.guardCreation(authority, request.target.backend, input, request.target.threadId);
          } else {
            app.origins.guardCreation(authority, request.typedInput.backend, input);
          }
        }
        if (projectWideTags.has(request.tag) && !authority?.allows(() => [undefined])) throw new CommandError(E.ERR_LINK_ORIGIN_FENCED);
        // Marked actions belong to ConnectDelegation, where an authenticated
        // phone and a live reverse route are mandatory. A desktop approval
        // cannot consume one or silently drop the admission reference.
        if (request.tag === "todo.action" && "typedInput" in request && request.typedInput.voiceStart) return false;
        // These change a card on the thread their scope names. The owner grants a
        // reviewed start to each peer by name, which stands in for the origin.
        const reviewedStart = request.tag === "todo.action" && !context.callerNamespace
          && (!("typedInput" in request) || !!request.typedInput.start);
        if ("target" in request && request.tag.startsWith("todo.") && "thread" in request.target && !reviewedStart) {
          const { backend, threadId } = request.target.thread;
          if (!authority?.allows(() => [app.origins.get(backend, threadId)])) throw new CommandError(E.ERR_LINK_ORIGIN_FENCED);
        }
        if ("target" in request && request.tag !== "turn.start" && (request.tag.startsWith("turn.") || request.tag.startsWith("queue.")
          || (request.tag === "thread.fork" && !("typedInput" in request)) || request.tag === "handoff.send" || request.tag === "agent.stop"
          || request.tag === "thread.hibernate" || request.tag === "thread.lock" || request.tag === "thread.tokenMiser" || request.tag === "thread.model"
          || originFencedTags.has(request.tag) || request.tag === "agent.writeMemory" || request.tag === "mcp.call" || request.tag === "mcp.configure" || request.tag.startsWith("environment."))) {
          if (!("threadId" in target) || typeof target.threadId !== "string"
            || !("backend" in target) || typeof target.backend !== "string") return false;
          const { backend, threadId } = target;
          if (!caps.includes("turn_control") || !authority?.allows(() => [app.origins.get(backend, threadId)])) {
            throw new CommandError(E.ERR_LINK_ORIGIN_FENCED);
          }
        }
        return app.operations.source(viewer) ? app.operations.authorized(context) : host.full(viewer) && !routing.revoked(viewer);
      },
    });
  }
  let domain: ReturnType<typeof dispatcher> | undefined;
  const get = () => domain ??= dispatcher();
  const resources = createDesktopResourceAdapter({
    ...access, filePushEnabled, filePushDirectory: desktop.push?.directory.bind(desktop.push),
    inlineMedia: media.inline.bind(media),
    // Owner-scoped selectors only reach the retained-media readers. They
    // must never enter the generic filesystem or thread preview path.
    async ownerMedia(viewer, selector) {
      const check = () => {
        const caps = capabilities(viewer);
        if (!host.permissions().filePull || !caps.includes("file_pull") || !caps.includes("thread_detail")) {
          throw new CommandError(E.ERR_SCOPE_DENIED);
        }
      };
      check();
      const { backend } = desktop;
      const { kind, url: path } = selector;
      if (kind === "pdf") {
        const result = await backend.readTranscriptPdf?.({ path, offset: selector.offset, maxBytes: selector.maxBytes }) ?? unsupported();
        check();
        const { dataBase64, offset, totalBytes, fileVersion } = result;
        const bytes = Buffer.from(dataBase64, "base64");
        if (bytes.length !== result.bytesRead || offset + bytes.length > totalBytes) throw new CommandError(E.ERR_CONFLICT);
        return { name: "document.pdf", bytes, mediaType: "application/pdf",
          media: { kind, offset, totalBytes, ...(fileVersion && { fileVersion }) } };
      }
      if (kind === "image") {
        const image = await backend.readTranscriptImage?.({ url: path, preview: selector.preview }) ?? unsupported();
        check();
        if (!MCP_RESOURCE_IMAGE_MIME_TYPES.has(image.mimeType)) unsupported();
        return { name: "image", bytes: Buffer.from(image.dataBase64, "base64"), mediaType: image.mimeType,
          media: { kind, ...(image.preview && { preview: true }) } };
      }
      if (kind === "audio") {
        const url = await backend.readTranscriptAudio?.({ path }) ?? unsupported();
        check();
        const match = /^data:(audio\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i.exec(url);
        if (!match) unsupported();
        return { name: "audio", mediaType: match[1], bytes: Buffer.from(match[2], "base64") };
      }
      const { dataUrl, width, height, pageCount } = await backend.renderTranscriptPdfCover?.({ path }) ?? unsupported();
      check();
      const cover = parseSupportedImageDataUrl(dataUrl) ?? unsupported();
      return { name: "cover", mediaType: cover.mimeType, bytes: cover.buffer, media: { kind, width, height, pageCount } };
    },
  });
  const unsubscribeInbox = desktop.durableTurns?.onReceiptChanged((scope, id) => {
    const watch = commands.get(JSON.stringify([owner, scope, id]));
    if (!watch) return;
    try { watch.changed(); }
    catch { watch.feed.close(); }
  });
  function watchCommand(request: Lookup, context: import("../app-server/pwf3-domain-dispatch").OwnerContext, read?: () => Receipt) {
    const { authenticatedOrigin: viewer, callerNamespace } = context;
    const session = ingress(viewer);
    if (!session || session.signal.aborted) return;
    const id = JSON.stringify([owner, durableFederationCallerScope(viewer, callerNamespace), request.requestId]);
    const prior = commands.get(id);
    if (prior?.session === session) return;
    prior?.feed.close();
    if (commands.size >= 128) {
      let victim: { feed: Feed } | undefined;
      for (const entry of commands.values()) {
        if (entry.followers === 0) {
          victim = entry;
          break;
        }
      }
      (victim ?? commands.values().next().value)!.feed.close();
    }
    const scope = structuredClone(request);
    const source = publisher.command(viewer, scope, session.signal, () => {
      if (session !== ingress(viewer)) throw new CommandError(E.ERR_SCOPE_DENIED);
      if (read) return read();
      const mask = nativeScopes(viewer, owner, capabilities(viewer), scopedPermissions());
      return get().receipt(scope, { ...context, grants: context.grants & mask & session.receiveScopes });
    });
    function close() {
      session?.signal.removeEventListener("abort", close);
      if (commands.get(id)?.feed.close === close) commands.delete(id);
      source.close();
    }
    session.signal.addEventListener("abort", close, { once: true });
    commands.set(id, { session, feed: { ...source, close }, changed: () => publisher.commandChanged(viewer, scope), followers: 0 });
  }
  function durableFiles(request: Extract<Dispatch | Lookup, { tag: "turn.start" }>,
    context: import("../app-server/pwf3-domain-dispatch").OwnerContext) {
    if (!desktop.durableTurns) unsupported();
    return receiveDurableFiles(request, context, owner, ownerCapabilities(registry).turns, desktop.durableTurns,
      target => app.origins.get(target.backend, target.threadId), async (refs, text) => {
        const session = ingress(context.authenticatedOrigin);
        if (!session) throw new CommandError(E.ERR_PEER_DISCONNECTED);
        return app.resources.redeemTurn(session, context.authenticatedOrigin, local(request.target), refs, text);
      }, read => watchCommand(request, context, read));
  }
  const app: Application = bindApplication(policy, carrier, {
    ...host,
    sessionAttached: (session, upstream) => track(session, upstream),
    navigationService: ownerCapabilities(desktop.registry).navigation,
    async picker(request, signal) {
      if (!desktop.backend.getProjectPage) unsupported();
      return desktop.backend.getProjectPage(request, { signal });
    },
    async archived(request, signal) {
      if (!desktop.backend.lookupArchivedThreads) unsupported();
      return desktop.backend.lookupArchivedThreads(request, { signal });
    },
    async waitRegistrations(peer, request, signal) {
      signal.throwIfAborted();
      if (!desktop.backend.manageThreadDependencies) unsupported();
      return desktop.backend.manageThreadDependencies(request, { requesterInstanceId: peer });
    },
    async schedules(request, signal) {
      if ("actionId" in request) {
        const action = await desktop.scheduledAction?.(request.actionId);
        return { actions: action ? [action] : [] };
      }
      if (!desktop.backend.listScheduledThreadActions) throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
      return desktop.backend.listScheduledThreadActions(request, { signal });
    },
    consumedPty(viewer, session, streamId, sessionId, bytes) {
      const lease = terminals.lease(viewer, sessionId, streamId);
      if (!lease || !session.peerRole || session !== terminalIngress(viewer) || !host.permissions().remoteShells
        || (!app.operations.terminal(viewer) && !capabilities(viewer).includes("remote_pty")) || !(session.receiveScopes & Pwf3GrantScope.SCOPE_PTY_OPERATE)) return;
      get();
      acknowledge({ sessionId, lease, streamId, bytes }, {
        authenticatedOrigin: viewer, role: session.peerRole, grants: session.receiveScopes & Pwf3GrantScope.SCOPE_PTY_OPERATE,
      });
    },
    domain: {
      async read(request, context, signal) {
        // The gateway can start its sync as soon as it connects, before this
        // end has installed its self row. Join the in-flight snapshot, then
        // let the ordinary dispatcher check all live grants and capabilities.
        const origin = context.authenticatedOrigin;
        if (request.tag === "factory.policies" && request.selector.fleet && !context.callerNamespace
          && context.route?.length === 1 && context.route[0] === origin) {
          const saved = capabilities(origin);
          if (saved.includes("factory_federation_v2") && saved.includes("thread_navigation")
            && !saved.includes("factory_federation_v3")) {
            const pending = app.navigation(origin)?.pendingInitialDirectory;
            if (pending) {
              await pending.catch(() => undefined);
              signal?.throwIfAborted();
            }
          }
        }
        return get().read(request, context, signal);
      },
      async dispatch(request, context) {
        if (host.draining?.() && request.tag !== "outpost.shutdown" && request.tag !== "tcp.release"
          && request.tag !== "tcp.close" && request.tag !== "pty.close" && request.tag !== "turn.interrupt") {
          throw new CommandError(E.ERR_OVERLOADED_BUSY);
        }
        if (request.tag === "turn.start") {
          if (request.target.durableFiles) return durableFiles(request, context);
          if (request.typedInput.durableFiles) throw new CommandError(E.ERR_INVALID_REQUEST);
        }
        const receipt = request.tag === "tcp.lease"
          ? await leaseTarget.run(request.target.serviceId, () => get().dispatch(request, context))
          : await get().dispatch(request, context);
        // Start acceptance is recorded at the single owner effect. Replays
        // of its receipt must never remount viewers or duplicate queue work.
        if (request.tag === "turn.start" || (request.tag === "turn.steer" && request.typedInput.mountCreatedThreads === false)) return receipt;
        if (receipt.tag === "turn.control" && receipt.result?.controlResult) {
          const result = receipt.result.controlResult;
          if (result.ok && !result.idempotentReplay && result.disposition !== "interrupted") {
            desktop.turnViewers.accepted(context.authenticatedOrigin, local(receipt.target), steerInputOutcome(result));
          }
        }
        if (receipt.tag === "turn.steer" || receipt.tag === "turn.queue") {
          const { backend, threadId } = receipt.target;
          if (receipt.tag === "turn.steer" && receipt.result && isAppServerBackendKind(backend)) {
            if (receipt.result.disposition !== "held") {
              desktop.turnViewers.accepted(context.authenticatedOrigin, { backend, threadId }, steerInputOutcome(receipt.result));
            }
            return receipt;
          }
          const turnId = receipt.result && "turnId" in receipt.result && receipt.result.turnId;
          if (isAppServerBackendKind(backend)) {
            const viewer = context.authenticatedOrigin;
            if (turnId && receipt.state === "dispatched") {
              desktop.turnViewers.accepted(viewer, { backend, threadId }, { kind: "turn", turnId });
            } else if (receipt.state === "accepted" && receipt.queueEntryId) {
              desktop.turnViewers.accepted(viewer, { backend, threadId }, { kind: "queued", queueEntryId: receipt.queueEntryId });
            }
          }
        }
        return receipt;
      },
      receipt(request, context) {
        if (request.tag === "turn.start" && request.target.durableFiles) return durableFiles(request, context);
        const receipt = get().receipt(request, context);
        watchCommand(request, context);
        return receipt;
      },
    },
    historySearch,
    resources: {
      ...resources,
      async download(request, viewer) {
        if (request.purpose !== "preview") return resources.download!(request, viewer);
        const { target, selector } = request;
        if (target.kind !== "thread" || !("path" in selector || "visualizationPath" in selector)
          || !access.canRead(viewer, target.thread)) {
          throw new CommandError(E.ERR_SCOPE_DENIED);
        }
        const result = await desktop.preview.readPreview({ thread: target.thread, ...selector });
        if (!access.canRead(viewer, target.thread)) throw new CommandError(E.ERR_SCOPE_DENIED);
        const mediaType = "saved" in result && result.saved ? SAVED_VISUALIZATION_TYPE : "text/plain";
        return { bytes: result.bytes, name: basename(result.path), mediaType };
      },
    },
    nativeScopes: (viewer, target, caps) => nativeScopes(viewer, target, caps, scopedPermissions()),
  });

  // The carrier owns the authenticated sessions. Track both attachment
  // paths, and never let the old connection's close erase its replacement.
  function track(session: Session, upstream: boolean) {
    const peer = session.peer;
    if (!peer || session.signal.aborted || !app.navigation(peer)) return;
    links.set(peer, { session, upstream });
    session.signal.addEventListener("abort", () => {
      if (links.get(peer)?.session === session) links.delete(peer);
    }, { once: true });
    queueMicrotask(() => contactQueues.resume(peer));
  }
  const ready = carrier.ready!.bind(carrier);
  const adapt = carrier.adaptClient!.bind(carrier);
  carrier.ready = session => {
    ready(session);
    if (!session.peer || links.get(session.peer)?.session !== session) track(session, false);
  };
  carrier.adaptClient = (session, callbacks) => {
    const client = adapt(session, callbacks);
    if (!session.peer || links.get(session.peer)?.session !== session) track(session, true);
    return client;
  };
  const unsubscribe = registry.onEvent(event => {
    const { backend, notification, federationTarget } = event;
    if (federationTarget) return;
    if (notification.method === "navigation/threadGitWorkingState/updated" && typeof notification.params.worktreePath === "string") {
      workspaceGit.invalidate(notification.params.worktreePath);
    }
    publisher.gitChanged(event);
    if (!desktop.durableTurns && notification.method === "thread/turnQueue/updated") {
      const { threadId, queueEntryId, status, turnId } = notification.params;
      if (typeof queueEntryId === "string" && typeof threadId === "string" && typeof status === "string") {
        desktop.turnViewers.queueEntryChanged({ backend, threadId, queueEntryId, status, turnId: turnId ?? undefined });
      }
    }
    journal.record(backend, notification);
  });
  function canWatchGit(viewer: string, thread: ThreadKey) {
    if (!isAppServerBackendKind(thread.backend)) return false;
    const actor = app.operations.source(viewer);
    if (actor) return !!actor.allowed.get(phoneGit)?.()
      && !!actor.gitAuthority?.allows(() => [app.origins.get(thread.backend, thread.threadId)]);
    return host.full(viewer) && !routing.revoked(viewer) && visible(viewer, thread)
      && capabilities(viewer).includes("thread_navigation");
  }
  const publisher = createDesktopEventPublisher({
    owner, transcripts: ownerCapabilities(registry).transcripts,
    interestWatched(interest, watched) {
      if (interest === "directory_set") getNavigationDirectorySetAnnouncer().setWatched(watched, desktop);
    },
    server: {
      register(viewer, target, source) {
        const actor = app.operations.source(viewer);
        const register = actor ? actor.server.register.bind(actor.server) : app.subscriptions.register;
        // The publisher authorizes and indexes the desktop's workspace. Only
        // the direct phone's subscription key and events use its pairing host.
        const pairedHost = target.topic === "git" && actor?.session.authenticatedConnectIngress
          ? actor.session.localId : undefined;
        let wireTarget = target;
        if (target.topic === "terminal" && actor?.session.authenticatedConnectIngress) {
          if (target.owner !== owner) throw new CommandError(E.ERR_SCOPE_DENIED);
          wireTarget = { ...target, owner: actor.session.localId };
        } else if (pairedHost !== undefined) {
          const { scope } = target;
          if (target.owner !== owner || !scope || typeof scope !== "object" || !("owner" in scope) || scope.owner !== owner) {
            throw new CommandError(E.ERR_SCOPE_DENIED);
          }
          wireTarget = { ...target, owner: pairedHost, scope: { ...scope, owner: pairedHost } };
        }
        const unregister = register(actor?.caller ?? viewer, wireTarget, {
          get current() { return source.current; },
          authorized: source.authorized?.bind(source),
          follow(after, abort, ack, deliver, expired) {
            const group = feeds.get(viewer);
            const scope = target.scope;
            if (group && target.topic === "thread" && scope && typeof scope === "object"
              && "backend" in scope && typeof scope.backend === "string"
              && "threadId" in scope && typeof scope.threadId === "string" && !abort.aborted) {
              const id = key(scope.backend, scope.threadId);
              const feed = group.all.get(id);
              if (feed) abort.addEventListener("abort", retain(group, id, feed), { once: true });
            }
            if (target.topic === "command" && scope && typeof scope === "object"
              && "requestId" in scope && typeof scope.requestId === "string" && !abort.aborted) {
              const namespace = "callerScope" in scope && typeof scope.callerScope === "string" ? scope.callerScope : undefined;
              const id = JSON.stringify([owner, durableFederationCallerScope(viewer, namespace), scope.requestId]);
              const entry = commands.get(id);
              if (entry) {
                entry.followers += 1;
                abort.addEventListener("abort", () => {
                  if (entry.followers > 0) entry.followers -= 1;
                  if (entry.followers === 0 && commands.get(id) === entry) entry.feed.close();
                }, { once: true });
              }
            }
            source.follow(after, abort, ack, pairedHost === undefined ? deliver : update => {
              const { event } = update;
              if (!event || typeof event !== "object" || !("owner" in event) || event.owner !== owner) {
                throw new CommandError(E.ERR_SCOPE_DENIED);
              }
              return deliver({ ...update, event: { ...event, owner: pairedHost } });
            }, expired);
          },
        });
        // Publication can independently detach on grant loss or a cursor
        // gap. Retire the cached handle before resetting followers, so
        // even a synchronous resubscribe gets a new producer.
        const scope = target.scope;
        return reason => {
          if (scope && typeof scope === "object") {
            if (target.topic === "thread" && "backend" in scope && typeof scope.backend === "string"
              && "threadId" in scope && typeof scope.threadId === "string") {
              const id = key(scope.backend, scope.threadId);
              const group = feeds.get(viewer);
              group?.idle.delete(id);
              group?.all.delete(id);
            }
            if (target.topic === "command" && "requestId" in scope && typeof scope.requestId === "string") {
              const namespace = "callerScope" in scope && typeof scope.callerScope === "string" ? scope.callerScope : undefined;
              const id = JSON.stringify([owner, durableFederationCallerScope(viewer, namespace), scope.requestId]);
              commands.get(id)?.feed.close();
            }
          }
          unregister(reason);
        };
      },
    },
    authorized(viewer, target) {
      const caps: readonly FederationCapability[] = app.operations.terminal(viewer) ? ["remote_pty"] : capabilities(viewer);
      switch (target.topic) {
        case "owner": {
          if (!caps.includes("thread_navigation") || target.scope.owner !== owner || !host.full(viewer)) return false;
          const { interest } = target.scope;
          if (interest === "identity" || interest === "shutdown") {
            const direct = links.get(viewer)?.session;
            return !!direct && !direct.signal.aborted && (interest === "identity" || caps.includes("shutdown_notice"));
          }
          if (!caps.includes("event_subscriptions")) return false;
          if (interest === "todo_feed") return caps.includes("thread_detail") && caps.includes("thread_todos")
            && caps.includes("thread_todo_feed");
          if (interest === "setup_proposals") return caps.includes("setup_proposals")
            && caps.includes("thread_detail") && caps.includes("pending_request_control");
          if (interest === "thread_dependencies") return caps.includes("thread_detail")
            && caps.includes("thread_dependencies_v1") && caps.includes("turn_control");
          // Like the legacy `navigation`, `directory_set` and `star_map`
          // classes, these need no grant beyond the two checked above.
          return interest === "thread_list" || interest === "directory_set" || interest === "sub_agent_activity"
            || interest === "star_map" || caps.includes(interest);
        }
        case "thread": return sessions.get(viewer) === ingress(viewer) && caps.includes("thread_detail")
          && isAppServerBackendKind(target.scope.backend) && !!target.scope.threadId;
        case "collection": return caps.includes("thread_navigation");
        case "research": return caps.includes("thread_research");
        case "command": return target.scope.owner === owner && caps.length > 0
          && (target.scope.tag !== "turn.start" || !target.scope.target.durableFiles
            || (caps.includes("durable_turn_requests_v1") && caps.includes("turn_control") && caps.includes("turn_input_blobs")))
          && (target.scope.tag !== "turn.start" || !target.scope.target.refusalReason
            || (caps.includes("messaging_route") && caps.includes("turn_control")));
        case "operator":
        case "notifications":
          return caps.includes(target.topic === "operator" ? "operator_requests" : "agent_notifications")
            && (target.topic !== "operator" || caps.includes("pending_request_control"))
            && caps.includes("thread_detail") && (!target.thread || visible(viewer, target.thread));
        case "shutdown":
        case "update": return target.scope.owner === owner && caps.includes("peer_roles_v1")
          && host.allowPeerAdmin?.(viewer, owner) === true;
        case "factory":
        case "checkout": return caps.includes("factory_federation_v2");
        case "git": return target.scope.owner === owner && canWatchGit(viewer, target.scope.thread);
        case "terminal": return caps.includes("remote_pty") && host.permissions().remoteShells
          && terminals.canReplay(viewer, target.scope.sessionId, target.scope.lease);
      }
    },
  });
  const workspaceGit = viewerWorkspaces({
    owner, registry, publisher, lifetime: viewer => (app.operations.source(viewer)?.session ?? ingress(viewer))?.signal,
  });
  // Different desktop windows obtain different backend objects. Coalesce
  // only outstanding reads on this engine and authenticated route.
  const digests = new SubmissionDigests(join(host.originRoot, "outbound"));
  // The epoch of each running owner that cannot acknowledge an unchanged page.
  const refusesUnchanged = new Map<string, string>();
  const terminalCatalogs = new WeakMap<Session, Map<string, string>>();
  const viewerTerminals = new Map<string, Set<string>>();
  const exitWatches = new Map<string, ReturnType<ReturnType<typeof desktopClient>["subscribeTerminal"]>>();
  const trackViewerTerminal = (client: ReturnType<typeof desktopClient>, sessionId: string, lease: string) => {
    const { peer } = client;
    let ids = viewerTerminals.get(peer);
    if (!ids) {
      ids = new Set();
      viewerTerminals.set(peer, ids);
    }
    ids.add(sessionId);
    if (!host.exited) return;
    const key = JSON.stringify([peer, sessionId]);
    exitWatches.get(key)?.suspend();
    // A short-lived shell may already be in the initial snapshot. The
    // subscription and any replay belong only to this attachment.
    const deliver = (state: TerminalState | undefined) => {
      if (state?.state !== "exit" || state.sessionId !== sessionId || exitWatches.get(key) !== watch) return;
      untrackViewerTerminal(peer, sessionId);
      const settled = app.terminalExited(peer, sessionId, "viewer");
      void Promise.resolve(settled).then(() => host.exited?.(peer, { sessionId, exitCode: state.exitCode ?? null }));
    };
    const watch = client.subscribeTerminal({ sessionId, lease }, deliver, () => {
      if (exitWatches.get(key) === watch) exitWatches.delete(key);
    });
    exitWatches.set(key, watch);
    void watch.resume().then(() => deliver(watch.current?.state));
  };
  const untrackViewerTerminal = (peer: string, sessionId: string) => {
    const key = JSON.stringify([peer, sessionId]);
    exitWatches.get(key)?.suspend();
    exitWatches.delete(key);
    const ids = viewerTerminals.get(peer);
    if (!ids) return;
    ids.delete(sessionId);
    if (ids.size === 0) viewerTerminals.delete(peer);
  };

  const reads = nativeHistoryReads(ingress);
  const windows = new ViewerHistory();
  function viewport(peer: string, link?: Session) {
    if (!link?.peer || link.signal.aborted || !(link.features & Pwf3CoreFeature.CORE_HISTORY_WINDOW)) return;
    const via = link.peer;
    const route = via !== peer ? host.routedHistory?.(peer, via) : undefined;
    if (via !== peer && (!route || !(route.features & Pwf3CoreFeature.CORE_HISTORY_WINDOW))) return;
    const grants = link.peerReceiveScopes;
    const current = () => {
      if (link.signal.aborted || ingress(peer) !== link || grants !== link.peerReceiveScopes
        || (grants & 3n) !== 3n || !capabilities(peer).includes("thread_detail")) return false;
      if (peer === via) return true;
      const now = host.routedHistory?.(peer, via);
      return !!now && now.revision === route?.revision && !!(now.features & Pwf3CoreFeature.CORE_HISTORY_WINDOW);
    };
    return { windows, current, identity: { profile: owner, viewer: owner, owner: peer, grants: String(grants) } };
  }
  const contactQueues = createContactQueueTracker({
    client: peer => engine.client(peer),
    nextHop: peer => routing.next(peer),
    emit: event => host.queueOutcome?.(event),
  });
  const engine = {
    ...app, publisher,
    resumeContactQueues(peer?: string, force = false) {
      contactQueues.resume(peer, force);
    },
    // Only a direct peer can speak for its own containment or the role
    // it assigns this host. Neither claim can set our receive grants.
    peerRoles(peer: string) {
      const session = links.get(peer)?.session;
      if (!session?.sessionBindingId || session.signal.aborted || (session.profiles?.get(2) ?? 0) < 5
        || !(session.peerReceiveScopes & Pwf3GrantScope.SCOPE_PEER_ADMIN)
        || routing.next(peer) !== peer || !capabilities(peer).includes("peer_roles_v1")) return;
      const client = this.client(peer);
      if (!client) return;
      const state = roleSequence(session);
      const binding = session.sessionBindingId;
      const current = () => links.get(peer)?.session === session && !session.signal.aborted
        && routing.next(peer) === peer && capabilities(peer).includes("peer_roles_v1");
      return {
        async declare(declaredRole: "full" | "contained") {
          const received = state.received;
          if (!current()) throw new CommandError(E.ERR_PEER_DISCONNECTED);
          const receipt = await client.dispatch({ tag: "admin.membership", requestId: randomUUID(),
            createdAtMs: BigInt(Date.now()), target: { owner: peer }, typedInput: { peerId: owner, member: true, declaredRole },
          }, session.signal);
          if (!current() || received !== state.received) return;
          if (receipt.tag !== "admin.membership" || receipt.outcome !== "completed" || !receipt.result?.assignedRole) {
            throw new CommandError(E.ERR_SCOPE_DENIED);
          }
          return receipt.result.assignedRole;
        },
        async assign(assignedRole: "full" | "contained") {
          if (!current()) throw new CommandError(E.ERR_PEER_DISCONNECTED);
          const sequence = ++state.sent;
          const receipt = await client.dispatch({ tag: "admin.peerPolicy", requestId: randomUUID(),
            createdAtMs: BigInt(Date.now()), target: { owner: peer }, typedInput: {
              peerId: owner, role: session.role, sequence, assignedRole, revision: revision([binding, sequence, assignedRole]),
            },
          }, session.signal);
          if (receipt.outcome !== "completed") throw new CommandError(E.ERR_SCOPE_DENIED);
        },
      };
    },
    async openRaw(...args: Parameters<Application["openRaw"]>) {
      const [peer, request, via = peer] = args;
      const session = links.get(via)?.session;
      const result = await app.openRaw(...args);
      if (session && result.snapshot && result.status !== "restored" && result.status !== "exited") {
        terminals.attach(peer, session, request.pwf3StreamId!, result.sessionId, result.snapshot);
      }
      return result;
    },
    terminalExited(peer: string, sessionId: string, side: "owner" | "viewer", exitCode: number | null = null) {
      if (side === "owner") terminals.exit(peer, { sessionId, exitCode });
      else untrackViewerTerminal(peer, sessionId);
      return app.terminalExited(peer, sessionId, side);
    },
    async recoverTerminal(peer: string, sessionId: string) {
      // A reconnect snapshot arrives by notification. Bind a fresh Lane 4
      // stream before the next keystroke, without forwarding renderer credits.
      if (!ingress(peer) || !this.client(peer)) return;
      await this.remotePty(peer, unsupported).recover!({ sessionId });
    },
    recoverPeerTerminals(peer: string) {
      const ids = viewerTerminals.get(peer);
      if (!ids?.size) return;
      for (const sessionId of [...ids]) {
        void this.recoverTerminal(peer, sessionId).catch(error => {
          if (error instanceof CommandError && error.code === E.ERR_RESOURCE_NOT_FOUND) untrackViewerTerminal(peer, sessionId);
        });
      }
    },
    remotePty(peer: string, legacy: () => FederationRemotePtyOperations) {
      if (!this.client(peer)) return legacy();
      // The UI holds this object across transport replacement. Resolve the
      // current authenticated session for each action, never a retired one.
      const current = () => {
        const client = this.client(peer);
        if (!client) throw new CommandError(E.ERR_PEER_DISCONNECTED);
        const link = ingress(peer);
        if (!link) throw new CommandError(E.ERR_PEER_DISCONNECTED);
        const catalog = terminalCatalogs.get(link) ?? new Map<string, string>();
        terminalCatalogs.set(link, catalog);
        const key = (id: string) => JSON.stringify([peer, id]);
        function remember({ sessionId, lease }: Terminal) {
          if (catalog.size >= 256) catalog.delete(catalog.keys().next().value!);
          catalog.set(key(sessionId), lease);
        }
        async function binding(sessionId: string, liveOnly = false) {
          const { items } = await client!.read({ tag: "pty.list", selector: {} });
          const live = items.find(item => item.sessionId === sessionId);
          const lease = catalog.get(key(sessionId));
          return live ?? (!liveOnly && lease && { lease });
        }
        const control = terminalOperations(client, code => new CommandError(code));
        return app.remotePty(peer, () => ({
          async open({ backend, threadId, cols, rows, pwf3StreamId, resumeSessionId }) {
            if (!pwf3StreamId) throw new CommandError(E.ERR_PEER_DISCONNECTED);
            const terminal = await control.open({
              thread: { backend, threadId }, columns: cols, rows, streamId: pwf3StreamId,
              ...(resumeSessionId !== undefined && { resumeSessionId }),
            });
            remember(terminal);
            const { sessionId, cwd, shell, foregroundCommand, status } = terminal;
            const { session, screen, timestamp, truncated, pendingEscape } = await control.snapshot(terminal);
            if (cwd === undefined || shell === undefined || timestamp === undefined || truncated === undefined) {
              throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
            }
            if (status === "running") trackViewerTerminal(client, sessionId, session.lease);
            else untrackViewerTerminal(peer, sessionId);
            return { sessionId, cwd, shell, foregroundCommand, status, snapshot: {
              cols: session.columns, rows: session.rows, seq: Number(session.outputSeq), timestamp, truncated,
              data: Buffer.from(screen).toString("utf8"), pendingEscape,
            } };
          },
          async list(thread) {
            return (await control.list(thread)).map(item => {
              const { sessionId, shell, cwd, status, name, pid, panelHidden, createdAt, exitCode } = item;
              if (shell === undefined || cwd === undefined || createdAt === undefined || panelHidden === undefined) {
                throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
              }
              remember(item);
              return omitUndefinedFields({ sessionId, shell, cwd, status, name, pid, panelHidden, createdAt, exitCode: item.unknownExit ? null : exitCode,
                threadKey: thread.backend + ":" + thread.threadId });
            });
          },
          async snapshot({ sessionId, pwf3StreamId }) {
            const capture = async () => {
              if (!pwf3StreamId) {
                const terminal = await binding(sessionId, true);
                if (!terminal) throw new CommandError(E.ERR_PEER_DISCONNECTED);
                return control.snapshot({ sessionId, lease: terminal.lease });
              }
              return control.reattach(sessionId, pwf3StreamId);
            };
            const { session, screen, timestamp, truncated, pendingEscape } = await capture();
            remember(session);
            const { cwd, shell, foregroundCommand, status } = session;
            if (cwd === undefined || shell === undefined || timestamp === undefined || truncated === undefined) {
              throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
            }
            if (status === "running") trackViewerTerminal(client, sessionId, session.lease);
            else untrackViewerTerminal(peer, sessionId);
            return { sessionId, cwd, shell, foregroundCommand, status, snapshot: {
              cols: session.columns, rows: session.rows, seq: Number(session.outputSeq), timestamp, truncated,
              data: Buffer.from(screen).toString("utf8"), pendingEscape,
            } };
          },
          async rename({ sessionId, name }) {
            const terminal = await binding(sessionId);
            if (!terminal) throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
            const result = await client.command({
              ...admission(client), tag: "pty.rename", target: { sessionId }, typedInput: { lease: terminal.lease, name },
            });
            if (result.outcome !== "completed") throw new Error("Terminal rename was not confirmed.");
          },
          async close({ sessionId, retainHistory }) {
            const terminal = await binding(sessionId);
            if (!terminal) throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
            await control.close({ sessionId, lease: terminal.lease }, retainHistory);
            untrackViewerTerminal(peer, sessionId);
          },
          async input() { throw new CommandError(E.ERR_PEER_DISCONNECTED); },
          async resize() { throw new CommandError(E.ERR_PEER_DISCONNECTED); },
          async ack() { throw new CommandError(E.ERR_PEER_DISCONNECTED); },
        }));
      };
      const controls: FederationRemotePtyOperations = {
        open: request => current().open(request),
        snapshot: request => current().snapshot!(request),
        recover: async request => { await current().recover?.(request); },
        list: request => current().list!(request),
        rename: request => current().rename!(request),
        input: request => current().input(request),
        resize: request => current().resize(request),
        ack: request => current().ack(request),
        close: request => current().close(request),
      };
      return controls;
    },
    refreshNative() {
      const retired = (peer: string, link: Session) => ingress(peer) !== link || !capabilities(peer).includes("thread_detail");
      // Re-evaluate sharing on every grant refresh, even if thread
      // detail remains available through the very same gateway.
      reads.retire(retired, "refresh");
      windows.retire(({ owner, grants }) => {
        const link = ingress(owner);
        // A temporary outage is not a revocation. A change of access,
        // including a loss followed by restoration, retires the bytes.
        return routing.revoked(owner) || !!link && !link.signal.aborted
          && (retired(owner, link) || String(link.peerReceiveScopes) !== grants);
      });
      for (const { session } of links.values()) {
        const pages = nativeLatestPages.get(session.signal);
        if (pages) for (const [id, page] of pages) if (retired(page.peer, session)) pages.delete(id);
      }
      app.refreshNative();
      // A routed viewer can lose authority while the gateway link stays
      // alive. Its cached snapshot and unpublished bytes belong to the old
      // grant even when the exact same route is later restored.
      for (const [viewer, link] of sessions) {
        if (ingress(viewer) === link && (link.receiveScopes & 3n) === 3n
          && capabilities(viewer).includes("thread_detail")) continue;
        for (const feed of feeds.get(viewer)?.all.values() ?? []) feed.close();
      }
    },
    // A new event-stream epoch on the same session can follow owner changes
    // that a pending capture missed. Recovery reads must not join it.
    retireReads(peer: string) {
      reads.retire(owner => owner === peer);
      windows.interrupt(peer);
      const session = ingress(peer);
      const pages = session && nativeLatestPages.get(session.signal);
      if (pages) for (const [id, page] of pages) if (page.peer === peer) pages.delete(id);
    },
    serviceRouteSignal(peer: string) {
      return ingress(peer)?.signal;
    },
    serviceRouteActive(peer: string, signal: AbortSignal) {
      const session = ingress(peer);
      return !signal.aborted && session?.signal === signal
        && !!(session.peerReceiveScopes & Pwf3GrantScope.SCOPE_TCP_FORWARD)
        && capabilities(peer).includes("service_forward_v2");
    },
    client(peer: string) {
      // Test transport identity before authorization. A denied native call
      // must never become an envelope request on the same route.
      if (!app.navigation(peer) && !app.reader(peer)) return;
      const session = ingress(peer);
      const threadsVersion = Math.min(session?.profiles?.get(2) ?? 0,
        session?.peer === peer ? Infinity : session?.peer ? host.routedThreadsVersion?.(peer, session.peer) ?? 0 : 0);
      const tcpVersion = () => {
        const current = ingress(peer);
        if (!current?.peer || current.signal.aborted) return 0;
        return Math.min(current.profiles?.get(Pwf3ProfileId.REALTIME_TCP) ?? 0,
          current.peer === peer ? Infinity : host.routedTcpVersion?.(peer, current.peer) ?? 0);
      };
      const gitVersion = () => {
        const current = ingress(peer);
        if (!current?.peer || current.signal.aborted) return 0;
        return Math.min(current.profiles?.get(Pwf3ProfileId.WORKSPACE_GIT) ?? 0,
          current.peer === peer ? Infinity : host.routedGitVersion?.(peer, current.peer) ?? 0);
      };
      const hasScope = (scope: bigint) => {
        const current = ingress(peer);
        return !!current && !current.signal.aborted && (current.peerReceiveScopes & scope) === scope;
      };
      // Only a direct session proves the destination's Factory revision.
      const factoryVersion = session?.peer === peer ? session.profiles?.get(Pwf3ProfileId.FACTORY) ?? 1 : 1;
      return desktopClient(app, peer, owner, digests, threadsVersion, tcpVersion, gitVersion, factoryVersion, hasScope, session?.signal, session && (session.profiles?.get(2) ?? 0) >= 3
        ? (phase = "staging") => {
          const current = ingress(peer);
          if (!current || current.signal.aborted || (phase === "staging" && current !== session)) throw new CommandError(E.ERR_PEER_DISCONNECTED);
          if ((current.profiles?.get(2) ?? 0) < 3 || (current.peerReceiveScopes & durableFileGrants) !== durableFileGrants) {
            throw new CommandError(E.ERR_SCOPE_DENIED);
          }
          return current;
        } : undefined, { ...reads.forPeer(peer, session), viewport: () => viewport(peer, session) },
        refusesUnchanged, (receipt, client) => contactQueues.watch(peer, receipt, client));
    },
    dispose() {
      contactQueues.dispose();
      for (const watch of exitWatches.values()) watch.suspend();
      exitWatches.clear();
      viewerTerminals.clear();
      reads.retire(() => true);
      windows.clear();
      leaseTarget.disable();
      terminals.dispose();
      unsubscribe();
      unsubscribeInbox?.();
      for (const watch of commands.values()) watch.feed.close();
      publisher.dispose();
      links.clear();
      feeds.clear();
      sessions.clear();
      app.dispose();
    },
  };
  return engine;
}

type ThreadRead = ReturnType<Backend["readThread"]>;
type HistoryCut = { snapshot: ReplayCursor; earlier?: ReplayCursor; turns: DecodedNativeTurn[] };
type CommitRead = (cut: HistoryCut | undefined, response: Awaited<ThreadRead>, authorized?: () => boolean) => void;

// The owner answered, but the thread changed before the viewer took the page.
// "accept" takes the page after all, if only streamed text has passed it.
class HistoryMoved extends CommandError {
  constructor(readonly accept: () => Awaited<ThreadRead> | undefined) {
    super(E.ERR_CURSOR_EXPIRED, "The thread changed while it was being read.");
  }
}
type HistoryReads = {
  viewport?: () => {
    windows: ViewerHistory; current: () => boolean;
    identity: { profile: string; owner: string; viewer: string; grants: string };
  } | undefined;
  shareRead: (request: Input<"readThread">, load: (commit?: CommitRead, assertLive?: () => void) => ThreadRead) => ThreadRead;
  observed(thread: ThreadKey, snapshot: ReplayCursor, source: "install" | "batch"): void;
};

// Before pages carry no earlierRevision. Two reads may even have the
// same replay cursor during a coalesced reset. Keep the last observation
// of each turn until outstanding readers have finished, so a shorter page
// updates its own rows without losing evidence about the rest.
type ObservedTurn = {
  generation: number;
  seq: bigint;
  earlier?: ReplayCursor;
  turn: DecodedNativeTurn;
};

function historyWatermark() {
  const rows = new Map<string, ObservedTurn>();
  let bytes = 0;
  let generation = 0;
  let invalidated = 0;
  let observed = 0;
  let latest: ReplayCursor | undefined;
  // The newest page any reader took, unlike "latest", which also follows
  // streamed text that no page has confirmed.
  let accepted: ReplayCursor & { generation: number } | undefined;
  function invalidate() {
    invalidated = generation;
    rows.clear();
    bytes = 0;
  }
  return {
    get generation() { return generation; },
    // Other page completions supply evidence at commit. Only a stream
    // notification or invalidation requires starting a new request.
    canJoin(baseline: number) { return baseline >= observed && baseline >= invalidated; },
    observed(snapshot: ReplayCursor, source: "install" | "batch") {
      if (latest && latest.epoch === snapshot.epoch
        && (latest.seq > snapshot.seq || (source === "batch" && latest.seq === snapshot.seq))) return;
      observed = ++generation;
      // A reinstallation invalidates the view even when its cursor was
      // coalesced. It is a one-turn signal, not a full transcript.
      if (source === "install" || (latest && latest.epoch !== snapshot.epoch)) invalidate();
      latest = snapshot;
    },
    // Returns false when the viewer already has something newer. With
    // "behindText", streamed text alone does not count: a running turn can
    // publish before every commit, and its own stream carries that text.
    commit(baseline: number, { snapshot, earlier, turns }: HistoryCut, anchored: boolean, remember: boolean, behindText = false) {
      if (baseline < invalidated) return false;
      if (latest && generation !== baseline) {
        // A stream delta advances the live edge but need not affect an
        // older page. Only compare rows the two requests have in common.
        if (snapshot.epoch !== latest.epoch) return false;
        const superseded = accepted && accepted.generation > baseline
          && (accepted.epoch !== snapshot.epoch || accepted.seq > snapshot.seq);
        if (!anchored && snapshot.seq < latest.seq && (superseded || !behindText)) return false;
        for (const turn of turns) {
          const prior = rows.get(turn.turnId);
          if (!prior || prior.generation <= baseline) continue;
          if (earlier && prior.earlier) {
            if (earlier.epoch !== prior.earlier.epoch || earlier.seq < prior.earlier.seq) return false;
            if (earlier.seq > prior.earlier.seq) continue;
          }
          if (snapshot.seq <= prior.seq && !isDeepStrictEqual(turn.entries, prior.turn.entries)) return false;
        }
      }
      generation++;
      if (!anchored && (!accepted || accepted.epoch !== snapshot.epoch || accepted.seq <= snapshot.seq)) accepted = { ...snapshot, generation };
      if (!remember) return true;
      if (latest && latest.epoch !== snapshot.epoch) invalidate();
      if (!latest || latest.epoch !== snapshot.epoch || latest.seq < snapshot.seq) latest = snapshot;
      for (const turn of turns) {
        const prior = rows.get(turn.turnId);
        // An older anchored page may match the current rows. Keep the
        // newer observation to fence replies from between those cuts.
        if (prior && snapshot.seq < prior.seq) continue;
        bytes += turn.bytes - (prior?.turn.bytes ?? 0);
        rows.set(turn.turnId, { generation, seq: snapshot.seq, earlier, turn });
      }
      // One slow reader must not pin every page of a long scroll.
      if (bytes > NATIVE_LATEST_CACHE_MAX_BYTES || rows.size > 200 * NATIVE_LATEST_CACHE_MAX_THREADS) invalidate();
      return true;
    },
  };
}

// Different limits, accounting and media can finish out of order. Keep a
// watermark only while reads overlap, shared across ephemeral backend objects.
// A retired read can already have its reply and be waiting on the viewer.
function nativeHistoryReads(ingress: (peer: string) => Session | undefined) {
  type Group = { key: string; peer: string; link: Session; users: number; watermark: ReturnType<typeof historyWatermark>; retired?: boolean };
  // A route change detaches the old group from sharing. Keep it reachable
  // until its last read settles or it permanently loses the right to retry.
  const inFlight = new Set<Group>();
  const groups = new Map<string, Group>();
  // "from" is the generation the returned page was requested in.
  type SharedRead = Promise<{ response: Awaited<ThreadRead>; from: number }>;
  const pending = new Map<string, { group: Group; baseline: number; read: SharedRead }>();
  function forPeer(peer: string, link?: Session): HistoryReads {
    const threadKey = (thread: { backend?: string; threadId: string }) => JSON.stringify([peer, thread.backend ?? "codex", thread.threadId]);
    const shareRead: HistoryReads["shareRead"] = async (request, load) => {
      if (!link || link.signal.aborted || ingress(peer) !== link) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      const key = threadKey(request);
      const id = JSON.stringify([peer, federationReadThreadDedupKey(request)]);
      let group = groups.get(key);
      if (!group || group.link !== link) {
        group = { key, peer, link, users: 0, watermark: historyWatermark() };
        inFlight.add(group);
        groups.set(key, group);
      }
      const prior = pending.get(id);
      if (prior?.group === group && group.watermark.canJoin(prior.baseline)) {
        countHistory("viewer.joined");
        // This may join a reread that falls back to its first page, which
        // the owner captured before this caller asked. Ask again then.
        const asked = prior.baseline;
        const { response, from } = await prior.read;
        return from >= asked ? response : shareRead(request, load);
      }
      const baseline = group.watermark.generation;
      group.users++;
      const current = () => !link.signal.aborted && ingress(peer) === link && groups.get(key) === group;
      // A detached route may still recover on disconnect. Only permanent
      // retirement stops the read from asking for more pages.
      const assertLive = () => {
        if (group.retired) throw new CommandError(E.ERR_CURSOR_EXPIRED);
      };
      const attempt = (from: number, behindText: boolean) => load((cut, response, authorized) => {
        if (!cut) {
          if (!current() || !group.watermark.canJoin(from)) throw new CommandError(E.ERR_CURSOR_EXPIRED);
          return;
        }
        const commit = (behindText: boolean) => {
          if (!current() || (authorized && !authorized())) throw new CommandError(E.ERR_CURSOR_EXPIRED);
          return group.watermark.commit(from, cut, !!request.before, group.users > 1, behindText);
        };
        if (!commit(behindText)) throw new HistoryMoved(() => commit(true) ? response : undefined);
      }, assertLive);
      // Reread a page the thread has moved past. Hold the group throughout,
      // so a retired reader still fails closed instead of asking again.
      const read: SharedRead = attempt(baseline, false).then(response => ({ response, from: baseline }), async (error: unknown) => {
        let moved: HistoryMoved | undefined;
        let from = baseline;
        let movedFrom = from;
        for (let rereads = 0; ; rereads++) {
          if (error instanceof HistoryMoved) {
            moved = error;
            movedFrom = from;
          }
          // A busy owner can refuse the reread after answering the first one.
          else if (moved && current() && error instanceof Error && "code" in error && (error.code === E.ERR_CONFLICT
            || error.code === E.ERR_CURSOR_EXPIRED || error.code === E.ERR_OVERLOADED_BUSY || error.code === E.ERR_DEADLINE_EXCEEDED)) {
            const response = moved.accept();
            if (response) return { response, from: movedFrom };
            throw error;
          } else throw error;
          if (rereads >= 3) throw error;
          from = group.watermark.generation;
          const entry = pending.get(id);
          if (entry?.read === read) entry.baseline = from;
          try { return { response: await attempt(from, true), from }; }
          catch (next) { error = next; }
        }
      }).catch((error: unknown) => {
        // Retirement can race a disconnect on either side of a gateway.
        // Check the shared promise before any caller retries. Newer stream
        // text alone is no reason to stop: the next route reads past it.
        if (error instanceof Error && "code" in error && error.code === E.ERR_PEER_DISCONNECTED && group.retired) {
          throw new CommandError(E.ERR_CURSOR_EXPIRED);
        }
        throw error;
      });
      const entry = { group, baseline, read };
      if (pending.size < 32) pending.set(id, entry);
      try { return (await entry.read).response; }
      finally {
        if (pending.get(id) === entry) pending.delete(id);
        if (!--group.users) {
          inFlight.delete(group);
          if (groups.get(key) === group) groups.delete(key);
        }
      }
    };
    return {
      shareRead,
      observed(thread, snapshot, source) {
        const group = groups.get(threadKey(thread));
        if (group && group.link === link) group.watermark.observed(snapshot, source);
      },
    };
  }
  return {
    forPeer,
    retire(retired: (peer: string, link: Session) => boolean, reason: "stream" | "refresh" = "stream") {
      for (const group of inFlight) {
        if (!retired(group.peer, group.link)) continue;
        // A live replacement route permits a fresh RPC. An explicit
        // stream retirement or loss of access never does.
        const next = ingress(group.peer);
        group.retired = reason === "stream" || !next || next === group.link;
        // Outstanding callers retain the guard. Later retirements have
        // no work left for this group, even if delivery is still blocked.
        if (group.retired) inFlight.delete(group);
        if (groups.get(group.key) === group) groups.delete(group.key);
      }
      for (const [id, { group }] of pending) if (reason === "refresh" || retired(group.peer, group.link)) pending.delete(id);
    },
  };
}

type HostLifecycle = QueryResult<"admin.shutdown">["typedState"];
type StateChangeTopic = Exclude<keyof SubscriptionChange, "git">;
type ChangeInterest = {
  [K in StateChangeTopic]: { topic: K } & (K extends "factory" ? { projectKey: string }
    : K extends "checkout" ? { resourceId: string } : object)
}[StateChangeTopic];

// A read has no effects. When its link is replaced, or its peer moves to a
// better path, ask again on the route that is there now. A new connection can
// settle through a relay before its direct link opens, so allow two moves. A
// command never repeats: it recovers by receipt.
async function acrossRoutes<R, T>(first: R, route: () => R | undefined, signal: AbortSignal, ask: (via: R) => Promise<Pwf3IpcResult<T>>) {
  let result = await ask(first);
  for (let moves = 0; moves < 2; moves++) {
    if (result.ok || result.error.code !== E.ERR_PEER_DISCONNECTED || signal.aborted) break;
    const next = route();
    if (!next) break;
    result = await ask(next);
  }
  return result;
}

function desktopClient(app: Application, peer: string, localInstanceId: string, digests: SubmissionDigests, threadsVersion: number, tcpVersion: () => number, gitVersion: () => number, factoryVersion: number, hasScope: (scope: bigint) => boolean, sessionSignal: AbortSignal | undefined, fileSession: ((phase?: "staging" | "delivery") => Session) | undefined, reads: HistoryReads, refusesUnchanged: Map<string, string>, watchContactQueue?: (receipt: Extract<Receipt, { tag: "turn.start" }>, client: ContactQueueWatchClient) => void) {
  const domains = () => app.domain(peer);
  const histories = () => app.history(peer);
  const readers = () => app.navigation(peer) ?? app.reader(peer);
  const link = domains();
  const past = histories();
  const reader = readers();
  if (!link || !past || !reader) throw new CommandError(E.ERR_SCOPE_DENIED);
  const domain: typeof link = {
    // Preparing a command may have crossed a reconnect or a move to a better
    // path, so it leaves on the route that is authorized now.
    dispatch: (request, budget, signal) => (domains() ?? link).dispatch(request, budget, signal),
    read: <Q extends DomainRead>(query: Q, budget: number, signal: AbortSignal) => {
      const startedAt = performance.now();
      return acrossRoutes(link, domains, signal, via => {
        const elapsed = Math.max(0, Math.floor(performance.now() - startedAt));
        return via.read(query, Math.max(0, Math.min(budget, budget - elapsed)), signal);
      });
    },
    receipt: (lookup, budget, signal) =>
      acrossRoutes(link, domains, signal, via => via.receipt(lookup, budget, signal)),
  };
  const history: typeof past = {
    ...past,
    // A desktop page belongs to a session's cache and may span multiple
    // RPCs. Retry the whole read in nativeHistory on a new session.
    read: (request, budget, signal) => request.desktop
      ? past.read(request, budget, signal)
      : acrossRoutes(past, histories, signal, via => via.read(request, budget, signal)),
    readTurnAssistantReply: (request, budget, signal) =>
      acrossRoutes(past, histories, signal, via => via.readTurnAssistantReply(request, budget, signal)),
  };
  const navigation: Reader = {
    read: (request, budget, signal) => acrossRoutes(reader, readers, signal, via => via.read(request, budget, signal)),
    describe: (request, budget, signal) => acrossRoutes(reader, readers, signal, via => via.describe(request, budget, signal)),
  };
  const transfers = desktopTransfers(app.resources, peer);
  const neverAborted = new AbortController().signal;
  const read = async <Q extends DomainRead>(query: Q, signal?: AbortSignal, budgetMs?: number) => {
    const budget = budgetMs ?? (query.tag === "research.records"
      && (query.selector.kind === "harnessCheck" || query.selector.kind === "listMathosSwarms") ? 600000
      : query.tag === "usage.analysis" ? 120000
      : query.tag === "usage.activity" || query.tag === "git.forge" ? 60000 : 30000);
    return unwrap(await domain.read(query, budget, signal ?? neverAborted));
  };
  function assertAccessSupported(mode: string | undefined) {
    if (mode === "full-access" && threadsVersion < FULL_ACCESS_THREADS_VERSION) {
      throw new Error("Update PwrAgent on this instance, and on any gateway used to reach it, to use Full Access from here.");
    }
  }
  return {
    assertAccessSupported, peer, localInstanceId, sessionSignal, domain, history, desktopHistory: threadsVersion >= 4, threadsVersion, tcpVersion, gitVersion, factoryVersion, hasScope, navigation, transfers, shareRead: reads.shareRead, viewport: reads.viewport, digests, fileSession, resources: app.resources, subscriptions: app.subscriptions,
    watchContactQueue(receipt: Extract<Receipt, { tag: "turn.start" }>) {
      watchContactQueue?.(receipt, this);
    },
    read,
    async dispatch(command: DesktopCommand, signal?: AbortSignal) {
      return this.command({ ...command, owner: peer, payloadHash: new Uint8Array(32) }, signal);
    },
    async receipt(lookup: Lookup, signal = AbortSignal.timeout(5000)) {
      if (lookup.owner !== peer) throw new CommandError(E.ERR_SCOPE_DENIED);
      return unwrap(await domain.receipt(lookup, 5000, signal));
    },
    async workspacePage(
      request: Parameters<Backend["getNavigationQueryPage"]>[0],
      options?: Parameters<Backend["getNavigationQueryPage"]>[1],
    ) {
      const signal = fleetSignal(options, 30000);
      const mounted = request.consumer === "main-sidebar" && request.readReason === "pins"
        && request.query.kind === "group-members" && !request.query.membershipOnly;
      const base = mounted && threadsVersion >= PWF3_PIN_PAGE_VERSION ? request.ownerPageBase : undefined;
      const load = (completeBaselineRevision?: string, ownerPageBase?: string) => read({
        tag: "navigation.workspace",
        selector: queries["navigation.workspace"].selector.parse(omitUndefinedFields({
          pageIdentity: true,
          anchor: request.anchor?.kind === "thread" ? identity(request.anchor.ref)
            : request.anchor && { key: request.anchor.key },
          retainedRange: request.retainedRange,
          query: wireWorkspaceQuery(request.query),
          consumer: request.consumer,
          backend: request.backend === "all" ? undefined : request.backend,
          readReason: request.readReason,
          pageSize: request.pageSize,
          cursor: request.cursor,
          completeBaselineRevision,
          ownerPageBase,
        }), "encode", []).value,
      }, signal);
      // Owners through 1.6.39 refuse their own "unchanged" answer. Ask again
      // for the full page, and offer that running owner no more baselines. A
      // viewer without access is refused both times. An upgrade restarts the
      // owner, and its new epoch ends the exception.
      const baseline = refusesUnchanged.has(peer) ? undefined : request.completeBaselineRevision;
      const result = await load(baseline, base).catch((error: unknown) => {
        // A route can change after client creation. An older hop still
        // understands the ordinary workspace read and complete revision.
        if (base !== undefined && error instanceof Error && "code" in error && error.code === E.ERR_PROFILE_UNSUPPORTED) {
          return load(baseline);
        }
        throw error;
      }).catch(async (error: unknown) => {
        // The compatible read through a downgraded route can itself reach
        // a legacy owner that refuses unchanged answers.
        if (!baseline || !(error instanceof Error) || !("code" in error) || error.code !== E.ERR_SCOPE_DENIED) throw error;
        const page = await load();
        refusesUnchanged.set(peer, page.ownerEpoch);
        return page;
      });
      if (refusesUnchanged.get(peer) !== result.ownerEpoch) refusesUnchanged.delete(peer);
      const patch = result.ownerPagePatch;
      const ownerPagePatch: FederationNavigationPagePatch | undefined = patch && { token: patch.token };
      if (ownerPagePatch && patch?.delta) {
        const { base, slots } = patch.delta;
        ownerPagePatch.base = base;
        ownerPagePatch.length = slots.length;
        ownerPagePatch.slots = Object.fromEntries(slots.map((slot, i) => [i, typeof slot === "number" ? slot : slot[0]]));
        ownerPagePatch.orderKeys = Object.fromEntries(slots.flatMap((slot, i) => typeof slot === "number" ? [] : [[i, slot[1]]]));
      }
      return {
        protocol: 2 as const,
        ...(result.identity ?? unsupported()),
        generation: result.revision,
        ownerEpoch: result.ownerEpoch,
        rangeStart: result.rangeStart,
        rangeUnchanged: result.rangeUnchanged,
        modelGroups: result.modelGroups,
        ...(result.metadata ?? unsupported()),
        entries: result.threads.map(decodeFullRowEntry),
        // A patch with no inserts still describes thread entries. The wire
        // requires an empty directories array even for a thread-only page.
        ownerPagePatch,
        directories: mounted && !result.directories.length ? undefined : result.directories.map(({ git: _, threadCount: _count, directoryFields, ...row }) =>
          ({ ...row, ...(directoryFields ?? unsupported()) })),
        nextCursor: result.nextCursor,
        ...(result.unchanged && { unchanged: true }),
      };
    },
    // The owner snapshot supplies the cursor. Never synthesize one from
    // wall time or a separate read of a live event stream.
    watchOwner(interest: OwnerEvent["interest"], receive: (state: OwnerEvent) => void,
      failed: (error: unknown) => void, acknowledged?: () => void) {
      const scope = { owner: peer, interest };
      function install(event: OwnerEvent) {
        if (event.interest !== interest) throw new CommandError(E.ERR_INVALID_REQUEST);
        receive(event);
      }
      return app.subscriptions.create<null, OwnerEvent>({
        owner: peer, topic: "owner", scope, failed, acknowledged,
        async read(signal) {
          const current = app.domain(peer) ?? unsupported();
          const page = async (after?: string) => {
            const result = unwrap(await current.read({ tag: "owner.watch", selector: { ...scope, ...(after && { after }) } }, 30000, signal));
            signal.throwIfAborted();
            install(result.typedState);
            return result;
          };
          const first = await page();
          let state = first.typedState;
          // A card that moves during these reads arrives on the stream that
          // follows the first page, and the newest move wins in any order.
          for (let pages = 1; state.interest === "star_map" && state.next && pages < REPLACEMENT_MAX_PAGES; pages++) {
            state = (await page(state.next)).typedState;
          }
          return { cursor: first.snapshot, state: null };
        },
        apply(_state, batch) {
          for (const value of batch.events) install(value);
          return null;
        },
      });
    },
    subscribeLifecycle(topic: "shutdown" | "update", install: (state: HostLifecycle) => void,
      changed: (state: HostLifecycle) => void, failed: (error: unknown) => void) {
      const scope = { owner: peer };
      return app.subscriptions.create<null, HostLifecycle>({
        owner: peer, topic, scope, failed,
        async read(signal) {
          const current = app.domain(peer) ?? unsupported();
          const result = unwrap(await current.read({ tag: topic === "shutdown" ? "admin.shutdown" : "admin.update",
            selector: scope }, 30000, signal));
          signal.throwIfAborted();
          install(result.typedState);
          return { cursor: result.snapshot, state: null };
        },
        apply(_state, batch) {
          for (const value of batch.events) changed(value);
          return null;
        },
      });
    },
    subscribeChanges<I extends ChangeInterest>(interest: I, install: (state: QueryResult<`${ChangeInterest["topic"]}.state`>["typedState"]) => void,
      changed: (marker: SubscriptionChange[I["topic"]]) => void, failed: (error: unknown) => void) {
      const { topic } = interest;
      const scope = topic === "factory" ? { owner: peer, projectKey: interest.projectKey }
        : topic === "checkout" ? { owner: peer, resourceId: interest.resourceId } : { owner: peer };
      const query = { tag: `${topic}.state`, selector: scope } as Extract<DomainRead, { tag: `${ChangeInterest["topic"]}.state` }>;
      return app.subscriptions.create<null, SubscriptionChange[I["topic"]]>({
        owner: peer, topic, scope, failed,
        async read(signal) {
          const current = app.domain(peer);
          if (!current) throw new CommandError(E.ERR_PEER_DISCONNECTED);
          const result = unwrap(await current.read(query, 30000, signal));
          signal.throwIfAborted();
          install(result.typedState);
          return { cursor: result.snapshot, state: null };
        },
        apply(_state, batch) {
          for (const marker of batch.events) changed(marker);
          return null;
        },
      });
    },
    watchGit: ((scope, snapshot, signal, listener) => {
      let initial = true;
      const watch = app.subscriptions.create<null, SubscriptionChange["git"]>({
        owner: peer, topic: "git", scope,
        async read() {
          if (!initial) throw new CommandError(E.ERR_CURSOR_EXPIRED);
          initial = false;
          return { cursor: snapshot, state: null };
        },
        failed: reason => listener.reset(reason),
        caughtUp: () => listener.ready(),
        apply() { listener.changed(); return null; },
      });
      signal.addEventListener("abort", () => watch.suspend(), { once: true });
      void watch.resume().catch(reason => listener.reset(reason));
    }) satisfies GitInterest,
    subscribeTerminal(scope: { sessionId: string; lease: string },
      changed: (state: TerminalState) => void, failed: (error: unknown) => void) {
      return app.subscriptions.create<TerminalState, TerminalState>({
        owner: peer, topic: "terminal", scope, failed,
        async read(signal) {
          const current = app.domain(peer);
          if (!current) throw new CommandError(E.ERR_PEER_DISCONNECTED);
          const result = unwrap(await current.read({ tag: "pty.state", selector: scope }, 5000, signal));
          return { cursor: result.snapshot, state: result.typedState };
        },
        reinstalled(_previous, current) {
          if (current.state === "exit") changed(current);
        },
        apply(state, batch) {
          for (const event of batch.events) changed(event);
          return batch.events.at(-1) ?? state;
        },
      });
    },
    subscribeCommand(scope: Lookup, changed: (receipt: Receipt) => void, failed: (error: unknown) => void) {
      if (scope.owner !== peer) throw new CommandError(E.ERR_SCOPE_DENIED);
      return app.subscriptions.create<Receipt, Receipt>({
        owner: peer, topic: "command", scope, failed,
        async read(signal) {
          const current = app.domain(peer);
          if (!current) throw new CommandError(E.ERR_PEER_DISCONNECTED);
          const state = unwrap(await current.receipt(scope, 5000, signal));
          return { cursor: state.snapshot, state };
        },
        reinstalled(previous, current) {
          // A rebuilt log can change the cursor without changing the receipt.
          const { snapshot: _old, ...before } = previous;
          const { snapshot: _new, ...after } = current;
          if (!isDeepStrictEqual(before, after)) changed(current);
        },
        apply(state, batch) {
          for (const receipt of batch.events) changed(receipt);
          return batch.events.at(-1) ?? state;
        },
      });
    },
    subscribeThread(thread: ThreadKey, changed: (turn: import("@pwragent/shared/contracts/pwf3-registry").ThreadEvent) => void, failed: (error: unknown) => void,
      ...handler: [install?: (page: HistoryWindow) => void, acknowledged?: () => void]
        | [install: () => void, acknowledged: () => void, mode: "invalidate"]) {
      const [install, acknowledged] = handler;
      const invalidate = handler.length === 3 ? handler[0] : undefined;
      return app.subscriptions.create<null, import("@pwragent/shared/contracts/pwf3-registry").ThreadEvent>({
        owner: peer, topic: "thread", scope: thread, failed, acknowledged,
        async read(signal) {
          const current = app.history(peer);
          if (!current) throw new CommandError(E.ERR_PEER_DISCONNECTED);
          const binding = reads.viewport?.();
          if (invalidate && binding) {
            if (!binding.current()) throw new CommandError(E.ERR_SCOPE_DENIED);
            const result = await current.window({ thread, screen: "wide", cursorOnly: true }, 5000, signal);
            if (result.ok || result.error.code !== E.ERR_PROFILE_UNSUPPORTED) {
              const page = unwrap(result);
              signal.throwIfAborted();
              if (!binding.current() || !page.snapshot) throw new CommandError(E.ERR_CURSOR_EXPIRED);
              reads.observed(thread, page.snapshot, "install");
              invalidate();
              return { cursor: page.snapshot, state: null };
            }
          }
          const page = unwrap(await current.read({ thread, limit: 1 }, 5000, signal));
          signal.throwIfAborted();
          if (invalidate && binding && !binding.current()) throw new CommandError(E.ERR_CURSOR_EXPIRED);
          reads.observed(thread, page.snapshot, "install");
          if (invalidate) invalidate();
          else install?.(structuredClone(page));
          return { cursor: page.snapshot, state: null };
        },
        apply(_state, batch) {
          reads.observed(thread, { epoch: batch.epoch, seq: batch.newSeq }, "batch");
          for (const turn of batch.events) changed(turn);
          return null;
        },
      });
    },
    async prepareHandoff(request: Parameters<Handoff["prepare"]>[0]) {
      const receipt = await this.command({
        ...admission(this), tag: "handoff.prepare", target: { owner: peer }, typedInput: omitUndefinedFields(request),
      });
      if (receipt.tag !== "handoff.prepare" || receipt.outcome !== "completed" || !receipt.result) {
        throw unconfirmedCreation("Handoff preparation was not confirmed.", receipt);
      }
      return receipt.result;
    },
    async importHandoff(request: Parameters<Handoff["receive"]>[1]) {
      const receipt = await this.command({
        ...admission(this, request.handoffId), tag: "handoff.import", target: { owner: peer }, typedInput: omitUndefinedFields(request),
      }, AbortSignal.timeout(600000));
      if (receipt.tag !== "handoff.import" || receipt.outcome !== "completed" || !receipt.result) {
        throw unconfirmedCreation("Handoff import was not confirmed.", receipt);
      }
      return receipt.result;
    },
    async sendHandoff(request: Parameters<Handoff["send"]>[0]) {
      const { sourceThreadId, sourceBackend = "codex", continuation, ...settings } = request;
      const { executionMode, ...options } = continuation ?? {};
      const receipt = await this.command({
        ...admission(this, request.handoffId), tag: "handoff.send", target: { backend: sourceBackend, threadId: sourceThreadId },
        typedInput: omitUndefinedFields({ ...settings, ...(continuation && { continuation: { ...options, ...wireAccess(executionMode) } }) }),
      }, AbortSignal.timeout(600000));
      if (receipt.tag !== "handoff.send" || receipt.outcome !== "completed" || !receipt.result) {
        throw unconfirmedCreation("Handoff was not confirmed.", receipt);
      }
      return receipt.result;
    },
    async sendAttachment(target: Destination, data: Uint8Array, mediaType: string, signal: AbortSignal) {
      const ref = await transfers.messagingAttachment(target, "original", mediaType, data, signal);
      try {
        const result = await this.command({
          owner: peer, tag: "messaging.upload", requestId: randomUUID(), target,
          typedInput: { ref }, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
        }, signal);
        if (result.outcome !== "completed") throw new Error("Attachment delivery was not confirmed.");
      } catch (error) {
        await transfers.releaseUpload(ref);
        throw error;
      }
    },
    async command(input: Dispatch, signal?: AbortSignal, beforeDispatch?: () => Promise<void> | void, onDispatch?: () => void) {
      const long = ["handoff.import", "handoff.send", "thread.create", "thread.fork", "thread.hibernate",
        "launchpad.materialize"].includes(input.tag)
        || input.tag === "todo.change" && (input.typedInput.kind === "runAction" || input.typedInput.kind === "reviewCiDeployment")
        || input.tag === "research.apply" && (input.typedInput.kind === "update" || input.typedInput.kind === "harnessStart"
          || input.typedInput.kind === "harnessReconcile");
      const budget = input.tag === "git.merge" || input.tag === "git.squashMerge" ? MERGE_THREAD_PULL_REQUEST_TIMEOUT_MS
        : long ? 600000 : input.tag === "git.clone" ? 300000 : input.tag === "outpost.update" ? 130000
        : input.tag === "turn.start" || input.tag.startsWith("review.") ? START_TURN_TIMEOUT_MS
        : input.tag === "thread.archive" || input.tag === "factory.step" ? 120000 : 60000;
      const started = performance.now();
      const deadline = AbortSignal.timeout(budget);
      const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
      if (input.owner !== peer) throw new CommandError(E.ERR_SCOPE_DENIED);
      const access = requestedAccess(input);
      assertAccessSupported(access);
      const request = await prepareCommand(input);
      // A synchronous route check must not yield again before selecting the dispatch path.
      const preparation = beforeDispatch?.();
      if (preparation) await preparation;
      if (!domains()) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      const abortCode = () => active.reason?.name === "TimeoutError" ? E.ERR_DEADLINE_EXCEEDED : E.ERR_CANCELLED;
      if (active.aborted) throw new CommandError(abortCode());
      const result = await deliverCommand(request, {
        dispatch: command => {
          onDispatch?.();
          return domain.dispatch(command, budget, active);
        },
        receipt: (key, ms) => domains()?.receipt(key, ms, active),
      }, {
        kind: "deadline", long, signal: active, remaining: () => budget - (performance.now() - started),
        pause: ms => waitForReceipt(ms, undefined, { signal: active }),
      });
      if (result.ok) return result.value;
      const { error } = result, { code } = error;
      if (result.uncertain) {
        throw Object.assign(new Error("PWF3 command outcome unknown (" + code + "). Check the original receipt before retrying."), {
          code, requestId: request.requestId, uncertain: true, retryable: false,
        });
      }
      if (request.tag === "launchpad.materialize" && code === E.ERR_RESOURCE_NOT_FOUND) {
        const draft = request.typedInput.launchpad;
        const project = draft?.directoryPath ?? draft?.directoryLabel ?? request.target.dirId;
        throw Object.assign(new Error(), error, { requestId: request.requestId,
          message: `The destination cannot open the checkout at ${project}. Restore it or choose another project.`,
        });
      }
      // Scope denial does not identify which permission check refused the request.
      throw Object.assign(new Error(access === "full-access" && code === E.ERR_SCOPE_DENIED
        ? "The other instance refused this Full Access request." : "PWF3 command failed (" + code + ")"), error, { requestId: request.requestId });
    },
  };
}

type TerminalState = QueryResult<"pty.state">["typedState"];
type Terminal = QueryResult<"pty.list">["items"][number];
type Publisher = ReturnType<typeof createDesktopEventPublisher>;

// Only openRaw can authenticate both ends of a Lane 4 binding. A reattach
// retires the old lease even when the owner reuses the history session id.
function terminalLeases(host: DesktopHost, ingress: (peer: string) => Session | undefined, publisher: () => Publisher) {
  type Binding = {
    viewer: string;
    session: Session;
    stream: number;
    item: Terminal;
    feed?: ReturnType<Publisher["terminal"]>;
    exit?: TerminalState;
    streamSignal: AbortSignal;
    retire: () => void;
  };
  const attached = new Map<string, Binding>();
  const history = new WeakMap<Session, Map<string, string>>();
  const exited = new Set<Binding>();
  const service = () => host.pty() ?? unsupported();
  function lookup(viewer: string, id: string) {
    const entry = attached.get(id);
    if (entry?.viewer === viewer && entry.session === ingress(viewer) && !entry.session.signal.aborted) return entry;
  }
  const ports: DesktopPlatformServices["pty"] = {
    service: {
      resize(viewer, request) {
        service().resize(viewer, request);
        const entry = lookup(viewer, request.sessionId);
        if (entry) Object.assign(entry.item, { columns: request.cols, rows: request.rows });
      },
      ack: (viewer, request) => service().ack(viewer, request),
      close: (viewer, request) => service().close(viewer, request),
      snapshot: (viewer, request) => service().snapshot(viewer, request),
    },
    owns(viewer, id, lease, stream) {
      const entry = lookup(viewer, id);
      // A close can race the exit event before the viewer has listed history.
      // The retired lease never grants stream credit or shadows a history lease.
      if (entry && entry.item.lease === lease) return stream === undefined || (!entry.exit && entry.stream === stream);
      if (entry && !entry.exit) return false;
      const session = ingress(viewer);
      return stream === undefined && !!session && !session.signal.aborted && history.get(session)?.get(JSON.stringify([viewer, id])) === lease;
    },
    *sessions(viewer) {
      for (const [id, entry] of attached) if (!entry.exit && lookup(viewer, id)) yield { ...entry.item };
    },
    state(viewer, sessionId, lease) {
      const entry = lookup(viewer, sessionId);
      if (!entry || entry.item.lease !== lease) throw new CommandError(E.ERR_SCOPE_DENIED);
      const feed = entry.feed ??= publisher().terminal(viewer, { sessionId, lease }, entry.session.signal);
      return { typedState: entry.exit ?? { sessionId, state: "attached" }, snapshot: feed.cursor() };
    },
    async rename({ sessionId, name }, { authenticatedOrigin }) {
      service().rename(authenticatedOrigin, { sessionId, name });
      return true;
    },
    open: unsupported, reattach: unsupported, detach: unsupported,
  };
  return {
    ports,
    current(viewer: string, id: string) {
      const entry = lookup(viewer, id);
      return entry && !entry.exit ? entry.item.lease : undefined;
    },
    history(viewer: string, id: string, session: Session) {
      let leases = history.get(session);
      if (!leases) history.set(session, leases = new Map());
      const key = JSON.stringify([viewer, id]);
      const prior = leases.get(key);
      if (prior) return prior;
      if (leases.size >= 256) leases.delete(leases.keys().next().value!);
      const lease = randomUUID();
      leases.set(key, lease);
      return lease;
    },
    lease(viewer: string, id: string, stream: number) {
      const entry = lookup(viewer, id);
      if (entry && !entry.exit && entry.stream === stream) return entry.item.lease;
    },
    canReplay(viewer: string, id: string, lease: string) {
      return lookup(viewer, id)?.item.lease === lease;
    },
    attach(viewer: string, session: Session, stream: number, sessionId: string, snapshot: { cols: number; rows: number; seq: number }) {
      const signal = session.streamSignal(64n, stream);
      if (signal.aborted || ingress(viewer) !== session) return;
      history.get(session)?.delete(JSON.stringify([viewer, sessionId]));
      attached.get(sessionId)?.retire();
      const entry: Binding = {
        viewer, session, stream, streamSignal: signal,
        item: { sessionId, lease: randomUUID(), columns: snapshot.cols, rows: snapshot.rows, outputSeq: BigInt(snapshot.seq) },
        retire() {
          signal.removeEventListener("abort", entry.retire);
          session.signal.removeEventListener("abort", entry.retire);
          exited.delete(entry);
          if (attached.get(sessionId) === entry) attached.delete(sessionId);
          entry.feed?.close();
        },
      };
      attached.set(sessionId, entry);
      signal.addEventListener("abort", entry.retire, { once: true });
    },
    exit(viewer: string, event: FederationPtyExitParams) {
      const entry = attached.get(event.sessionId);
      if (entry?.viewer !== viewer || entry.exit) return;
      // Lane 4 teardown can precede the subscription ACK. Only replay and
      // state reads survive exit, bounded by session lifetime and count.
      entry.streamSignal.removeEventListener("abort", entry.retire);
      entry.session.signal.addEventListener("abort", entry.retire, { once: true });
      entry.exit = { sessionId: event.sessionId, state: "exit",
        ...(event.exitCode !== null && event.exitCode >= 0 && { exitCode: event.exitCode }) };
      if (exited.size >= 64) exited.values().next().value!.retire();
      exited.add(entry);
      publisher().exit(viewer, entry.item.lease, event);
    },
    dispose() {
      for (const entry of attached.values()) entry.retire();
    },
  };
}

// Index declarations only. The service still validates thread membership
// and expiry on list and lease, including removal during a concurrent probe.
export class DesktopThreadServices extends FederationServices {
  threads(serviceId?: string) {
    return this.declaredThreads(serviceId);
  }

  hasThread(thread: ThreadKey) {
    return this.hasDeclarations(thread);
  }
}

type Snapshots = NonNullable<DesktopPlatformServices["snapshots"]>;

function desktopSnapshots(desktop: Services, ports: DesktopPlatformServices, publisher: Publisher,
  lifetime: Snapshots["lifetime"], owner: string): Snapshots {
  return {
    publisher, lifetime,
    async operator() {
      const { questions, errors, unavailableInstances } = desktop.questions.list({});
      if (errors?.length || unavailableInstances?.length) throw new CommandError(E.ERR_INTERNAL);
      const items = desktop.questions.listPending({}).flatMap(({ backend, federationTarget, notification, createdAt }) => {
        const { threadId, requestId } = notification.params;
        return federationTarget ? [] : [{ requestId, thread: { backend, threadId },
          text: operatorText(notification), createdAtMs: BigInt(createdAt) }];
      });
      for (const q of questions) {
        if (q.federationTarget) continue;
        items.push({ requestId: q.messageId, thread: local(q), createdAtMs: BigInt(q.createdAt),
          text: boundedBody(q.questions.flatMap(item => [item.title, ...(item.options ?? [])]).join("\n")) });
      }
      return { items };
    },
    async notifications() {
      const result = await desktop.notices({ action: "snapshot" }, { titled: true });
      if (!result.ok) throw new CommandError(E.ERR_INTERNAL);
      const { unread, scheduled, earlier } = result.snapshot;
      const seen = new Set<string>();
      const items = [...unread, ...scheduled, ...earlier].flatMap(n => {
        if (n.federationTarget || seen.has(n.id)) return [];
        seen.add(n.id);
        return [{ requestId: n.id, thread: local(n), text: boundedBody([n.title, n.body].filter(Boolean).join("\n")),
          createdAtMs: BigInt(n.deliveredAt ?? n.scheduledFor) }];
      });
      return { items };
    },
    async factory(key, caller) {
      const [rows, prStates, modes] = await Promise.all([
        ports.factory.items(key, caller), ports.factory.pulls(key, caller), ports.factory.policies(key, caller),
      ]);
      return { items: [...rows], prStates: [...prStates], policies: modes.map(policyState) };
    },
    async checkout(key, caller) {
      const views = await readCheckoutViews(desktop, caller);
      const view = views.find(({ resource }) => resource.resourceId === key);
      if (!view) throw new CommandError(E.ERR_SCOPE_DENIED);
      return {
        resource: { id: key, name: view.resource.displayName },
        allocations: view.resource.allocations.map(a => ({
          allocationId: a.allocationId, authority: owner, generation: BigInt(a.generation), expiry: BigInt(a.deadlineAt),
          holder: a.holder.kind === "thread" ? a.holder.thread.instanceId ?? owner : owner,
        })),
      };
    },
  };
}

export type DesktopNativeClient = ReturnType<typeof desktopClient>;
type Client = DesktopNativeClient;
type Backend = FederationRemoteBackendClient;
type Args = ConstructorParameters<typeof FederationRemoteBackendClient>;
type Input<K extends keyof Backend> = Backend[K] extends (request: infer R, ...args: never[]) => unknown ? R : never;
const identity = ({ backend, threadId }: ThreadKey) => ({ backend, threadId });

function wireWorkspaceQuery(query: Parameters<Backend["getNavigationQueryPage"]>[0]["query"]) {
  if (query.kind === "exact") {
    const { resolveFromOwners: _resolveFromOwners, identities, ...rest } = query;
    return omitUndefinedFields({ ...rest, identities: identities.map(identity) });
  }
  if (query.kind === "children") {
    return omitUndefinedFields({ ...query, parent: identity(query.parent) });
  }
  if (query.kind === "group-members") {
    return omitUndefinedFields({ ...query, roots: query.roots.map(identity) });
  }
  return query;
}



// A window echoes the mode of its last-read row with every reply. The owner
// stores an explicit mode on the thread, so a stale window could change it. An
// operator's reply leaves it out and runs at the thread's own access.
// Changing access is its own command. An attributed request keeps its mode,
// for the owner to refuse or accept.
function replyTurn<T extends { executionMode?: unknown; messageOrigin?: unknown }>(turn: T): T {
  return turn.messageOrigin ? turn : { ...turn, executionMode: undefined };
}

/**
 * A contact's input travels under its own field, so an owner that cannot read
 * it refuses it. Never drop the origin to reach an older owner: that owner
 * would run the message with the operator's authority.
 */
function contactOrigin(client: Client, request: { messageOrigin?: AppServerThreadMessageOrigin }, version = 7) {
  const origin = request.messageOrigin;
  if (origin?.kind !== "messaging") return;
  if (client.threadsVersion < version) {
    throw new CommandError(E.ERR_PROFILE_UNSUPPORTED, "The machine that owns this thread, or one that relays to it, runs a PwrAgent "
      + "version that cannot accept messages from a messaging app. Update PwrAgent there, then send the message again.");
  }
  const { messaging, causalMessagingSource } = origin;
  const { instanceId, ...source } = causalMessagingSource ?? {};
  if (instanceId !== undefined && instanceId !== client.localInstanceId) throw new CommandError(E.ERR_SCOPE_DENIED);
  // Only messaging clears a contact. An access that the turn names does not:
  // an edited schedule can still name the access of the one who wrote it.
  return omitUndefinedFields({
    messaging, source: causalMessagingSource && !origin.causalMessagingAmbiguous ? source as Omit<typeof causalMessagingSource, "instanceId"> : undefined,
    fullAccess: origin.fullAccessCleared,
  });
}

/**
 * An agent's or automation's request. A contact whose message caused it goes
 * along, so the owner keeps the contact's limits. An owner that cannot read
 * the contact gets no request: without it, the turn would have no limits.
 */
function agentOrigin(client: Client, origin: AppServerThreadMessageOrigin) {
  const { kind, sourceThread, threadTodo, causalMessagingSource, causalMessagingAmbiguous } = origin;
  if (kind === "messaging" || kind === "pwragent") throw new CommandError(E.ERR_SCOPE_DENIED);
  const contact = causalMessagingAmbiguous ? { causalMessagingAmbiguous: true as const }
    : causalMessagingSource && { causalMessagingSource: omitUndefinedFields({
      ...causalMessagingSource, instanceId: causalMessagingSource.instanceId ?? client.localInstanceId,
    }) };
  if (contact && client.threadsVersion < 8) {
    throw new CommandError(E.ERR_PROFILE_UNSUPPORTED, "A messaging contact caused this request, and the machine that owns the target thread, "
      + "or one that relays to it, runs a PwrAgent version that cannot apply the contact's permissions. Update PwrAgent there, then try again.");
  }
  if (contact && "causalMessagingSource" in contact && !client.hasScope(Pwf3GrantScope.SCOPE_MESSAGING_MANAGE)) {
    throw new CommandError(E.ERR_SCOPE_DENIED, "A messaging contact caused this request, and the machine that owns the target thread "
      + "does not accept messaging requests from this machine.");
  }
  if (!sourceThread) return { kind, ...contact };
  const { instanceId: _owner, instanceLabel: _label, celestialIcon: _icon, ...source } = sourceThread;
  return { kind, sourceThread: source, ...(threadTodo && { threadTodo }), ...contact };
}

// The owner schedules a turn at the thread's own access, like any reply.
function scheduledTurn(client: Client, turn: Input<"createScheduledThreadAction">["turn"]) {
  if (!turn) return undefined;
  const messagingOrigin = contactOrigin(client, turn, 8);
  const { messageOrigin, ...settings } = turn;
  if (messagingOrigin) return { ...settings, executionMode: undefined, messagingOrigin };
  return { ...replyTurn(turn), messageOrigin: messageOrigin && agentOrigin(client, messageOrigin) };
}

// The contact reads these. An uncertain outcome keeps its own text, because
// the owner may already have the message.
function contactRefusal(error: unknown, start: boolean) {
  if (error instanceof Error && "uncertain" in error) return error;
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (start && code === E.ERR_CONFLICT) {
    return new CommandError(code, "This thread has Full Access on the machine that owns it, now or after its current turn. "
      + "Refresh the thread's status, then send the message again.");
  }
  if (!start && code === E.ERR_CONFLICT) {
    return new CommandError(code, "The current turn has Full Access on the machine that owns it, or is not running anymore. "
      + "This message was not added to it.");
  }
  if (code === E.ERR_SCOPE_DENIED) {
    return new CommandError(code, "The machine that owns this thread does not accept messages from a messaging app on this machine.");
  }
  return error;
}

function composerSettings(client: Client, request: Input<"startTurn">) {
  const { backend: _backend, threadId: _thread, queueEntryId: _queue, input: _input,
    acpRuntime, collaborationMode, messageOrigin: _origin, boundedStart: _bounded,
    factoryBuilderIsolation: _isolation, federationTarget: _target, delivery, ...settings } = pickFederatedStartTurnIngress(request, [], undefined);
  // A join has its own admission rule. Callers must select it before projecting settings.
  if (delivery === "steer") throw new CommandError(E.ERR_INVALID_REQUEST);
  const origin = request.messageOrigin;
  const mode = collaborationMode?.settings;
  const { developerInstructions, ...modeSettings } = mode ?? {};
  const { configValues, ...runtime } = acpRuntime ?? {};
  return {
    ...settings,
    ...(delivery && { delivery }),
    ...(request.mountCreatedThreads === false && { mountCreatedThreads: false as const }),
    ...(origin && { messageOrigin: agentOrigin(client, origin) }),
    ...(collaborationMode && { collaborationMode: {
      mode: collaborationMode.mode,
      ...(mode && { settings: {
        ...modeSettings, ...(developerInstructions != null && { developerInstructions }),
      } }),
    } }),
    ...(developerInstructions === null && { clearDeveloperInstructions: true as const }),
    ...(acpRuntime && { acpRuntime: {
      ...runtime, ...(configValues && { configValues: Object.entries(configValues).map(([key, value]) => ({ key, value })) }),
    } }),
  };
}

function startDelivery(client: Client, request: Input<"startTurn">,
  contact?: ReturnType<typeof contactOrigin>): Extract<Delivery, { kind: "join" | "submit" }> {
  if (request.delivery === "steer") {
    const { mountCreatedThreads, ...settings } = composerSettings(client, { ...request, delivery: undefined });
    if (contact || request.boundedStart || request.factoryBuilderIsolation || Object.values(settings).some(value => value !== undefined)) {
      throw new CommandError(E.ERR_INVALID_REQUEST);
    }
    return { kind: "join", mountCreatedThreads };
  }
  return { kind: "submit", busy: request.boundedStart ? "reject" : "queue", settings: {
    ...composerSettings(client, request),
    ...(contact && { messagingOrigin: contact }),
    ...(request.boundedStart && { boundedStart: request.boundedStart }),
    ...(request.factoryBuilderIsolation && { factoryBuilderIsolation: request.factoryBuilderIsolation }),
  } };
}

function steerRecovery(client: Client, request: Input<"steerTurn">) {
  if (!request.fallback) return { fallback: "none" as const };
  const { displayText, turn } = request.fallback;
  const { input, approvalPolicy, sandbox, steerFallbackInputSource, messageOrigin, collaborationMode, ...settings } = turn;
  if (approvalPolicy || sandbox || messageOrigin || steerFallbackInputSource) {
    throw new CommandError(E.ERR_SCOPE_DENIED);
  }
  const text = input.every(item => item.type === "text") ? input.map(item => item.text) : undefined;
  if (!text && digest(input) !== digest(request.input)) throw new CommandError(E.ERR_INVALID_REQUEST);
  const mode = composerSettings(client, { backend: request.backend, threadId: request.threadId, input, collaborationMode });
  return { fallback: "queue" as const, followUp: omitUndefinedFields({
    // Like any reply, a steer runs at the thread's own access.
    ...settings, ...mode, executionMode: undefined, displayText, text,
  }) };
}

function nativeDurable({ request }: Durable, steer: boolean) {
  const [item] = request.input;
  return steer === ("expectedTurnId" in request)
    && request.input.length === 1 && item?.type === "text" && Object.keys(item).every(key => key === "type" || key === "text");
}

function checkReviewOptions(
  client: Client | undefined,
  { cyberAccessProgram, continuation }: Pick<Input<"startReview">, "cyberAccessProgram" | "continuation">,
): void {
  if (cyberAccessProgram) {
    throw new Error("Cyber access for one review can only be chosen on the machine that owns the thread. Change it on the thread instead.");
  }
  if (continuation !== undefined && (!client || client.threadsVersion < PWF3_REVIEW_CONTINUATION_VERSION)) {
    throw new Error("This connection cannot carry a next step. Update PwrAgent on the owner and any gateway, or clear the step.");
  }
}

function scheduledReviewInput(review: Input<"createScheduledThreadAction">["review"]) {
  if (!review) return;
  const { target } = review;
  if (target.type === "commit") return { ...review, target: { ...target, title: target.title ?? undefined } };
  if (target.type === "pullRequest") return { ...review, target: { type: target.type, url: target.url } };
  if (target.type === "pullRequests") return { ...review, target: {
    type: target.type, pullRequests: target.pullRequests.map(({ url }) => ({ url })),
  } };
  return review;
}

async function schedulePage(client: Client, selection: Infer<typeof scheduleSelection>, signal: AbortSignal) {
  const schema = collections[Id.SCHEDULED_ACTIONS];
  const scope_params = encodeValue(schema.scope, { kind: "project", projectKey: "scheduler", scheduleSelection: {
    ...selection, ...(client.threadsVersion >= 8 && { contacts: true as const }),
    ...(client.threadsVersion >= PWF3_REVIEW_CONTINUATION_VERSION && { nextSteps: true as const }),
  } });
  const actions: import("@pwragent/shared/contracts/scheduled-thread-actions").ScheduledThreadAction[] = [];
  let metadata: Infer<typeof scheduleMetadata>;
  let cursor: Uint8Array | undefined;
  const seen = new Set<string>();
  do {
    const page = unwrap(await client.navigation.read({ collection_id: Id.SCHEDULED_ACTIONS, scope_params,
      page_limit: 200, ...(cursor && { cursor }) }, 15000, signal));
    if (page.kind !== "Page" || !page.metadata) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    metadata = decodeValue(scheduleMetadata, page.metadata);
    for (const raw of page.items) {
      const { id, action } = decodeValue(schema.item, raw);
      if (!action || action.id !== id || seen.has(id)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
      seen.add(id);
      const { review, turn, ...rest } = action;
      const { messagingOrigin, ...payload } = turn ?? {};
      const fields = { ...rest, ...(turn && { turn: { ...payload, input: turn.input, ...(messagingOrigin && { messageOrigin: omitUndefinedFields({
        kind: "messaging" as const, messaging: messagingOrigin.messaging, fullAccessCleared: messagingOrigin.fullAccess,
      }) }) } }) };
      if (!review) actions.push(fields);
      else actions.push({ ...fields, review: { ...review, target: review.target.type === "commit"
        ? { ...review.target, title: review.target.title ?? null } : review.target } });
    }
    cursor = page.next_cursor;
    if (cursor && !page.items.length) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
  } while (cursor);
  return { actions, ...metadata };
}

async function readAction(client: Client, actionId: string) {
  const { actions } = await schedulePage(client, { actionId }, AbortSignal.timeout(15000));
  const [action] = actions;
  if (actions.length !== 1 || action.id !== actionId) throw new CommandError(E.ERR_CONFLICT);
  return { action, target: identity(action),
    existing: { actionId, expectedRevision: revision([action.id, action.updatedAt, action.status]) } };
}

function fleetBudget(options: Parameters<Backend["readFactoryPeerStatus"]>[1], budget: number) {
  if (options?.deadlineAt === undefined) return budget;
  if (!Number.isFinite(options.deadlineAt)) return 0;
  return Math.max(0, Math.min(budget, Math.ceil(options.deadlineAt - Date.now())));
}

function fleetSignal(options: Parameters<Backend["readFactoryPeerStatus"]>[1], budget: number) {
  const deadline = AbortSignal.timeout(fleetBudget(options, budget));
  return options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
}

function admission(client: { peer: string }, requestId: string = randomUUID()) {
  return { owner: client.peer, requestId, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32) };
}

type Durable = Input<"submitTurnRequest"> | Input<"submitSteerRequest">;
type RequestKey = ThreadKey & Pick<Input<"getTurnRequest">, "id" | "callerScope">;
type TurnReceipt = Extract<Receipt, { tag: "turn.start" | "turn.steer" }>;

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Native receipts contain only the CBOR digest. Keep the caller's digest
// beside it, never the text, resource handles or local paths. The owner
// remains authoritative for grants, expiry and every recovered outcome.
class SubmissionDigests {
  private readonly pending = new Map<string, { hash: string; result: Promise<Receipt> }>();
  private nextSweep = 0;

  constructor(private readonly root: string) {}

  key(request: Lookup | Dispatch) {
    const { owner, tag, target, requestId } = request;
    return digest([owner, tag, target, requestId, request.callerScope]);
  }

  // Unscoped durable starts share one caller ID across targets and input
  // representations. Keep the existing file key and read older text keys.
  startKey(owner: string, id: string) {
    return digest([owner, "turn.start.files", id]);
  }

  async readStart(record: string, textKey: string) {
    return await this.read(record) ?? this.read(textKey);
  }

  async read(id: string) {
    const day = 86400000;
    const today = Math.floor(Date.now() / day);
    for (let n = today; n >= today - DURABLE_TURN_REQUEST_RETENTION_MS / day; n--) {
      try {
        const data = await readFile(join(this.root, String(n), id), "utf8");
        const record = JSON.parse(data) as { hash: string; native: string; expires: number; files?: true };
        if (!/^[a-f0-9]{64}$/.test(record.hash) || !/^[a-f0-9]{64}$/.test(record.native)) throw new CommandError(E.ERR_CONFLICT);
        if (record.expires > Date.now()) return record;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  async save(id: string, hash: string, command: Dispatch) {
    const day = 86400000;
    const today = Math.floor(Date.now() / day);
    const folder = join(this.root, String(today));
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (this.nextSweep <= today) {
      this.nextSweep = today + 1;
      for (const name of await readdir(this.root)) {
        if (/^\d+$/.test(name) && Number(name) < today - DURABLE_TURN_REQUEST_RETENTION_MS / day) {
          await rm(join(this.root, name), { recursive: true, force: true });
        }
      }
    }
    const native = command.tag === "turn.start" && command.target.durableFiles ? hash
      : Buffer.from(await commandHash(command, encodeCbor)).toString("hex");
    const expires = Number(command.createdAtMs) + DURABLE_TURN_REQUEST_RETENTION_MS;
    const temp = join(folder, randomUUID());
    await writeFile(temp, JSON.stringify({ hash, native, expires, ...(command.tag === "turn.start" && command.target.durableFiles && { files: true }) }), { mode: 0o600, flag: "wx" });
    const path = join(folder, id);
    await rename(temp, path);
    return path;
  }

  async run(id: string, hash: string, submit: () => Promise<Receipt>) {
    const active = this.pending.get(id);
    if (active) {
      if (active.hash !== hash) throw new CommandError(E.ERR_CONFLICT);
      return active.result;
    }
    if (this.pending.size >= 128) throw new CommandError(E.ERR_SCOPE_DENIED);
    const result = submit();
    this.pending.set(id, { hash, result });
    try { return await result; }
    finally { this.pending.delete(id); }
  }
}

function durableLookup(client: Client, key: RequestKey & { refusalReason?: true }, tag: TurnReceipt["tag"]): Lookup {
  return { tag, requestId: key.id, target: {
    ...identity(key),
    ...(tag === "turn.start" && key.callerScope === FACTORY_ADMISSION_CALLER_SCOPE && { factoryAdmission: true as const }),
    ...(tag === "turn.start" && key.refusalReason && { refusalReason: true as const }),
  }, owner: client.peer,
    ...(key.callerScope !== undefined && { callerScope: key.callerScope }) };
}

async function readReceipt(client: Client, key: RequestKey & { refusalReason?: true }, tag: TurnReceipt["tag"]) {
  const result = await client.domain.receipt(durableLookup(client, key, tag), 5000, AbortSignal.timeout(5000));
  if (!result.ok && result.error.code === E.ERR_RESOURCE_NOT_FOUND) return null;
  const receipt = unwrap(result);
  if (receipt.tag !== tag) throw new CommandError(E.ERR_CONFLICT);
  return receipt;
}

async function recoverDurable(client: Client, request: RequestKey, tag: TurnReceipt["tag"]) {
  const key = client.digests.key(durableLookup(client, request, tag));
  const saved = tag === "turn.start" && request.callerScope === undefined
    ? await client.digests.readStart(client.digests.startKey(client.peer, request.id), key)
    : await client.digests.read(key);
  // The full owner service admits richer submissions and owns their lookup.
  if (!saved) return undefined;
  if (saved.files) {
    if (!client.fileSession) return undefined;
    client.fileSession();
    const receipt = await fileReceipt(client, request);
    if (!receipt) return null;
    if (Buffer.from(receipt.payloadHash).toString("hex") !== saved.hash) throw new DurableTurnRequestError("request_conflict");
    return durableReceipt(receipt, saved.hash);
  }
  const receipt = await readReceipt(client, request, tag);
  if (!receipt) return null;
  const actual = Buffer.from(receipt.payloadHash).toString("hex");
  // Pre-cutover rows carry the original JSON hash in the receipt itself.
  if (actual !== saved.native && actual !== saved.hash) throw new DurableTurnRequestError("request_conflict");
  return durableReceipt(receipt, saved.hash);
}

async function fileReceipt(client: Client, request: RequestKey) {
  const lookup = durableLookup(client, request, "turn.start");
  if (lookup.tag !== "turn.start") unsupported();
  lookup.target.durableFiles = true;
  const result = await client.domain.receipt(lookup, 5000, AbortSignal.timeout(5000));
  if (!result.ok && result.error.code === E.ERR_RESOURCE_NOT_FOUND) return null;
  const receipt = unwrap(result);
  if (receipt.tag !== "turn.start" || !receipt.target.durableFiles) throw new CommandError(E.ERR_CONFLICT);
  return receipt;
}

async function submitFiles(client: Client, submission: Input<"submitTurnRequest">,
  layout: NonNullable<ReturnType<typeof durableFileLayout>>) {
  const session = client.fileSession?.() ?? unsupported();
  if (layout.displayNames && (session.profiles?.get(2) ?? 0) < 5) unsupported();
  const { request, clientRequest } = submission;
  const { id, payloadHash, createdAt } = clientRequest;
  const canonical = canonicalDurableTurnRequest(client.peer, submission);
  if (Buffer.byteLength(canonical) > 65536) throw new DurableTurnRequestError("request_too_large");
  if (createHash("sha256").update(canonical).digest("hex") !== payloadHash) throw new DurableTurnRequestError("request_hash_mismatch");
  if (clientRequest.version !== 1 || !Number.isSafeInteger(createdAt) || createdAt > Date.now() + 300000
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) throw new DurableTurnRequestError("request_invalid");
  if (createdAt + DURABLE_TURN_REQUEST_RETENTION_MS <= Date.now()) throw new DurableTurnRequestError("request_expired");
  const key = { ...identity(request), id };
  const record = client.digests.startKey(client.peer, id);
  // Staging belongs to this link. Once dispatched, the RPC reports link
  // loss and may look up the receipt on a new link within the same deadline.
  const deadline = AbortSignal.timeout(START_TURN_TIMEOUT_MS);
  const signal = AbortSignal.any([session.signal, deadline]);
  const result = await client.digests.run(record, payloadHash, async () => {
    const saved = await client.digests.readStart(record, client.digests.key(durableLookup(client, key, "turn.start")));
    client.fileSession?.();
    if (saved && (!saved.files || saved.hash !== payloadHash)) throw new DurableTurnRequestError("request_conflict");
    // A gateway can negotiate v3 on its inbound link while its next hop
    // still speaks v2. Verify the end-to-end lookup before reserving bytes.
    if (saved || session.peer !== client.peer) {
      const prior = await fileReceipt(client, key);
      if (prior) {
        if (Buffer.from(prior.payloadHash).toString("hex") !== payloadHash) throw new DurableTurnRequestError("request_conflict");
        // A committed admission can survive a crash before claim. Only this
        // state needs the original payload again. A queued ACK has a result.
        if (prior.state !== "accepted" || prior.result) return prior;
      }
    }
    const { text, files, ...durableFiles } = layout;
    const staged = prepareDurableFiles(files, text, signal);
    const resources = await staged.upload(client.resources, client.peer, identity(request));
    try {
      client.fileSession?.();
      const command = messageCommand({
        owner: client.peer, requestId: id, createdAtMs: BigInt(createdAt), target: { ...identity(request), durableFiles: true },
      }, { input: text, resources }, { kind: "submit", busy: "queue", settings: { ...composerSettings(client, request), durableFiles } });
      command.payloadHash = Buffer.from(payloadHash, "hex");
      if (!saved) await client.digests.save(record, payloadHash, command);
      client.fileSession?.();
      return await client.command(command, deadline);
    } catch (error) {
      const cleanup = AbortSignal.timeout(5000);
      await Promise.allSettled(resources.map(ref => client.resources.releaseUpload(ref, cleanup)));
      throw error;
    }
  });
  client.fileSession?.("delivery");
  if (result.tag !== "turn.start" || !result.target.durableFiles
    || Buffer.from(result.payloadHash).toString("hex") !== payloadHash) throw new DurableTurnRequestError("request_conflict");
  const receipt = durableReceipt(result, payloadHash);
  if ("operation" in receipt) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
  return receipt;
}

function durableReceipt(receipt: TurnReceipt, hash: string): DurableTurnReceipt | DurableSteerReceipt {
  const { backend, threadId } = receipt.target;
  if (!isAppServerBackendKind(backend) || !receipt.queueEntryId) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
  const digest = Buffer.from(receipt.payloadHash).toString("hex");
  const base: DurableTurnReceipt = {
    version: 1, id: receipt.requestId, ownerInstanceId: receipt.owner, backend, threadId,
    payloadHash: hash, ...(receipt.tag === "turn.start" && receipt.target.durableFiles ? {} : { nativePayloadHash: digest }), queueEntryId: receipt.queueEntryId,
    acceptedAt: Number(receipt.acceptedAtMs), updatedAt: Number(receipt.updatedAtMs),
    expiresAt: Number(receipt.expiresAtMs), state: receipt.state, outcome: receipt.outcome,
  };
  const turnId = receipt.result && "turnId" in receipt.result ? receipt.result.turnId : undefined;
  if (receipt.tag === "turn.steer") {
    return { ...base, operation: "steerTurn", result: turnId ? {
      ok: true, disposition: "steered", requestId: base.id, backend, threadId, turnId,
    } : undefined };
  }
  if (turnId) base.result = { backend, threadId, turnId,
    queueStatus: receipt.state === "accepted" ? "queued" : "started", queueEntryId: base.queueEntryId };
  return base;
}

// Keep the caller's canonical digest separate from the owner's typed CBOR
// digest. Only a receipt lookup can recover a submission predating cutover.
async function submitDurable(client: Client, submission: Durable) {
  const { request, clientRequest, callerScope } = submission;
  const { id, version, createdAt, payloadHash } = clientRequest;
  if (version !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
    || !Number.isSafeInteger(createdAt) || createdAt > Date.now() + 300000) throw new DurableTurnRequestError("request_invalid");
  if (createdAt + DURABLE_TURN_REQUEST_RETENTION_MS <= Date.now()) throw new DurableTurnRequestError("request_expired");
  const [item] = request.input;
  if (item?.type !== "text") unsupported();
  const canonical = "expectedTurnId" in request
    ? canonicalDurableSteerRequest(client.peer, { clientRequest, request })
    : canonicalDurableTurnRequest(client.peer, { clientRequest, request });
  if (Buffer.byteLength(canonical) > 65536) throw new DurableTurnRequestError("request_too_large");
  if (createHash("sha256").update(canonical).digest("hex") !== payloadHash) throw new DurableTurnRequestError("request_hash_mismatch");
  const key = { ...admission(client, id), createdAtMs: BigInt(createdAt), target: {
    ...identity(request), ...(callerScope === FACTORY_ADMISSION_CALLER_SCOPE && { factoryAdmission: true as const }),
  },
    ...(callerScope !== undefined && { callerScope }) };
  const command = "expectedTurnId" in request
    ? messageCommand(key, { input: item.text }, { kind: "steer", expectedTurnId: request.expectedTurnId, fallback: "none" })
    : messageCommand(key, { input: item.text }, startDelivery(client, request));
  try {
    const key = client.digests.key(command);
    const shared = command.tag === "turn.start" && callerScope === undefined;
    const record = shared ? client.digests.startKey(client.peer, id) : key;
    const result = await client.digests.run(record, payloadHash, async () => {
      const saved = shared ? await client.digests.readStart(record, key) : await client.digests.read(record);
      if (saved && (saved.files || saved.hash !== payloadHash)) throw new DurableTurnRequestError("request_conflict");
      if (!saved) await client.digests.save(record, payloadHash, command);
      return client.command(command);
    });
    if (result.tag !== command.tag) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return durableReceipt(result, payloadHash);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === E.ERR_CONFLICT)) throw error;
    const previous = await readReceipt(client, { ...request, id, callerScope }, command.tag);
    if (!previous || Buffer.from(previous.payloadHash).toString("hex") !== payloadHash) {
      throw new DurableTurnRequestError("request_conflict");
    }
    return durableReceipt(previous, payloadHash);
  }
}

async function readAccounting(client: Client, thread: ThreadKey, signal: AbortSignal) {
  const { accounting } = await client.read({ tag: "tools.history", selector: { thread, detail: "accounting" } }, signal);
  return accounting ?? unsupported();
}

const historyPrefix = "pwf3:turn:";
const windowPrefix = "pwf3:window:";
const pointPrefix = windowPrefix + "point:";
/** An older page starts no further window after this long. */
const EARLIER_HISTORY_FILL_MS = 3000;
/** The longest an older page waits for one further window. */
const EARLIER_WINDOW_WAIT_MS = 5000;

function displayViewport(page: VerifiedWindow) {
  const entries: AppServerThreadEntry[] = [];
  const messages: AppServerThreadMessage[] = [];
  const fragments: { id: string; turnId: string; bytes: number; trailingBytes: number; partial: boolean }[] = [];
  const points: { id: string; turnId: string; cursor: string }[] = [];
  let deferred = false;
  for (const item of page.entries) {
    const { id, turnId, rootTurnId, status, createdAt } = item;
    const turn = { id: turnId, ...(rootTurnId && { rootTurnId }), ...(status && { status }) };
    const times = createdAt === undefined ? {} : { createdAt };
    if (item.type === "message") {
      const { role, text, phase, bytes, trailingBytes } = item;
      // Separate older slices in the renderer index. The live tail keeps
      // the provider ID for event reconciliation. Its earlier slices have
      // stable local keys and carry the original ID in the page descriptor.
      const displayId = trailingBytes ? "pwf3:piece:" + item.key : id;
      const origin = item.messageOrigin
        ?? (item.origin && item.origin !== "thinking" ? { kind: item.origin } : undefined);
      const message = { id: displayId, role, text, ...times, ...(origin && { origin }) };
      entries.push({ type: "message", ...message, turn, ...(phase && { phase }) });
      messages.push(message);
      if (item.attachments) deferred = true;
      if (!trailingBytes && bytes) points.push({ id, turnId, cursor: pointPrefix + item.key });
      if (item.partial || trailingBytes) fragments.push({ id, turnId, bytes, trailingBytes, partial: !!item.partial });
    } else {
      deferred = true;
      // Never fabricate empty "Activity" / "Reasoning" placeholder rows when
      // the owner omitted a summary (e.g. an older 1.6.47 peer or an empty
      // reasoning item). When the owner sends a real bounded summary, render
      // it concisely while keeping heavy bodies/details deferred on demand.
      if (item.summary) {
        entries.push({ type: "activity", id, turn, ...times, summary: item.summary, details: [] });
      }
    }
  }
  return { entries, messages, window: { membership: page.membership, deferred, fragments, points } };
}
const terminalTurnStatuses = new Set(["completed", "failed", "interrupted", "cancelled"]);
const NATIVE_LATEST_CACHE_MAX_THREADS = 16;
const NATIVE_LATEST_CACHE_MAX_BYTES = 64 * 1024 * 1024;

type DecodedNativeTurn = {
  turnId: string;
  bytes: number;
  entries: AppServerThreadEntry[];
  messages: AppServerThreadMessage[];
};

type CachedNativeLatestPage = {
  peer: string;
  hasPreviousPage: boolean;
  turns: DecodedNativeTurn[];
  trailingActive: boolean;
  prefixSettled: boolean;
  earlierRevision: ReplayCursor;
};

// Latest pages of running threads, by the connection they were read on. The
// runtime makes a new backend and client for each call, so neither can hold them.
const nativeLatestPages = new WeakMap<AbortSignal, Map<string, CachedNativeLatestPage>>();

function isTerminalTurnMetadata(turn: NonNullable<AppServerThreadEntry["turn"]>): boolean {
  return (turn.status !== undefined && terminalTurnStatuses.has(turn.status))
    || typeof turn.completedAt === "number"
    || typeof turn.durationMs === "number";
}

function isSettledNativeTurn(turn: DecodedNativeTurn): boolean {
  if (turn.entries.length === 0) return false;
  let sawTerminalTurn = false;
  for (const entry of turn.entries) {
    if (entry.turn) {
      if (entry.turn.status === "in_progress" || !isTerminalTurnMetadata(entry.turn)) return false;
      if (typeof entry.turn.rootTurnId === "string" && entry.turn.rootTurnId !== turn.turnId) return false;
      sawTerminalTurn = true;
    }
    if ((entry.type === "activity" || entry.type === "review" || entry.type === "reasoning")
      && entry.status === "in_progress") {
      return false;
    }
  }
  return sawTerminalTurn;
}

export function inferNativeThreadStatus(
  entries: readonly AppServerThreadEntry[],
  hasPreviousPage = false,
): "active" | "idle" | undefined {
  let trailingTurnId: string | undefined;
  let trailingRootTurnId: string | undefined;
  let trailingTerminal = false;
  let trailingInProgress = false;
  // Bitmask per non-trailing turn: 0 = seen without status, 1 = in_progress, 2 = terminal.
  const otherTurnFlags = new Map<string, number>();
  for (let index = entries.length - 1; index >= 0; index--) {
    const turn = entries[index]?.turn;
    if (!turn) continue;
    if (!trailingTurnId) trailingTurnId = turn.id;
    if (turn.id === trailingTurnId) {
      if (typeof turn.rootTurnId === "string" && turn.rootTurnId !== trailingTurnId) {
        trailingRootTurnId = turn.rootTurnId;
      }
      if (isTerminalTurnMetadata(turn)) trailingTerminal = true;
      else if (turn.status === "in_progress") trailingInProgress = true;
    } else {
      const bit = isTerminalTurnMetadata(turn) ? 2 : turn.status === "in_progress" ? 1 : 0;
      otherTurnFlags.set(turn.id, (otherTurnFlags.get(turn.id) ?? 0) | bit);
    }
  }
  if (!trailingTurnId) return undefined;
  if (trailingRootTurnId) {
    const rootFlags = otherTurnFlags.get(trailingRootTurnId);
    if (rootFlags === 1) return "active";
    if (trailingTerminal && rootFlags === undefined && hasPreviousPage) return undefined;
  }
  if (trailingTerminal) return "idle";
  return trailingInProgress ? "active" : undefined;
}

type TranscriptItem = Pick<HistorySegment, "itemId" | "role"> & {
  entry?: AppServerThreadEntry;
  content: string;
  resources: Map<number, ResourceRef>;
};

// Validate and decode a turn without downloading its media.
function transcriptItems(turnId: string, items: HistorySegment[], desktop: boolean): TranscriptItem[] {
  const parsed: TranscriptItem[] = [];
  for (let i = 0; i < items.length;) {
    const { itemId, role } = items[i]!;
    const start = i;
    while (items[i]?.itemId === itemId && items[i]?.entry) i++;
    const entry = i > start ? decodeEntry(turnId, items.slice(start, i)) : undefined;
    const text: string[] = [];
    const resources = new Map<number, ResourceRef>();
    const slots = entry ? validateImageSlots(entry) : 0;
    let offset = 0;
    while (items[i]?.itemId === itemId) {
      const part = items[i++]!;
      if (part.entry) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
      if (typeof part.content === "string") {
        if (resources.size || part.offset !== offset || (entry && (entry.type !== "message" || entry.role !== part.role))) {
          throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
        }
        text.push(part.content);
        offset += Buffer.byteLength(part.content);
      } else {
        const ref = part.content;
        if (!MCP_RESOURCE_IMAGE_MIME_TYPES.has(ref.mediaType)) unsupported();
        const slot = desktop ? part.offset - offset - 1 : resources.size;
        if (desktop && (!Number.isSafeInteger(slot) || slot < 0 || slot >= slots || resources.has(slot))) {
          throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
        }
        resources.set(slot, ref);
      }
    }
    parsed.push({ itemId, role, entry, content: text.join(""), resources });
  }
  return parsed;
}

async function loadTranscript(client: Client, thread: ThreadKey, turnId: string, items: TranscriptItem[], signal: AbortSignal, desktop: boolean) {
  const entries: AppServerThreadEntry[] = [];
  const messages: AppServerThreadMessage[] = [];
  const downloaded = new Map<string, string>();
  for (const { itemId, role, entry, content, resources } of items) {
    const images = new Map<number, string>();
    for (const [slot, ref] of resources) {
      let url = downloaded.get(ref.transferId);
      if (!url) {
        const { bytes } = await client.transfers.transcriptMedia(thread, turnId, ref, signal).catch((error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === E.ERR_ITEM_TOO_LARGE) countHistory("tooLarge.media");
          throw error;
        });
        url = "data:" + ref.mediaType + ";base64," + Buffer.from(bytes).toString("base64");
        downloaded.set(ref.transferId, url);
      }
      images.set(slot, url);
    }
    if (entry) {
      if (entry.type === "message") {
        entry.text = content;
        messages.push(entry);
      }
      installImages(entry, images);
      for (const part of replayImages(entry)) {
        if ("width" in part && part.width && "height" in part && part.height) continue;
        const image = parseSupportedImageDataUrl(part.url);
        if (image) Object.assign(part, await readImageDimensions(async (offset, size) => image.buffer.subarray(offset, offset + size)));
      }
      entries.push(entry);
    } else if (role === "user" || role === "assistant") {
      // Newly committed live text may precede its first provider entry.
      const message: AppServerThreadEntry = { type: "message", id: itemId, role, text: content, turn: { id: turnId } };
      if (images.size) message.parts = [{ type: "text", text: content }, ...Array.from(images.values(), url => ({ type: "image" as const, url }))];
      entries.push(message);
      messages.push(message);
    } else if (!desktop && messages.length) {
      const message = messages.at(-1)!;
      message.parts ??= [{ type: "text", text: message.text }];
      for (const url of images.values()) message.parts.push({ type: "image", url });
    } else throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
  }
  return { entries, messages };
}

async function transcript(client: Client, thread: ThreadKey, turnId: string, items: HistorySegment[], signal: AbortSignal, desktop = false) {
  return await loadTranscript(client, thread, turnId, transcriptItems(turnId, items, desktop), signal, desktop);
}

async function projectNames(read: (cursor?: Uint8Array) => Promise<{ items: { name: string }[]; nextCursor?: Uint8Array }>) {
  const names: string[] = [];
  let cursor: Uint8Array | undefined;
  const seen = new Set<string>();
  do {
    const page = await read(cursor);
    names.push(...page.items.map(item => item.name));
    cursor = page.nextCursor;
    if (cursor) {
      const token = Buffer.from(cursor).toString("hex");
      if (seen.has(token) || seen.size >= 32) throw new CommandError(E.ERR_CURSOR_EXPIRED);
      seen.add(token);
    }
  } while (cursor);
  return names;
}

// Select on every call. A backend can outlive the connection it was created
// on, including a successful migration from the standalone listener.
function decodeFullRowEntry(item: Infer<typeof fullRow>) {
  const { backend } = item;
  if (!isAppServerBackendKind(backend)) throw new Error("Unknown navigation backend.");
  const nav = item.navigation;
  const row: NavigationRow = nav
    ? { ...nav.fields, ref: { backend, threadId: item.threadId }, id: item.threadId, source: backend, title: item.title }
    : {
      ref: { backend, threadId: item.threadId }, id: item.threadId, source: backend, title: item.title,
      titleSource: "derived", inbox: { inInbox: item.unreadCount > 0 }, linkedDirectories: [],
      updatedAt: Number(item.updatedAtMs), rowRevision: Buffer.from(item.rowRev).toString("base64url"),
      ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: item.queueDepth, queueState: "unknown",
    };
  return {
    row,
    orderKey: nav?.orderKey ?? "",
    siblingOrder: nav?.siblingOrder,
    // Preserve an unranked entry and absent ancestry on desktop pages.
    // Adding defaults per row can push a valid page over the byte limit.
    attentionRank: nav ? nav.attentionRank : Number(item.attentionRank),
    placement: nav?.parent
      ? { kind: "child" as const, parent: nav.parent }
      : { kind: "root" as const, directoryAncestors: nav ? nav.directoryAncestors : [] },
  };
}

// Select on every call. A backend can outlive the connection it was created
// on, including a successful migration from the standalone listener.
async function confirmed(client: Client, command: Dispatch, signal?: AbortSignal) {
  const receipt = await client.command(command, signal);
  if (receipt.tag !== command.tag || receipt.state !== "completed" || receipt.outcome !== "completed") {
    throw new Error(`Owner did not confirm ${command.tag} (${receipt.outcome ?? receipt.state}).`);
  }
  return receipt;
}

type PlacementResults = {
  [R in Receipt as R["tag"]]: NonNullable<R["result"]> extends { placementResult?: infer P } ? P : never;
};

async function placed<T extends Dispatch>(client: Client, command: T): Promise<PlacementResults[T["tag"]]> {
  const { result } = await confirmed(client, command);
  if (!result || !("placementResult" in result) || !result.placementResult) throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
  // A receipt's result and tag are correlated by the native decoder.
  return result.placementResult as PlacementResults[T["tag"]];
}

/** Native refusals carry a code. Say what the RPC refusal for each one says. */
function unbindFailure(peer: string, cause: unknown): Error {
  switch ((cause as { code?: unknown } | undefined)?.code) {
    case E.ERR_PEER_OFFLINE:
    case E.ERR_PEER_DISCONNECTED:
      return Object.assign(new FederationPeerUnavailableError(peer), { cause });
    case E.ERR_PROFILE_UNSUPPORTED:
      return new Error(MESSAGING_BINDING_REVOKE_UNSUPPORTED_MESSAGE, { cause });
    case E.ERR_SCOPE_DENIED:
    case E.ERR_LINK_ORIGIN_FENCED:
      return new Error(MESSAGING_BINDING_REVOKE_FORBIDDEN_MESSAGE, { cause });
    default:
      return new Error(MESSAGING_BINDING_REVOKE_UNCONFIRMED_MESSAGE, { cause });
  }
}

export class DesktopRemoteBackend extends FederationRemoteBackendClient {
  constructor(private readonly native: () => Client | undefined,
    private readonly roots: () => readonly string[], rpc: Args[0],
    transform?: Args[1], prepare?: Args[2], localId?: Args[3], preferred?: EngineResolver, pendingReads?: Args[6],
    captureInspectionRoute?: Args[7]) {
    super(rpc, transform, prepare, localId, native, preferred, pendingReads, captureInspectionRoute);
    this.localId = localId;
  }

  private readonly localId: Args[3];
  private readonly searches = new Map<string, AbortController | null>();

  override async remoteProject(request: Input<"remoteProject">): ReturnType<Backend["remoteProject"]> {
    const client = this.native();
    if (!client) return super.remoteProject(request);
    const parsed = parseRemoteProjectRequest(request.action, request);
    if (parsed.action === "clone") {
      const { requestId, root, url, branch, folderName } = parsed;
      const response = await client.command({
        ...admission(client, "clone-" + requestId), tag: "git.clone", target: { owner: client.peer },
        typedInput: omitUndefinedFields({ root, repository: url, branch, folderName }),
      }, AbortSignal.timeout(300000));
      if (response.tag !== "git.clone" || response.outcome !== "completed" || !response.result) {
        throw new Error("The owner did not confirm the clone.");
      }
      if ("cancelled" in response.result) throw new Error(REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE);
      return { action: parsed.action, project: response.result };
    }
    if (parsed.action === "cancelClone") {
      const response = await client.command({
        ...admission(client), tag: "git.cancelClone", target: { owner: client.peer },
        typedInput: { requestId: "clone-" + parsed.requestId },
      });
      if (response.tag !== "git.cancelClone" || response.outcome !== "completed" || !response.result) {
        throw new Error("The owner did not confirm clone cancellation.");
      }
      return { action: parsed.action, requested: response.result.requested };
    }
    if (parsed.action === "listRoots") {
      const roots = await projectNames(cursor => client.read({ tag: "directory.roots", selector: { ...(cursor && { cursor }) } }));
      return { action: parsed.action, roots };
    }
    if (parsed.action !== "browse" && parsed.action !== "register") return unsupported();
    const { root, segments } = parsed.location;
    // The owner's root determines the path syntax, including on Windows
    // owners viewed from a POSIX desktop.
    const ownerPath = root.startsWith("/") ? posix : win32;
    const path = ownerPath.join(root, ...segments);
    if (parsed.action === "register") {
      const directoryLabel = ownerPath.basename(path);
      const receipt = await client.command({
        ...admission(client), tag: "directory.register", target: { owner: client.peer }, typedInput: { path, name: directoryLabel },
      });
      if (receipt.tag !== "directory.register" || receipt.outcome !== "completed" || !receipt.result) {
        throw new Error("Project registration was not confirmed.");
      }
      return { action: parsed.action, project: {
        directoryKey: receipt.result.dirId, directoryPath: canonicalizeNavigationPath(path), directoryLabel,
      } };
    }
    let truncated = false;
    const folders = await projectNames(async cursor => {
      const result = await client.read({ tag: "directory.browse", selector: {
        path, ...(parsed.filter && { filter: parsed.filter }), ...(cursor && { cursor }),
      } });
      truncated ||= result.truncated;
      return result;
    });
    return { action: parsed.action, folders, truncated };
  }

  override async recordModelSettingsRecent(request: Input<"recordModelSettingsRecent">) {
    const client = this.native();
    if (!client) return super.recordModelSettingsRecent(request);
    await confirmed(client, { ...admission(client), tag: "model.record", target: { owner: client.peer },
      typedInput: { recentScope: request.scope, recent: omitUndefinedFields(request.recent) } });
  }

  override async setThreadJobMonitorCreation(request: Input<"setThreadJobMonitorCreation">) {
    const client = this.native();
    if (!client) return super.setThreadJobMonitorCreation(request);
    const { backend = "codex", threadId, enabled } = request;
    const receipt = await client.command({
      ...admission(client), tag: "thread.jobMonitor", target: { backend, threadId }, typedInput: { enabled },
    });
    if (receipt.outcome !== "completed") throw new Error("Job monitor setting was not confirmed.");
    return { threadId, enabled };
  }

  override async materializeDirectoryLaunchpad(...args: Parameters<Backend["materializeDirectoryLaunchpad"]>):
    ReturnType<Backend["materializeDirectoryLaunchpad"]> {
    const client = this.native();
    if (!client && args[1]?.voiceStart) throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
    if (!client) return super.materializeDirectoryLaunchpad(...args);
    const [{ directoryKey, launchpad, input, federationTarget: _target, collaborationMode, ...settings }, options] = args;
    // Refuse before uploading the draft's images.
    client.assertAccessSupported(launchpad?.executionMode);
    const origin = options?.messageOrigin;
    const intake = origin?.kind === "pwragent";
    if (intake) {
      // Only the plain intake origin fits this marker. Never discard contact
      // provenance or other system attribution to send a launch.
      if (Object.keys(origin).some(key => key !== "kind")) throw new CommandError(E.ERR_SCOPE_DENIED);
      if (client.threadsVersion < PWF3_LAUNCH_ORIGIN_VERSION) {
        throw new CommandError(E.ERR_PROFILE_UNSUPPORTED, "Update PwrAgent on the destination and any gateway to start a thread from Star Map.");
      }
    }
    // An owner accepts a contact's text only on a turn, which can carry the
    // contact. Create the thread empty, and only if that owner takes the turn.
    const contact = options?.messageOrigin?.kind === "messaging";
    if (contact) {
      contactOrigin(client, options);
      if (input?.length || settings.reviewTarget) throw new CommandError(E.ERR_INVALID_REQUEST);
      if (!client.hasScope(Pwf3GrantScope.SCOPE_MESSAGING_MANAGE)) throw contactRefusal(new CommandError(E.ERR_SCOPE_DENIED), true);
    }
    const signal = AbortSignal.timeout(600000);
    const sender = this.localId?.();
    const staged = input && await prepareDesktopTurnInput(input.map(item => sender && item.type === "text"
      ? { ...item, text: qualifyThreadUrlsInText(item.text, sender) } : item), this.roots(), signal);
    function project(row: NonNullable<typeof launchpad>) {
      const { backend, executionMode, workMode, directoryKind, directoryLabel, directoryPath, createdAt, updatedAt,
        model, agent, acpRuntime, branchName, reasoningEffort, fastMode, serviceTier, cyberAccessProgram,
        codexSkillProfileId, codexModelProviderId, mcpConnectionIds, mcpProviderServersEnabled, codexEnvironmentId,
        codexEnvironmentActionId, codexEnvironmentExecutionTarget, messagingToolUpdateMode, tokenMiserEnabled,
        prAutoDispatchEnabled, parentThreadId, parentThreadBackend, parentThreadInstanceId } = row;
      if (row.directoryKey !== directoryKey) throw new CommandError(E.ERR_SCOPE_DENIED);
      return {
        backend, ...wireAccess(executionMode), workMode, directoryKind, directoryLabel, directoryPath, createdAt, updatedAt,
        model, agent, acpRuntime, branchName, reasoningEffort, fastMode, serviceTier, cyberAccessProgram,
        ...(codexSkillProfileId === null ? { clearSkillProfile: true as const } : { codexSkillProfileId }),
        codexModelProviderId, mcpConnectionIds, mcpProviderServersEnabled, codexEnvironmentId,
        codexEnvironmentActionId, codexEnvironmentExecutionTarget, messagingToolUpdateMode, tokenMiserEnabled,
        prAutoDispatchEnabled, parentThreadId, parentThreadBackend, parentThreadInstanceId,
      };
    }
    // Only a reviewed launch carries the operator's card. It may belong
    // to a project or a third machine, with no source thread on this viewer.
    const { messageOrigin: attributed, collaborationMode: mode, clearDeveloperInstructions } = composerSettings(client, {
      backend: launchpad?.backend ?? "codex", threadId: directoryKey, input: [], collaborationMode,
      messageOrigin: contact || intake || !origin ? undefined : { ...origin, threadTodo: undefined },
    });
    const messageOrigin = attributed && origin?.operatorApproved && origin.threadTodo
      ? { ...attributed, threadTodo: origin.threadTodo } : attributed;
    const typedInput = omitUndefinedFields({
      ...settings, messageOrigin, voiceStart: options?.voiceStart, collaborationMode: mode, clearDeveloperInstructions, input: staged?.input,
      pwragentOrigin: intake ? true as const : undefined,
      reviewTarget: settings.reviewTarget?.type === "commit"
        ? { ...settings.reviewTarget, title: settings.reviewTarget.title ?? undefined } : settings.reviewTarget,
      launchpad: launchpad && project(launchpad),
    });
    const base = {
      ...admission(client, settings.operationId), tag: "launchpad.materialize" as const, target: { dirId: directoryKey },
    };
    const { owner, tag, target, requestId } = base;
    const lookup = { owner, tag, target, requestId };
    // Compare stable inputs for redelivery. The native hash below still binds
    // the receipt to the exact original command, including its one-use grant.
    const agentCall = settings.operationId?.startsWith("create-instance-thread:");
    const record = agentCall ? client.digests.key(lookup) : undefined;
    const submitted = {
      ...typedInput,
      launchpad: typedInput.launchpad && { ...typedInput.launchpad, createdAt: undefined, updatedAt: undefined },
    };
    const fingerprints = staged?.fingerprints ?? [];
    const source = messageOrigin && "sourceThread" in messageOrigin && messageOrigin.sourceThread;
    const hash = record && digest([{
      ...submitted,
      messageOrigin: source ? { ...messageOrigin, sourceThread: { ...source, title: undefined } } : typedInput.messageOrigin,
      voiceStart: typedInput.voiceStart && { ...typedInput.voiceStart, token: undefined },
    }, fingerprints]);
    const upload = async () => staged?.fingerprints.length
      ? staged.upload(client.resources, client.peer, directoryKey) : undefined;
    let resources: Awaited<ReturnType<typeof upload>>;
    const send = async () => {
      const saved = record && await client.digests.read(record);
      if (saved) {
        // Older clients included the display title and grant token. Only
        // an exact match can recover one of those existing submissions.
        if (saved.hash !== hash && saved.hash !== digest([submitted, fingerprints])) throw new CommandError(E.ERR_CONFLICT);
        const result = await client.domain.receipt(lookup, 5000, signal);
        if (result.ok || result.error.code !== E.ERR_RESOURCE_NOT_FOUND) {
          const prior = unwrap(result);
          if (prior.tag !== tag || saved.native !== Buffer.from(prior.payloadHash).toString("hex")) {
            throw new CommandError(E.ERR_CONFLICT);
          }
          await options?.beforeDispatch?.();
          return prior;
        }
      }
      resources = await upload();
      const command = { ...base, typedInput: { ...typedInput, ...(resources && { resources }) } };
      const path = record && hash && await client.digests.save(record, hash, command);
      let dispatched = false;
      try {
        return await client.command(command, signal, options?.beforeDispatch, () => {
          dispatched = true;
          options?.onDispatch?.();
        });
      } finally {
        // Only a new, unsent submission is safe to forget. An older attempt
        // may have reached the owner even if we couldn't recover its receipt.
        if (path && !saved && !dispatched) await rm(path, { force: true });
      }
    };
    try {
      // Different live grants cannot share an in-flight admission.
      const pendingHash = options?.voiceStart ? digest([hash, options.voiceStart.token]) : hash;
      const receipt = record && pendingHash ? await client.digests.run(record, pendingHash, send) : await send();
      if (options?.voiceStart && (receipt.outcome === "failed" || receipt.outcome === "cancelled")) {
        throw new CommandError(E.ERR_SCOPE_DENIED, "The destination refused this phone launch.");
      }
      if (receipt.tag !== "launchpad.materialize" || receipt.outcome !== "completed" || !receipt.result) {
        throw unconfirmedCreation("Launchpad creation was not confirmed.", receipt);
      }
      const { scheduledAction, ...created } = receipt.result;
      return scheduledAction ? { ...created, scheduledAction: {
        ...scheduledAction, backend: created.backend, threadId: created.threadId, displayText: "",
      } } : created;
    } catch (error) {
      await Promise.all(resources?.map(ref => client.transfers.releaseUpload(ref)) ?? []);
      throw error;
    }
  }

  override async startThread(request: Input<"startThread">): ReturnType<Backend["startThread"]> {
    const client = this.native();
    if (!client) return super.startThread(request);
    const { directoryKey, ...settings } = pickFederatedStartThreadIngress(request);
    const receipt = await client.command(threadCreation(admission(client), {
      ...settings, ...(directoryKey !== undefined && { projectKey: directoryKey }),
    }), AbortSignal.timeout(600000));
    if (receipt.tag !== "thread.create" || receipt.outcome !== "completed" || !receipt.result) {
      throw unconfirmedCreation("Thread creation was not confirmed.", receipt);
    }
    return receipt.result;
  }

  override async forkThread(request: Input<"forkThread">): ReturnType<Backend["forkThread"]> {
    const client = this.native();
    if (!client) return super.forkThread(request);
    const { backend, sourceThreadId, lastTurnId, ...settings } = pickFederatedForkThreadIngress(request);
    const receipt = await client.command({
      ...admission(client), tag: "thread.fork", target: { backend, threadId: sourceThreadId },
      typedInput: { ...settings, ...(lastTurnId !== undefined && { turnId: lastTurnId }) },
    }, AbortSignal.timeout(600000));
    if (receipt.tag !== "thread.fork" || receipt.outcome !== "completed" || !receipt.result) {
      throw unconfirmedCreation("Fork was not confirmed.", receipt);
    }
    return receipt.result;
  }

  override async setThreadPin(request: Input<"setThreadPin">) {
    const client = this.native();
    if (!client) return super.setThreadPin(request);
    const { backend = "codex", threadId, pinned, pinnedRank } = request;
    const target = { backend, threadId };
    const receipt = await client.command({
      ...admission(client), tag: "thread.pin", target,
      typedInput: { enabled: pinned ?? !!pinnedRank, ...(pinnedRank && pinned === undefined && { rank: pinnedRank }) },
    });
    if (receipt.tag !== "thread.pin" || receipt.outcome !== "completed" || !receipt.result) throw new Error("Pin was not confirmed.");
    return { ...target, ...receipt.result };
  }

  override async setThreadReaction(...args: Parameters<Backend["setThreadReaction"]>) {
    const client = this.native();
    if (!client) return super.setThreadReaction(...args);
    const [{ backend = "codex", threadId, emoji, present }, options] = args;
    const target = { backend, threadId };
    const deadline = AbortSignal.timeout(Math.max(1, (options?.deadlineAt ?? Date.now() + 60000) - Date.now()));
    const receipt = await client.command({
      ...admission(client), tag: "thread.reaction", target, typedInput: { reaction: emoji, present },
    }, options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline);
    if (receipt.tag !== "thread.reaction" || receipt.outcome !== "completed" || !receipt.result) {
      throw new Error("Reaction was not confirmed.");
    }
    return { ...target, ...receipt.result };
  }

  override async setThreadCheckoutHibernation(request: Input<"setThreadCheckoutHibernation">) {
    const client = this.native();
    if (!client) return super.setThreadCheckoutHibernation(request);
    const { backend = "codex", threadId, keepAwake, restore } = request;
    const target = { backend, threadId };
    const receipt = await client.command({
      ...admission(client), tag: "thread.hibernate", target,
      typedInput: { ...(keepAwake !== undefined && { enabled: !keepAwake }), ...(restore !== undefined && { restore }) },
    }, AbortSignal.timeout(600000));
    if (receipt.tag !== "thread.hibernate" || receipt.outcome !== "completed" || !receipt.result) {
      throw new Error("Checkout setting was not confirmed.");
    }
    return { ...target, ...receipt.result };
  }

  override async setThreadTokenMiser(request: Input<"setThreadTokenMiser">) {
    const client = this.native();
    if (!client) return super.setThreadTokenMiser(request);
    const { backend = "codex", threadId, enabled } = request;
    const receipt = await client.command({
      ...admission(client), tag: "thread.tokenMiser", target: { backend, threadId }, typedInput: { enabled: enabled ?? "inherit" },
    });
    if (receipt.outcome !== "completed") throw new Error("Token Miser setting was not confirmed.");
    return { backend, threadId, ...(enabled !== null && { tokenMiserEnabled: enabled }) };
  }

  override async readThread(request: Input<"readThread">): ReturnType<Backend["readThread"]> {
    const selected = this.engines().available();
    if (selected) return selected.history(request);
    if (request.before?.startsWith(historyPrefix) || request.before?.startsWith(windowPrefix)) throw new CommandError(E.ERR_CURSOR_EXPIRED);
    return super.readThread(request);
  }

  protected override nativeHistory(client: Client) {
    return async (request: Input<"readThread">) => {
      const partial = request.before?.startsWith(windowPrefix);
      const anchored = partial || request.before?.startsWith(historyPrefix);
      const offered = partial || (!request.before && request.readReason === "thread-view" && request.display?.resource === "transcript"
        && request.display.deferActivityDetails && !request.includeAccounting && !request.includeAllToolInvocations);
      const bounded = offered && !!client.viewport?.();
      if (partial && !bounded) throw new CommandError(E.ERR_CURSOR_EXPIRED);
      if (!client.desktopHistory) throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
      if (request.before !== undefined && !anchored) throw new CommandError(E.ERR_CURSOR_EXPIRED);
      if (request.limit !== undefined && (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > 200)) {
        throw new CommandError(E.ERR_INVALID_REQUEST);
      }
      countHistory(anchored ? "viewer.earlier" : "viewer.latest");
      const startedAt = performance.now();
      // One budget for the whole read, so rereads and routes cannot multiply
      // the retries sent to an owner that is already struggling.
      const retries = { used: 0 };
      let current = client;
      for (let moves = 0; ; moves++) {
        try {
          return await current.shareRead(request, async (commit, assertLive) => {
            if (!bounded) return this.readNativeThread(current, request, startedAt, retries, commit, assertLive);
            try {
              return await this.readViewport(current, request, startedAt, retries, commit);
            } catch (error) {
              // Threads that cannot serve a passive bounded window (e.g., cold
              // Antigravity sessions, older/ephemeral Codex, or sub-agents)
              // fall back to PWF3 thread.history on head reads, never legacy.
              if (!request.before && error instanceof Error && "code" in error && error.code === E.ERR_PROFILE_UNSUPPORTED) {
                return this.readNativeThread(current, request, startedAt, retries, commit, assertLive);
              }
              throw error;
            }
          });
        } catch (error) {
          if (error instanceof Error && "code" in error) {
            if (error.code === E.ERR_DEADLINE_EXCEEDED) countHistory("viewer.deadline");
            if (error.code === E.ERR_PEER_DISCONNECTED) countHistory("viewer.disconnect");
          }
          // A successful old-session reply fails commit with CURSOR_EXPIRED.
          // An owner link or downstream path can change behind the same
          // gateway. Re-resolve the peer even if our first hop is intact.
          if (moves >= 2 || !(error instanceof Error && "code" in error && error.code === E.ERR_PEER_DISCONNECTED)) throw error;
          const next = this.native();
          if (!next?.desktopHistory || next.peer !== current.peer) throw error;
          countHistory("viewer.reconnect");
          current = next;
        }
      }
    };
  }

  private async readViewport(client: Client, request: Input<"readThread">, startedAt: number,
    retries: { used: number }, commit?: CommitRead): ThreadRead {
    const thread = { backend: request.backend ?? "codex", threadId: request.threadId };
    const binding = client.viewport?.();
    if (!binding || !binding.current()) throw new CommandError(E.ERR_SCOPE_DENIED);
    const summaries = client.threadsVersion >= PWF3_WINDOW_SUMMARY_VERSION;
    const messageOrigins = client.threadsVersion >= PWF3_WINDOW_MESSAGE_ORIGIN_VERSION;
    const windowOptions = { summaries, messageOrigins };
    const point = request.before?.startsWith(pointPrefix);
    const at = point ? binding.windows.focus(binding.identity, thread, "wide", request.before!.slice(pointPrefix.length), windowOptions) : undefined;
    const before = point ? undefined : request.before?.slice(windowPrefix.length);
    if (request.before && !before && !at) throw new CommandError(E.ERR_CURSOR_EXPIRED);
    const pending = binding.windows.prepare(binding.identity, thread, "wide", before, binding.current, at, windowOptions);
    const budget = 30000 - Math.floor(performance.now() - startedAt);
    if (budget <= 0) throw new CommandError(E.ERR_DEADLINE_EXCEEDED);
    const signal = AbortSignal.timeout(budget);
    const open = async (part: typeof pending, deadline = startedAt + 30000) => {
      const reply = await requestHistoryWindow({
        deadline, retries, current: part.current,
        signal: client.sessionSignal ? AbortSignal.any([signal, client.sessionSignal]) : signal,
        stopped: code => new CommandError(client.sessionSignal?.aborted ? E.ERR_PEER_DISCONNECTED
          : signal.aborted ? E.ERR_DEADLINE_EXCEEDED : code),
        async read(remaining, repeated) {
          if (repeated) countHistory("viewer.retry");
          return unwrap(await client.history.window(part.request, remaining, signal));
        },
      });
      return part.verify(reply).catch(() => {
        throw new CommandError(part.current() ? E.ERR_PROTOCOL_VIOLATION : E.ERR_CURSOR_EXPIRED);
      });
    };
    const verified = await open(pending);
    if (!request.before) countHistory(pending.request.coverage ? "viewer.warm" : "viewer.cold");
    // A newest message that ends just past a piece also needs the piece
    // before it. Its handle is known only once the head is committed.
    const partial = !request.before && verified.page.entries[0]?.type === "message" && verified.page.entries[0].partial;
    // Only an older page with a limit continues. A point names one item.
    const extend = !!before && request.limit !== undefined && !!verified.page.before;
    const filled = partial || extend;
    if (filled && !verified.commit()) throw new CommandError(E.ERR_CURSOR_EXPIRED);
    const earlier = async (handle: string, deadline?: number) => {
      const part = await open(binding.windows.prepare(
        binding.identity, thread, "wide", handle, binding.current, undefined, windowOptions,
      ), deadline);
      if (!part.commit()) throw new CommandError(E.ERR_CURSOR_EXPIRED);
      countHistory(partial ? "viewer.screen" : "viewer.extend");
      return part.page;
    };
    // A slow owner must not hold back the windows that already arrived.
    const page = partial ? await fillHistoryScreen(verified.page, "wide", handle => earlier(handle))
      : extend ? await fillEarlierHistory(verified.page, "wide", request.limit!,
        handle => earlier(handle, Math.min(startedAt + 30000, performance.now() + EARLIER_WINDOW_WAIT_MS)),
        () => performance.now() - startedAt < EARLIER_HISTORY_FILL_MS)
      : verified.page;
    const { entries, messages, window } = displayViewport(page);
    const threadStatus = page.working === undefined ? undefined : page.working ? "active" as const : "idle" as const;
    const response = await this.transformReadThreadResponse({
      ...thread, fetchedAt: Date.now(), ...(threadStatus && { threadStatus }),
      replay: {
        entries, messages, ...(threadStatus && { threadStatus }),
        lastUserMessage: messages.findLast(m => m.role === "user")?.text,
        lastAssistantMessage: messages.findLast(m => m.role === "assistant")?.text,
        pagination: { window, supportsPagination: true, hasPreviousPage: !!page.before,
          ...(page.before && { previousCursor: windowPrefix + page.before }) },
      },
    });
    if (signal.aborted) throw new CommandError(E.ERR_DEADLINE_EXCEEDED);
    if (!pending.current()) throw new CommandError(E.ERR_CURSOR_EXPIRED);
    // Only the authorized newest screen can join the live stream. An older
    // fragment neither installs nor advances a turn-complete watermark.
    commit?.(page.snapshot ? { snapshot: page.snapshot, turns: [] } : undefined, response, binding.current);
    if (!filled && !verified.commit()) throw new CommandError(E.ERR_CURSOR_EXPIRED);
    return response;
  }

  private async readNativeThread(client: Client, request: Input<"readThread">, startedAt: number,
    retries: { used: number }, commit?: CommitRead, assertLive?: () => void): ThreadRead {
    const backend = request.backend ?? "codex";
    const thread = { threadId: request.threadId, backend };
    const remainingBudgetMs = () => 30000 - Math.floor(performance.now() - startedAt);
    const remaining = remainingBudgetMs();
    if (remaining <= 0) throw new CommandError(E.ERR_CURSOR_EXPIRED);
    const signal = AbortSignal.timeout(remaining);
    const limit = request.limit ?? 20;
    const readPage = (input: Parameters<typeof client.history.read>[0]) => {
      assertLive?.();
      return client.history.read(input, Math.max(1, remainingBudgetMs()), signal);
    };
    const cacheKey = JSON.stringify([client.peer, backend, request.threadId]);
    const cache = !request.before && client.sessionSignal ? nativeLatestPages.get(client.sessionSignal) : undefined;
    if (!request.before) countHistory(cache?.has(cacheKey) ? "viewer.warm" : "viewer.cold");
    const maxRetries = 3;
    let rawTurns: { turnId: string; items: HistorySegment[]; bytes: number }[] = [];
    let reusedTurns: DecodedNativeTurn[] | undefined;
    let reusedPage: CachedNativeLatestPage | undefined;
    let missedProbeCache: CachedNativeLatestPage | undefined;
    let before: string | undefined;
    // An owner on v16 reports when anything before the running turn last
    // changed. An older one cannot, so every read fetches its full page.
    let confirmsEarlier = client.threadsVersion >= PWF3_EARLIER_TURNS_VERSION;
    let earlierRevision: ReplayCursor | undefined;
    let snapshot: ReplayCursor | undefined;
    for (;;) {
      rawTurns = [];
      reusedTurns = undefined;
      reusedPage = undefined;
      earlierRevision = undefined;
      before = request.before?.slice(historyPrefix.length);
      const cached = cache?.get(cacheKey);
      const canProbeLatestTurn = Boolean(
        cached
        && cached !== missedProbeCache
        && confirmsEarlier
        && limit > 1
        && cached.trailingActive
        && cached.prefixSettled
        && cached.turns.length >= 2
        && (cached.turns.length >= limit || !cached.hasPreviousPage),
      );
      snapshot = undefined;
      const seen = new Set<string>();
      if (before) seen.add(before);
      let bytes = 0;
      let firstPage = true;
      let restartFullRead: boolean;
      try {
        do {
          restartFullRead = false;
          const probedLatest = firstPage && canProbeLatestTurn;
          const requestLimit = probedLatest ? 1 : limit - rawTurns.length;
          firstPage = false;
          const pageResult = await readPage({
            thread, limit: requestLimit, desktop: true,
            ...(before ? { beforeTurnId: before } : confirmsEarlier && { earlierRevision: true as const }),
          });
          // A continuation page anchors on a turn returned by an earlier page
          // of this read. If a rewind removes that turn mid-read, treat it like
          // any other expired multi-page snapshot and restart from the caller's start.
          if (!pageResult.ok && snapshot && pageResult.error.code === E.ERR_ANCHOR_NOT_FOUND) {
            throw new CommandError(E.ERR_CURSOR_EXPIRED);
          }
          const page = unwrap(pageResult);
          assertLive?.();
          if (snapshot && (snapshot.epoch !== page.snapshot.epoch || snapshot.seq !== page.snapshot.seq)) {
            throw new CommandError(E.ERR_CURSOR_EXPIRED);
          }
          snapshot = page.snapshot;
          // The latest page is read first. An edit during a later page moves
          // the revision, so the next refresh rereads.
          earlierRevision ??= page.earlierRevision;
          for (const turn of page.turns.reverse()) {
            if (seen.has(turn.turnId)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
            seen.add(turn.turnId);
            const items = unwrap(await fillHistoryTurn(page, turn, gapCursor =>
              readPage({ thread, limit: 1, desktop: true, gapCursor })));
            const transfers = new Map<string, ResourceRef>();
            const bytesBefore = bytes;
            for (const item of items) {
              bytes += 128 + (item.entry?.length ?? 0);
              const ref = item.content;
              if (typeof ref === "string") bytes += 2 * ref.length;
              else {
                const prior = transfers.get(ref.transferId);
                if (!prior) {
                  transfers.set(ref.transferId, ref);
                  bytes += Number(ref.length);
                } else if (prior.owner !== ref.owner || prior.purpose !== ref.purpose || prior.length !== ref.length
                  || prior.mediaType !== ref.mediaType || prior.lifetime !== ref.lifetime || !Buffer.from(prior.digest).equals(ref.digest)) {
                  throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
                }
              }
              if (bytes > 32 * 1024 * 1024) {
                countHistory("tooLarge.viewer");
                throw new CommandError(E.ERR_ITEM_TOO_LARGE);
              }
            }
            rawTurns.push({ turnId: turn.turnId, items, bytes: bytes - bytesBefore });
          }
          before = page.earlierTurnId;
          if (before && before !== page.turns.at(-1)?.turnId) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
          // On a mid-turn latest-page refresh, reuse the cached settled earlier turns
          // when the single freshly fetched trailing turn still matches the cached
          // active turn, still has earlier turns behind it, and is still active.
          // Once that turn ends, its ID proves nothing about the turns before it:
          // a later turn can start and be rewound, and the owner can still edit a
          // settled turn. A read after the turn ends therefore fetches the full
          // page. Check the status before downloading media that read fetches too.
          // While it runs, the owner's revision tells whether those turns changed.
          if (probedLatest && cached) {
            const cachedLatest = cached.turns[cached.turns.length - 1]!;
            const unchanged = earlierRevision?.epoch === cached.earlierRevision.epoch
              && earlierRevision.seq === cached.earlierRevision.seq;
            if (unchanged && rawTurns.length === 1 && rawTurns[0]!.turnId === cachedLatest.turnId && before === cachedLatest.turnId) {
              const { turnId, items, bytes } = rawTurns[0]!;
              const parsed = transcriptItems(turnId, items, true);
              if (inferNativeThreadStatus(parsed.flatMap(({ entry }) => entry ?? [])) === "active") {
                const latest = await loadTranscript(client, thread, turnId, parsed, signal, true);
                const prefixCount = Math.min(limit - 1, cached.turns.length - 1);
                const startIndex = cached.turns.length - 1 - prefixCount;
                const prefix = cached.turns.slice(startIndex, cached.turns.length - 1);
                const hasEarlier = startIndex > 0 || cached.hasPreviousPage;
                before = hasEarlier ? prefix[0]?.turnId : undefined;
                reusedTurns = [...prefix, { turnId, bytes, ...latest }];
                reusedPage = cached;
                break;
              }
            }
            // On a probe miss where earlier turns still exist, restart cleanly
            // from scratch so the full `limit` page is fetched under a single
            // snapshot instead of failing with ERR_CURSOR_EXPIRED across RTTs.
            // Do not re-probe this same stale cache entry on later retries.
            missedProbeCache = cached;
            if (before && rawTurns.length < limit) {
              rawTurns.length = 0;
              seen.clear();
              bytes = 0;
              snapshot = undefined;
              earlierRevision = undefined;
              before = undefined;
              restartFullRead = true;
              continue;
            }
          }
        } while (restartFullRead || (before && rawTurns.length < limit));
        break;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === E.ERR_ITEM_TOO_LARGE) {
          error.message = `This history page is too large to load remotely (PWF3 ${error.code}). Open the thread on its owning machine.`;
          throw error;
        }
        // The read may have moved to a route through an older gateway.
        if (confirmsEarlier && error instanceof Error && "code" in error && error.code === E.ERR_PROFILE_UNSUPPORTED) {
          confirmsEarlier = false;
          continue;
        }
        const busy = error instanceof Error && "code" in error && error.code === E.ERR_OVERLOADED_BUSY;
        const retryable = busy || (error instanceof Error && "code" in error
          && (error.code === E.ERR_CONFLICT || error.code === E.ERR_CURSOR_EXPIRED));
        if (retries.used >= maxRetries || signal.aborted || remainingBudgetMs() <= 0 || !retryable) throw error;
        // Retirement is final, unlike an expired cursor from the owner.
        assertLive?.();
        const attempt = retries.used++;
        if (busy) {
          // Give the owner room, and spread out viewers it refused together.
          const hint = "retry_after_ms" in error && typeof error.retry_after_ms === "number" ? error.retry_after_ms : 0;
          const delay = Math.max(hint, 250 * 2 ** attempt) * (1 + Math.random() / 2);
          if (delay >= remainingBudgetMs()) throw error;
          await waitForReceipt(delay);
          assertLive?.();
        }
        countHistory("viewer.retry");
      }
    }
    const turns: DecodedNativeTurn[] = reusedTurns ?? [];
    if (!reusedTurns) {
      for (const turn of rawTurns) {
        const decoded = await transcript(client, thread, turn.turnId, turn.items, signal, true);
        turns.push({ turnId: turn.turnId, bytes: turn.bytes, ...decoded });
      }
      turns.reverse();
    }
    const entries = turns.flatMap(turn => turn.entries);
    const messages = turns.flatMap(turn => turn.messages);
    const toolAccounting = request.includeAccounting || request.display?.resource === "tools"
      ? await readAccounting(client, thread, signal) : undefined;
    const pricing = request.includeAccounting || request.display?.resource === "pricing"
      ? (await client.read({ tag: "usage.pricing", selector: { ...thread, ledger: true } }, signal)).pricing ?? unsupported()
      : undefined;
    const threadStatus = !request.before ? inferNativeThreadStatus(entries, !!before) : undefined;
    const response = await this.transformReadThreadResponse({
      ...thread, fetchedAt: Date.now(), ...(threadStatus && { threadStatus }),
      ...(toolAccounting && { toolAccounting }), ...(pricing && { pricing }),
      replay: {
        entries, messages,
        ...(threadStatus && { threadStatus }),
        lastUserMessage: messages.findLast(m => m.role === "user")?.text,
        lastAssistantMessage: messages.findLast(m => m.role === "assistant")?.text,
        pagination: { supportsPagination: true, hasPreviousPage: !!before, previousCursor: before && historyPrefix + before },
      },
    });
    const remember = () => {
      if (request.before) return;
      const { sessionSignal } = client;
      if (threadStatus === "active" && turns.length >= 2 && earlierRevision && sessionSignal && !sessionSignal.aborted) {
        let pages = nativeLatestPages.get(sessionSignal);
        if (!pages) {
          nativeLatestPages.set(sessionSignal, pages = new Map());
          // Others can hold the signal of a closed connection.
          sessionSignal.addEventListener("abort", () => nativeLatestPages.delete(sessionSignal), { once: true });
        }
        pages.delete(cacheKey);
        // A smaller read keeps the larger page for the reader that asked for it.
        pages.set(cacheKey, reusedPage ? { ...reusedPage, turns: [...reusedPage.turns.slice(0, -1), turns.at(-1)!] } : {
          peer: client.peer,
          hasPreviousPage: !!before,
          turns,
          trailingActive: true,
          prefixSettled: turns.slice(0, -1).every(isSettledNativeTurn),
          earlierRevision,
        });
        let retained = 0;
        for (const page of pages.values()) for (const turn of page.turns) retained += turn.bytes;
        for (const [oldest, page] of pages) {
          if (pages.size <= NATIVE_LATEST_CACHE_MAX_THREADS && retained <= NATIVE_LATEST_CACHE_MAX_BYTES) break;
          pages.delete(oldest);
          for (const turn of page.turns) retained -= turn.bytes;
        }
      } else if (threadStatus !== "active" || limit > 1) {
        // A status read of just the running turn leaves the page in place.
        cache?.delete(cacheKey);
      }
    };
    try {
      commit?.({ snapshot: snapshot!, earlier: earlierRevision, turns }, response);
    } catch (error) {
      // An overtaken page still saves the reread its earlier turns. The owner
      // confirms their revision before they are used again.
      if (error instanceof HistoryMoved) remember();
      throw error;
    }
    remember();
    return response;
  }

  override async readTurnAssistantReply(request: Input<"readTurnAssistantReply">) {
    const client = this.native();
    if (!client) return super.readTurnAssistantReply(request);
    const signal = AbortSignal.timeout(30000);
    const thread = identity(request);
    const items = unwrap(await client.history.readTurnAssistantReply({
      thread, turnId: request.turnId, text: request.text, itemId: request.itemId,
    }, 30000, signal));
    if (!items) return { message: null };
    const result = await transcript(client, thread, request.turnId, items, signal);
    return { message: result.messages[0] ?? null };
  }

  override async resolveActiveTurn(request: Input<"resolveActiveTurn">) {
    const client = this.native();
    if (!client) return super.resolveActiveTurn(request);
    const result = unwrap(await client.domain.read({ tag: "turn.active", selector: identity(request) }, 5000, AbortSignal.timeout(5000)));
    return { ...request, ...result };
  }

  private async submitInput(client: Client, request: Input<"startTurn"> | Parameters<DesktopRemoteBackend["steerTurn"]>[0],
    requestId: string | undefined, expectedTurnId?: string) {
    const messagingOrigin = contactOrigin(client, request);
    if (messagingOrigin) {
      if ("fallback" in request && request.fallback) throw new CommandError(E.ERR_INVALID_REQUEST);
      request = { ...request, messageOrigin: undefined };
    }
    const contact = messagingOrigin && { messagingOrigin };
    const signal = AbortSignal.timeout(expectedTurnId === undefined ? START_TURN_TIMEOUT_MS : 60000);
    const sender = this.localId?.();
    const threadTarget = identity(request);
    const target = {
      ...threadTarget,
      ...(expectedTurnId === undefined && messagingOrigin && client.threadsVersion >= 10 && { refusalReason: true as const }),
    };
    const base = { ...admission(client, requestId), target };
    const staged = await prepareDesktopTurnInput(request.input.map(item =>
      sender && item.type === "text" ? { ...item, text: qualifyThreadUrlsInText(item.text, sender) } : item), this.roots(), signal);
    const body = { input: staged.input };
    const command = expectedTurnId === undefined
      ? messageCommand(base, body, startDelivery(client, replyTurn(request as Input<"startTurn">), messagingOrigin))
      : messageCommand(base, body, {
        kind: "steer", expectedTurnId, ...steerRecovery(client, request as Input<"steerTurn">), ...contact,
        ...("delivery" in request && request.delivery && request.delivery !== "new_turn" && request.delivery !== "steer"
          && { delivery: request.delivery }),
        ...(request.mountCreatedThreads === false && { mountCreatedThreads: false }),
      });
    if (!staged.fingerprints.length) return client.command(command, signal);
    const upload = async () => {
      command.typedInput.resources = await staged.upload(client.resources, client.peer, threadTarget);
    };
    if (!requestId) {
      await upload();
      return client.command(command, signal);
    }
    // The wire hash includes random transfer identities. Recover a verified
    // receipt by stable content before preparing any replacement transfers.
    const record = client.digests.key(command);
    const hash = digest([command.typedInput, staged.fingerprints]);
    return client.digests.run(record, hash, async () => {
      const saved = await client.digests.read(record);
      if (saved) {
        if (saved.hash !== hash) throw new CommandError(E.ERR_CONFLICT);
        const prior = await readReceipt(client, { ...target, id: requestId }, command.tag);
        if (prior) {
          if (saved.native !== Buffer.from(prior.payloadHash).toString("hex")) throw new CommandError(E.ERR_CONFLICT);
          return prior;
        }
      }
      await upload();
      await client.digests.save(record, hash, command);
      return client.command(command, signal);
    });
  }

  protected override nativeTurns(client: Client, _legacy: TurnEngine): TurnEngine {
    return {
      start: request => this.nativeStart(client, structuredClone(request)),
      submit: async input => {
        const request = structuredClone(input);
        const layout = client.fileSession && durableFileLayout(request);
        if (layout) return submitFiles(client, request, layout);
        if (!nativeDurable(request, false)) throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
        const result = await submitDurable(client, request);
        if ("operation" in result) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
        return result;
      },
      get: async request => {
        const result = await recoverDurable(client, request, "turn.start");
        if (result === undefined) return null;
        if (!result) return null;
        if ("operation" in result) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
        return result;
      },
    };
  }

  override async submitSteerRequest(request: Input<"submitSteerRequest">) {
    const client = this.native();
    if (!client) return super.submitSteerRequest(request);
    if (!nativeDurable(request, true)) throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
    const result = await submitDurable(client, request);
    if (!("operation" in result)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result;
  }

  override async getSteerRequest(request: Input<"getSteerRequest">) {
    const client = this.native();
    const result = client && await recoverDurable(client, request, "turn.steer");
    if (!client) return super.getSteerRequest(request);
    if (!result) return null;
    if (!("operation" in result)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result;
  }

  override async replaceQueuedMessage(request: Input<"replaceQueuedMessage">): ReturnType<Backend["replaceQueuedMessage"]> {
    const client = this.native();
    if (!client) return super.replaceQueuedMessage(request);
    const replacement = composerSettings(client, request).messageOrigin;
    if (replacement?.kind !== "agent" || !("sourceThread" in replacement)) throw new CommandError(E.ERR_SCOPE_DENIED);
    const signal = AbortSignal.timeout(60000);
    const sender = this.localId?.();
    const staged = await prepareDesktopTurnInput(request.input.map(item => sender && item.type === "text"
      ? { ...item, text: qualifyThreadUrlsInText(item.text, sender) } : item), this.roots(), signal);
    const target = identity(request);
    const resources = staged.fingerprints.length ? await staged.upload(client.resources, client.peer, target) : undefined;
    try {
      const receipt = await client.command({
        ...admission(client), tag: "queue.edit", target, typedInput: {
          queueEntryId: request.queueEntryId, replacement, input: staged.input, ...(resources && { resources }),
        },
      }, signal);
      if (receipt.tag !== "queue.edit" || receipt.outcome !== "completed" || !receipt.result) {
        throw new Error("Replacement was not confirmed.");
      }
      return { backend: request.backend, threadId: request.threadId, queueStatus: "queued", ...receipt.result };
    } catch (error) {
      await Promise.all(resources?.map(ref => client.transfers.releaseUpload(ref)) ?? []);
      throw error;
    }
  }

  private async nativeStart(client: Client, request: Input<"startTurn">): ReturnType<Backend["startTurn"]> {
    if (!allowsAgentTurnPermissions(request.backend, request)) {
      throw new CommandError(E.ERR_SCOPE_DENIED,
        "Unsupported approval policy or sandbox for this remote turn. Use the thread's access or an authorized execution mode.");
    }
    const contact = request.messageOrigin?.kind === "messaging";
    const result = await this.submitInput(client, request, request.queueEntryId).catch((error: unknown) => {
      throw contact ? contactRefusal(error, true) : error;
    });
    if (contact && result.tag === "turn.start" && result.outcome === "cancelled"
      && result.result && "refusalReason" in result.result) {
      throw new Error(result.result.refusalReason);
    }
    if (contact && result.outcome === "failed") {
      throw new Error("The machine that owns this thread refused the message. Check the thread's access there, then send the message again.");
    }
    if (result.tag !== "turn.start") throw new Error("Turn submission was not confirmed.");
    const decision = messageDecision(result);
    const turnId = "turnId" in decision ? decision.turnId : undefined;
    if (!turnId && decision.kind !== "queued") throw new Error("Turn submission was not confirmed.");
    if (contact && decision.kind === "queued" && result.target.refusalReason) {
      client.watchContactQueue(result);
    }
    return { backend: request.backend, threadId: request.threadId, turnId: turnId ?? "",
      queueStatus: turnId ? "started" : "queued", queueEntryId: result.queueEntryId };
  }

  override async steerTurn(request: Input<"steerTurn"> & { messageOrigin?: AppServerThreadMessageOrigin }): ReturnType<Backend["steerTurn"]> {
    const client = this.native();
    if (!client) return super.steerTurn(request);
    request = structuredClone(request);
    const result = await this.submitInput(client, request, request.requestId, request.expectedTurnId).catch((error: unknown) => {
      throw request.messageOrigin?.kind === "messaging" ? contactRefusal(error, false) : error;
    });
    if (result.tag !== "turn.steer" || !result.result?.turnId) throw new Error("Steer was not confirmed.");
    const { action, ...decision } = result.result;
    const target = { backend: request.backend, threadId: request.threadId };
    if (action && !request.fallback) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { ...target, ...decision, ...(action && request.fallback && { scheduledAction: {
      ...request.fallback, ...target, ...action, kind: "turn" as const, origin: "desktop" as const,
      turn: { ...request.fallback.turn, steerFallbackInputSource: "federation" as const },
    } }) };
  }

  override async interruptTurn(request: Input<"interruptTurn">) {
    const client = this.native();
    if (!client) return super.interruptTurn(request);
    const result = await client.command({
      ...admission(client), tag: "turn.interrupt", target: identity(request), typedInput: { expectedTurnId: request.turnId },
    });
    if (result.outcome !== "completed") throw new Error("Interrupt was not confirmed.");
    return { backend: request.backend, threadId: request.threadId, turnId: request.turnId };
  }

  override async listModelSettingsRecents(request: Input<"listModelSettingsRecents">) {
    const client = this.native();
    if (!client) return super.listModelSettingsRecents(request);
    const result = await client.read({ tag: "model.recents", selector: { recentScope: request.scope } });
    return { recents: result.settings ?? unsupported() };
  }

  override async getNavigationQueryPage(...args: Parameters<Backend["getNavigationQueryPage"]>) {
    return super.getNavigationQueryPage(...args);
  }

  override async getProjectPage(...args: Parameters<Backend["getProjectPage"]>) {
    const client = this.native();
    if (!client) return super.getProjectPage(...args);
    return new Pwf3DesktopNavigation(client.navigation, client.peer, args[1]).projects(args[0]);
  }

  override async lookupArchivedThreads(...args: Parameters<Backend["lookupArchivedThreads"]>) {
    const client = this.native();
    if (!client) return super.lookupArchivedThreads(...args);
    return new Pwf3DesktopNavigation(client.navigation, client.peer, args[1]).archived(args[0]);
  }

  override async getNavigationLaunchpadConfig(...args: Parameters<Backend["getNavigationLaunchpadConfig"]>) {
    const client = this.native();
    if (!client) return super.getNavigationLaunchpadConfig(...args);
    const [request] = args;
    const res = await client.read({
      tag: "navigation.launchpad",
      selector: omitUndefinedFields({ directoryKey: request?.directoryKey, knownRevision: request?.knownRevision, configuration: true as const }),
    });
    if (!res.configuration) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return omitUndefinedFields({ protocol: 2 as const, revision: res.revision, directoryKey: res.directoryKey,
      unchanged: res.unchanged, ...res.configuration });
  }

  override async searchFederatedThreads(...args: Parameters<Backend["searchFederatedThreads"]>) {
    const client = this.native();
    if (!client) return super.searchFederatedThreads(...args);
    const [request] = args;
    const res = await client.read({
      tag: "search.metadata",
      selector: omitUndefinedFields({
        ...(client.threadsVersion >= 5 && { rankedMetadata: true as const }),
        query: request.query,
        limit: Number.isFinite(request.limit) ? Math.max(1, Math.min(200, Math.floor(request.limit))) : 50,
        backend: request.backend === "all" ? undefined : request.backend,
        includeArchived: request.includeArchived,
        projectKeys: request.projectKeys,
        threadFilter: request.threadFilter,
        updatedAfter: request.updatedAfter === undefined ? undefined : BigInt(request.updatedAfter),
        updatedBefore: request.updatedBefore === undefined ? undefined : BigInt(request.updatedBefore),
      }),
    }, fleetSignal(args[1], 30000));
    if (client.threadsVersion >= 5 && !res.matches) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    const threads = res.matches ?? res.threads.map(item => {
      if (!isAppServerBackendKind(item.backend)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
      return {
        titleSource: "derived" as const, linkedDirectories: [], updatedAt: Number(item.updatedAtMs),
        ...item.navigation?.fields, id: item.threadId, source: item.backend, title: item.title,
      };
    });
    return { threads, totalCount: res.totalCount, truncated: res.truncated };
  }

  override async searchNavigationThreads(...args: Parameters<Backend["searchNavigationThreads"]>) {
    const client = this.native();
    if (!client) return super.searchNavigationThreads(...args);
    const [request] = args;
    const res = await client.read({
      tag: "search.metadata",
      selector: { query: request.query, jump: true, limit: Math.max(1, Math.min(50, request.limit ?? 8)) },
    }, fleetSignal(args[1], 30000));
    return res.jumpResults ?? unsupported();
  }

  override async listThreads(...args: Parameters<Backend["listThreads"]>) {
    const client = this.native();
    if (!client) return super.listThreads(...args);
    // RFC 8.9 retires unbounded inventory. A single lens page cannot
    // represent a complete thread list.
    return unsupported();
  }

  override async resolveThread(...args: Parameters<Backend["resolveThread"]>) {
    const client = this.native();
    if (!client) return super.resolveThread(...args);
    const [request, options] = args;
    const deadline = options?.deadlineAt ?? Date.now() + 10000;
    const signal = options?.signal ?? AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const detail = await new Pwf3DesktopNavigation(client.navigation, client.peer, { ...options, deadlineAt: deadline, signal })
      .selected({ protocol: 2, ref: { backend: request.backend ?? "codex", threadId: request.threadId }, includeWorkspaceConfiguration: true });
    return detail.thread ? { thread: detail.thread } : {};
  }

  override async readTranscriptImage(request: Input<"readTranscriptImage">) {
    const client = this.native();
    if (!client) return super.readTranscriptImage(request);
    const { ref, bytes, media } = await client.transfers.retained(omitUndefinedFields({ kind: "image" as const, url: request.url, preview: request.preview }));
    if (media?.kind !== "image" || !MCP_RESOURCE_IMAGE_MIME_TYPES.has(ref.mediaType)) unsupported();
    return { dataBase64: Buffer.from(bytes).toString("base64"), mimeType: ref.mediaType, ...(media.preview && { preview: true as const }) };
  }

  override async readTranscriptAudio(request: Input<"readTranscriptAudio">) {
    const client = this.native();
    if (!client) return super.readTranscriptAudio(request);
    const { ref, bytes } = await client.transfers.retained({ url: request.path, kind: "audio" });
    if (!/^audio\/[a-z0-9.+-]+$/i.test(ref.mediaType)) unsupported();
    return "data:" + ref.mediaType + ";base64," + Buffer.from(bytes).toString("base64");
  }

  override async renderTranscriptPdfCover(request: Input<"renderTranscriptPdfCover">) {
    const client = this.native();
    if (!client) return super.renderTranscriptPdfCover(request);
    const { ref, bytes, media } = await client.transfers.retained({ url: request.path, kind: "pdfCover" });
    if (media?.kind !== "pdfCover" || !MCP_RESOURCE_IMAGE_MIME_TYPES.has(ref.mediaType)) unsupported();
    const { width, height, pageCount } = media;
    return { width, height, pageCount, dataUrl: "data:" + ref.mediaType + ";base64," + Buffer.from(bytes).toString("base64") };
  }

  override async readTranscriptPdf(request: Input<"readTranscriptPdf">, options?: Parameters<Backend["readTranscriptPdf"]>[1]) {
    const client = this.native();
    if (!client) return super.readTranscriptPdf(request, options);
    const { offset = 0, maxBytes } = request;
    const { ref, bytes, media } = await client.transfers.retained(omitUndefinedFields({
      url: request.path, kind: "pdf" as const, offset, maxBytes,
    }), options?.signal);
    if (media?.kind !== "pdf" || ref.mediaType !== "application/pdf" || media.offset !== offset || !bytes.length
      || offset + bytes.length > media.totalBytes || (maxBytes && bytes.length > maxBytes)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { dataBase64: Buffer.from(bytes).toString("base64"), offset, bytesRead: bytes.length,
      totalBytes: media.totalBytes, ...(media.fileVersion && { fileVersion: media.fileVersion }) };
  }

  override async cancelThreadContentSearch(request: Input<"cancelThreadContentSearch">) {
    const controller = this.searches.get(request.searchId);
    if (controller) controller.abort();
    else if (!this.native()) await super.cancelThreadContentSearch(request);
  }

  override async searchThreadContent(...args: Parameters<Backend["searchThreadContent"]>): Promise<ThreadSearchResponse> {
    const client = this.native();
    if (!client) return super.searchThreadContent(...args);
    const [{ request, searchId }, options] = args;
    const { machines: _local, ...filters } = request.filters ?? {};
    const input = omitUndefinedFields({
      ...request, query: request.query ?? "", filters, limit: normalizeThreadSearchLimit(request.limit),
    });
    const results: ThreadSearchResponse["results"] = [];
    const deadline = options?.deadlineAt ?? Date.now() + 30000;
    const remaining = () => Math.max(1, deadline - Date.now());
    const task = new AbortController();
    const signal = AbortSignal.any([task.signal, AbortSignal.timeout(remaining()), ...(options?.signal ? [options.signal] : [])]);
    this.searches.get(searchId)?.abort();
    this.searches.set(searchId, task);
    try {
      const summary = unwrap(await client.history.callThreads(input, remaining(), signal, hit => {
        results.push(omitUndefinedFields({
          ...hit, score: Number(hit.score), matchReasons: hit.matchReasons.map(reason => ({
            ...reason, weight: reason.weight === undefined ? undefined : Number(reason.weight),
          })),
        }));
      }));
      const { count: _count, filters: { backend, ...rest }, ...metadata } = summary;
      if (backend !== undefined && backend !== "all" && !isAppServerBackendKind(backend)) throw new CommandError(E.ERR_INVALID_REQUEST);
      return omitUndefinedFields({ ...metadata, filters: { ...rest, backend: backend || undefined }, results, backend: backend || "all" });
    } finally {
      if (this.searches.get(searchId) === task) this.searches.delete(searchId);
    }
  }

  override async releaseNavigationAttentionView(request: Input<"releaseNavigationAttentionView">) {
    const client = this.native();
    if (!client) return super.releaseNavigationAttentionView(request);
    await confirmed(client, { ...admission(client), tag: "attention.release", target: { owner: client.peer },
      typedInput: { lease: request.viewId } });
  }

  override async markNavigationDirectorySeen(request: Input<"markNavigationDirectorySeen">) {
    const client = this.native();
    if (!client) return super.markNavigationDirectorySeen(request);
    return placed(client, {
      ...admission(client), tag: "directory.seen", target: { dirId: request.directoryKey },
      typedInput: { revision: emptyRev(), placementInput: omitUndefinedFields({ displayedMembershipRevision: request.displayedMembershipRevision }) },
    });
  }

  override async removeNavigationDirectory(request: Input<"removeNavigationDirectory">) {
    const client = this.native();
    if (!client) return super.removeNavigationDirectory(request);
    return placed(client, {
      ...admission(client), tag: request.archiveThreads ? "directory.archive" : "directory.remove", target: { dirId: request.directoryKey },
      typedInput: { revision: emptyRev(), placementInput: omitUndefinedFields({ displayedMembershipRevision: request.displayedMembershipRevision }) },
    });
  }

  override async resolveThreadAdmissionState(request: Input<"resolveThreadAdmissionState">) {
    const client = this.native();
    if (!client) return super.resolveThreadAdmissionState(request);
    const res = await client.read({ tag: "thread.admission", selector: { ...identity(request), ownerAdmission: true } });
    const { pendingRequest, ...state } = res.admissionState ?? unsupported();
    if (!pendingRequest) return state;
    const { nullTurn, ...params } = pendingRequest.params;
    return { ...state, pendingRequest: { method: pendingRequest.method, params: { ...params, ...(nullTurn && { turnId: null }) } } };
  }

  override async listSkills(request?: Input<"listSkills">) {
    const client = this.native();
    if (!client) return super.listSkills(request);
    const { backend = "codex", threadId, cwd, cwds, catalog, refresh } = request ?? {};
    const result = await client.read({ tag: "thread.skills", selector: {
      thread: { backend, threadId: threadId ?? "catalog" }, skillRequest: omitUndefinedFields({ threadId, cwd, cwds, refresh, catalog }),
    } });
    return result.skillListing ?? unsupported();
  }

  override async listBackends(request?: Input<"listBackends">) {
    const client = this.native();
    if (!client) return super.listBackends(request);
    const {
      refreshRateLimits,
      refreshAntigravityQuota,
      includeUnavailable,
      refreshModels,
      discoveryIntent,
    } = request ?? {};
    const res = await client.read({
      tag: "thread.backends",
      selector: {
        providerQuery: omitUndefinedFields({
          refreshRateLimits,
          ...(refreshAntigravityQuota === true ? { refreshAntigravityQuota: true as const } : {}),
          includeUnavailable,
          refreshModels,
          discoveryIntent,
        }),
      },
    });
    const providers = res.providers ?? unsupported();
    if (client.threadsVersion < PWF3_REVIEW_CONTINUATION_VERSION) return providers;
    // Stamp only the viewer's copy. A catalog can outlive a route, so the
    // command path checks the live client again before sending anything.
    return { ...providers, backends: providers.backends.map(backend => ({
      ...backend, capabilities: { ...backend.capabilities, reviewContinuationOwner: client.peer },
    })) };
  }

  override async readUsageActivity(request: Input<"readUsageActivity">) {
    const client = this.native();
    if (!client) return super.readUsageActivity(request);
    const { from, to, includeAccountTokenUsage, includeTimeline } = request;
    const { report } = await client.read({ tag: "usage.activity", selector: {
      thread: { backend: "codex", threadId: client.peer }, window: {
        ...omitUndefinedFields({ from, to, includeAccountTokenUsage }),
        ...(includeTimeline && client.threadsVersion >= PWF3_USAGE_TIMELINE_VERSION && { includeTimeline: true as const }),
      },
    } });
    return report ?? unsupported();
  }

  override async readThreadFamilyPricing(request: Input<"readThreadFamilyPricing">) {
    const client = this.native();
    if (!client) return super.readThreadFamilyPricing(request);
    const { includeLineage, lineageOnly, lineageFocus, lineageLimit } = request;
    const { family } = await client.read({ tag: "usage.pricing", selector: {
      ...identity(request), lineage: omitUndefinedFields({ includeLineage, lineageOnly, lineageFocus, lineageLimit }),
    } });
    return family ?? unsupported();
  }

  override async analyzeUsageActivity(request: Input<"analyzeUsageActivity">) {
    const client = this.native();
    if (!client) return super.analyzeUsageActivity(request);
    const { model, modelBackend, turnId, entryLimit, characterLimit } = request;
    const { report } = await client.read({ tag: "usage.analysis", selector: {
      ...identity(request), options: omitUndefinedFields({ model, modelBackend, turnId, entryLimit, characterLimit }),
    } });
    return report ?? unsupported();
  }

  override async inspectTokenMiserOutput(request: Input<"inspectTokenMiserOutput">) {
    const client = this.native();
    if (!client) return super.inspectTokenMiserOutput(request);
    const { text, range } = await client.read({
      tag: "output.inspect",
      selector: { thread: identity(request), outputId: request.objectId, source: request.source, offset: request.offset ?? 0 },
    });
    if (!range) unsupported();
    return range.available ? { ...range, text } : range;
  }

  override async analyzeThreadToolHistory(request: Input<"analyzeThreadToolHistory">) {
    const client = this.native();
    if (!client) return super.analyzeThreadToolHistory(request);
    const { accounting, coverage } = await client.read({
      tag: "tools.history", selector: { thread: identity(request), detail: "analyze" },
    });
    if (!accounting || !coverage) unsupported();
    return { accounting, coverage };
  }

  override async supportsMessagingPdfTools(request: Input<"supportsMessagingPdfTools">) {
    const client = this.native();
    if (!client) return super.supportsMessagingPdfTools(request);
    const res = await client.read({ tag: "messaging.pdf", selector: { platform: request.backend, channelId: request.threadId } });
    return res.enabled;
  }

  override async markThreadSeen(request: Input<"markThreadSeen">) {
    const client = this.native();
    if (!client) return super.markThreadSeen(request);
    const target = { backend: request.backend ?? "codex", threadId: request.threadId };
    return placed(client, {
      ...admission(client), tag: "thread.seen", target,
      typedInput: { seq: BigInt(request.seenUpdatedAt ?? 0),
        placementInput: omitUndefinedFields({ seenAt: request.seenAt, keepWatermark: request.seenUpdatedAt === undefined }) },
    });
  }

  override async archiveThread(request: Input<"archiveThread">) {
    const client = this.native();
    if (!client) return super.archiveThread(request);
    const { backend, threadId, expectedParent, backgroundCleanup, acceptsRefusal } = request;
    return placed(client, {
      ...admission(client), tag: "thread.archive", target: { backend, threadId },
      typedInput: { revision: emptyRev(), placementInput: omitUndefinedFields({
        acceptsRefusal, backgroundCleanup, expectedParent: expectedParent === null ? false as const : expectedParent,
      }) },
    });
  }

  override async restoreThread(request: Input<"restoreThread">) {
    const client = this.native();
    if (!client) return super.restoreThread(request);
    const { backend, threadId, expectedArchivedAt } = request;
    if (expectedArchivedAt !== undefined) return placed(client, {
      ...admission(client), tag: "thread.undoArchive", target: { backend, threadId },
      typedInput: { requestId: String(expectedArchivedAt), placementInput: { expectedArchivedAt } },
    });
    return placed(client, {
      ...admission(client), tag: "thread.restore", target: { backend, threadId },
      typedInput: { revision: emptyRev(), placementInput: {} },
    });
  }

  override async setThreadLock(request: Input<"setThreadLock">) {
    const client = this.native();
    if (!client) return super.setThreadLock(request);
    return placed(client, {
      ...admission(client), tag: "thread.lock", target: { backend: request.backend ?? "codex", threadId: request.threadId },
      typedInput: { enabled: request.locked, placementInput: omitUndefinedFields({ note: request.note }) },
    });
  }

  override async setThreadSettledV1(request: Input<"setThreadSettledV1">) {
    const client = this.native();
    if (!client) return super.setThreadSettledV1(request);
    return placed(client, {
      ...admission(client), tag: "thread.settle", target: { backend: request.backend ?? "codex", threadId: request.threadId },
      typedInput: { enabled: request.settled, placementInput: omitUndefinedFields({ seenUpdatedAt: request.seenUpdatedAt }) },
    });
  }

  override async settleDirectoryUnpinnedV1(request: Input<"settleDirectoryUnpinnedV1">) {
    const client = this.native();
    if (!client) return super.settleDirectoryUnpinnedV1(request);
    return placed(client, {
      ...admission(client), tag: "directory.settle", target: { dirId: request.directoryKey },
      typedInput: { revision: emptyRev(), placementInput: omitUndefinedFields({ threads: request.threads }) },
    });
  }

  override async setThreadSnoozeV1(request: Input<"setThreadSnoozeV1">) {
    const client = this.native();
    if (!client) return super.setThreadSnoozeV1(request);
    return placed(client, {
      ...admission(client), tag: "thread.snooze", target: { backend: request.backend ?? "codex", threadId: request.threadId },
      typedInput: { until: BigInt(request.snoozedUntil ?? 0), placementInput: true },
    });
  }

  override async undoThreadPlacementV1(tokens: Input<"undoThreadPlacementV1">) {
    const client = this.native();
    if (!client) return super.undoThreadPlacementV1(tokens);
    if (!tokens.length) throw new CommandError(E.ERR_INVALID_REQUEST);
    return placed(client, {
      ...admission(client), tag: "thread.undoPlacement", target: { backend: "codex", threadId: tokens[0] },
      typedInput: { requestId: tokens[0], placementInput: { tokens } },
    });
  }

  override async reorderThreadPins(request: Input<"reorderThreadPins">) {
    const client = this.native();
    if (!client) return super.reorderThreadPins(request);
    if (!!request.move === !!request.threadKeys) throw new CommandError(E.ERR_INVALID_REQUEST);
    const { entries } = await placed(client, {
      ...admission(client), tag: "thread.reorderPins", target: { kind: "project", projectKey: "global" },
      typedInput: { threads: [], revision: emptyRev(),
        placementInput: request.move ? { move: request.move } : { threadKeys: request.threadKeys! } },
    });
    return { pinnedRanks: Object.fromEntries(entries.map(({ key, rank }) => [key, rank])) };
  }

  override async setDirectoryPin(request: Input<"setDirectoryPin">) {
    const client = this.native();
    if (!client) return super.setDirectoryPin(request);
    return placed(client, {
      ...admission(client), tag: "directory.pin", target: { dirId: request.directoryKey },
      typedInput: { enabled: request.pinned ?? request.pinnedRank != null,
        placementInput: request.pinnedRank ? { rank: request.pinnedRank } : {} },
    });
  }

  override async reorderDirectoryPins(request: Input<"reorderDirectoryPins">) {
    const client = this.native();
    if (!client) return super.reorderDirectoryPins(request);
    if (!!request.move === !!request.directoryKeys) throw new CommandError(E.ERR_INVALID_REQUEST);
    const { entries } = await placed(client, {
      ...admission(client), tag: "directory.reorderPins", target: { owner: client.peer },
      typedInput: { dirs: request.directoryKeys ?? [], revision: emptyRev(), placementInput: request.move ? { move: request.move } : {} },
    });
    return { pinnedRanks: Object.fromEntries(entries.map(({ key, rank }) => [key, rank])) };
  }

  override async mountRemoteChild(request: Input<"mountRemoteChild">) {
    const client = this.native();
    if (!client) return super.mountRemoteChild(request);
    const { ref, summary, instanceLabel } = request;
    if (ref.target.scope !== "remote" || !summary.parentThreadId) throw new CommandError(E.ERR_INVALID_REQUEST);
    const receipt = await confirmed(client, {
      ...admission(client), tag: "thread.mount",
      target: { backend: summary.parentThreadBackend ?? ref.backend, threadId: summary.parentThreadId },
      typedInput: { owner: ref.target.instanceId, child: identity(ref), mount: { summary: projectChildSummary(summary), instanceLabel } },
    });
    if (receipt.tag !== "thread.mount" || !receipt.result?.mounted) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { mounted: true as const };
  }

  override async setThreadParent(request: Input<"setThreadParent">) {
    const client = this.native();
    if (!client) return super.setThreadParent(request);
    const { threadId, backend = "codex", federationTarget: _target, ...change } = request;
    const receipt = await confirmed(client, { ...admission(client), tag: "thread.parent", target: { backend, threadId },
      typedInput: { groupAction: omitUndefinedFields({ operation: "set" as const, ...change }) } });
    if (receipt.tag !== "thread.parent" || !receipt.result?.parentReply || !("assignment" in receipt.result.parentReply)) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.parentReply.assignment;
  }

  override async mutateThreadParentV1(request: Input<"mutateThreadParentV1">) {
    const client = this.native();
    if (!client) return super.mutateThreadParentV1(request);
    const { backend, threadId, ...change } = request;
    const receipt = await confirmed(client, { ...admission(client), tag: "thread.parent", target: { backend, threadId },
      typedInput: { groupAction: omitUndefinedFields({ operation: "validate" as const, ...change }) } });
    if (receipt.tag !== "thread.parent" || !receipt.result?.parentReply || !("inspection" in receipt.result.parentReply)) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.parentReply.inspection;
  }

  override async updateSubthreadOrder(request: Input<"updateSubthreadOrder">) {
    const client = this.native();
    if (!client) return super.updateSubthreadOrder(request);
    const { parentThreadId, backend = "codex", federationTarget: _target, ...edit } = request;
    const promotion = edit.archivePromotion;
    const groupAction = !promotion ? edit : { archivePromotion: {
      ...promotion, parentSummary: promotion.parentSummary && projectChildSummary(promotion.parentSummary),
      children: promotion.children.map(child => ({ ...child, summary: projectChildSummary(child.summary) })),
    } };
    const receipt = await confirmed(client, { ...admission(client), tag: "thread.order",
      target: { backend, threadId: parentThreadId }, typedInput: { groupAction: omitUndefinedFields(groupAction) } });
    if (receipt.tag !== "thread.order" || !receipt.result?.ordered) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.ordered;
  }

  override async setSubthreadsCollapsed(request: Input<"setSubthreadsCollapsed">) {
    const client = this.native();
    if (!client) return super.setSubthreadsCollapsed(request);
    const target = { backend: request.backend ?? "codex", threadId: request.parentThreadId };
    const receipt = await confirmed(client, { ...admission(client), tag: "thread.collapse", target,
      typedInput: { enabled: request.collapsed, collapseDetails: true } });
    if (receipt.tag !== "thread.collapse" || !receipt.result?.collapseResult) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.collapseResult;
  }

  override async manageThreadDependencies(request: Input<"manageThreadDependencies">) {
    const client = this.native();
    if (!client) return super.manageThreadDependencies(request);
    const { federationTarget: _target, ...fields } = request;
    if (fields.action === "rearm_compaction") unsupported();
    if (fields.action === "list" || fields.action === "active" || fields.action === "read_turn") {
      const selection = dependencySelection.parse(omitUndefinedFields(fields), "encode", []).value;
      const scope_params = encodeValue(collections[Id.THREAD_DEPENDENCIES].scope, {
        kind: "feed", feedId: "registrations", dependencySelection: selection,
      });
      const dependencies: Infer<typeof dependency>[] = [];
      const signal = AbortSignal.timeout(15000);
      let cursor: Uint8Array | undefined;
      let metadata: Infer<typeof dependencyMetadata>;
      const seen = new Set<string>();
      do {
        const page = unwrap(await client.navigation.read({ collection_id: Id.THREAD_DEPENDENCIES,
          scope_params, page_limit: 200, ...(cursor && { cursor }) }, 15000, signal));
        if (page.kind !== "Page" || !page.metadata) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
        metadata = decodeValue(dependencyMetadata, page.metadata);
        for (const raw of page.items) {
          const item = decodeValue(dependency, raw);
          if (seen.has(item.id)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
          seen.add(item.id);
          dependencies.push(item);
        }
        cursor = page.next_cursor;
        if (cursor && !page.items.length) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
      } while (cursor);
      return { dependencies, ...metadata };
    }
    const { backend = "codex", threadId, ...operation } = fields;
    if (!threadId) unsupported();
    const receipt = await confirmed(client, { ...admission(client), tag: "dependency.write", target: { backend, threadId },
      typedInput: { dependencyMutation: dependencyMutation.parse(omitUndefinedFields(operation), "encode", []).value } });
    if (receipt.tag !== "dependency.write" || !receipt.result?.dependencyReply) unsupported();
    return receipt.result.dependencyReply;
  }

  override async listScheduledThreadActions(...args: Parameters<Backend["listScheduledThreadActions"]>) {
    const client = this.native();
    if (!client) return super.listScheduledThreadActions(...args);
    const [request = {}, options] = args;
    const { federationTarget: _, deadlineAt, ...query } = request;
    const deadline = AbortSignal.timeout(Math.max(0, (options?.deadlineAt ?? deadlineAt ?? Date.now() + 15000) - Date.now()));
    return schedulePage(client, omitUndefinedFields(query), options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline);
  }

  override async createScheduledThreadAction(request: Input<"createScheduledThreadAction">) {
    const client = this.native();
    if (request.review) checkReviewOptions(client, request.review);
    if (!client) return super.createScheduledThreadAction(request);
    const { backend, threadId, federationTarget: _, scheduledFor, ...fields } = request;
    const typedInput = commands["schedule.upsert"].input.parse(omitUndefinedFields({
      scheduledAt: BigInt(scheduledFor), target: { kind: "thread", input: "" },
      scheduleWrite: { operation: "create", ...fields, turn: scheduledTurn(client, fields.turn), review: scheduledReviewInput(fields.review) },
    }), "encode", []).value;
    const receipt = await confirmed(client, { ...admission(client), tag: "schedule.upsert", target: { backend, threadId }, typedInput });
    if (receipt.tag !== "schedule.upsert" || !receipt.result) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    const { action } = await readAction(client, receipt.result.actionId);
    if (action.backend !== backend || action.threadId !== threadId) throw new CommandError(E.ERR_CONFLICT);
    return { action };
  }

  override async updateScheduledThreadAction(request: Input<"updateScheduledThreadAction">) {
    const client = this.native();
    if (request.review) checkReviewOptions(client, request.review);
    if (!client) return super.updateScheduledThreadAction(request);
    const { id, federationTarget: _, scheduledFor, ...fields } = structuredClone(request);
    const { target, existing, action } = await readAction(client, id);
    const typedInput = commands["schedule.upsert"].input.parse(omitUndefinedFields({
      existing, scheduledAt: BigInt(scheduledFor ?? action.scheduledFor), target: { kind: "thread", input: "" },
      scheduleWrite: { operation: "update", reschedule: scheduledFor !== undefined, ...fields, turn: scheduledTurn(client, fields.turn), review: scheduledReviewInput(fields.review) },
    }), "encode", []).value;
    const receipt = await confirmed(client, { ...admission(client), tag: "schedule.upsert", target, typedInput });
    if (receipt.tag !== "schedule.upsert" || receipt.result?.actionId !== id) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { action: (await readAction(client, id)).action };
  }

  override async cancelScheduledThreadAction(request: Input<"cancelScheduledThreadAction">) {
    const client = this.native();
    const supportsSteps = client && client.threadsVersion >= PWF3_REVIEW_CONTINUATION_VERSION;
    if (!supportsSteps && typeof request.expectedReviewContinuation === "string") {
      throw new Error("Edit this review on its own computer so you can see its next step.");
    }
    if (!client) return super.cancelScheduledThreadAction({ id: request.id });
    const { target, existing, action } = await readAction(client, request.id);
    if (action.review?.continuationTooLong) throw new Error(REVIEW_STEP_ON_OWNER);
    if (supportsSteps && request.expectedReviewContinuation !== undefined
      && (!action.review || (action.review.continuation ?? null) !== request.expectedReviewContinuation)) {
      return { action, reviewChanged: true as const };
    }
    await confirmed(client, { ...admission(client), tag: "schedule.cancel", target,
      typedInput: { ...existing, ...(supportsSteps && action.review?.continuation && { nextSteps: true as const }) } });
    return { action: (await readAction(client, existing.actionId)).action };
  }

  override async sendScheduledThreadActionNow(request: Input<"sendScheduledThreadActionNow">) {
    const client = this.native();
    if (!client) return super.sendScheduledThreadActionNow(request);
    const { target, existing } = await readAction(client, request.id);
    await confirmed(client, { ...admission(client), tag: "schedule.run", target, typedInput: existing });
    return { action: (await readAction(client, existing.actionId)).action };
  }

  override async readQueuedTurn(request: Input<"readQueuedTurn">) {
    const client = this.native();
    if (!client) return super.readQueuedTurn(request);
    return new Pwf3DesktopNavigation(client.navigation, client.peer).queueEntry(request);
  }

  override async cancelQueuedTurn(request: Input<"cancelQueuedTurn">): ReturnType<Backend["cancelQueuedTurn"]> {
    const client = this.native();
    if (!client) return super.cancelQueuedTurn(request);
    const { queueEntryId } = request;
    const { waiting, admitted } = await client.read({ tag: "queue.lookup", selector: { queueEntryId } });
    if (admitted) return { queueEntryId, cancelled: false, disposition: "already_admitted", ...admitted };
    if (!waiting) return { queueEntryId, cancelled: false, disposition: "not_found" };
    const receipt = await confirmed(client, {
      ...admission(client), tag: "queue.cancel", target: waiting.thread,
      typedInput: { queueEntryId, expectedRevision: waiting.revision, queueOptions: omitUndefinedFields({ expectedContentHash: request.expectedContentHash }) },
    });
    if (receipt.tag !== "queue.cancel" || receipt.result?.queueResult?.queueEntryId !== queueEntryId) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.queueResult;
  }

  override async releaseQueuedTurn(request: Input<"releaseQueuedTurn">): ReturnType<Backend["releaseQueuedTurn"]> {
    const client = this.native();
    if (!client) return super.releaseQueuedTurn(request);
    const { queueEntryId } = request;
    const { waiting } = await client.read({ tag: "queue.lookup", selector: { queueEntryId } });
    if (!waiting) return { queueEntryId, disposition: "not_found" };
    const receipt = await confirmed(client, {
      ...admission(client), tag: "queue.release", target: waiting.thread,
      typedInput: { queueEntryId, expectedRevision: waiting.revision, queueOptions: true },
    });
    if (receipt.tag !== "queue.release" || receipt.result?.queueResult?.queueEntryId !== queueEntryId) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.queueResult;
  }

  override async moveQueuedTurn(request: Input<"moveQueuedTurn">): ReturnType<Backend["moveQueuedTurn"]> {
    const client = this.native();
    if (!client) return super.moveQueuedTurn(request);
    const { queueEntryId } = request;
    const { waiting } = await client.read({ tag: "queue.lookup", selector: { queueEntryId } });
    if (!waiting) return { queueEntryId, disposition: "not_found" };
    const receipt = await confirmed(client, {
      ...admission(client), tag: "queue.reorder", target: waiting.thread,
      typedInput: { queueEntryId, expectedRevision: waiting.revision, position: 0, queueOptions: omitUndefinedFields({ beforeQueueEntryId: request.beforeQueueEntryId }) },
    });
    if (receipt.tag !== "queue.reorder" || receipt.result?.queueResult?.queueEntryId !== queueEntryId) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.queueResult;
  }

  override async setQueuedTurnPaused(request: Input<"setQueuedTurnPaused">): ReturnType<Backend["setQueuedTurnPaused"]> {
    const client = this.native();
    if (!client) return super.setQueuedTurnPaused(request);
    const { queueEntryId } = request;
    const { waiting } = await client.read({ tag: "queue.lookup", selector: { queueEntryId } });
    if (!waiting) return { queueEntryId, disposition: "not_found" };
    const receipt = await confirmed(client, {
      ...admission(client), tag: "queue.pause", target: waiting.thread,
      typedInput: { queueEntryId, expectedRevision: waiting.revision, paused: request.paused, queueOptions: true },
    });
    if (receipt.tag !== "queue.pause" || receipt.result?.queueResult?.queueEntryId !== queueEntryId) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.queueResult;
  }

  override async controlThreadTurnRecovery(request: Input<"controlThreadTurnRecovery">) {
    const client = this.native();
    if (!client) return super.controlThreadTurnRecovery(request);
    const target = identity(request);
    const expectedTurnId = (await client.read({ tag: "turn.active", selector: target })).turnId ?? "idle";
    const result = await confirmed(client, request.action === "retry-now" ? {
      ...admission(client), tag: "turn.restart", target, typedInput: { expectedTurnId, recoverNow: true },
    } : {
      ...admission(client), tag: "turn.recover", target,
      typedInput: { expectedTurnId, action: request.action === "arm" ? "resume" : "abandon", recoveryAction: request.action },
    });
    if ((result.tag !== "turn.restart" && result.tag !== "turn.recover") || !result.result?.recoveryResult) unsupported();
    const recovery = result.result.recoveryResult;
    return { ...recovery, status: recovery.status ?? null };
  }

  override async startReview(request: Input<"startReview">) {
    const client = this.native();
    checkReviewOptions(client, request);
    if (!client) return super.startReview(request);
    const thread = identity(request);
    const expectedTurnId = (await client.read({ tag: "turn.active", selector: thread })).turnId ?? "idle";
    const { target, messagingSource, afterReview, runMode, delivery, cwd, reviewBackend, model, serviceTier, reasoningEffort, fastMode } = request;
    // Review snapshots are always captured by the owner.
    const reviewOptions = omitUndefinedFields({
      target: target.type === "pullRequest" ? { type: target.type, url: target.url }
        : target.type === "pullRequests" ? { type: target.type, pullRequests: target.pullRequests.map(({ url }) => ({ url })) }
          : target.type === "commit" ? { ...target, title: target.title ?? undefined } : target,
      afterReview, runMode, delivery, cwd, reviewBackend, model, serviceTier, reasoningEffort, fastMode,
      continuation: request.continuation,
    });
    const base = { ...admission(client), target: thread };
    const instructions = target.type === "custom" ? target.instructions : "";
    const common = { expectedTurnId, reviewOptions };
    let command: Dispatch;
    if (messagingSource) {
      command = { ...base, tag: "review.messaging", typedInput: {
        ...common, destination: { platform: messagingSource.ownerId, channelId: messagingSource.requestId },
        reviewSource: omitUndefinedFields(messagingSource),
      } };
    } else if (runMode === "claude-code-review" || target.type === "pullRequests" || target.type === "branch" || target.type === "path") {
      command = { ...base, tag: "review.extended", typedInput: { ...common, instructions, scope: target.type } };
    } else if (target.type === "pullRequest") {
      const url = new URL(target.url);
      const [number, marker, ...repository] = url.pathname.split("/").filter(Boolean).reverse();
      if (!["pull", "merge_requests"].includes(marker) || !repository.length) throw new CommandError(E.ERR_INVALID_REQUEST);
      const pull = { repository: repository.reverse().join("/"), pr: Number(number) };
      command = { ...base, tag: "review.pr", typedInput: { ...common, pull } };
    } else {
      command = { ...base, tag: "review.start", typedInput: { ...common, instructions } };
    }
    const receipt = await confirmed(client, command);
    if (!receipt.result || !("reviewResult" in receipt.result) || !receipt.result.reviewResult) unsupported();
    return receipt.result.reviewResult;
  }

  override async compactThread(request: Input<"compactThread">) {
    const client = this.native();
    if (!client) return super.compactThread(request);
    const target = identity(request);
    const expectedTurnId = (await client.read({ tag: "turn.active", selector: target })).turnId ?? "idle";
    const receipt = await confirmed(client, {
      ...admission(client), tag: "thread.compact", target, typedInput: { expectedTurnId, compactDetails: true },
    });
    if (receipt.tag !== "thread.compact" || !receipt.result?.compactResult) unsupported();
    return receipt.result.compactResult;
  }

  override async previewThreadRewind(request: Input<"previewThreadRewind">) {
    const client = this.native();
    if (!client) return super.previewThreadRewind(request);
    const { backend, threadId, target } = request;
    const result = await client.read({ tag: "rewind.preview", selector: {
      thread: { backend, threadId }, turnId: target.turnId ?? target.messageId, promptTarget: omitUndefinedFields(target),
    } });
    if (!result.rewindPreview) unsupported();
    return { backend, threadId, target, ...result.rewindPreview };
  }

  override async rewindThread(request: Input<"rewindThread">) {
    const client = this.native();
    if (!client) return super.rewindThread(request);
    const { backend, threadId, target, mode, removedTurnCount } = request;
    const thread = { backend, threadId };
    const expectedTurnId = (await client.read({ tag: "turn.active", selector: thread })).turnId ?? "idle";
    const receipt = await confirmed(client, {
      ...admission(client), tag: "thread.rewind", target: thread,
      typedInput: { expectedTurnId, toTurnId: target.turnId ?? target.messageId,
        rewindRequest: omitUndefinedFields({ target, mode, removedTurnCount }) },
    });
    if (receipt.tag !== "thread.rewind" || !receipt.result?.rewindResult) unsupported();
    const { logged, ...result } = receipt.result.rewindResult;
    return { ...thread, target, mode, ...result, ...(logged && { rewindId: receipt.requestId }) };
  }

  override async undoThreadRewind(request: Input<"undoThreadRewind">) {
    const client = this.native();
    if (!client) return super.undoThreadRewind(request);
    const { backend, threadId, rewindId } = request;
    const receipt = await confirmed(client, { ...admission(client), tag: "thread.undoRewind",
      target: { backend, threadId }, typedInput: { requestId: rewindId, undoDetails: true } });
    if (receipt.tag !== "thread.undoRewind" || receipt.result?.undoneAt === undefined) unsupported();
    return { backend, threadId, rewindId, updatedAt: receipt.result.undoneAt };
  }

  override async listMcpConnections() {
    const client = this.native();
    if (!client) return super.listMcpConnections();
    const connections: Awaited<ReturnType<Backend["listMcpConnections"]>>["connections"] = [];
    let cursor: Uint8Array | undefined;
    do {
      const result = await client.read({ tag: "mcp.connections", selector: {
        mcpDetails: true, limit: 20, ...(cursor && { cursor }),
      } });
      if (!result.connectionPage || (!result.connectionPage.length && result.nextCursor)) unsupported();
      connections.push(...result.connectionPage);
      cursor = result.nextCursor;
    } while (cursor);
    return { connections };
  }

  override async readThreadMcpConnections(request: Input<"readThreadMcpConnections">) {
    const client = this.native();
    if (!client) return super.readThreadMcpConnections(request);
    const result = await client.read({ tag: "mcp.threadConnections", selector: { thread: identity(request), mcpDetails: true } });
    return result.mcpSelection ?? unsupported();
  }

  override async setThreadMcpConnections(request: Input<"setThreadMcpConnections">) {
    const client = this.native();
    if (!client) return super.setThreadMcpConnections(request);
    const { connectionIds, providerServersEnabled, reconnectConnectionId } = request;
    const receipt = await confirmed(client, { ...admission(client), tag: "mcp.configure", target: identity(request),
      typedInput: { connections: connectionIds, mcpOptions: omitUndefinedFields({ providerServersEnabled, reconnectConnectionId }) } });
    if (receipt.tag !== "mcp.configure" || !receipt.result?.mcpSelection) unsupported();
    return receipt.result.mcpSelection;
  }

  override async describeThreadMcpConnections(request: Input<"describeThreadMcpConnections">) {
    const client = this.native();
    if (!client) return super.describeThreadMcpConnections(request);
    const result = await client.read({ tag: "mcp.describe", selector: {
      thread: identity(request), mcpDetails: true,
      ...(client.threadsVersion >= PWF3_MCP_AUTHORIZATION_FAILURES_VERSION && { mcpAuthorizationFailures: true as const }),
      ...(client.threadsVersion >= PWF3_MCP_EVENT_DISCOVERY_VERSION && { mcpEventDiscovery: true as const }),
    } });
    if (!result.mcpReport) unsupported();
    return { backend: request.backend, threadId: request.threadId, ...result.mcpReport };
  }

  override async readMcpApp(request: Input<"readMcpApp">) {
    const client = this.native();
    if (!client) return super.readMcpApp(request);
    const { backend, threadId, itemId, turnId } = request;
    const result = await client.read({ tag: "mcp.app", selector: { appId: itemId, invocation: { backend, threadId, itemId, turnId } } });
    return result.mcpDocument ?? unsupported();
  }

  override async callMcpAppTool(request: Input<"callMcpAppTool">) {
    const client = this.native();
    if (!client) return super.callMcpAppTool(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "mcp.call", target: identity(request),
      typedInput: { expectedTurnId: request.turnId, appId: request.binding, tool: request.tool, arguments: [],
        toolCall: { itemId: request.itemId, arguments: request.arguments } } });
    if (receipt.tag !== "mcp.call" || !receipt.result?.toolReply) unsupported();
    return receipt.result.toolReply.result;
  }

  override async listThreadMcpServers(request: Input<"listThreadMcpServers">) {
    const client = this.native();
    if (!client) return super.listThreadMcpServers(request);
    const result = await client.read({ tag: "mcp.servers", selector: {
      thread: identity(request), mcpDetails: omitUndefinedFields({ detail: request.detail }),
    } });
    if (!result.mcpInventory) unsupported();
    return { backend: request.backend, threadId: request.threadId, ...result.mcpInventory };
  }

  override async reloadCodexMcpConfig(request: Input<"reloadCodexMcpConfig">) {
    const client = this.native();
    if (!client) return super.reloadCodexMcpConfig(request);
    const { backend, threadId } = request;
    const target = client.threadsVersion >= 11
      ? { owner: client.peer, viewer: true as const }
      : { owner: client.peer };
    await confirmed(client, { ...admission(client), tag: "admin.reloadMcp", target,
      typedInput: { reloadThread: { backend, threadId } } });
    return { backend, threadId, queued: true as const };
  }

  override async controlActiveTurn(request: Input<"controlActiveTurn">) {
    const client = this.native();
    if (!client) return super.controlActiveTurn(request);
    const target = identity(request);
    const { requestId, operation, expectedTurnId, input, messageOrigin } = structuredClone(request);
    const attributed = messageOrigin && agentOrigin(client, messageOrigin);
    const sender = this.localId?.();
    const qualified = input?.map(item => sender && item.type === "text"
      ? { ...item, text: qualifyThreadUrlsInText(item.text, sender) } : item);
    const texts = qualified?.flatMap(item => item.type === "text" ? [item.text] : []);
    const signal = AbortSignal.timeout(60000);
    const staged = qualified && texts?.length !== qualified.length
      ? await prepareDesktopTurnInput(qualified, this.roots(), signal) : undefined;
    const resources = await staged?.upload(client.resources, client.peer, target);
    try {
      const typedInput = commands["turn.control"].input.parse(omitUndefinedFields({
        operation, requestId, expectedTurnId, texts, messageOrigin: attributed, resources,
      }), "encode", []).value;
      const receipt = await confirmed(client, { ...admission(client), tag: "turn.control", target, typedInput }, signal);
      if (receipt.tag !== "turn.control" || receipt.result?.controlResult?.requestId !== requestId) {
        throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
      }
      return receipt.result.controlResult;
    } catch (error) {
      await Promise.all(resources?.map(ref => client.transfers.releaseUpload(ref)) ?? []);
      throw error;
    }
  }

  override async dismissFailedSubAgents(request: Input<"dismissFailedSubAgents">) {
    const client = this.native();
    if (!client) return super.dismissFailedSubAgents(request);
    const target = identity(request);
    const attempts = structuredClone(request.attempts);
    const expectedTurnId = (await client.read({ tag: "turn.active", selector: target })).turnId ?? "idle";
    const receipt = await confirmed(client, { ...admission(client), tag: "agent.dismissFailed", target, typedInput: { expectedTurnId, attempts } });
    if (receipt.tag !== "agent.dismissFailed" || receipt.result?.dismissedCount === undefined) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { dismissedCount: receipt.result.dismissedCount };
  }

  override async stopSubAgent(request: Input<"stopSubAgent">) {
    const client = this.native();
    if (!client) return super.stopSubAgent(request);
    const { backend, threadId, monitorId } = request;
    const target = { backend, threadId };
    const expectedTurnId = (await client.read({ tag: "turn.active", selector: target })).turnId ?? "idle";
    const receipt = await confirmed(client, { ...admission(client), tag: "agent.stop", target,
      typedInput: { expectedTurnId, agentId: monitorId, stopDetails: true } });
    if (receipt.tag !== "agent.stop" || receipt.result?.stoppedAt === undefined) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { ...target, monitorId, stoppedAt: receipt.result.stoppedAt };
  }

  override async setThreadExecutionMode(request: Input<"setThreadExecutionMode">) {
    const client = this.native();
    if (!client) return super.setThreadExecutionMode(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "execution.set", target: identity(request),
      typedInput: { mode: request.executionMode, modeDetails: true, ...(request.acpMode && { acpMode: request.acpMode }) } });
    if (receipt.tag !== "execution.set" || !receipt.result?.modeResult) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.modeResult;
  }

  override async queueThreadExecutionMode(request: Input<"queueThreadExecutionMode">) {
    const client = this.native();
    if (!client) return super.queueThreadExecutionMode(request);
    const target = identity(request);
    const mode = request.executionMode;
    const expectedTurnId = (await client.read({ tag: "turn.active", selector: target })).turnId ?? "idle";
    const receipt = await confirmed(client, { ...admission(client), tag: "execution.queue", target,
      typedInput: { mode, expectedTurnId, modeDetails: true } });
    if (receipt.tag !== "execution.queue" || !receipt.result?.queuedMode) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.queuedMode;
  }

  override async cancelThreadExecutionModeQueue(request: Input<"cancelThreadExecutionModeQueue">) {
    const client = this.native();
    if (!client) return super.cancelThreadExecutionModeQueue(request);
    const key = admission(client);
    const receipt = await confirmed(client, { ...key, tag: "execution.cancel", target: identity(request),
      typedInput: { requestId: key.requestId, modeDetails: true } });
    if (receipt.tag !== "execution.cancel" || !receipt.result?.modeResult) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.modeResult;
  }

  override async setAcpSessionRuntimeOption(request: Input<"setAcpSessionRuntimeOption">) {
    const client = this.native();
    if (!client) return super.setAcpSessionRuntimeOption(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "runtime.option", target: identity(request),
      typedInput: { name: request.optionId, value: request.value, source: request.source } });
    if (receipt.tag !== "runtime.option" || !receipt.result?.runtimeResult) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.runtimeResult;
  }

  override async accessAgentMemory(request: Input<"accessAgentMemory">) {
    const client = this.native();
    if (!client) return super.accessAgentMemory(request);
    const target = identity(request);
    const op = request.operation;
    if (op.action === "write_index" || op.action === "write_note" || op.action === "delete_note") {
      if (!op.revision) throw new Error("Read the file before saving Agent memory.");
      const text = op.action === "delete_note" ? "" : op.content;
      const receipt = await confirmed(client, { ...admission(client), tag: "agent.writeMemory", target,
        typedInput: { text, revision: revision(op.revision), memoryEdit: op.action === "write_index"
          ? { action: op.action, version: op.revision }
          : { action: op.action, version: op.revision, noteId: op.noteId } } });
      if (receipt.tag !== "agent.writeMemory" || !receipt.result?.memoryVersion) unsupported();
      const { version, exists } = receipt.result.memoryVersion;
      return { content: text, revision: version, exists };
    }
    const result = await client.read({ tag: "agent.memory", selector: { ...target, memoryRead: op } });
    if (!result.memoryResult) unsupported();
    if ("noteIds" in result.memoryResult) return result.memoryResult;
    return { content: result.text, revision: result.memoryResult.version, exists: result.memoryResult.exists };
  }

  override async setThreadAgent(request: Input<"setThreadAgent">) {
    const client = this.native();
    if (!client) return super.setThreadAgent(request);
    const { backend = "codex", threadId, agent } = request;
    const receipt = await confirmed(client, { ...admission(client), tag: "thread.agent", target: { backend, threadId },
      typedInput: { agentId: agent?.name ?? "clear", agentEdit: agent ? omitUndefinedFields(agent) : "clear" } });
    if (receipt.tag !== "thread.agent" || !receipt.result?.designationResult) unsupported();
    return { backend, threadId, ...receipt.result.designationResult };
  }

  override async setThreadModelSettings(request: Input<"setThreadModelSettings">) {
    const client = this.native();
    if (!client) return super.setThreadModelSettings(request);
    const { backend, threadId, federationTarget: _, ...modelOptions } = request;
    const receipt = await confirmed(client, {
      ...admission(client), tag: "thread.model", target: { backend, threadId },
      typedInput: { backend, model: request.model ?? "inherit", modelOptions: omitUndefinedFields(modelOptions) },
    });
    if (receipt.tag !== "thread.model" || !receipt.result?.modelResult) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.modelResult;
  }

  override async submitServerRequest(request: Input<"submitServerRequest">) {
    const client = this.native();
    if (!client) return super.submitServerRequest(request);
    const { turnId, requestId, response, answerImages } = structuredClone(request);
    const target = identity(request);
    const expectedTurnId = turnId ?? (await client.read({ tag: "turn.active", selector: target })).turnId ?? "idle";
    const signal = AbortSignal.timeout(60000);
    const staged = answerImages?.length
      ? await prepareDesktopTurnInput(answerImages.map(item => item.image), this.roots(), signal) : undefined;
    const resources = await staged?.upload(client.resources, client.peer, target);
    const decision = "decision" in response ? response.decision : response.action;
    try {
      const receipt = await confirmed(client, {
        ...admission(client), tag: "approval.decide", target,
        typedInput: { expectedTurnId, requestId, decision: decision === "decline" || decision === "cancel" ? decision : "approve",
          answer: omitUndefinedFields(response), ...(resources && answerImages && {
            screenshots: resources.map((ref, n) => ({ ref, questionId: answerImages[n].questionId })),
          }) },
      }, signal);
      if (receipt.tag !== "approval.decide" || receipt.result?.answered?.requestId !== requestId) {
        throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
      }
      return receipt.result.answered;
    } catch (error) {
      await Promise.all(resources?.map(ref => client.transfers.releaseUpload(ref)) ?? []);
      throw error;
    }
  }

  override async approveGuardianDeniedAction(request: Input<"approveGuardianDeniedAction">) {
    const client = this.native();
    if (!client) return super.approveGuardianDeniedAction(request);
    const { event } = request;
    if (typeof event.id !== "string" || typeof event.turn_id !== "string" || event.status !== "denied") {
      throw new CommandError(E.ERR_INVALID_REQUEST);
    }
    const receipt = await confirmed(client, { ...admission(client), tag: "approval.guardian", target: identity(request),
      typedInput: { expectedTurnId: event.turn_id, requestId: event.id, decision: "approve", event } });
    if (receipt.tag !== "approval.guardian" || receipt.result?.approved === undefined) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { approved: receipt.result.approved };
  }

  override async continueThreadEnvironmentStartup(request: Input<"continueThreadEnvironmentStartup">) {
    const client = this.native();
    if (!client) return super.continueThreadEnvironmentStartup(request);
    const { collaborationMode, ...settings } = request.fallbackTurn ? replyTurn(request.fallbackTurn) : {};
    const { developerInstructions, ...options } = collaborationMode?.settings ?? {};
    const fallbackTurn = request.fallbackTurn && omitUndefinedFields({
      ...settings, ...(collaborationMode && { collaborationMode: {
        mode: collaborationMode.mode, ...(collaborationMode.settings && { settings: {
          ...options, ...(developerInstructions != null && { developerInstructions }),
        } }),
      } }),
      ...(developerInstructions === null && { clearInstructions: true as const }),
      input: request.fallbackTurn.input.map(item => {
        if (item.type !== "text") throw new CommandError(E.ERR_SCOPE_DENIED);
        return { type: item.type, text: item.text };
      }),
    });
    const receipt = await confirmed(client, { ...admission(client), tag: "environment.continue", target: identity(request),
      typedInput: { actionId: "startup", environmentRequest: fallbackTurn ? { fallbackTurn } : {} } });
    if (receipt.tag !== "environment.continue" || !receipt.result?.environmentResult) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    const { scheduledActionId, ...result } = receipt.result.environmentResult;
    return scheduledActionId ? { ...result, scheduledAction: (await readAction(client, scheduledActionId)).action } : result;
  }

  override async acknowledgeThreadEnvironmentFailure(request: Input<"acknowledgeThreadEnvironmentFailure">) {
    const client = this.native();
    if (!client) return super.acknowledgeThreadEnvironmentFailure(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "environment.acknowledge", target: { backend: request.backend ?? "codex", threadId: request.threadId },
      typedInput: { actionId: "failure", environmentRequest: request.acknowledgedAt === undefined ? {} : { acknowledgedAt: request.acknowledgedAt } } });
    if (receipt.tag !== "environment.acknowledge" || !receipt.result?.environmentResult) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.environmentResult;
  }

  override async runCodexEnvironmentAction(request: Input<"runCodexEnvironmentAction">) {
    const client = this.native();
    if (!client) return super.runCodexEnvironmentAction(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "environment.run", target: identity(request),
      typedInput: { actionId: request.actionId, environmentRequest: request.cwd ? { cwd: request.cwd } : {} } });
    if (receipt.tag !== "environment.run" || !receipt.result?.environmentResult) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.environmentResult;
  }

  override async stopCodexEnvironmentAction(request: Input<"stopCodexEnvironmentAction">) {
    const client = this.native();
    if (!client) return super.stopCodexEnvironmentAction(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "environment.stop", target: identity(request),
      typedInput: { actionId: request.runId, environmentRequest: { mode: request.mode } } });
    if (receipt.tag !== "environment.stop" || !receipt.result?.environmentResult) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.environmentResult;
  }

  override async setCodexThreadEnvironment(request: Input<"setCodexThreadEnvironment">) {
    const client = this.native();
    if (!client) return super.setCodexThreadEnvironment(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "environment.set", target: identity(request),
      typedInput: { environmentId: request.environmentId ?? "clear", environmentRequest: {
        clear: request.environmentId === undefined, ...(request.actionId && { actionId: request.actionId }),
      } } });
    if (receipt.tag !== "environment.set" || !receipt.result?.environmentResult) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.environmentResult;
  }

  override async ensureDirectoryLaunchpad(request: Input<"ensureDirectoryLaunchpad">) {
    const client = this.native();
    if (!client) return super.ensureDirectoryLaunchpad(request);
    const { directoryKey, federationTarget: _target, ...ensure } = request;
    const receipt = await confirmed(client, { ...admission(client), tag: "launchpad.ensure",
      target: { dirId: directoryKey }, typedInput: { ensure: omitUndefinedFields(ensure) } });
    if (receipt.tag !== "launchpad.ensure" || !receipt.result?.ensured) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { ...receipt.result.ensured, launchpad: { ...receipt.result.ensured.launchpad, prompt: "" } };
  }

  override async attachDirectoryToThread(request: Input<"attachDirectoryToThread">) {
    const client = this.native();
    if (!client) return super.attachDirectoryToThread(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "directory.attach",
      target: { backend: request.backend ?? "codex", threadId: request.threadId },
      typedInput: { dirId: request.path, attachment: request.preferredBackend ? { preferredBackend: request.preferredBackend } : {} } });
    if (receipt.tag !== "directory.attach" || !receipt.result?.attachedDirectory) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.attachedDirectory;
  }

  override async detachDirectoryFromThread(request: Input<"detachDirectoryFromThread">) {
    const client = this.native();
    if (!client) return super.detachDirectoryFromThread(request);
    const { id, label, kind, path, worktreePath } = request.directory;
    const receipt = await confirmed(client, { ...admission(client), tag: "directory.detach",
      target: { backend: request.backend ?? "codex", threadId: request.threadId },
      typedInput: { dirId: id, detachment: omitUndefinedFields({ id, label, kind, path, worktreePath }) } });
    if (receipt.tag !== "directory.detach" || !receipt.result?.detachedDirectory) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.detachedDirectory;
  }

  override async manageLaunchpadCreation(request: Input<"manageLaunchpadCreation">) {
    const client = this.native();
    if (!client) return super.manageLaunchpadCreation(request);
    const { operationId } = request;
    const status = request.action === "read"
      ? await client.read({ tag: "launchpad.status", selector: { operationId, creationStatus: true } })
      : await confirmed(client, { ...admission(client), tag: "launchpad.manage",
          target: { creationKey: { operationId } }, typedInput: { cancelCreation: true } });
    const response = "creationStatus" in status ? status.creationStatus
      : "tag" in status && status.tag === "launchpad.manage" ? status.result?.creationStatus : undefined;
    if (!response) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    const { operation, cancellationAccepted } = response;
    const result = operation?.result;
    const scheduledAction = result?.scheduledAction;
    return omitUndefinedFields({ cancellationAccepted, operation: operation && { ...operation, result: result && {
      ...result, scheduledAction: scheduledAction && { ...scheduledAction, backend: result.backend, threadId: result.threadId, displayText: "" },
    } } });
  }

  override async listRecentFileReferences() {
    const client = this.native();
    if (!client) return super.listRecentFileReferences();
    const files: { label: string; path: string }[] = [];
    let cursor: Uint8Array | undefined;
    do {
      const result = await client.read({ tag: "files.recent", selector: {
        thread: { backend: "codex", threadId: "recent" }, references: true, ...(cursor && { cursor }),
      } });
      if (!result.recentFiles || (!result.recentFiles.length && result.nextCursor)) unsupported();
      files.push(...result.recentFiles);
      cursor = result.nextCursor;
    } while (cursor);
    return { files };
  }

  override async recordRecentFileReferences(request: Input<"recordRecentFileReferences">) {
    const client = this.native();
    if (!client) return super.recordRecentFileReferences(request);
    await confirmed(client, {
      ...admission(client), tag: "files.record", target: { backend: "codex", threadId: "recent" },
      typedInput: { files: request.paths.map(p => ({ path: p, name: posix.basename(p), length: 0n })) },
    });
  }

  override async readForge(request: Input<"readForge">, options?: Parameters<Backend["readForge"]>[1]) {
    const client = this.native();
    if (!client) return super.readForge(request, options);
    const { backend, threadId, operation } = request;
    validateForgeReadArgs(operation, request.args);
    const { backend: source, threadId: thread, instanceId, ...args } = request.args;
    if (instanceId !== undefined || (source !== undefined && source !== backend) || (thread !== undefined && thread !== threadId)) {
      throw new ForgeReadError("invalid_arguments", "Forge read target does not match the owner thread.");
    }
    const { forgeReply, items, nextCursor } = await client.read({
      tag: "git.forge", selector: { projectKey: threadId, forgeRead: { backend, threadId, operation, args: omitUndefinedFields(args) } },
    }, fleetSignal(options, 60_000));
    if (!forgeReply || items.length || nextCursor !== undefined) throw new ForgeReadError("invalid_response", "Missing forge reply.");
    if ("error" in forgeReply) throw new ForgeReadError(forgeReply.error.code, forgeReply.error.message);
    if (forgeReply.operation !== operation) throw new ForgeReadError("invalid_response", "Unexpected forge operation.");
    switch (forgeReply.operation) {
      case "get_forge_status": {
        const { observations, error } = forgeReply.result;
        return { ...forgeReply.result, error: error ?? null, observations: observations.map(item => ({
          ...item, fetchedAt: item.fetchedAt ?? null, ageMs: item.ageMs ?? null, error: null,
        })) };
      }
      case "read_ci_job_log": {
        const { log } = forgeReply.result;
        return { ...forgeReply.result, log: { ...log, next: log.next ?? null } };
      }
      case "get_commit_checks": {
        const { nextPage, statusesNextPage, checksNextPage } = forgeReply.result;
        return { ...forgeReply.result, nextPage: nextPage ?? null, checksNextPage: checksNextPage ?? null,
          statusesNextPage: statusesNextPage ?? null };
      }
      case "get_ci_run":
      case "list_ci_runs":
      case "list_ci_artifacts":
        return { ...forgeReply.result, nextPage: forgeReply.result.nextPage ?? null };
      default:
        return forgeReply.result;
    }
  }

  override async readThreadPullRequestMergeV1(request: Input<"readThreadPullRequestMergeV1">) {
    const client = this.native();
    if (!client) return super.readThreadPullRequestMergeV1(request);
    const result = await client.read({ tag: "git.preflight", selector: { gitThread: identity(request) } });
    if (!("gitPolicy" in result)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result.gitPolicy;
  }

  override async mergeThreadPullRequestV1(request: Input<"mergeThreadPullRequestV1">) {
    const client = this.native();
    if (!client) return super.mergeThreadPullRequestV1(request);
    if (client.gitVersion() >= PWF3_GIT_WORKSPACE_VERSION && !request.bypassChecks) {
      const git = gitOperations(client, code => new CommandError(code));
      const offer = await git.preflight({ gitThread: identity(request), url: request.url });
      if (!offer.proposal.methods.includes(request.method)) {
        return { ok: false as const, message: "Pull request is not ready for the selected merge method." };
      }
      const receipt = await git.dispatch(git.prepare(offer, request.method, request.rememberMethod));
      if (receipt.state !== "completed" || receipt.outcome !== "completed" || !receipt.result) {
        throw Object.assign(new Error("Merge not confirmed. Check the original receipt."), { requestId: receipt.requestId });
      }
      return receipt.result;
    }
    // Compatibility for Git v1 and the explicit desktop-only admin action.
    if ((request.method !== "squash" || request.bypassChecks === true) && client.threadsVersion < 11) {
      return {
        ok: false as const,
        message: request.bypassChecks === true
          ? "Update PwrAgent on the owning instance to bypass branch protection checks."
          : `Update PwrAgent on the owning instance to merge pull requests with ${request.method}.`,
      };
    }
    const gitThread = identity(request);
    const preflight = await client.read({
      tag: "git.preflight",
      selector: {
        gitThread,
        url: request.url,
        ...(client.threadsVersion >= 11 && { method: request.method }),
        ...(request.bypassChecks === true && { bypassChecks: true }),
      },
    });
    if (!("snapshot" in preflight) || !preflight.snapshot?.ready) {
      return { ok: false as const, message: "Pull request is not ready to merge." };
    }
    const { repository, pr, head, base } = preflight.snapshot;
    const receipt = await confirmed(client, {
      ...admission(client), tag: "git.squashMerge", target: { gitThread, url: request.url, repository, pr },
      typedInput: {
        expectedHead: head, expectedBase: base, strategy: "squash",
        ...(request.rememberMethod !== undefined && { rememberMethod: request.rememberMethod }),
        ...(request.method !== "squash" && { method: request.method }),
        ...(request.bypassChecks === true && { bypassChecks: true }),
      },
    });
    if (receipt.tag !== "git.squashMerge" || !receipt.result || !("gitMerge" in receipt.result)) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.gitMerge;
  }

  override async detachThreadPullRequest(request: Input<"detachThreadPullRequest">) {
    const client = this.native();
    if (!client) return super.detachThreadPullRequest(request);
    const { org, repo, provider, number } = request.pr;
    const receipt = await confirmed(client, { ...admission(client), tag: "git.detach",
      target: { backend: request.backend ?? "codex", threadId: request.threadId },
      typedInput: { repository: `${org}/${repo}`, pr: number, provider } });
    if (receipt.tag !== "git.detach" || !receipt.result?.detached) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.detached;
  }

  override async setThreadPrAutoDispatch(request: Input<"setThreadPrAutoDispatch">) {
    const client = this.native();
    if (!client) return super.setThreadPrAutoDispatch(request);
    const receipt = await confirmed(client, {
      ...admission(client), tag: "git.autoDispatch", target: { gitThread: identity(request), ...(request.prKey && { prKey: request.prKey }) },
      typedInput: { enabled: request.enabled },
    });
    if (receipt.tag !== "git.autoDispatch" || !receipt.result?.autoFix) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.autoFix;
  }

  override async cancelThreadPrAutoDispatch(request: Input<"cancelThreadPrAutoDispatch">) {
    const client = this.native();
    if (!client) return super.cancelThreadPrAutoDispatch(request);
    const receipt = await confirmed(client, {
      ...admission(client), tag: "git.cancelDispatch", target: { gitThread: identity(request) },
      typedInput: { fingerprint: request.fingerprint, pending: true },
    });
    if (receipt.tag !== "git.cancelDispatch" || !receipt.result?.cancellation) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.cancellation;
  }

  override async sendThreadPrAutoDispatchNow(request: Input<"sendThreadPrAutoDispatchNow">) {
    const client = this.native();
    if (!client) return super.sendThreadPrAutoDispatchNow(request);
    const receipt = await confirmed(client, {
      ...admission(client), tag: "git.dispatch", target: { gitThread: identity(request) },
      typedInput: { fingerprint: request.fingerprint, pending: true },
    });
    if (receipt.tag !== "git.dispatch" || !receipt.result?.acceptance) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.acceptance;
  }

  override async manageThreadPrWatchesV1(request: Input<"manageThreadPrWatchesV1">) {
    const client = this.native();
    if (!client) return super.manageThreadPrWatchesV1(request);
    const { backend, threadId, ...watchCommand } = request;
    const receipt = await confirmed(client, { ...admission(client), tag: "git.watch",
      target: { gitThread: { backend, threadId } }, typedInput: { watchCommand } });
    if (receipt.tag !== "git.watch" || !receipt.result?.watchResult) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.watchResult;
  }

  override async setProjectForgeAutomation(request: Input<"setProjectForgeAutomation">) {
    const client = this.native();
    if (!client) return super.setProjectForgeAutomation(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "git.automation",
      target: { kind: "project", projectKey: request.directoryKey }, typedInput: { automation: request.automation } });
    if (receipt.tag !== "git.automation" || !receipt.result?.configured) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.configured;
  }

  override async listProjectHeldWakeups(request: Input<"listProjectHeldWakeups">) {
    const client = this.native();
    if (!client) return super.listProjectHeldWakeups(request);
    const wakeups: import("@pwragent/shared/project-forge-automation").ProjectHeldWakeup[] = [];
    const seen = new Set<string>();
    let cursor: Uint8Array | undefined;
    do {
      const result = await client.read({ tag: "git.heldWakes",
        selector: { projectKey: request.directoryKey, detailed: true, ...(cursor && { cursor }) } });
      if (!result.wakeups || (result.nextCursor && !result.wakeups.length)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
      for (const wake of result.wakeups) {
        if (seen.has(wake.entryId)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
        seen.add(wake.entryId);
        wakeups.push(wake);
      }
      cursor = result.nextCursor;
    } while (cursor);
    return { directoryKey: request.directoryKey, wakeups };
  }

  override async resolveProjectHeldWakeups(request: Input<"resolveProjectHeldWakeups">) {
    const client = this.native();
    if (!client) return super.resolveProjectHeldWakeups(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "git.resolveWake",
      target: { kind: "project", projectKey: request.directoryKey }, typedInput: { resolutions: request.resolutions } });
    if (receipt.tag !== "git.resolveWake" || !receipt.result?.results) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { results: receipt.result.results };
  }

  override async checkThreadBranchDrift(request: Input<"checkThreadBranchDrift">) {
    const client = this.native();
    if (!client) return super.checkThreadBranchDrift(request);
    const response = await client.read({ tag: "git.drift", selector: { gitThread: identity(request), ...(request.expectedBranch && { expectedBranch: request.expectedBranch }) } });
    if (!("gitResult" in response)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return response.gitResult;
  }

  override async updateThreadExpectedBranch(request: Input<"updateThreadExpectedBranch">) {
    const client = this.native();
    if (!client) return super.updateThreadExpectedBranch(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "git.expectedBranch",
      target: { gitThread: identity(request) }, typedInput: { gitAction: { branch: request.branch } } });
    if (receipt.tag !== "git.expectedBranch" || !receipt.result || !("gitResult" in receipt.result)) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.gitResult;
  }

  override async retainThreadBranchDrift(request: Input<"retainThreadBranchDrift">) {
    const client = this.native();
    if (!client) return super.retainThreadBranchDrift(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "git.retainDrift",
      target: { gitThread: identity(request) }, typedInput: { gitAction: { expectedBranch: request.expectedBranch, observedBranch: request.observedBranch } } });
    if (receipt.tag !== "git.retainDrift" || !receipt.result || !("gitResult" in receipt.result)) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.gitResult;
  }

  override async switchThreadBranch(request: Input<"switchThreadBranch">) {
    const client = this.native();
    if (!client) return super.switchThreadBranch(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "git.switch",
      target: { gitThread: identity(request) }, typedInput: { gitAction: { branch: request.branch } } });
    if (receipt.tag !== "git.switch" || !receipt.result || !("gitResult" in receipt.result)) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.gitResult;
  }

  override async readThreadCommitPushPlan(request: Input<"readThreadCommitPushPlan">) {
    const client = this.native();
    if (!client) return super.readThreadCommitPushPlan(request);
    const response = await client.read({ tag: "git.plan", selector: { gitThread: identity(request) } });
    if (!("gitResult" in response)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return response.gitResult;
  }

  override async draftThreadCommitMessage(request: Input<"draftThreadCommitMessage">) {
    const client = this.native();
    if (!client) return super.draftThreadCommitMessage(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "git.draft",
      target: { gitThread: identity(request) }, typedInput: { gitAction: true } });
    if (receipt.tag !== "git.draft" || !receipt.result || !("gitResult" in receipt.result)) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.gitResult;
  }

  override async commitAndPushThread(request: Input<"commitAndPushThread">) {
    const client = this.native();
    if (!client) return super.commitAndPushThread(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "git.commitPush",
      target: { gitThread: identity(request) }, typedInput: { gitAction: { remote: request.remote, message: request.message } } });
    if (receipt.tag !== "git.commitPush" || !receipt.result || !("gitResult" in receipt.result)) {
      throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    }
    return receipt.result.gitResult;
  }

  override async refreshDirectoryGitStatuses(request: Input<"refreshDirectoryGitStatuses">) {
    const client = this.native();
    if (!client) return super.refreshDirectoryGitStatuses(request);
    const [dirId, ...additional] = request.directoryKeys;
    if (!request.directoryKeys.length) return { scheduledCount: 0 };
    const result = await client.read({ tag: "git.status",
      selector: { dirId, directoryRefresh: omitUndefinedFields({ additional, force: request.force }) } });
    if (!("scheduledCount" in result)) unsupported();
    return result;
  }

  override async refreshThreadPullRequests(request: Input<"refreshThreadPullRequests">) {
    const client = this.native();
    if (!client) return super.refreshThreadPullRequests(request);
    const { backend = "codex", threadId, trigger, provider } = request;
    const result = await client.read({ tag: "git.pullRequests", selector: {
      thread: { backend, threadId }, refreshIntent: omitUndefinedFields({ provider, trigger }),
    } });
    return result.pullRefresh ?? unsupported();
  }

  override async refreshThreadGitWorkingState(request: Input<"refreshThreadGitWorkingState">) {
    const client = this.native();
    if (!client) return super.refreshThreadGitWorkingState(request);
    const result = await client.read({ tag: "git.workingState", selector: { thread: identity(request), refreshTrigger: request.trigger } });
    if (!("scheduled" in result) || result.scheduled === undefined) unsupported();
    return { scheduled: result.scheduled };
  }

  override async listWorktreeUnpublishedCommits(request: Input<"listWorktreeUnpublishedCommits">) {
    const client = this.native();
    if (!client) return super.listWorktreeUnpublishedCommits(request);
    const { backend, threadId, worktreePath, maxCommits, maxFilesPerCommit } = request;
    if (!backend || !threadId) unsupported();
    const result = await client.read({ tag: "git.commits", selector: {
      dirId: worktreePath, unpublished: omitUndefinedFields({ thread: { backend, threadId }, maxCommits, maxFilesPerCommit }),
    } });
    return result.worktreeCommits ?? unsupported();
  }

  override async getWorktreeUnpublishedCommitDiff(request: Input<"getWorktreeUnpublishedCommitDiff">) {
    const client = this.native();
    if (!client) return super.getWorktreeUnpublishedCommitDiff(request);
    const { backend, threadId, worktreePath, path, commitSha, maxBytes } = request;
    if (!backend || !threadId) unsupported();
    const result = await client.read({ tag: "git.diff", selector: {
      dirId: worktreePath, base: path, head: commitSha, unpublished: omitUndefinedFields({ thread: { backend, threadId }, maxBytes }),
    } });
    return "worktreeDiff" in result ? result.worktreeDiff ?? unsupported() : unsupported();
  }

  override async handoffThreadWorkspace(request: Input<"handoffThreadWorkspace">) {
    const client = this.native();
    if (!client) return super.handoffThreadWorkspace(request);
    const { backend, threadId, federationTarget: _target, ...gitAction } = request;
    const target = { backend, threadId };
    const tag = gitAction.direction === "worktree-to-worktree" || gitAction.baseRef ? "git.newWorktree" : "git.handoff";
    const receipt = await confirmed(client, { ...admission(client), tag, target, typedInput: { gitAction } });
    if (receipt.tag !== tag || !receipt.result || !("gitResult" in receipt.result)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.gitResult;
  }

  override async recreateThreadWorktree(request: Input<"recreateThreadWorktree">) {
    const client = this.native();
    if (!client) return super.recreateThreadWorktree(request);
    const { backend, threadId, federationTarget: _target, ...gitAction } = request;
    const target = { backend, threadId };
    const tag = "git.recreate";
    const receipt = await confirmed(client, { ...admission(client), tag, target, typedInput: { gitAction } });
    if (receipt.tag !== tag || !receipt.result || !("gitResult" in receipt.result)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.gitResult;
  }

  override async moveThreadToMainCheckout(request: Input<"moveThreadToMainCheckout">) {
    const client = this.native();
    if (!client) return super.moveThreadToMainCheckout(request);
    const { backend, threadId, federationTarget: _target, ...gitAction } = request;
    const target = { backend, threadId };
    const tag = "git.moveMain";
    const receipt = await confirmed(client, { ...admission(client), tag, target, typedInput: { gitAction } });
    if (receipt.tag !== tag || !receipt.result || !("gitResult" in receipt.result)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.gitResult;
  }

  override async readThreadWorktreeLock(request: Input<"readThreadWorktreeLock">) {
    const client = this.native();
    if (!client) return super.readThreadWorktreeLock(request);
    const result = await client.read({ tag: "git.lock", selector: { gitThread: identity(request), worktreePath: request.worktreePath } });
    if (!("gitResult" in result)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result.gitResult;
  }

  override async removeLockedThreadWorktrees(request: Input<"removeLockedThreadWorktrees">) {
    const client = this.native();
    if (!client) return super.removeLockedThreadWorktrees(request);
    const gitAction = request.worktrees;
    if (!gitAction.length) return { results: [] };
    const target = identity(gitAction[0]!);
    const tag = "git.remove";
    const receipt = await confirmed(client, { ...admission(client), tag, target, typedInput: { gitAction } });
    if (receipt.tag !== tag || !receipt.result || !("gitResult" in receipt.result)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.gitResult;
  }

  override async listBackgroundTerminals(request: Input<"listBackgroundTerminals">) {
    const client = this.native();
    if (!client) return super.listBackgroundTerminals(request);
    const terminals: import("@pwragent/shared/contracts/background-terminals").CodexBackgroundTerminal[] = [];
    const seen = new Set<string>();
    let cursor: Uint8Array | undefined;
    do {
      const { inventory, nextCursor } = await client.read({ tag: "pty.list",
        selector: { thread: identity(request), background: true, ...(cursor && { cursor }) } });
      if (!inventory || (nextCursor && !inventory.terminals.length)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
      for (const task of inventory.terminals) {
        if (seen.has(task.processId)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
        seen.add(task.processId);
        terminals.push(task);
      }
      if (!nextCursor) return { supported: inventory.supported, terminals };
      cursor = nextCursor;
    } while (cursor);
    throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
  }

  override async terminateBackgroundTerminal(request: Input<"terminateBackgroundTerminal">) {
    const client = this.native();
    if (!client) return super.terminateBackgroundTerminal(request);
    const receipt = await confirmed(client, { ...admission(client), tag: "pty.close", target: { sessionId: request.processId },
      typedInput: { backgroundThread: identity(request) } });
    if (receipt.tag !== "pty.close" || receipt.result?.terminated === undefined) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { terminated: receipt.result.terminated };
  }

  override async applicationWorkspaceExists(targetPath: string) {
    const client = this.native();
    if (!client) return super.applicationWorkspaceExists(targetPath);
    const selector = client.threadsVersion >= 11
      ? { dirId: targetPath, viewer: true as const }
      : { dirId: targetPath };
    return (await client.read({ tag: "admin.workspace", selector })).enabled;
  }

  override async readApplications() {
    const client = this.native();
    if (!client) return super.readApplications();
    const selector = client.threadsVersion >= 11
      ? { observation: true as const, viewer: true as const }
      : { observation: true as const };
    const res = await client.read({ tag: "admin.applications", selector });
    return res.applications ?? unsupported();
  }

  override async openApplication(request: Input<"openApplication">) {
    const client = this.native();
    if (!client) return super.openApplication(request);
    const { applicationId, federationTarget: _, ...launch } = request;
    const target = client.threadsVersion >= 11
      ? { owner: client.peer, viewer: true as const }
      : { owner: client.peer };
    await confirmed(client, { ...admission(client), tag: "admin.launch", target,
      typedInput: { applicationId, launch: omitUndefinedFields(launch) } });
    return { opened: true as const };
  }

  override async readMessagingPlatformStatuses() {
    const client = this.native();
    if (!client) return super.readMessagingPlatformStatuses();
    const res = await client.read({ tag: "messaging.platforms", selector: { observation: true } });
    return res.platforms ?? unsupported();
  }

  override async revokeThreadMessagingBindingV1(request: Input<"revokeThreadMessagingBindingV1">) {
    const client = this.native();
    if (!client) return super.revokeThreadMessagingBindingV1(request);
    const { backend, threadId, ...typedInput } = request;
    let receipt: Receipt;
    try {
      receipt = await client.command({
        ...admission(client), tag: "messaging.unbind", target: { backend, threadId }, typedInput: omitUndefinedFields(typedInput),
      });
    } catch (error) {
      throw unbindFailure(client.peer, error);
    }
    // The owner may have retired the binding before its effect failed.
    if (receipt.tag !== "messaging.unbind" || receipt.outcome !== "completed" || !receipt.result) {
      throw new Error(MESSAGING_BINDING_REVOKE_UNCONFIRMED_MESSAGE);
    }
    return receipt.result;
  }

  override async readPwrSnapConnectionStatus() {
    const client = this.native();
    if (!client) return super.readPwrSnapConnectionStatus();
    const selector = client.threadsVersion >= 6
      ? { observation: true as const, viewer: true as const }
      : { observation: true as const };
    const res = await client.read({ tag: "admin.capture", selector });
    return res.capture ?? unsupported();
  }

  override async getLoadStatus() {
    const client = this.native();
    if (!client) return super.getLoadStatus();
    const selector = client.threadsVersion >= 6
      ? { observation: true as const, viewer: true as const }
      : { observation: true as const };
    const res = await client.read({ tag: "admin.load", selector });
    return res.load ?? unsupported();
  }

  override async trustCodexProject(request: Input<"trustCodexProject">) {
    const client = this.native();
    if (!client) return super.trustCodexProject(request);
    const { projectPath, configPath } = request;
    const receipt = await confirmed(client, { ...admission(client), tag: "admin.trust", target: { kind: "project", projectKey: projectPath },
      typedInput: { enabled: true, trust: omitUndefinedFields({ configPath }) } });
    if (receipt.tag !== "admin.trust" || !receipt.result?.trustResult) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.trustResult;
  }

  override async setCelestialIcon(request: Input<"setCelestialIcon">) {
    const client = this.native();
    if (!client) return super.setCelestialIcon(request);
    const target = client.threadsVersion >= 11
      ? { owner: client.peer, viewer: true as const }
      : { owner: client.peer };
    const receipt = await confirmed(client, { ...admission(client), tag: "admin.icon", target,
      typedInput: { icon: request.icon ?? "auto", assignment: { instanceId: request.instanceId, clear: request.icon === null } } });
    if (receipt.tag !== "admin.icon" || !receipt.result?.assignments) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { assignments: receipt.result.assignments };
  }

  override async setFederationShortName(request: Input<"setFederationShortName">) {
    const client = this.native();
    if (!client) return super.setFederationShortName(request);
    const target = client.threadsVersion >= 11
      ? { owner: client.peer, viewer: true as const }
      : { owner: client.peer };
    const receipt = await confirmed(client, { ...admission(client), tag: "admin.name", target,
      typedInput: { shortName: request.shortLabel ?? "auto", assignment: { instanceId: request.instanceId, clear: request.shortLabel === null } } });
    if (receipt.tag !== "admin.name" || !receipt.result?.entries) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { entries: receipt.result.entries };
  }

  override async starMapIntake(request: Input<"starMapIntake">) {
    const client = this.native();
    if (!client) return super.starMapIntake(request);
    const { attachments, ...intake } = structuredClone(request);
    const signal = AbortSignal.timeout(120000);
    const staged = attachments?.length && await prepareDesktopTurnInput(attachments, this.roots(), signal);
    const resources = staged ? await staged.upload(client.resources, client.peer, "intake:" + intake.requestId) : undefined;
    try {
      const target = client.threadsVersion >= 11
        ? { owner: client.peer, viewer: true as const }
        : { owner: client.peer };
      const receipt = await confirmed(client, { ...admission(client), tag: "admin.intake", target,
        typedInput: { peerId: client.peer, intake: omitUndefinedFields(intake), ...(resources && { resources }) } }, signal);
      if (receipt.tag !== "admin.intake" || receipt.result?.intakeResult?.requestId !== intake.requestId) {
        throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
      }
      return receipt.result.intakeResult;
    } catch (error) {
      await Promise.all(resources?.map(ref => client.transfers.releaseUpload(ref)) ?? []);
      throw error;
    }
  }

  override async readFactoryPeerStatus(...args: Parameters<Backend["readFactoryPeerStatus"]>) {
    const client = this.native();
    if (!client) return super.readFactoryPeerStatus(...args);
    const [request, options] = args;
    const result = await client.read({ tag: "factory.policies", selector: {
      projectKey: "fleet", fleet: omitUndefinedFields(request),
    } }, options?.signal, fleetBudget(options, 15000));
    if (!result.fleetStatus || result.fleetStatus.instanceId !== client.peer) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result.fleetStatus;
  }

  override async dispatchFactoryPeerThread(...args: Parameters<Backend["dispatchFactoryPeerThread"]>) {
    const client = this.native();
    if (!client) return super.dispatchFactoryPeerThread(...args);
    const [request, options] = args;
    const start = request.operation === "start" ? request : undefined;
    const projectKey = start?.repositoryKey ?? "fleet";
    const receipt = await confirmed(client, {
      ...admission(client), tag: "factory.step", target: { kind: "project", projectKey },
      typedInput: { projectKey, runId: request.dispatchKey, step: start?.action ?? "settle",
        generation: BigInt(start?.refineryEpoch ?? 0), dispatch: omitUndefinedFields(request) },
    }, fleetSignal(options, 120000));
    if (receipt.tag !== "factory.step" || !receipt.result?.dispatched) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.dispatched;
  }

  override async configureFactoryPeer(...args: Parameters<Backend["configureFactoryPeer"]>) {
    const client = this.native();
    if (!client) return super.configureFactoryPeer(...args);
    const [request, options] = args;
    const receipt = await confirmed(client, {
      ...admission(client), tag: "factory.autopilot", target: { kind: "project", projectKey: "fleet" },
      typedInput: { enabled: false, revision: emptyRev(), configure: omitUndefinedFields(request) },
    }, fleetSignal(options, 30000));
    if (receipt.tag !== "factory.autopilot" || !receipt.result?.configured) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.configured;
  }

  override async readFactoryPeerLocalItems(...args: Parameters<Backend["readFactoryPeerLocalItems"]>) {
    const client = this.native();
    if (!client) return super.readFactoryPeerLocalItems(...args);
    const res = await client.read({ tag: "factory.items", selector: {
      projectKey: "fleet", peerQuery: {
        ...omitUndefinedFields(args[0]), ...(client.factoryVersion >= 2 && { recovery: true as const }),
      },
    } }, args[1]?.signal, fleetBudget(args[1], 15000));
    const result = res.peerResult ?? unsupported();
    if (client.factoryVersion < 2) return result;
    return { ...result, items: result.items.map(item => item.run?.running ? { ...item, peerReportsHolds: true as const } : item) };
  }

  override async readFactoryPeerPrStates(...args: Parameters<Backend["readFactoryPeerPrStates"]>) {
    const client = this.native();
    if (!client) return super.readFactoryPeerPrStates(...args);
    const res = await client.read({ tag: "factory.prStates", selector: {
      projectKey: "fleet", peerQuery: omitUndefinedFields(args[0]),
    } }, args[1]?.signal, fleetBudget(args[1], 15000));
    return res.peerResult ?? unsupported();
  }

  override async listFactoryPeerProjects(...args: Parameters<Backend["listFactoryPeerProjects"]>) {
    const client = this.native();
    if (!client) return super.listFactoryPeerProjects(...args);
    const [request, options] = args;
    const result = await client.read(
      { tag: "factory.projects", selector: { projectSelection: request ?? { includeUntracked: true } } },
      options?.signal,
      fleetBudget(options, 10000),
    );
    if (!result.catalog) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result.catalog;
  }

  override async readFactoryPeerPolicies(...args: Parameters<Backend["readFactoryPeerPolicies"]>) {
    const client = this.native();
    if (!client) return super.readFactoryPeerPolicies(...args);
    const [request, options] = args;
    const result = await client.read(
      { tag: "factory.policies", selector: { projectKey: "fleet", repositories: request.repositoryKeys } },
      options?.signal,
      fleetBudget(options, 10000),
    );
    if (!result.peerPolicies || result.peerPolicies.instanceId !== client.peer) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result.peerPolicies;
  }

  override async advanceFactoryLocalStep(request: Input<"advanceFactoryLocalStep">) {
    const client = this.native();
    if (!client && request.verifyRetry) throw new Error("Reconnect with PWF3 or retry on the owning machine.");
    if (!client) return super.advanceFactoryLocalStep(request);
    if (request.landing || request.approval) throw new CommandError(E.ERR_SCOPE_DENIED);
    const receipt = await confirmed(client, {
      ...admission(client), tag: "factory.step", target: { kind: "project", projectKey: request.projectKey },
      typedInput: { factoryAction: omitUndefinedFields(request) },
    });
    if (receipt.tag !== "factory.step" || !receipt.result?.factoryReply) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.factoryReply;
  }

  override async openFactoryLocalPullRequest(request: Input<"openFactoryLocalPullRequest">) {
    const client = this.native();
    if (!client) return super.openFactoryLocalPullRequest(request);
    const receipt = await confirmed(client, {
      ...admission(client), tag: "factory.pr", target: { kind: "project", projectKey: request.projectKey },
      typedInput: { factoryAction: omitUndefinedFields(request) },
    });
    if (receipt.tag !== "factory.pr" || !receipt.result?.factoryReply) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.factoryReply;
  }

  override async setFactoryPeerAutopilotMode(request: Input<"setFactoryPeerAutopilotMode">) {
    const client = this.native();
    if (!client) return super.setFactoryPeerAutopilotMode(request);
    const receipt = await confirmed(client, {
      ...admission(client), tag: "factory.autopilot", target: { kind: "project", projectKey: request.repositoryKey },
      typedInput: { factoryAction: omitUndefinedFields(request) },
    });
    if (receipt.tag !== "factory.autopilot" || !receipt.result?.factoryReply) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.factoryReply;
  }

  override async syncFactoryRefineryAssignment(request: Input<"syncFactoryRefineryAssignment">) {
    const client = this.native();
    if (!client) return super.syncFactoryRefineryAssignment(request);
    const receipt = await confirmed(client, {
      ...admission(client), tag: "factory.refinery", target: { kind: "project", projectKey: request.assignment.repositoryKey },
      typedInput: { factoryAction: omitUndefinedFields(request) },
    });
    if (receipt.tag !== "factory.refinery" || !receipt.result?.factoryReply) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.factoryReply;
  }

  override async controlFactoryThreadContinuation(request: Input<"controlFactoryThreadContinuation">) {
    const client = this.native();
    if (!client) return super.controlFactoryThreadContinuation(request);
    const receipt = await confirmed(client, {
      ...admission(client), tag: "factory.continuation", target: identity(request),
      typedInput: { factoryAction: omitUndefinedFields(request) },
    });
    if (receipt.tag !== "factory.continuation" || !receipt.result?.factoryReply) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return receipt.result.factoryReply;
  }
}
