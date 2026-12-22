import type { DurableTurnRequestService } from "@pwragent/owner-core/durable-turn-request-service";
import type { EngineResolver, TurnEngine } from "./federation-coordinator";
import { durableFileGrants, durableFileLayout, receiveDurableFiles } from "./pwf3-durable-turn";
import { ownerCapabilities } from "../app-server/owner-capabilities";
import { REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE } from "@pwragent/shared/contracts/remote-projects";
import { steerInputOutcome } from "./turn-input-viewers";
import { assertDesktopProviderAutomationAllowed } from "../settings/provider-automation-policy-service";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { basename, isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import { lstat, mkdir, opendir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { resolveReadableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import { checkHostFilePathSafety, resolveCanonicalPwragentRoots } from "../host-path-safety";
import type { FederationPtyExitParams, FederationRemotePtyOperations } from "./federation-pty-service";
import type { QueryResult } from "../app-server/pwf3-domain-dispatch";
import { FederationServices } from "./federation-services";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { CommandError, commandHash, type CommandReceiptStore } from "@pwragent/owner-core/pwf3-command-receipts";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { canonicalDurableSteerRequest, canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import {
  FACTORY_ADMISSION_CALLER_SCOPE, DURABLE_TURN_REQUEST_RETENTION_MS, DurableTurnRequestError, durableFederationCallerScope,
  type DurableSteerReceipt, type DurableTurnReceipt,
} from "@pwragent/shared/contracts/durable-turn-requests";
import type { FederationCapability, FederationReceiverPermissions } from "@pwragent/shared/contracts/federation";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { Pwf3CollectionId as Id, Pwf3GrantScope, WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { collections, type Dispatch, type DomainRead, type Lookup, type Receipt, type ReplayCursor, type ResourceRef, type SubscriptionChange, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { AppServerThreadEntry, AppServerThreadMessage } from "@pwragent/shared/contracts/normalized-app-server";
import { qualifyThreadUrlsInText } from "@pwragent/shared/contracts/thread-link";
import {
  normalizeThreadSearchLimit, type ThreadSearchFilters, type ThreadSearchRequest, type ThreadSearchResponse,
} from "@pwragent/shared/contracts/thread-search";
import { normalizeNavigationThreadFilter } from "@pwragent/shared/navigation-thread-filter";
import { parseThreadSearchFilterQuery } from "@pwragent/shared/thread-search-query";
import { MCP_RESOURCE_IMAGE_MIME_TYPES } from "@pwragent/shared/transcript-image-sources";
import type { HistorySegment, HistoryWindow } from "../app-server/pwf3-history-projection";
import { isSingleTranscriptWord } from "../thread-search/thread-search-provider-adapters";
import { parseRemoteProjectRequest } from "./remote-project-input";
import { federationTurnInputSource, FederationRemoteBackendClient, type DesktopCommand } from "./federation-backend-bridge";
import { federationReadThreadDedupKey } from "./federation-thread-read";
import { pickFederatedForkThreadIngress, pickFederatedStartThreadIngress, pickFederatedStartTurnIngress } from "./federation-turn-ingress";
import { prepareDesktopTurnInput, prepareDurableFiles } from "./federation-turn-input-attachments";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { queueRow } from "../app-server/pwf3-owner-projections";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { createPwf3CommandReceiptStore } from "../storage/desktop-federation-storage";
import { bindApplication } from "./pwf3-application";
import { createDesktopDomainDispatcher, local, omitUndefinedFields, page as desktopPage, type DesktopServices } from "./pwf3-desktop-domain-adapter";
import { createDesktopEventPublisher } from "./pwf3-desktop-event-publisher";
import { decodeEntry, installImages, validateImageSlots } from "./pwf3-history-entry";
import { fillHistoryTurn } from "./pwf3-history-search-rpc";
import { createDesktopHistoryAdapter } from "./pwf3-desktop-history-adapter";
import { setTimeout as waitForReceipt } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { terminalScreen, boundedBody, operatorText, policy as policyState, createDesktopPlatformHandlers, type DesktopPlatformServices } from "./pwf3-desktop-platform-handlers";
import {
  createDesktopResourceAdapter, desktopFilePush, desktopHistoryMedia, desktopMessagingAttachment, desktopThreadFileInput,
  desktopTransfers, desktopTurnInput,
} from "./pwf3-desktop-resource-adapter";
import { gatewayOffer, nativeScopes } from "./pwf3-production-policy";
import type { ReviewedTodoWorkflow } from "./pwf3-todo-start";

type Binding = Parameters<typeof bindApplication>;
type Host = Binding[2];
type Application = ReturnType<typeof bindApplication>;
type Destination = Extract<Dispatch, { tag: "messaging.upload" }>["target"];

type Handoff = Pick<import("./thread-instance-handoff-service").ThreadInstanceHandoffService, "send" | "prepare" | "receive">;

interface Services extends Pick<DesktopServices, "admin" | "recents" | "navigation" | "factoryProjects" | "messagingPlatforms" | "projects"> {
  registry: DesktopBackendRegistry;
  overlay: DesktopPlatformServices["overlay"] & Pick<import("../storage/desktop-overlay-store").DesktopOwnerStorage, "readThreadPricing">;
  checkoutCatalog(viewer: string, offset: number): unknown;
  handoff(): Handoff | undefined;
  reviewedStart: ReviewedTodoWorkflow;
  backend: Pick<import("./federation-backend-bridge").FederationBackendOperations,
    "readFactoryPeerLocalItems" | "readFactoryPeerPolicies" | "replaceQueuedMessage" | "materializeDirectoryLaunchpad" | "steerTurn" | "setThreadPin" | "setThreadReaction" | "listSkills" | "listMcpConnections" | "listRecentFileReferences" | "applicationWorkspaceExists">;
  reviews: typeof import("../thread-todos/thread-todo-operations").localThreadTodoOperations;
  questions: typeof import("../operator-requests/operator-request-runtime").localOperatorQuestionOperations;
  notices: typeof import("../scheduled-actions/agent-notification-operations").manageLocalAgentNotifications;
  research: typeof import("../research/research-operations").localResearchOperations;
  store?: CommandReceiptStore;
  durableTurns?: DurableTurnRequestService;
  inbox?: string;
  push?: Parameters<typeof desktopFilePush>[2];
  turnViewers: import("./turn-input-viewers").TurnInputViewers;
  preview: import("./federation-file-pull").FederationFilePullReader;
  receiveAttachment(viewer: string, destination: Destination, bytes: Buffer): Promise<boolean>;
}

type DesktopHost = Omit<Host, "domain" | "nativeScopes" | "historySearch" | "resources" | "routing" | "permissions"> & {
  routing: NonNullable<Host["routing"]>;
  permissions(): FederationReceiverPermissions & ReturnType<Host["permissions"]>;
  routedThreadsVersion?(peer: string): number | undefined;
  desktop: Services;
};

function unsupported(): never {
  throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
}

function unwrap<T>(result: Pwf3IpcResult<T>) {
  if (!result.ok) throw Object.assign(new Error("PWF3 request failed (" + result.error.code + ")"), result.error);
  return result.value;
}

// No adapter may acquire a receipt for a platform operation before its
// desktop authority exists. In particular, a full peer is not a host admin.
const enabled = new Set<Dispatch["tag"] | DomainRead["tag"]>([
  "thread.backends", "thread.admission", "turn.active", "tools.history", "output.inspect",
  "turn.start", "turn.queue", "turn.steer", "turn.interrupt", "thread.rename", "thread.seen",
  "launchpad.materialize", "thread.create", "thread.fork", "thread.pin", "thread.reaction", "thread.hibernate", "agent.stop",
  "queue.edit", "queue.cancel", "queue.release", "queue.reorder", "queue.pause",
  "thread.snooze", "thread.settle", "thread.lock", "thread.tokenMiser", "thread.jobMonitor",
  "model.recents", "model.record", "directory.roots", "directory.browse", "directory.pin",
  "mcp.servers", "mcp.describe", "mcp.threadConnections", "factory.projects", "messaging.platforms",
  "handoff.prepare", "handoff.import", "handoff.send", "file.push", "messaging.upload", "todo.action", "directory.register", "git.clone", "git.cancelClone",
  "git.status", "git.workingState", "git.pullRequests", "git.forge",
  "thread.skills", "files.browse", "files.recent", "mcp.connections", "agent.memory", "agent.writeMemory",
  "thread.model", "mcp.configure", "environment.run", "environment.set", "environment.stop",
  "todo.review", "todo.autoFix", "operator.requests", "notifications.snapshot", "research.listMathosSwarms",
  "admin.workspace", "admin.applications", "admin.load",
  "operator.state", "notifications.state", "factory.state", "checkout.state", "factory.items", "factory.prStates", "factory.policies",
  "checkout.discovery", "usage.activity", "usage.pricing",
  "pty.list", "pty.state", "pty.snapshot", "pty.open", "pty.reattach", "pty.detach", "pty.rename", "pty.resize", "pty.close",
  "tcp.services", "tcp.lease", "tcp.renew", "tcp.release", "tcp.remove",
]);

export function desktopGatewayGrants(migrated: bigint, manage: bigint) {
  const operations = Pwf3GrantScope.SCOPE_THREAD_MANAGE | Pwf3GrantScope.SCOPE_THREAD_OPERATE
    | Pwf3GrantScope.SCOPE_MESSAGING_MANAGE;
  // Request Factory and Git write access only on an authenticated full-peer migration
  // that advertised it. Keep the inbound gateway pin unchanged.
  const requested = migrated & (Pwf3GrantScope.SCOPE_FACTORY_OPERATE | Pwf3GrantScope.SCOPE_GIT_WRITE);
  return { pinScopes: gatewayOffer | manage | (migrated & operations), requestScopes: gatewayOffer | operations | requested };
}

export function bindDesktopEngine(policy: Binding[0], carrier: Binding[1], host: DesktopHost) {
  const { desktop, routing } = host;
  const { registry } = desktop;
  const owner = routing.local;
  const links = new Map<string, { session: Session; upstream: boolean }>();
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
  const visible = (viewer: string, thread: ThreadKey) =>
    isAppServerBackendKind(thread.backend) && !!thread.threadId && capabilities(viewer).includes("thread_detail");
  const access = {
    registry, inbox: desktop.inbox,
    canRead: (viewer: string, thread: ThreadKey) => visible(viewer, thread)
      && host.permissions().filePull === true && capabilities(viewer).includes("file_pull"),
  };

  // Bound idle journal metadata. An evicted thread gets a fresh epoch so
  // a still-retained page or gap token can never alias the replacement.
  const cursors = new Map<string, ReplayCursor>();
  const key = (backend: string, id: string) => JSON.stringify([backend, id]);
  const epoch = () => randomBytes(8).readBigUInt64BE();
  const cursor = ({ backend, threadId }: ThreadKey) => {
    const id = key(backend, threadId);
    const value = cursors.get(id) ?? { epoch: epoch(), seq: 0n };
    cursors.delete(id);
    if (cursors.size >= 512) cursors.delete(cursors.keys().next().value!);
    cursors.set(id, value);
    return value;
  };
  const projections = createDesktopHistoryAdapter({ registry, history: ownerCapabilities(registry).history, cursor, visible, media: desktopHistoryMedia(owner, access) });
  // Install a viewer-specific producer before the read. Keep the history
  // index's invalidation cursor separate from the subscription replay log.
  type ThreadFeed = ReturnType<ReturnType<typeof createDesktopEventPublisher>["thread"]>;
  type Feed = Pick<ThreadFeed, "cursor" | "close">;
  type Producer = ThreadFeed & {
    users: number;
    liveEdge?: { epoch: ReplayCursor["epoch"]; turnId: string; previous: string };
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
  const historySearch: NonNullable<Host["historySearch"]> = viewer => {
    const source = projections(viewer);
    if (!source) return;
    return {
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
      async capture(thread, signal, latestLimit, selection) {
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
        const feed: Producer = group.all.get(id) ?? { ...publisher.thread(viewer, thread, link.signal, active), users: 0 };
        group.all.set(id, feed);
        const release = retain(group, id, feed);
        try {
          const snapshot = feed.cursor();
          const edge = feed.liveEdge?.epoch === snapshot.epoch && feed.liveEdge.turnId === selection?.beforeTurnId
            ? feed.liveEdge : undefined;
          const result = edge
            ? await source.capture(thread, signal, latestLimit && latestLimit + 1, { ...selection, beforeTurnId: undefined })
            : await source.capture(thread, signal, latestLimit, selection);
          signal.throwIfAborted();
          if (link.signal.aborted || ingress(viewer) !== link || group.all.get(id) !== feed || !result
            || !visible(viewer, thread) || !isAppServerBackendKind(thread.backend)) return;
          if (feed.cursor().epoch !== snapshot.epoch) throw new CommandError(E.ERR_CURSOR_EXPIRED);
          // A prior page cannot establish or advance a live baseline.
          if (selection?.beforeTurnId) {
            const prior = { ...result, snapshot: feed.cursor() };
            if (!edge || prior.indexOf(edge.turnId) >= 0) return prior;
            // A committed turn can precede its first provider row. Only
            // reuse the exact predecessor observed at that live cut.
            if (!prior.length || prior.at(prior.length - 1).turnId !== edge.previous) throw new CommandError(E.ERR_CURSOR_EXPIRED);
            return { ...prior, indexOf: id => id === edge.turnId ? prior.length : prior.indexOf(id) };
          }
          const joined = feed.capture(result, active);
          if (result.length && joined.length > result.length) {
            feed.liveEdge = { epoch: snapshot.epoch, turnId: joined.at(result.length).turnId,
              previous: result.at(result.length - 1).turnId };
          }
          return joined;
        } finally {
          release();
        }
      },
    };
  };
  const turn = desktopTurnInput({ redeemTurn: (...args) => app.resources.redeemTurn(...args) }, ingress);
  const inbox = desktopThreadFileInput({ threadPrompt: (...args) => app.resources.threadPrompt(...args) }, ingress);
  const attachment = desktopMessagingAttachment({ redeemUpload: (...args) => app.resources.redeemUpload(...args) }, ingress);
  // Only a successful owner lookup can establish a command feed. Index
  // it by the receipt store's caller-specific key, never requestId alone.
  const commands = new Map<string, { session: Session; feed: Feed; changed(): void }>();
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
  const filePushEnabled = (viewer: string, caps: readonly FederationCapability[] = capabilities(viewer)) => !!filePush && enabled.has("file.push")
    && host.permissions().filePush && caps.includes("file_push");
  const terminals = terminalLeases(host, ingress, () => publisher);
  // The adapter shares one lease table across commands and asks for
  // threads(viewer) during admission. Scope the lookup to this dispatch
  // across asynchronous receipt handling, including concurrent leases.
  const leaseTarget = new AsyncLocalStorage<string>();
  let acknowledge: ReturnType<typeof createDesktopPlatformHandlers>["acknowledgePty"];
  function dispatcher() {
    const ports = platformServices(host, app.origins, terminals.ports, leaseTarget, (caller, thread, text, refs) =>
      refs.every(ref => ref.purpose === "threadFile") ? inbox(caller, thread, text, refs) : turn(caller, thread, text, refs),
    async ({ ref, ...destination }, caller) => {
      if (!host.permissions().filePush) return false;
      const bytes = attachment(caller, destination, ref);
      return desktop.receiveAttachment(caller.authenticatedOrigin, destination, bytes);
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
      const session = ingress(viewer);
      if (!session?.peer || !thread || !streamId || dirId !== undefined) throw new CommandError(E.ERR_INVALID_REQUEST);
      const result = await app.openRaw(viewer, {
        ...local(thread), cols: columns, rows, pwf3StreamId: streamId, resumeSessionId,
      }, session.peer);
      if (!result.snapshot || session !== ingress(viewer)) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      terminals.attach(viewer, session, streamId, result.sessionId, result.snapshot);
      const lease = terminals.lease(viewer, result.sessionId, streamId);
      if (!lease) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      const { cols, rows: height, seq } = result.snapshot;
      return omitUndefinedFields({
        sessionId: result.sessionId, lease, columns: cols, rows: height, outputSeq: BigInt(seq),
        thread, cwd: result.cwd, shell: result.shell, status: result.status, foregroundCommand: result.foregroundCommand,
      });
    };
    handlers.writes.ptyReattach = async ({ sessionId }, { streamId, lease, lastOutputSeq }, { authenticatedOrigin: viewer }) => {
      const session = ingress(viewer);
      if (!session?.peer || (lease && !terminals.ports.owns(viewer, sessionId, lease))) throw new CommandError(E.ERR_SCOPE_DENIED);
      // A surviving process has no live lease on a new connection. Only
      // snapshot(viewer, id) can prove ownership and install a new writer.
      const result = await app.openRaw(viewer, { sessionId, pwf3StreamId: streamId }, session.peer);
      if (!result.snapshot || session !== ingress(viewer) || result.sessionId !== sessionId) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      const { cols, rows, data, pendingEscape, seq, timestamp, truncated } = result.snapshot;
      const { screen, clipped } = terminalScreen(data, pendingEscape);
      if (result.status === "running") terminals.attach(viewer, session, streamId, sessionId, result.snapshot);
      const next = result.status === "running" ? terminals.lease(viewer, sessionId, streamId) : terminals.history(viewer, sessionId, session);
      if (!next) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      return { state: "completed", outcome: "completed", result: {
        session: omitUndefinedFields({ sessionId, lease: next, columns: cols, rows, outputSeq: BigInt(seq), cwd: result.cwd,
          shell: result.shell, status: result.status, foregroundCommand: result.foregroundCommand }),
        screen, reset: lastOutputSeq !== BigInt(seq), timestamp, truncated: clipped || truncated, ...(pendingEscape !== undefined && { pendingEscape }),
      } };
    };
    terminals.ports.detach = async ({ sessionId }, { authenticatedOrigin }) => {
      app.terminalExited(authenticatedOrigin, sessionId, "owner");
      return true;
    };
    const list = handlers.reads.ptyList;
    handlers.reads.ptyList = async (selector, context) => {
      const viewer = context.authenticatedOrigin;
      if (selector.thread) {
        const session = ingress(viewer);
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
          if (!snapshot || session !== ingress(viewer)) throw new CommandError(E.ERR_CURSOR_EXPIRED);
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
    handlers.reads.ptyState = async ({ sessionId, lease }, context) =>
      terminals.ports.state(context.authenticatedOrigin, sessionId, lease);
    return createDesktopDomainDispatcher({
      ...ports, ...handlers, owner, capabilities,
      threadService: ownerCapabilities(desktop.registry).threads,
      turnService: ownerCapabilities(desktop.registry).turns,
      accepted: (...args) => desktop.turnViewers.accepted(...args),
      origin: ({ backend, threadId }) => app.origins.get(backend, threadId),
      admitSteer: (...args) => desktop.backend.steerTurn(...args),
      store: observe(desktop.store ?? createPwf3CommandReceiptStore()),
      allowExecutionOverrides(context, request, caps) {
        if (!("typedInput" in request)) return false;
        if (request.tag === "launchpad.materialize") return !context.callerNamespace && caps.includes("turn_control");
        if (request.tag === "thread.create" || request.tag === "thread.fork") {
          const { executionMode, approvalPolicy, sandbox } = request.typedInput;
          return !context.callerNamespace && executionMode !== "full-access" && !approvalPolicy && !sandbox
            && caps.includes("turn_control");
        }
        if (request.tag !== "turn.start") return false;
        const { executionMode, sandbox, approvalPolicy, boundedStart } = request.typedInput;
        if (boundedStart) return !!(context.grants & Pwf3GrantScope.SCOPE_FACTORY_OPERATE)
          && caps.includes("factory_federation_v2")
          && executionMode === "auto" && sandbox === "workspace-write" && approvalPolicy === "never";
        return executionMode !== "full-access" && sandbox === undefined && approvalPolicy === undefined
          && !context.callerNamespace && caps.includes("turn_control");
      },
      authorize(context, request, caps) {
        if (!enabled.has(request.tag) || (request.tag === "todo.review" && !("selector" in request))) unsupported();
        if ((request.tag === "thread.skills" || request.tag.startsWith("files.")) && !host.permissions().filePull) return false;
        if (request.tag.startsWith("pty.") && !host.permissions().remoteShells) return false;
        if (request.tag.startsWith("tcp.") && !host.permissions().portForwarding) return false;
        if (request.tag.startsWith("handoff.")) {
          if ((request.tag === "handoff.import" && !context.threadAuthority)
            || context.callerNamespace || !desktop.handoff() || !caps.includes("turn_control") || !caps.includes("environment_actions")
            || (request.tag !== "handoff.send" && !filePushEnabled(context.authenticatedOrigin, caps))) return false;
        }
        if (request.tag === "file.push" && !filePushEnabled(context.authenticatedOrigin, caps)) return false;
        if ((request.tag === "operator.requests" || request.tag === "operator.state") && !caps.includes("pending_request_control")) return false;
        if (request.tag === "todo.review" || request.tag === "todo.autoFix") {
          if (!caps.includes("thread_detail")) return false;
        }
        if (request.tag === "todo.action" && "typedInput" in request && !request.typedInput.start) unsupported();
        const viewer = context.authenticatedOrigin;
        const authority = context.threadAuthority;
        const target = "selector" in request ? request.selector : request.target;
        if ("backend" in target && (typeof target.backend !== "string" || !isAppServerBackendKind(target.backend))) return false;
        if ("thread" in target && (!target.thread || typeof target.thread !== "object" || !("backend" in target.thread)
          || typeof target.thread.backend !== "string" || !isAppServerBackendKind(target.thread.backend))) return false;
        if (request.tag === "queue.edit" && "typedInput" in request && "replacement" in request.typedInput
          && (!ports.replaceQueuedMessage || context.callerNamespace || request.typedInput.replacement.kind !== "agent"
            || !request.typedInput.replacement.sourceThread)) return false;
        if (request.tag === "launchpad.materialize" && "typedInput" in request) {
          const { launchpad, parentThreadInstanceId, scheduledFor } = request.typedInput;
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
        if ("target" in request && request.tag !== "turn.start" && (request.tag.startsWith("turn.") || request.tag.startsWith("queue.")
          || (request.tag === "thread.fork" && !("typedInput" in request)) || request.tag === "handoff.send" || request.tag === "agent.stop"
          || request.tag === "thread.hibernate" || request.tag === "thread.lock" || request.tag === "thread.tokenMiser" || request.tag === "thread.model"
          || request.tag === "agent.writeMemory" || request.tag === "mcp.configure" || request.tag.startsWith("environment."))) {
          if (!("threadId" in target) || typeof target.threadId !== "string"
            || !("backend" in target) || typeof target.backend !== "string") return false;
          const { backend, threadId } = target;
          if (!caps.includes("turn_control") || !authority?.allows(() => [app.origins.get(backend, threadId)])) {
            throw new CommandError(E.ERR_LINK_ORIGIN_FENCED);
          }
        }
        return host.full(viewer) && !routing.revoked(viewer);
      },
    });
  }
  let domain: ReturnType<typeof dispatcher> | undefined;
  const get = () => domain ??= dispatcher();
  const resources = createDesktopResourceAdapter({ ...access, filePushEnabled });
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
    if (commands.size >= 128) commands.values().next().value!.feed.close();
    const scope = structuredClone(request);
    const source = publisher.command(viewer, scope, session.signal, () => {
      if (session !== ingress(viewer)) throw new CommandError(E.ERR_SCOPE_DENIED);
      if (read) return read();
      const mask = nativeScopes(viewer, owner, capabilities(viewer), host.permissions());
      return get().receipt(scope, { ...context, grants: context.grants & mask & session.receiveScopes });
    });
    function close() {
      session?.signal.removeEventListener("abort", close);
      if (commands.get(id)?.feed.close === close) commands.delete(id);
      source.close();
    }
    session.signal.addEventListener("abort", close, { once: true });
    commands.set(id, { session, feed: { ...source, close }, changed: () => publisher.commandChanged(viewer, scope) });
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
    navigationService: ownerCapabilities(desktop.registry).navigation,
    consumedPty(viewer, session, streamId, sessionId, bytes) {
      const lease = terminals.lease(viewer, sessionId, streamId);
      if (!lease || !session.peerRole || session !== ingress(viewer) || !host.permissions().remoteShells
        || !capabilities(viewer).includes("remote_pty") || !(session.receiveScopes & Pwf3GrantScope.SCOPE_PTY_OPERATE)) return;
      get();
      acknowledge({ sessionId, lease, streamId, bytes }, {
        authenticatedOrigin: viewer, role: session.peerRole, grants: session.receiveScopes & Pwf3GrantScope.SCOPE_PTY_OPERATE,
      });
    },
    domain: {
      read: (...args) => get().read(...args),
      async dispatch(request, context) {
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
        if (target.kind !== "thread" || !("path" in selector) || !access.canRead(viewer, target.thread)) {
          throw new CommandError(E.ERR_SCOPE_DENIED);
        }
        const result = await desktop.preview.readPreview({ thread: target.thread, path: selector.path });
        if (!access.canRead(viewer, target.thread)) throw new CommandError(E.ERR_SCOPE_DENIED);
        return { bytes: result.bytes, name: basename(result.path), mediaType: "text/plain" };
      },
    },
    nativeScopes: (viewer, target, caps) => nativeScopes(viewer, target, caps, host.permissions()),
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
  }
  const ready = carrier.ready!.bind(carrier);
  const adapt = carrier.adaptClient!.bind(carrier);
  carrier.ready = session => {
    ready(session);
    if (!session.peer || links.get(session.peer)?.session !== session) track(session, false);
  };
  carrier.adaptClient = (session, callbacks) => {
    const client = adapt(session, callbacks);
    track(session, true);
    return client;
  };
  const unsubscribe = registry.onEvent(({ backend, notification, federationTarget }) => {
    // Active assistant text is overlaid from the committed window. It
    // cannot invalidate a slow provider read on every keystroke.
    if (federationTarget || notification.method === "item/agentMessage/delta") return;
    if (!desktop.durableTurns && notification.method === "thread/turnQueue/updated") {
      const { threadId, queueEntryId, status, turnId } = notification.params;
      if (typeof queueEntryId === "string" && typeof threadId === "string" && typeof status === "string") {
        desktop.turnViewers.queueEntryChanged({ backend, threadId, queueEntryId, status, turnId: turnId ?? undefined });
      }
    }
    const params = notification.params;
    if ("threadId" in params && typeof params.threadId === "string") {
      const current = cursors.get(key(backend, params.threadId));
      if (current) current.seq++;
    }
  });
  const publisher = createDesktopEventPublisher({
    owner, transcripts: ownerCapabilities(registry).transcripts,
    server: {
      register(viewer, target, source) {
        const unregister = app.subscriptions.register(viewer, target, {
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
            source.follow(after, abort, ack, deliver, expired);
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
      const caps = capabilities(viewer);
      switch (target.topic) {
        case "thread": return sessions.get(viewer) === ingress(viewer) && caps.includes("thread_detail")
          && isAppServerBackendKind(target.scope.backend) && !!target.scope.threadId;
        case "collection": return caps.includes("thread_navigation");
        case "research": return caps.includes("thread_research");
        case "command": return target.scope.owner === owner && caps.length > 0
          && (target.scope.tag !== "turn.start" || !target.scope.target.durableFiles
            || (caps.includes("durable_turn_requests_v1") && caps.includes("turn_control") && caps.includes("turn_input_blobs")));
        case "operator":
        case "notifications":
          return caps.includes(target.topic === "operator" ? "operator_requests" : "agent_notifications")
            && (target.topic !== "operator" || caps.includes("pending_request_control"))
            && caps.includes("thread_detail") && (!target.thread || visible(viewer, target.thread));
        case "factory":
        case "checkout": return caps.includes("factory_federation_v2");
        case "terminal": return caps.includes("remote_pty") && host.permissions().remoteShells
          && terminals.canReplay(viewer, target.scope.sessionId, target.scope.lease);
      }
    },
  });
  // Different desktop windows obtain different backend objects. Coalesce
  // only outstanding reads on this engine and authenticated route.
  const digests = new SubmissionDigests(join(host.originRoot, "outbound"));
  const recoveringTerminals = new WeakMap<Session, Set<string>>();
  const terminalCatalogs = new WeakMap<Session, Map<string, string>>();
  const pending = new Map<string, { link: Session; read: ReturnType<Backend["readThread"]> }>();
  return {
    ...app, publisher,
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
      app.terminalExited(peer, sessionId, side);
    },
    async recoverTerminal(peer: string, sessionId: string) {
      // A reconnect snapshot arrives by notification. Bind a fresh Lane 4
      // stream before the next keystroke, without forwarding renderer credits.
      const session = ingress(peer);
      if (!session || !this.client(peer)) return;
      const active = recoveringTerminals.get(session) ?? new Set<string>();
      recoveringTerminals.set(session, active);
      const key = JSON.stringify([peer, sessionId]);
      if (active.has(key)) return;
      active.add(key);
      try {
        await this.remotePty(peer, unsupported).snapshot!({ sessionId });
      } finally {
        active.delete(key);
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
        return app.remotePty(peer, () => ({
          async open({ backend, threadId, cols, rows, pwf3StreamId, resumeSessionId }) {
            if (!pwf3StreamId) throw new CommandError(E.ERR_PEER_DISCONNECTED);
            const receipt = await client.command({
              ...admission(client), tag: "pty.open", target: { owner: peer },
              typedInput: { thread: { backend, threadId }, columns: cols, rows, streamId: pwf3StreamId,
                ...(resumeSessionId !== undefined && { resumeSessionId }) },
            });
            if (receipt.tag !== "pty.open" || receipt.outcome !== "completed" || !receipt.result) {
              throw new Error("Terminal open was not confirmed.");
            }
            remember(receipt.result);
            const { sessionId, lease, cwd, shell, foregroundCommand, status } = receipt.result;
            const { session, screen, timestamp, truncated, pendingEscape } = await client.read({
              tag: "pty.snapshot", selector: { sessionId, lease, lastOutputSeq: 0n },
            });
            if (cwd === undefined || shell === undefined || timestamp === undefined || truncated === undefined
              || session.sessionId !== sessionId || session.lease !== lease || session.outputSeq > Number.MAX_SAFE_INTEGER) {
              throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
            }
            return { sessionId, cwd, shell, foregroundCommand, status, snapshot: {
              cols: session.columns, rows: session.rows, seq: Number(session.outputSeq), timestamp, truncated,
              data: Buffer.from(screen).toString("utf8"), pendingEscape,
            } };
          },
          async list(thread) {
            const result = await client.read({ tag: "pty.list", selector: { thread } });
            if (result.nextCursor) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
            return result.items.map(item => {
              const { sessionId, shell, cwd, status, name, pid, panelHidden, createdAt, exitCode } = item;
              if (shell === undefined || cwd === undefined || createdAt === undefined || panelHidden === undefined
                || item.thread?.threadId !== thread.threadId || item.thread.backend !== thread.backend) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
              remember(item);
              return omitUndefinedFields({ sessionId, shell, cwd, status, name, pid, panelHidden, createdAt, exitCode: item.unknownExit ? null : exitCode,
                threadKey: thread.backend + ":" + thread.threadId });
            });
          },
          async snapshot({ sessionId, pwf3StreamId }) {
            const terminal = await binding(sessionId, true);
            const capture = async () => {
              if (!pwf3StreamId && terminal) {
                return client.read({ tag: "pty.snapshot", selector: { sessionId, lease: terminal.lease, lastOutputSeq: 0n } });
              }
              if (!pwf3StreamId) throw new CommandError(E.ERR_PEER_DISCONNECTED);
              const receipt = await client.command({
                ...admission(client), tag: "pty.reattach", target: { sessionId },
                typedInput: { streamId: pwf3StreamId, lastOutputSeq: 0n, ...(terminal && { lease: terminal.lease }) },
              });
              if (receipt.tag !== "pty.reattach" || receipt.outcome !== "completed" || !receipt.result) {
                throw new Error("Terminal reattachment was not confirmed.");
              }
              return receipt.result;
            };
            const { session, screen, timestamp, truncated, pendingEscape } = await capture();
            remember(session);
            const { cwd, shell, foregroundCommand, status } = session;
            if (cwd === undefined || shell === undefined || timestamp === undefined || truncated === undefined
              || session.sessionId !== sessionId || session.outputSeq > Number.MAX_SAFE_INTEGER) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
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
            const result = await client.command({
              ...admission(client), tag: "pty.close", target: { sessionId },
              typedInput: { lease: terminal.lease, ...(retainHistory !== undefined && { retainHistory }) },
            });
            if (result.outcome !== "completed") throw new Error("Terminal close was not confirmed.");
          },
          async input() { throw new CommandError(E.ERR_PEER_DISCONNECTED); },
          async resize() { throw new CommandError(E.ERR_PEER_DISCONNECTED); },
          async ack() { throw new CommandError(E.ERR_PEER_DISCONNECTED); },
        }));
      };
      const controls: FederationRemotePtyOperations = {
        open: request => current().open(request),
        snapshot: request => current().snapshot!(request),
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
      pending.clear();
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
    client(peer: string) {
      // Test transport identity before authorization. A denied native call
      // must never become an envelope request on the same route.
      if (!app.navigation(peer) && !app.reader(peer)) return;
      const session = ingress(peer);
      const desktopHistory = (session?.profiles?.get(2) ?? 0) >= 4
        && (session?.peer === peer || (host.routedThreadsVersion?.(peer) ?? 0) >= 4);
      return desktopClient(app, peer, digests, desktopHistory, session && (session.profiles?.get(2) ?? 0) >= 3
        ? (phase = "staging") => {
          const current = ingress(peer);
          if (!current || current.signal.aborted || (phase === "staging" && current !== session)) throw new CommandError(E.ERR_PEER_DISCONNECTED);
          if ((current.profiles?.get(2) ?? 0) < 3 || (current.peerReceiveScopes & durableFileGrants) !== durableFileGrants) {
            throw new CommandError(E.ERR_SCOPE_DENIED);
          }
          return current;
        } : undefined, async (request, load) => {
        const link = ingress(peer);
        if (!link || link.signal.aborted) throw new CommandError(E.ERR_PEER_DISCONNECTED);
        const id = JSON.stringify([peer, federationReadThreadDedupKey(request)]);
        const prior = pending.get(id);
        if (prior?.link === link) return prior.read;
        if (pending.size >= 32) return load();
        const entry = { link, read: load() };
        pending.set(id, entry);
        try { return await entry.read; }
        finally {
          if (pending.get(id) === entry) pending.delete(id);
        }
      });
    },
    dispose() {
      pending.clear();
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
}

type ThreadRead = ReturnType<Backend["readThread"]>;
type ShareRead = (request: Input<"readThread">, load: () => ThreadRead) => ThreadRead;

type ChangeInterest = {
  [K in keyof SubscriptionChange]: { topic: K } & (K extends "factory" ? { projectKey: string }
    : K extends "checkout" ? { resourceId: string } : object)
}[keyof SubscriptionChange];

function desktopClient(app: Application, peer: string, digests: SubmissionDigests, desktopHistory: boolean, fileSession: ((phase?: "staging" | "delivery") => Session) | undefined, shareRead: ShareRead) {
  const domain = app.domain(peer);
  const history = app.history(peer);
  const navigation = app.navigation(peer) ?? app.reader(peer);
  if (!domain || !history || !navigation) throw new CommandError(E.ERR_SCOPE_DENIED);
  const transfers = desktopTransfers(app.resources, peer);
  return {
    peer, domain, history, desktopHistory, navigation, transfers, shareRead, digests, fileSession, resources: app.resources, subscriptions: app.subscriptions,
    async read<Q extends DomainRead>(query: Q, signal = AbortSignal.timeout(30000)) {
      return unwrap(await domain.read(query, 30000, signal));
    },
    async dispatch(command: DesktopCommand, signal?: AbortSignal) {
      return this.command({ ...command, owner: peer, payloadHash: new Uint8Array(32) }, signal);
    },
    async receipt(lookup: Lookup, signal = AbortSignal.timeout(5000)) {
      if (lookup.owner !== peer) throw new CommandError(E.ERR_SCOPE_DENIED);
      return unwrap(await domain.receipt(lookup, 5000, signal));
    },
    // The owner snapshot supplies the cursor. Never synthesize one from
    // wall time or a separate read of a live event stream.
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
    subscribeThread(thread: ThreadKey, changed: (turn: HistoryWindow["turns"][number]) => void, failed: (error: unknown) => void,
      install?: (page: HistoryWindow) => void) {
      return app.subscriptions.create<null, HistoryWindow["turns"][number]>({
        owner: peer, topic: "thread", scope: thread, failed,
        async read(signal) {
          const current = app.history(peer);
          if (!current) throw new CommandError(E.ERR_PEER_DISCONNECTED);
          const page = unwrap(await current.read({ thread, limit: 1 }, 5000, signal));
          signal.throwIfAborted();
          install?.(structuredClone(page));
          return { cursor: page.snapshot, state: null };
        },
        apply(_state, batch) {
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
        throw new Error("Handoff preparation was not confirmed.");
      }
      return receipt.result;
    },
    async importHandoff(request: Parameters<Handoff["receive"]>[1]) {
      const receipt = await this.command({
        ...admission(this, request.handoffId), tag: "handoff.import", target: { owner: peer }, typedInput: omitUndefinedFields(request),
      }, AbortSignal.timeout(600000));
      if (receipt.tag !== "handoff.import" || receipt.outcome !== "completed" || !receipt.result) {
        throw new Error("Handoff import was not confirmed.");
      }
      return receipt.result;
    },
    async sendHandoff(request: Parameters<Handoff["send"]>[0]) {
      const { sourceThreadId, sourceBackend = "codex", continuation, ...settings } = request;
      const { executionMode, ...options } = continuation ?? {};
      if (executionMode === "full-access") throw new CommandError(E.ERR_SCOPE_DENIED);
      const receipt = await this.command({
        ...admission(this, request.handoffId), tag: "handoff.send", target: { backend: sourceBackend, threadId: sourceThreadId },
        typedInput: omitUndefinedFields({ ...settings, ...(continuation && { continuation: { ...options, executionMode } }) }),
      }, AbortSignal.timeout(600000));
      if (receipt.tag !== "handoff.send" || receipt.outcome !== "completed" || !receipt.result) {
        throw new Error("Handoff was not confirmed.");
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
    async command(input: Dispatch, signal?: AbortSignal) {
      const long = ["handoff.import", "handoff.send", "thread.create", "thread.fork", "thread.hibernate",
        "launchpad.materialize"].includes(input.tag);
      const budget = long ? 600000 : input.tag === "git.clone" ? 300000 : 60000;
      const started = performance.now();
      const deadline = AbortSignal.timeout(budget);
      const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
      // Hash, dispatch and recover the same payload even if the caller edits
      // its nested command fields while the digest is pending.
      const request = structuredClone(input);
      if (request.owner !== peer) throw new CommandError(E.ERR_SCOPE_DENIED);
      // THREADS_CORE v3 uses the V1 inbox hash, verified over reconstructed
      // bytes at the owner. Transient resource handles never enter identity.
      const payloadHash = request.tag === "turn.start" && request.target.durableFiles && request.typedInput.durableFiles
        ? request.payloadHash : await commandHash(request, encodeCbor);
      // File staging may have crossed a reconnect. Resolve the authorized
      // route once before dispatch, then recover only by receipt.
      const route = request.tag === "file.push" ? app.domain(peer) : domain;
      if (!route) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      const abortCode = () => active.reason?.name === "TimeoutError" ? E.ERR_DEADLINE_EXCEEDED : E.ERR_CANCELLED;
      if (active.aborted) throw new CommandError(abortCode());
      const result = await route.dispatch({ ...request, payloadHash }, budget, active);
      if (result.ok) return result.value;
      if (result.error.retryable && !active.aborted) {
        const { owner, tag, target, requestId, callerScope } = request;
        const identity = { owner, tag, target, requestId, ...(callerScope && { callerScope }) } as Lookup;
        // Recover by identity only. A dispatching receipt is not a final answer.
        for (let delay = 100; !active.aborted; delay = Math.min(delay * 2, 2000)) {
          const remaining = Math.floor(budget - (performance.now() - started));
          if (remaining <= 0) break;
          const found = await app.domain(peer)?.receipt(identity, Math.min(5000, remaining), active);
          if (!found?.ok || !Buffer.from(payloadHash).equals(found.value.payloadHash)) break;
          if (!long || found.value.state === "completed" || found.value.result) return found.value;
          try {
            await waitForReceipt(delay, undefined, { signal: active });
          } catch (error) {
            if (!active.aborted) throw error;
            break;
          }
        }
      }
      // Wire retryability applies to recovery reads. A lost dispatch
      // response without matching evidence is not permission to repeat it.
      // A local deadline (including time spent staging) aborts the same
      // RPC signal as explicit cancellation. Only the latter is cancelled.
      const error = active.aborted ? { code: abortCode(), retryable: false } : result.error;
      const { code } = error;
      if (code === E.ERR_PEER_DISCONNECTED || code === E.ERR_PEER_OFFLINE || code === E.ERR_DEADLINE_EXCEEDED
        || code === E.ERR_INTERNAL || code === E.ERR_STORAGE_IO || code === E.ERR_BACKEND_UNAVAILABLE) {
        throw Object.assign(new Error("PWF3 command outcome unknown (" + code + "). Check the original receipt before retrying."), {
          code, requestId: request.requestId, uncertain: true, retryable: false,
        });
      }
      throw Object.assign(new Error("PWF3 command failed (" + code + ")"), error, { requestId: request.requestId });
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
  private readonly advertised = new Map<string, { thread: ThreadKey; ids: Set<string> }>();
  private readonly serviceThreads = new Map<string, ThreadKey>();
  private readonly removed = new Set<string>();
  private stopped = false;

  private threadKey({ backend, threadId }: ThreadKey) {
    return JSON.stringify([backend, threadId]);
  }

  override async advertise(...args: Parameters<FederationServices["advertise"]>) {
    const record = await super.advertise(...args);
    if (this.stopped || this.removed.has(record.serviceId)) return record;
    const thread = { backend: record.backend, threadId: record.threadId };
    const key = this.threadKey(thread);
    const entry = this.advertised.get(key) ?? { thread, ids: new Set<string>() };
    this.serviceThreads.set(record.serviceId, thread);
    entry.ids.add(record.serviceId);
    this.advertised.set(key, entry);
    return record;
  }

  override remove(thread: Parameters<FederationServices["remove"]>[0], serviceId: string) {
    super.remove(thread, serviceId);
    // A concurrent protocol replacement can remove a service after the
    // base commit queued our advertise continuation, but before it runs.
    // Only already queued continuations can still publish this unique id.
    this.serviceThreads.delete(serviceId);
    this.removed.add(serviceId);
    queueMicrotask(() => this.removed.delete(serviceId));
    const key = this.threadKey(thread);
    const entry = this.advertised.get(key);
    if (entry?.ids.delete(serviceId) && !entry.ids.size) this.advertised.delete(key);
  }

  threads(serviceId?: string) {
    if (serviceId !== undefined) {
      const thread = this.serviceThreads.get(serviceId);
      return thread ? [{ ...thread }] : [];
    }
    return Array.from(this.advertised.values(), ({ thread }) => ({ ...thread }));
  }

  hasThread(thread: ThreadKey) {
    return this.advertised.has(this.threadKey(thread));
  }

  override dispose() {
    this.stopped = true;
    this.serviceThreads.clear();
    this.advertised.clear();
    super.dispose();
  }
}

function desktopFiles({ registry, backend }: Services): DesktopPlatformServices["files"] {
  async function scope(thread: ThreadKey) {
    const row = await registry.resolveThread(local(thread));
    if (!row || row.id !== thread.threadId || row.source !== thread.backend) throw new CommandError(E.ERR_SCOPE_DENIED);
    const approvedRoots = row.linkedDirectories.flatMap(dir => [dir.worktreePath, dir.path])
      .filter((root): root is string => !!root && isAbsolute(root));
    const canonicalRoots = await Promise.all(approvedRoots.map(root => realpath(root).catch(() => undefined)));
    const canonicalPwragentRoots = await resolveCanonicalPwragentRoots();
    const safe = (path: string) => isAbsolute(path) && approvedRoots.some(root => {
      const suffix = relative(root, path);
      return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
    }) && checkHostFilePathSafety(path, { approvedRoots, canonicalPwragentRoots }).ok;
    return async (path: string, directory = false) => {
      if (!safe(path)) return;
      const source = await resolveReadableLocalFilePath(path, {
        allowedRoots: directory && approvedRoots.includes(path) ? undefined : approvedRoots,
        privateStorageRoots: registry.getLocalFilePrivateStorageRoots(),
      });
      if (!source.ok || !checkHostFilePathSafety(source.path, { approvedRoots, canonicalPwragentRoots }).ok) return;
      // A mount may itself have a canonical spelling (e.g. /var on macOS).
      // No component below that mount may redirect the viewer elsewhere.
      if (!approvedRoots.some((root, index) => {
        const canonical = canonicalRoots[index];
        const suffix = relative(root, path);
        return canonical && suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix)
          && join(canonical, suffix) === source.path;
      })) return;
      const info = await lstat(path).catch(() => undefined);
      if (!info || (directory ? !info.isDirectory() : !info.isFile())) return;
      return { path, size: info.size, canonical: source.path };
    };
  }
  return {
    listSkills: thread => backend.listSkills(thread),
    async recent(thread, { signal }) {
      const inspect = await scope(thread);
      const items = [];
      for (const file of (await backend.listRecentFileReferences()).files) {
        signal.throwIfAborted();
        const entry = await inspect(file.path);
        if (entry) items.push(entry);
      }
      return items;
    },
    async browse(thread, path, { signal }) {
      const inspect = await scope(thread);
      const directory = await inspect(path, true);
      if (!directory) throw new CommandError(E.ERR_SCOPE_DENIED);
      const items = [];
      let scanned = 0;
      for await (const entry of await opendir(directory.canonical)) {
        signal.throwIfAborted();
        if (++scanned > 2048) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
        if (!entry.isFile()) continue;
        const file = await inspect(join(path, entry.name));
        if (file) items.push(file);
      }
      if (await realpath(path) !== directory.canonical) throw new CommandError(E.ERR_SCOPE_DENIED);
      return items.sort((a, b) => a.path.localeCompare(b.path));
    },
    record: unsupported,
    async size(thread, path) {
      const file = await (await scope(thread))(path);
      if (!file) throw new CommandError(E.ERR_SCOPE_DENIED);
      return file.size;
    },
  };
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
      const views = await checkoutViews(desktop, caller);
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

async function checkoutViews(desktop: Services,
  { authenticatedOrigin, signal, callerNamespace }: Parameters<Snapshots["checkout"]>[1]) {
  // The catalog without a subject belongs only to the peer operator.
  if (callerNamespace !== undefined) throw new CommandError(E.ERR_SCOPE_DENIED);
  const rows: import("../resource-checkouts/checkout-peer-catalog").CheckoutView[] = [];
  let generation: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await desktop.checkoutCatalog(authenticatedOrigin, rows.length);
    if (!page || typeof page !== "object" || !("version" in page) || page.version !== 1
      || !("views" in page) || !Array.isArray(page.views) || !("more" in page) || typeof page.more !== "boolean"
      || !("generation" in page) || typeof page.generation !== "string"
      || (generation !== undefined && generation !== page.generation)
      || (page.more && !page.views.length)) throw new CommandError(E.ERR_CURSOR_EXPIRED);
    generation = page.generation;
    rows.push(...page.views);
    if (!page.more) return rows;
  } while (rows.length < 200);
  throw new CommandError(E.ERR_ITEM_TOO_LARGE);
}

function handoffService(desktop: Services, input: { automatedInitiator?: boolean }) {
  if (input.automatedInitiator) {
    assertDesktopProviderAutomationAllowed({ provider: "codex", callerOrigin: "federated_agent" });
  }
  const service = desktop.handoff();
  if (!service) throw new CommandError(E.ERR_PEER_DISCONNECTED);
  return service;
}

function platformServices(host: DesktopHost, origins: Application["origins"], pty: DesktopPlatformServices["pty"],
  leaseTarget: AsyncLocalStorage<string>, input: DesktopServices["input"],
  upload: DesktopPlatformServices["messaging"]["upload"]): DesktopPlatformServices {
  const { desktop } = host;
  const registry = desktop.registry;
  const services = host.services();
  async function project(key: string, viewer: string) {
    const projects = await desktop.factoryProjects?.(viewer);
    const match = projects?.projects.find(p => p.ownerProjectKey === key);
    if (!match?.repositoryKey) throw new CommandError(E.ERR_SCOPE_DENIED);
    return match.repositoryKey;
  }
  const git: DesktopPlatformServices["git"] = {
    async pulls(projectKey, { signal }) {
      const index = await loadLocalNavigationQueryIndex({ callerReason: "pwf3-navigation", registry, signal, reuseSettledLive: true });
      const seen = new Set<string>();
      return index.threads.flatMap(row => row.federation || row.projectKey !== projectKey ? [] :
        (row.prs ?? []).flatMap(({ org, repo, number, title }) => {
          const id = JSON.stringify([org, repo, number]);
          if (seen.has(id)) return [];
          seen.add(id);
          return [{ org, repo, number, title: title ?? "" }];
        }));
    },
    preflight: unsupported, heldWakes: unsupported, drift: unsupported,
    plan: unsupported, commits: unsupported, diff: unsupported, lock: unsupported, detach: unsupported,
    autoDispatch: unsupported, cancelDispatch: unsupported, dispatch: unsupported, watch: unsupported,
    automation: unsupported, resolveWake: unsupported, squashMerge: unsupported, expectBranch: unsupported,
    retainDrift: unsupported, switchBranch: unsupported, draft: unsupported, commitPush: unsupported,
    handoff: unsupported, newWorktree: unsupported, recreate: unsupported, moveMain: unsupported,
    remove: unsupported,
  };
  return {
    ...desktop, input,
    async inventory(_viewer, signal) {
      const index = await loadLocalNavigationQueryIndex({ callerReason: "pwf3-navigation", registry, signal, reuseSettledLive: true });
      return { index, snapshot: { epoch: BigInt(Date.now()), seq: 0n } };
    },
    tcp: {
      services,
      threads: () => services instanceof DesktopThreadServices ? services.threads(leaseTarget.getStore()) : unsupported(),
      hasThread: (_, thread) => services instanceof DesktopThreadServices && services.hasThread(thread),
    },
    pty,
    files: desktopFiles(desktop),
    usage: {
      async activity(thread) {
        return (await desktop.overlay.readThreadPricing(thread)).lines;
      },
      async pricing(thread) {
        const { lines } = await desktop.overlay.readThreadPricing(thread);
        const totals = { inputTokens: 0, outputTokens: 0, totalCostMicros: 0 };
        for (const line of lines) {
          totals.inputTokens += line.inputTokens;
          totals.outputTokens += line.outputTokens;
          totals.totalCostMicros += line.totalCostMicros;
        }
        if (!Object.values(totals).every(Number.isSafeInteger)) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
        return totals;
      },
      analysis: unsupported,
    },
    mcp: { listConnections: async () => (await desktop.backend.listMcpConnections()).connections, resolve: unsupported, reload: unsupported },
    workspace: { launchpad: unsupported, remove: unsupported, archive: unsupported, seen: unsupported,
      settle: unsupported, ensure: unsupported, attach: unsupported, detach: unsupported,
      async materialize({ dirId, launchpad, input, messageOrigin, resolveInput, clearDeveloperInstructions, collaborationMode, ...settings }, caller) {
        if (!caller.threadAuthority) throw new CommandError(E.ERR_SCOPE_DENIED);
        const { clearSkillProfile, ...draft } = launchpad ?? {};
        const sourceInstanceId = caller.authenticatedOrigin;
        const text = input === undefined ? undefined : [{ type: "text" as const, text: input }];
        const { scheduledAction, ...created } = await desktop.backend.materializeDirectoryLaunchpad({
          ...settings, directoryKey: dirId, input: text,
          reviewTarget: settings.reviewTarget?.type === "commit"
            ? { ...settings.reviewTarget, title: settings.reviewTarget.title ?? null } : settings.reviewTarget,
          collaborationMode: collaborationMode && clearDeveloperInstructions
            ? { mode: collaborationMode.mode, settings: { ...collaborationMode.settings, developerInstructions: null } }
            : collaborationMode,
          launchpad: launchpad && {
            ...draft, backend: launchpad.backend, directoryKey: dirId, prompt: input ?? "",
            directoryKind: launchpad.directoryKind, directoryLabel: launchpad.directoryLabel,
            createdAt: launchpad.createdAt, updatedAt: launchpad.updatedAt,
            workMode: launchpad.workMode, executionMode: launchpad.executionMode,
            ...(clearSkillProfile && { codexSkillProfileId: null }),
          },
        }, {
          ...origins.launchpad(caller.threadAuthority),
          sourceInstanceId, messageOrigin, resolveInput: resolveInput ?? (text && (async () => text)),
          turnInputSource: federationTurnInputSource(sourceInstanceId, messageOrigin, true),
        });
        if (!scheduledAction) return omitUndefinedFields(created);
        const { id, kind, origin, status, scheduledFor, createdAt, updatedAt } = scheduledAction;
        return omitUndefinedFields({ ...created, scheduledAction: { id, kind, origin, status, scheduledFor, createdAt, updatedAt } });
      },
      manage: unsupported, available: dir => desktop.backend.applicationWorkspaceExists(dir) },
    placement: { releaseAttention: unsupported, archive: unsupported, restore: unsupported,
      undoArchive: unsupported, react: unsupported, pin: unsupported, undo: unsupported,
      reorderThreads: unsupported, reorderDirectories: unsupported, mount: unsupported, parent: unsupported,
      order: unsupported, collapse: unsupported },
    turns: {
      queueRevision(thread, entry) {
        const current = registry.getQueuedTurnsForThread(thread).find(row => row.queueEntryId === entry);
        return current && queueRow(current).revision;
      },
      latestTurnId: unsupported, messageId: unsupported, restart: unsupported,
      recover: unsupported, review: unsupported, reviewPr: unsupported, extendedReview: unsupported,
      messagingReview: unsupported, control: unsupported, dismissFailed: unsupported, compact: unsupported,
      schedule: unsupported, cancel: unsupported, run: unsupported, execution: unsupported,
      queueExecution: unsupported, cancelExecution: unsupported, option: unsupported, agent: unsupported,
      decide: unsupported, guardian: unsupported, continueEnvironment: unsupported,
      acknowledgeEnvironment: unsupported, dependency: unsupported },
    git,
    streams: { open: unsupported, close: unsupported },
    todos: {
      async reviews(scope) {
        if (scope.kind !== "thread") return unsupported();
        return desktop.reviews.listReviews({ ...local(scope.thread), status: "all" }).reviews;
      },
      async autoFix(thread) {
        const { status } = desktop.reviews.readReviewAutoFix(thread);
        return { enabled: status.armedTurnIds.length > 0, version: JSON.stringify(status) };
      },
      environment: unsupported, write: unsupported,
      review: unsupported, resolve: unsupported, batch: unsupported, check: unsupported, project: unsupported,
      access: unsupported, action: unsupported, reviewedStart: desktop.reviewedStart, plan: unsupported,
      disarm: unsupported, deploy: unsupported, acknowledge: unsupported },
    operator: {
      async requests(thread, filter) {
        if (filter === "dismissed") return unsupported();
        const response = desktop.questions.list(thread);
        return { ...response, serverRequests: desktop.questions.listPending(thread) };
      },
      reply: unsupported,
    },
    notifications: {
      async snapshot() {
        const result = await desktop.notices({ action: "snapshot" }, { titled: true });
        if (!result.ok) throw new CommandError(E.ERR_INTERNAL);
        return result.snapshot;
      },
      seen: unsupported, dismiss: unsupported, manage: unsupported },
    handoff: {
      async prepare(input) {
        return omitUndefinedFields(await handoffService(desktop, input).prepare(input));
      },
      async import(input, caller) {
        return omitUndefinedFields(await handoffService(desktop, input).receive(caller.authenticatedOrigin, input));
      },
      async send({ threadId, backend, ...input }) {
        return omitUndefinedFields(await handoffService(desktop, input).send({
          ...input, sourceBackend: backend, sourceThreadId: threadId,
        }));
      },
    },
    messaging: { supportsPdf: unsupported, destinations: unsupported, binding: unsupported, deliver: unsupported,
      upload },
    factory: {
      async items(projectKey, { authenticatedOrigin }) {
        const repository = await project(projectKey, authenticatedOrigin);
        const result = await desktop.backend.readFactoryPeerLocalItems?.({ repositoryKeys: [repository] });
        if (!result) throw new CommandError(E.ERR_INTERNAL);
        if (result.truncated) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
        return result.items.flatMap(row => {
          if (row.peer || row.projectKey !== projectKey) return [];
          const step = row.run?.running?.stepId ?? row.run?.failed?.stepId
            ?? row.plan.find(p => p.status === "current" || p.status === "blocked")?.step.id;
          return step ? [{ projectKey, runId: row.key, step, generation: BigInt(row.run?.updatedAt ?? row.lastActivityAt) }] : [];
        });
      },
      async pulls(key, caller) {
        await project(key, caller.authenticatedOrigin);
        return git.pulls(key, caller);
      },
      async policies(key, { authenticatedOrigin }) {
        const repository = await project(key, authenticatedOrigin);
        const result = await desktop.backend.readFactoryPeerPolicies?.({ repositoryKeys: [repository] });
        if (!result) throw new CommandError(E.ERR_INTERNAL);
        return result.policies.filter(p => p.ownerProjectKey === key)
          .map(p => ({ enabled: p.effectiveMode !== "off", version: JSON.stringify(p) }));
      },
      step: unsupported,
      openPr: unsupported, continuation: unsupported, autopilot: unsupported, refinery: unsupported },
    research: { snapshot: unsupported, changes: unsupported, events: unsupported, search: unsupported,
      item: unsupported, harnessStatus: unsupported, harnessCheck: unsupported,
      async swarms() {
        const result = await desktop.research.listMathosSwarms();
        if (!result.ok) throw new CommandError(E.ERR_INTERNAL);
        if (result.truncated) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
        return result.swarms.map(({ session, swarm }) => ({ id: session, name: swarm }));
      },
      work: unsupported, prepare: unsupported, withdraw: unsupported, update: unsupported, start: unsupported,
      reconcile: unsupported },
    checkout: {
      async discover(caller) {
        return (await checkoutViews(desktop, caller)).map(({ resource }) => resource);
      },
      status: unsupported, request: unsupported, extend: unsupported,
      release: unsupported, cancel: unsupported, delegate: unsupported },
    host: { capture: unsupported, shutdown: unsupported, update: unsupported, policy: unsupported,
      peers: unsupported, probe: unsupported, launch: unsupported, trust: unsupported, icon: unsupported,
      name: unsupported, intake: unsupported, peerPolicy: unsupported, membership: unsupported },
  };
}

type Client = ReturnType<typeof desktopClient>;
type Backend = FederationRemoteBackendClient;
type Args = ConstructorParameters<typeof FederationRemoteBackendClient>;
type Input<K extends keyof Backend> = Backend[K] extends (request: infer R, ...args: never[]) => unknown ? R : never;
const identity = ({ backend, threadId }: ThreadKey) => ({ backend, threadId });

// Choose the operation before dispatch. An explicit false, null, or
// recovery payload is part of the request, even when it looks like a default.
function representable(request: object, ...fields: string[]) {
  return Object.entries(request).every(([name, value]) => value === undefined
    || name === "backend" || name === "threadId" || fields.includes(name));
}

function composerSettings(request: Input<"startTurn">) {
  const { backend: _backend, threadId: _thread, queueEntryId: _queue, input: _input,
    acpRuntime, collaborationMode, messageOrigin: _origin, boundedStart: _bounded,
    factoryBuilderIsolation: _isolation, federationTarget: _target, ...settings } = pickFederatedStartTurnIngress(request, [], undefined);
  const origin = request.messageOrigin;
  function attribution({ kind, sourceThread, threadTodo }: NonNullable<typeof origin>) {
    if (kind === "messaging" || kind === "pwragent") throw new CommandError(E.ERR_SCOPE_DENIED);
    if (!sourceThread) return { kind };
    const { instanceId: _owner, instanceLabel: _label, celestialIcon: _icon, ...source } = sourceThread;
    return { kind, sourceThread: source, ...(threadTodo && { threadTodo }) };
  }
  const mode = collaborationMode?.settings;
  const { developerInstructions, ...modeSettings } = mode ?? {};
  const { configValues, ...runtime } = acpRuntime ?? {};
  return {
    ...settings,
    ...(request.mountCreatedThreads === false && { mountCreatedThreads: false as const }),
    ...(origin && { messageOrigin: attribution(origin) }),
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

function steerRecovery(request: Input<"steerTurn">) {
  if (!request.fallback) return { fallback: "none" as const };
  const { displayText, turn } = request.fallback;
  const { input, executionMode, approvalPolicy, sandbox, steerFallbackInputSource, messageOrigin, collaborationMode, ...settings } = turn;
  if (executionMode === "full-access" || approvalPolicy || sandbox || messageOrigin || steerFallbackInputSource) {
    throw new CommandError(E.ERR_SCOPE_DENIED);
  }
  const text = input.every(item => item.type === "text") ? input.map(item => item.text) : undefined;
  if (!text && digest(input) !== digest(request.input)) throw new CommandError(E.ERR_INVALID_REQUEST);
  const mode = composerSettings({ backend: request.backend, threadId: request.threadId, input, collaborationMode });
  return { fallback: "queue" as const, followUp: omitUndefinedFields({
    ...settings, ...mode, executionMode, displayText, text,
  }) };
}

function nativeDurable({ request }: Durable, steer: boolean) {
  const [item] = request.input;
  return steer === ("expectedTurnId" in request)
    && request.input.length === 1 && item?.type === "text" && Object.keys(item).every(key => key === "type" || key === "text");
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
    await rename(temp, join(folder, id));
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

function durableLookup(client: Client, key: RequestKey, tag: TurnReceipt["tag"]): Lookup {
  return { tag, requestId: key.id, target: {
    ...identity(key), ...(tag === "turn.start" && key.callerScope === FACTORY_ADMISSION_CALLER_SCOPE && { factoryAdmission: true as const }),
  }, owner: client.peer,
    ...(key.callerScope !== undefined && { callerScope: key.callerScope }) };
}

async function readReceipt(client: Client, key: RequestKey, tag: TurnReceipt["tag"]) {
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
  const deadline = AbortSignal.timeout(60000);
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
      const command: Dispatch = {
        owner: client.peer, requestId: id, payloadHash: Buffer.from(payloadHash, "hex"),
        createdAtMs: BigInt(createdAt), target: { ...identity(request), durableFiles: true },
        tag: "turn.start", typedInput: { ...composerSettings(request), input: text, queuePolicy: "queue", resources, durableFiles },
      };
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
  const turnId = receipt.result?.turnId;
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
  const command: Dispatch = "expectedTurnId" in request
    ? { ...key, tag: "turn.steer", typedInput: { input: item.text, expectedTurnId: request.expectedTurnId, fallback: "none" } }
    : { ...key, tag: "turn.start", typedInput: {
      ...composerSettings(request), input: item.text, queuePolicy: request.boundedStart ? "reject" : "queue",
      ...(request.boundedStart && { boundedStart: request.boundedStart }),
      ...(request.factoryBuilderIsolation && { factoryBuilderIsolation: request.factoryBuilderIsolation }),
    } };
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

const historyPrefix = "pwf3:turn:";

async function transcript(client: Client, thread: ThreadKey, turnId: string, items: HistorySegment[], signal: AbortSignal, desktop = false) {
  const entries: AppServerThreadEntry[] = [];
  const messages: AppServerThreadMessage[] = [];
  const downloaded = new Map<string, string>();
  for (let i = 0; i < items.length;) {
    const { itemId, role } = items[i]!;
    const start = i;
    while (items[i]?.itemId === itemId && items[i]?.entry) i++;
    const entry = i > start ? decodeEntry(turnId, items.slice(start, i)) : undefined;
    const text: string[] = [];
    const images = new Map<number, string>();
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
    for (const [slot, ref] of resources) {
      let url = downloaded.get(ref.transferId);
      if (!url) {
        const { bytes } = await client.transfers.transcriptMedia(thread, turnId, ref, signal);
        url = "data:" + ref.mediaType + ";base64," + Buffer.from(bytes).toString("base64");
        downloaded.set(ref.transferId, url);
      }
      images.set(slot, url);
    }
    const content = text.join("");
    if (entry) {
      if (entry.type === "message") {
        entry.text = content;
        messages.push(entry);
      }
      installImages(entry, images);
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

// search.content selects threads and matches one literal substring. Every
// other filter or query form needs the owner's full search. A new filter must
// choose before it compiles.
const NATIVE_SEARCH_FILTERS = {
  backend: "native", projectKeys: "native", machines: "viewer", includeArchived: "owner", dateRange: "owner",
  directoryIds: "owner", directoryPaths: "owner", models: "owner", threadFilter: "owner",
} as const satisfies Record<keyof Required<ThreadSearchFilters>, "native" | "viewer" | "owner">;

function needsOwnerSearch({ query = "", filters = {}, contentMode, semanticMode }: ThreadSearchRequest) {
  // The owner strips @project, is: and has: tokens, then matches every term,
  // phrase or alternative. Only a single word has the same substring hits.
  const inline = parseThreadSearchFilterQuery(query);
  return !isSingleTranscriptWord(query.trim()) || contentMode === "metadata" || semanticMode === "required"
    || inline.projects.length > 0 || !!inline.threadFilter
    || (Object.keys(NATIVE_SEARCH_FILTERS) as (keyof ThreadSearchFilters)[]).some(key => {
      if (NATIVE_SEARCH_FILTERS[key] !== "owner") return false;
      const value = filters[key];
      return key === "threadFilter" ? !!normalizeNavigationThreadFilter(filters.threadFilter)
        : Array.isArray(value) ? value.length > 0 : !!value;
    });
}

// Select on every call. A backend can outlive the connection it was created
// on, including a successful migration from the standalone listener.
export class DesktopRemoteBackend extends FederationRemoteBackendClient {
  private readonly searches = new Map<string, AbortController | null>();

  constructor(private readonly native: () => Client | undefined,
    private readonly roots: () => readonly string[], rpc: Args[0],
    transform?: Args[1], prepare?: Args[2], localId?: Args[3], preferred?: EngineResolver, pendingReads?: Args[6]) {
    super(rpc, transform, prepare, localId, native, preferred, pendingReads);
    this.localId = localId;
  }

  private readonly localId: Args[3];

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
    const { backend, model, reasoningEffort: effort } = request.recent;
    if (!client || request.scope !== "composer" || !model || !representable(request.recent, "model", "reasoningEffort")) {
      return super.recordModelSettingsRecent(request);
    }
    const result = await client.command({
      ...admission(client), tag: "model.record", target: { owner: client.peer }, typedInput: { backend, model, ...(effort !== undefined && { effort }) },
    });
    if (result.outcome !== "completed") throw new Error("Model selection was not recorded.");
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
    if (!client) return super.materializeDirectoryLaunchpad(...args);
    const [{ directoryKey, launchpad, input, federationTarget: _target, collaborationMode, ...settings }, options] = args;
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
      if (executionMode === "full-access" || row.directoryKey !== directoryKey) throw new CommandError(E.ERR_SCOPE_DENIED);
      return {
        backend, executionMode, workMode, directoryKind, directoryLabel, directoryPath, createdAt, updatedAt,
        model, agent, acpRuntime, branchName, reasoningEffort, fastMode, serviceTier, cyberAccessProgram,
        ...(codexSkillProfileId === null ? { clearSkillProfile: true as const } : { codexSkillProfileId }),
        codexModelProviderId, mcpConnectionIds, mcpProviderServersEnabled, codexEnvironmentId,
        codexEnvironmentActionId, codexEnvironmentExecutionTarget, messagingToolUpdateMode, tokenMiserEnabled,
        prAutoDispatchEnabled, parentThreadId, parentThreadBackend, parentThreadInstanceId,
      };
    }
    const { messageOrigin, collaborationMode: mode, clearDeveloperInstructions } = composerSettings({
      backend: launchpad?.backend ?? "codex", threadId: directoryKey, input: [], collaborationMode, messageOrigin: options?.messageOrigin,
    });
    const typedInput = omitUndefinedFields({
      ...settings, messageOrigin, collaborationMode: mode, clearDeveloperInstructions, input: staged?.input,
      reviewTarget: settings.reviewTarget?.type === "commit"
        ? { ...settings.reviewTarget, title: settings.reviewTarget.title ?? undefined } : settings.reviewTarget,
      launchpad: launchpad && project(launchpad),
    });
    const resources = staged?.fingerprints.length ? await staged.upload(client.resources, client.peer, directoryKey) : undefined;
    try {
      const receipt = await client.command({
        ...admission(client, settings.operationId), tag: "launchpad.materialize", target: { dirId: directoryKey },
        typedInput: { ...typedInput, ...(resources && { resources }) },
      }, signal);
      if (receipt.tag !== "launchpad.materialize" || receipt.outcome !== "completed" || !receipt.result) {
        throw new Error("Launchpad creation was not confirmed.");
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
    const receipt = await client.command({
      ...admission(client), tag: "thread.create", target: { owner: client.peer },
      typedInput: { ...settings, ...(directoryKey !== undefined && { projectKey: directoryKey }) },
    }, AbortSignal.timeout(600000));
    if (receipt.tag !== "thread.create" || receipt.outcome !== "completed" || !receipt.result) {
      throw new Error("Thread creation was not confirmed.");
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
      throw new Error("Fork was not confirmed.");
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
    if (request.before?.startsWith(historyPrefix)) throw new CommandError(E.ERR_CURSOR_EXPIRED);
    return super.readThread(request);
  }

  protected override nativeHistory(client: Client) {
    return async (request: Input<"readThread">) => {
      const anchored = request.before?.startsWith(historyPrefix);
      // Only Codex can redeem native transcript image slots. Select the
      // inline representation before the first read, even on rich peers.
      if ((request.backend ?? "codex") !== "codex" || !client.desktopHistory
        || !representable(request, "limit", "before", "federationTarget")
        || (request.before !== undefined && !anchored)
        || (request.limit !== undefined && (!Number.isInteger(request.limit) || request.limit < 1 || request.limit > 200))) {
        if (anchored) throw new CommandError(E.ERR_CURSOR_EXPIRED);
        return super.readThread(request);
      }
      return client.shareRead(request, () => this.readNativeThread(client, request));
    };
  }

  private async readNativeThread(client: Client, request: Input<"readThread">): ThreadRead {
    const backend = request.backend ?? "codex";
    const thread = { threadId: request.threadId, backend };
    const signal = AbortSignal.timeout(30000);
    const turns: Awaited<ReturnType<typeof transcript>>[] = [];
    const limit = request.limit ?? 20;
    let before = request.before?.slice(historyPrefix.length);
    let snapshot: ReplayCursor | undefined;
    const seen = new Set<string>();
    if (before) seen.add(before);
    let bytes = 0;
    do {
      const page = unwrap(await client.history.read({
        thread, limit: limit - turns.length, desktop: true, ...(before && { beforeTurnId: before }),
      }, 30000, signal));
      if (snapshot && (snapshot.epoch !== page.snapshot.epoch || snapshot.seq !== page.snapshot.seq)) {
        throw new CommandError(E.ERR_CURSOR_EXPIRED);
      }
      snapshot = page.snapshot;
      for (const turn of page.turns.reverse()) {
        if (seen.has(turn.turnId)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
        seen.add(turn.turnId);
        const items = unwrap(await fillHistoryTurn(page, turn, gapCursor =>
          client.history.read({ thread, limit: 1, desktop: true, gapCursor }, 30000, signal)));
        const transfers = new Map<string, ResourceRef>();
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
          if (bytes > 32 * 1024 * 1024) throw new CommandError(E.ERR_ITEM_TOO_LARGE);
        }
        turns.push(await transcript(client, thread, turn.turnId, items, signal, true));
      }
      before = page.earlierTurnId;
      if (before && before !== page.turns.at(-1)?.turnId) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    } while (before && turns.length < limit);
    turns.reverse();
    const entries = turns.flatMap(turn => turn.entries);
    const messages = turns.flatMap(turn => turn.messages);
    return this.transformReadThreadResponse({
      ...thread, fetchedAt: Date.now(),
      replay: {
        entries, messages,
        lastUserMessage: messages.findLast(m => m.role === "user")?.text,
        lastAssistantMessage: messages.findLast(m => m.role === "assistant")?.text,
        pagination: { supportsPagination: true, hasPreviousPage: !!before, previousCursor: before && historyPrefix + before },
      },
    });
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

  private async submitInput(client: Client, request: Input<"startTurn"> | Input<"steerTurn">,
    requestId: string | undefined, expectedTurnId?: string) {
    const signal = AbortSignal.timeout(60000);
    const sender = this.localId?.();
    const staged = await prepareDesktopTurnInput(request.input.map(item =>
      sender && item.type === "text" ? { ...item, text: qualifyThreadUrlsInText(item.text, sender) } : item), this.roots(), signal);
    const target = identity(request);
    const base = { ...admission(client, requestId), target };
    const command: Dispatch = expectedTurnId === undefined
      ? { ...base, tag: "turn.start", typedInput: { ...composerSettings(request as Input<"startTurn">), input: staged.input, queuePolicy: "queue" } }
      : { ...base, tag: "turn.steer", typedInput: {
        input: staged.input, expectedTurnId, ...steerRecovery(request as Input<"steerTurn">),
        ...("delivery" in request && request.delivery && request.delivery !== "new_turn" && { delivery: request.delivery }),
        ...(request.mountCreatedThreads === false && { mountCreatedThreads: false }),
      } };
    if (!staged.fingerprints.length) return client.command(command, signal);
    const upload = async () => {
      command.typedInput.resources = await staged.upload(client.resources, client.peer, target);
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

  protected override nativeTurns(client: Client, legacy: TurnEngine): TurnEngine {
    return {
      start: request => this.nativeStart(client, request),
      submit: async input => {
        const request = structuredClone(input);
        const layout = client.fileSession && durableFileLayout(request);
        if (layout) return submitFiles(client, request, layout);
        if (!nativeDurable(request, false)) return legacy.submit(request);
        const result = await submitDurable(client, request);
        if ("operation" in result) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
        return result;
      },
      get: async request => {
        const result = await recoverDurable(client, request, "turn.start");
        if (result === undefined) return legacy.get(request);
        if (!result) return null;
        if ("operation" in result) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
        return result;
      },
    };
  }

  override async submitSteerRequest(request: Input<"submitSteerRequest">) {
    const client = this.native();
    if (!client || !nativeDurable(request, true)) return super.submitSteerRequest(request);
    const result = await submitDurable(client, request);
    if (!("operation" in result)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result;
  }

  override async getSteerRequest(request: Input<"getSteerRequest">) {
    const client = this.native();
    const result = client && await recoverDurable(client, request, "turn.steer");
    if (result === undefined) return super.getSteerRequest(request);
    if (!result) return null;
    if (!("operation" in result)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result;
  }

  override async replaceQueuedMessage(request: Input<"replaceQueuedMessage">): ReturnType<Backend["replaceQueuedMessage"]> {
    const client = this.native();
    if (!client) return super.replaceQueuedMessage(request);
    const replacement = composerSettings(request).messageOrigin;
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
    const result = await this.submitInput(client, request, request.queueEntryId);
    if (result.tag !== "turn.start" || result.outcome === "failed" || result.outcome === "cancelled"
      || (!result.result && !(result.state === "accepted" && result.queueEntryId))) throw new Error("Turn submission was not confirmed.");
    return { backend: request.backend, threadId: request.threadId, turnId: result.result?.turnId ?? "",
      queueStatus: result.result ? "started" : "queued", queueEntryId: result.queueEntryId };
  }

  override async steerTurn(request: Input<"steerTurn">): ReturnType<Backend["steerTurn"]> {
    const client = this.native();
    if (!client) return super.steerTurn(request);
    const result = await this.submitInput(client, request, request.requestId, request.expectedTurnId);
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

  override async cancelThreadContentSearch(request: Input<"cancelThreadContentSearch">) {
    const controller = this.searches.get(request.searchId);
    if (controller) controller.abort();
    else if (controller === null || !this.native()) await super.cancelThreadContentSearch(request);
  }

  override async searchThreadContent(...args: Parameters<Backend["searchThreadContent"]>): Promise<ThreadSearchResponse> {
    const client = this.native();
    if (!client) return super.searchThreadContent(...args);
    const [{ request, searchId }, options] = args;
    const query = request.query?.trim() ?? "";
    const filters = request.filters ?? {};
    if (needsOwnerSearch(request)) {
      this.searches.get(searchId)?.abort();
      this.searches.set(searchId, null);
      try { return await super.searchThreadContent(...args); }
      finally { if (this.searches.get(searchId) === null) this.searches.delete(searchId); }
    }
    const limit = normalizeThreadSearchLimit(request.limit);
    const results: ThreadSearchResponse["results"] = [];
    const deadline = options?.deadlineAt ?? Date.now() + 30000;
    const remaining = () => Math.max(1, deadline - Date.now());
    const task = new AbortController();
    const signal = AbortSignal.any([task.signal, AbortSignal.timeout(remaining()), ...(options?.signal ? [options.signal] : [])]);
    this.searches.get(searchId)?.abort();
    this.searches.set(searchId, task);
    let truncated = false;
    const found = new Set<string>();
    const search = async (scope: import("../app-server/pwf3-search-projection").SearchRequest["scope"], hits: number, title?: string) => {
      const { count } = unwrap(await client.history.callStream({ scope, query, limit: hits }, remaining(), signal, hit => {
        const { backend, threadId } = hit.thread;
        const identityKey = JSON.stringify([backend, threadId]);
        if (!isAppServerBackendKind(backend) || found.has(identityKey)
          || (filters.backend && filters.backend !== "all" && filters.backend !== backend)) return;
        if (results.length >= limit) { truncated = true; return; }
        found.add(identityKey);
        results.push({
          backend, threadId, identityKey, title: title ?? threadId, source: backend, linkedDirectories: [],
          confidence: "high", score: 1, matchReasons: [{ kind: "provider_content_match" }],
          snippets: [{ scope: "provider_content", text: hit.excerpt, turnId: hit.turnId }],
        });
      }));
      return count;
    };
    try {
      if (filters.projectKeys?.length) {
        for (const projectKey of new Set(filters.projectKeys)) {
          // Project hits are distinct threads. A full answer may have more.
          const wanted = limit - results.length;
          const scope = { kind: "project" as const, projectKey, ...(filters.backend && filters.backend !== "all" && { backend: filters.backend }) };
          if (await search(scope, wanted) === wanted) truncated = true;
          if (results.length >= limit) break;
        }
      } else {
        // An owner-wide search has no single native selector. Use only
        // viewer-visible identities, bounded by one inventory page.
        const schema = collections[Id.THREAD_LIST];
        const page = unwrap(await client.navigation.read({
          collection_id: Id.THREAD_LIST, page_limit: 200,
          scope_params: encodeValue(schema.scope, { kind: "lens", projection: "full", selector: { lensId: "inventory" } }),
        }, remaining(), signal));
        if (page.kind !== "Page") unsupported();
        truncated = !!page.next_cursor;
        for (const item of page.items) {
          const { backend, threadId, title } = decodeValue(schema.item, item);
          if (filters.backend && filters.backend !== "all" && filters.backend !== backend) continue;
          // A result keeps one excerpt per thread. More hits in the same
          // thread would only stream and scan items the viewer discards.
          await search({ kind: "thread", thread: { backend, threadId } }, 1, title);
          if (results.length >= limit) break;
        }
      }
      // Match the owner's full search: a full page may have more results.
      truncated ||= results.length >= limit;
      return {
        backend: filters.backend ?? "all", fetchedAt: Date.now(), query, filters, results, truncated,
        contentMode: request.contentMode ?? "available", semanticMode: "disabled",
        searchedScopes: ["provider_content"], unavailableScopes: [],
      };
    } finally {
      if (this.searches.get(searchId) === task) this.searches.delete(searchId);
    }
  }
}
