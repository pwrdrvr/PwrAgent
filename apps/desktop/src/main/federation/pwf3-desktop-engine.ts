import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { setTimeout as waitForReceipt } from "node:timers/promises";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { CommandError, commandHash, type CommandReceiptStore } from "@pwragent/owner-core/pwf3-command-receipts";
import { DURABLE_TURN_REQUEST_RETENTION_MS } from "@pwragent/shared/contracts/durable-turn-requests";
import type { FederationCapability, FederationReceiverPermissions } from "@pwragent/shared/contracts/federation";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { Pwf3GrantScope, WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import type { Dispatch, DomainRead, Lookup, Receipt, ReplayCursor, SubscriptionChange, ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { durableFederationCallerScope } from "@pwragent/shared/contracts/durable-turn-requests";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import type { QueryResult } from "../app-server/pwf3-domain-dispatch";
import type { HistoryWindow } from "../app-server/pwf3-history-projection";
import { checkHostFilePathSafety } from "../host-path-safety";
import { createPwf3CommandReceiptStore } from "../storage/desktop-federation-storage";
import type { DesktopCommand, FederationRemoteBackendClient } from "./federation-backend-bridge";
import type { FederationPtyExitParams, FederationRemotePtyOperations } from "./federation-pty-service";
import { FederationServices } from "./federation-services";
import { federationReadThreadDedupKey } from "./federation-thread-read";
import { bindApplication } from "./pwf3-application";
import { createDesktopDomainDispatcher, local, omitUndefinedFields, page as desktopPage } from "./pwf3-desktop-domain-adapter";
import { createDesktopEventPublisher } from "./pwf3-desktop-event-publisher";
import { createDesktopHistoryAdapter } from "./pwf3-desktop-history-adapter";
import {
  boundedBody, buildDesktopPlatformServices, operatorText, policyState, readCheckoutViews,
  type DesktopEngineServices,
} from "./pwf3-desktop-owner-bindings";
import { createDesktopPlatformHandlers, terminalScreen, type DesktopPlatformServices } from "./pwf3-desktop-platform-handlers";
import {
  createDesktopResourceAdapter, desktopFilePush, desktopHistoryMedia, desktopMessagingAttachment,
  desktopThreadFileInput, desktopTransfers, desktopTurnInput,
} from "./pwf3-desktop-resource-adapter";
import { gatewayOffer, nativeScopes } from "./pwf3-production-policy";
import { steerInputOutcome } from "./turn-input-viewers";

export { DesktopRemoteBackend } from "./pwf3-desktop-remote-backend";
export type {
  DesktopAdminHostPorts, DesktopEngineServices, DesktopMessagingDestinationPorts,
  DesktopMessagingOriginalsPorts, DesktopOutpostHostPorts,
} from "./pwf3-desktop-owner-bindings";

type Binding = Parameters<typeof bindApplication>;
type Host = Binding[2];
type Application = ReturnType<typeof bindApplication>;
type Destination = Extract<Dispatch, { tag: "messaging.upload" }>["target"];
type Handoff = Pick<import("./thread-instance-handoff-service").ThreadInstanceHandoffService, "send" | "prepare" | "receive">;
type Backend = FederationRemoteBackendClient;
type Input<K extends keyof Backend> = Backend[K] extends (request: infer R, ...args: never[]) => unknown ? R : never;
type ThreadRead = ReturnType<Backend["readThread"]>;
type ShareRead = (request: Input<"readThread">, load: () => ThreadRead) => ThreadRead;

type DesktopHost = Omit<Host, "domain" | "nativeScopes" | "historySearch" | "resources" | "routing" | "permissions"> & {
  routing: NonNullable<Host["routing"]>;
  permissions(): FederationReceiverPermissions & ReturnType<Host["permissions"]>;
  allowPeerAdmin?: (viewer: string, target: string) => boolean;
  waitForReconnect?: (peer: string, signal: AbortSignal) => Promise<void>;
  desktop: DesktopEngineServices;
};

function unsupported(): never {
  throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
}

function unwrap<T>(result: Pwf3IpcResult<T>) {
  if (!result.ok) throw Object.assign(new Error("PWF3 request failed (" + result.error.code + ")"), result.error);
  return result.value;
}

function admission(client: { peer: string }, requestId: string = randomUUID()) {
  return { owner: client.peer, requestId, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32) };
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const originFencedTags = new Set<string>([
  "thread.fork", "handoff.send", "agent.stop", "thread.rename", "thread.hibernate", "thread.lock",
  "thread.tokenMiser", "thread.model", "agent.writeMemory", "mcp.configure", "thread.archive",
  "thread.restore", "thread.undoArchive", "thread.undoPlacement", "thread.mount", "thread.parent",
  "thread.order", "thread.collapse", "thread.dismissFailed", "thread.compact", "thread.schedule",
  "thread.cancelSchedule", "thread.runScheduled", "thread.execution", "thread.queueExecution",
  "thread.cancelExecution", "thread.option", "thread.agent", "thread.decision", "thread.guardian",
  "thread.continueEnvironment", "thread.acknowledgeEnvironment", "thread.dependency",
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
  const reconnectWaiters = new Map<string, Set<() => void>>();
  const ingress = (viewer: string) => {
    const hop = links.has(viewer) ? viewer : routing.next(viewer);
    return hop ? links.get(hop)?.session : undefined;
  };
  const scopedPermissions = () => ({ ...host.permissions(), peerAdmin: host.allowPeerAdmin });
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
    async retainedMedia(_caller: string, thread: ThreadKey, selector: { url: string; kind: "image" | "audio" | "pdf" | "pdfCover" }) {
      const { backend } = desktop;
      if (selector.kind === "image" && backend.readTranscriptImage) {
        const res = await backend.readTranscriptImage({
          url: selector.url,
          ...(isAppServerBackendKind(thread.backend) && { backend: thread.backend }),
          ...(thread.threadId && { threadId: thread.threadId }),
        });
        return { bytes: Buffer.from(res.dataBase64, "base64"), name: "image", mediaType: res.mimeType };
      }
      if (selector.kind === "audio" && backend.readTranscriptAudio) {
        const dataUrl = await backend.readTranscriptAudio({ path: selector.url });
        const match = /^data:([^;,]+);base64,(.+)$/u.exec(dataUrl);
        if (!match) throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
        return { bytes: Buffer.from(match[2], "base64"), name: "audio", mediaType: match[1] };
      }
      if (selector.kind === "pdfCover" && backend.renderTranscriptPdfCover) {
        const res = await backend.renderTranscriptPdfCover({ path: selector.url });
        const dataUrl = (res as { dataUrl?: string; coverDataUrl?: string }).dataUrl
          ?? (res as { coverDataUrl?: string }).coverDataUrl;
        const match = dataUrl ? /^data:([^;,]+);base64,(.+)$/u.exec(dataUrl) : null;
        if (!match) throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
        return { bytes: Buffer.from(match[2], "base64"), name: "cover.png", mediaType: match[1] };
      }
      if (selector.kind === "pdf" && backend.readTranscriptPdf) {
        const res = await backend.readTranscriptPdf({ path: selector.url } as Parameters<NonNullable<typeof backend.readTranscriptPdf>>[0]);
        const b64 = (res as { dataBase64?: string }).dataBase64;
        if (!b64) throw new CommandError(E.ERR_RESOURCE_NOT_FOUND);
        return { bytes: Buffer.from(b64, "base64"), name: "document.pdf", mediaType: "application/pdf" };
      }
      throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
    },
  };

  // Bound idle journal metadata. An evicted thread gets a fresh epoch so
  // a still-retained page or gap token can never alias the replacement.
  const cursors = new Map<string, ReplayCursor>();
  const key = (backend: string, id: string) => JSON.stringify([backend, id]);
  const epoch = () => BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
  const cursor = ({ backend, threadId }: ThreadKey) => {
    const id = key(backend, threadId);
    const value = cursors.get(id) ?? { epoch: epoch(), seq: 0n };
    cursors.delete(id);
    if (cursors.size >= 512) cursors.delete(cursors.keys().next().value!);
    cursors.set(id, value);
    return value;
  };
  const projections = createDesktopHistoryAdapter({ registry, cursor, visible, media: desktopHistoryMedia(owner, access) });
  type Feed = ReturnType<ReturnType<typeof createDesktopEventPublisher>["thread"]>;
  type Producer = Feed & { users: number };
  type Producers = { all: Map<string, Producer>; idle: Set<string> };
  const feeds = new Map<string, Producers>();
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
        const seen = new Set<string>();
        for await (const hit of source.index({ ...request, limit: Number.MAX_SAFE_INTEGER }, signal)) {
          const id = key(hit.thread.backend, hit.thread.threadId);
          if (seen.has(id)) continue;
          seen.add(id);
          yield hit;
          if (seen.size === request.limit) return;
        }
      },
      async capture(thread, signal) {
        const link = ingress(viewer);
        if (!link || !visible(viewer, thread)) return;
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
        const feed = group.all.get(id) ?? { ...publisher.thread(viewer, thread, link.signal), users: 0 };
        group.all.set(id, feed);
        const release = retain(group, id, feed);
        try {
          const snapshot = feed.cursor();
          const result = await source.capture(thread, signal);
          if (link.signal.aborted || group.all.get(id) !== feed || !result) return;
          const current = feed.cursor();
          if (current.epoch !== snapshot.epoch || current.seq !== snapshot.seq) throw new CommandError(E.ERR_CURSOR_EXPIRED);
          return { ...result, snapshot };
        } finally {
          release();
        }
      },
    };
  };
  const turn = desktopTurnInput({ redeemTurn: (...args) => app.resources.redeemTurn(...args) }, ingress);
  const inbox = desktopThreadFileInput({ threadPrompt: (...args) => app.resources.threadPrompt(...args) }, ingress);
  const attachment = desktopMessagingAttachment({ redeemUpload: (...args) => app.resources.redeemUpload(...args) }, ingress);
  const commands = new Map<string, { session: Session; feed: Feed; changed(): void }>();
  function observe(store: CommandReceiptStore): CommandReceiptStore {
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
      read: id => store.read(id),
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
  const filePushEnabled = (viewer: string) => !!filePush
    && host.permissions().filePush && capabilities(viewer).includes("file_push");
  const terminals = terminalLeases(host, ingress, () => publisher);
  const leaseTarget = new AsyncLocalStorage<string>();
  let acknowledge: ReturnType<typeof createDesktopPlatformHandlers>["acknowledgePty"];

  function dispatcher() {
    const ports = buildDesktopPlatformServices({
      owner,
      desktop,
      services: host.services(),
      isThreadServices: (s): s is DesktopThreadServices => s instanceof DesktopThreadServices,
      pty: terminals.ports,
      leaseTarget,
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
    ports.stampOrigin = (viewer, thread) => app.origins.stamp(viewer, thread.backend, thread.threadId);
    ports.snapshots = desktopSnapshots(desktop, ports, publisher, viewer => ingress(viewer)?.signal, owner);
    const handlers = createDesktopPlatformHandlers(ports);
    acknowledge = handlers.acknowledgePty.bind(handlers);
    if (desktop.backend.setThreadPin) {
      const setPin = desktop.backend.setThreadPin.bind(desktop.backend);
      handlers.writes.threadPin = async (thread, { enabled, rank }) => {
        const { pinnedRank } = await setPin({
          ...local(thread), ...(rank === undefined ? { pinned: enabled } : { pinnedRank: rank }),
        });
        return { state: "completed", outcome: "completed", result: pinnedRank === undefined ? {} : { pinnedRank } };
      };
    }
    if (desktop.backend.setThreadReaction) {
      const setReaction = desktop.backend.setThreadReaction.bind(desktop.backend);
      handlers.writes.threadReaction = async (thread, { reaction, present }) => {
        const { reactions } = await setReaction({ ...local(thread), emoji: reaction, present: present ?? true });
        return { state: "completed", outcome: "completed", result: { reactions } };
      };
    }
    terminals.ports.open = async ({ thread, columns, rows, streamId, resumeSessionId, dirId }, { authenticatedOrigin: viewer }) => {
      const session = ingress(viewer);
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
      if (!result.snapshot || session !== ingress(viewer)) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      terminals.attach(viewer, session, streamId, result.sessionId, result.snapshot);
      const lease = terminals.lease(viewer, result.sessionId, streamId);
      if (!lease) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      const { cols, rows: height, seq } = result.snapshot;
      return omitUndefinedFields({
        sessionId: result.sessionId, lease, columns: cols, rows: height, outputSeq: BigInt(seq),
        thread: resolved, cwd: result.cwd, shell: result.shell, status: result.status, foregroundCommand: result.foregroundCommand,
      });
    };
    handlers.writes.ptyReattach = async ({ sessionId }, { streamId, lease, lastOutputSeq }, { authenticatedOrigin: viewer }) => {
      const session = ingress(viewer);
      if (!session?.peer || (lease && !terminals.ports.owns(viewer, sessionId, lease))) throw new CommandError(E.ERR_SCOPE_DENIED);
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
      admitSteer: (...args) => desktop.backend.steerTurn ? desktop.backend.steerTurn(...args) : unsupported(),
      store: observe(desktop.store ?? createPwf3CommandReceiptStore()),
      allowExecutionOverrides(context, request) {
        if (!("typedInput" in request)) return false;
        if (request.tag === "launchpad.materialize") return !context.callerNamespace && capabilities(context.authenticatedOrigin).includes("turn_control");
        if (request.tag === "thread.create" || request.tag === "thread.fork") {
          const { executionMode, approvalPolicy, sandbox } = request.typedInput;
          return !context.callerNamespace && executionMode !== "full-access" && !approvalPolicy && !sandbox
            && capabilities(context.authenticatedOrigin).includes("turn_control");
        }
        if (request.tag !== "turn.start") return false;
        const { executionMode, sandbox, approvalPolicy, boundedStart } = request.typedInput;
        if (boundedStart) return !!(context.grants & Pwf3GrantScope.SCOPE_FACTORY_OPERATE)
          && capabilities(context.authenticatedOrigin).includes("factory_federation_v2")
          && executionMode === "auto" && sandbox === "workspace-write" && approvalPolicy === "never";
        return executionMode !== "full-access" && sandbox === undefined && approvalPolicy === undefined
          && !context.callerNamespace && capabilities(context.authenticatedOrigin).includes("turn_control");
      },
      authorize(context, request) {
        const viewer = context.authenticatedOrigin;
        const caps = capabilities(viewer);
        if (request.tag.startsWith("admin.") || request.tag.startsWith("outpost.")) {
          if (host.allowPeerAdmin?.(viewer, owner) !== true || !(context.grants & Pwf3GrantScope.SCOPE_PEER_ADMIN)) {
            return false;
          }
        }
        if ((request.tag === "thread.skills" || request.tag.startsWith("files.")) && !host.permissions().filePull) return false;
        if (request.tag.startsWith("pty.") && !host.permissions().remoteShells) return false;
        if (request.tag.startsWith("tcp.") && !host.permissions().portForwarding) return false;
        if (request.tag.startsWith("handoff.")) {
          if (context.callerNamespace || !desktop.handoff() || !caps.includes("turn_control") || !caps.includes("environment_actions")
            || (request.tag !== "handoff.send" && !filePushEnabled(viewer))) return false;
        }
        if (request.tag === "file.push" && !filePushEnabled(viewer)) return false;
        if ((request.tag === "messaging.originals" || request.tag === "messaging.exportOriginal")
          && (!caps.includes("messaging_original_attachments_v1") || !caps.includes("messaging_route") || !caps.includes("thread_navigation"))) {
          return false;
        }
        if ((request.tag === "operator.requests" || request.tag === "operator.state" || request.tag === "operator.reply")
          && !caps.includes("pending_request_control")) return false;
        if (request.tag === "todo.review" || request.tag === "todo.autoFix" || request.tag === "todo.environment") {
          if (!caps.includes("thread_detail")) return false;
        }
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
        }
        if ((request.tag === "thread.create" || request.tag === "thread.fork") && "typedInput" in request) {
          const input = request.typedInput;
          if (input.parentThreadInstanceId && input.parentThreadInstanceId !== viewer) return false;
          const path = request.tag === "thread.create" ? request.typedInput.cwd : request.typedInput.directoryPath;
          if (path && (!isAbsolute(path) || !checkHostFilePathSafety(path).ok
            || !caps.includes("remote_project_management_v1"))) return false;
        }
        if ("target" in request && (request.tag.startsWith("turn.") || request.tag.startsWith("queue.")
          || request.tag.startsWith("environment.") || originFencedTags.has(request.tag))) {
          if (!("threadId" in target) || typeof target.threadId !== "string"
            || !("backend" in target) || typeof target.backend !== "string") return false;
          const origin = app.origins.get(target.backend, target.threadId);
          const hasTurnControl = caps.includes("turn_control");
          const unfenced = host.full(viewer) && !routing.revoked(viewer) && hasTurnControl
            && Boolean(context.grants & (Pwf3GrantScope.SCOPE_THREAD_OPERATE | Pwf3GrantScope.SCOPE_PEER_ADMIN));
          if (!hasTurnControl || (!unfenced && (!origin || origin !== viewer))) {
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
  const app: Application = bindApplication(policy, carrier, {
    ...host,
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
        const receipt = request.tag === "tcp.lease"
          ? await leaseTarget.run(request.target.serviceId, () => get().dispatch(request, context))
          : await get().dispatch(request, context);
        if ((request.tag === "turn.start" || request.tag === "turn.steer") && request.typedInput.mountCreatedThreads === false) return receipt;
        if (receipt.tag === "turn.start" || receipt.tag === "turn.steer" || receipt.tag === "turn.queue") {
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
        const receipt = get().receipt(request, context);
        const { authenticatedOrigin: viewer, callerNamespace } = context;
        const session = ingress(viewer);
        if (!session || session.signal.aborted) return receipt;
        const id = JSON.stringify([owner, durableFederationCallerScope(viewer, callerNamespace), request.requestId]);
        const prior = commands.get(id);
        if (prior?.session === session) return receipt;
        prior?.feed.close();
        if (commands.size >= 128) commands.values().next().value!.feed.close();
        const scope = structuredClone(request);
        const source = publisher.command(viewer, scope, session.signal, () => {
          if (session !== ingress(viewer)) throw new CommandError(E.ERR_SCOPE_DENIED);
          const mask = nativeScopes(viewer, owner, capabilities(viewer), scopedPermissions());
          return get().receipt(scope, { ...context, grants: context.grants & mask & session.receiveScopes });
        });
        function close() {
          session?.signal.removeEventListener("abort", close);
          if (commands.get(id)?.feed.close === close) commands.delete(id);
          source.close();
        }
        session.signal.addEventListener("abort", close, { once: true });
        commands.set(id, { session, feed: { ...source, close }, changed: () => publisher.commandChanged(viewer, scope) });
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
    nativeScopes: (viewer, target, caps) => nativeScopes(viewer, target, caps, scopedPermissions()),
  });

  function track(session: Session, upstream: boolean) {
    const peer = session.peer;
    if (!peer || session.signal.aborted || !app.navigation(peer)) return;
    links.set(peer, { session, upstream });
    const waiters = reconnectWaiters.get(peer);
    if (waiters) {
      reconnectWaiters.delete(peer);
      for (const wake of waiters) wake();
    }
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
    if (federationTarget) return;
    if (notification.method === "thread/turnQueue/updated") {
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
    owner, registry,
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
        case "thread": return visible(viewer, target.scope);
        case "collection": return caps.includes("thread_navigation");
        case "research": return caps.includes("thread_research");
        case "command": return target.scope.owner === owner && caps.length > 0;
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
  const digests = new SubmissionDigests(join(host.originRoot, "outbound"));
  const recoveringTerminals = new WeakMap<Session, Set<string>>();
  const terminalCatalogs = new WeakMap<Session, Map<string, string>>();
  const pending = new Map<string, { link: Session; read: ReturnType<Backend["readThread"]> }>();

  const waitForPeerSession = (peer: string, signal: AbortSignal) => {
    if (host.waitForReconnect) return host.waitForReconnect(peer, signal);
    const hop = links.has(peer) ? peer : routing.next(peer) ?? peer;
    const current = links.get(hop)?.session;
    if (current && !current.signal.aborted && app.domain(peer)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason ?? new CommandError(E.ERR_CANCELLED));
      const wake = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        reconnectWaiters.get(hop)?.delete(wake);
        reject(signal.reason ?? new CommandError(E.ERR_CANCELLED));
      };
      const set = reconnectWaiters.get(hop) ?? new Set<() => void>();
      set.add(wake);
      reconnectWaiters.set(hop, set);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  const viewerTerminals = new Map<string, Set<string>>();
  const trackViewerTerminal = (peer: string, sessionId: string) => {
    let ids = viewerTerminals.get(peer);
    if (!ids) {
      ids = new Set();
      viewerTerminals.set(peer, ids);
    }
    ids.add(sessionId);
  };
  const untrackViewerTerminal = (peer: string, sessionId: string) => {
    const ids = viewerTerminals.get(peer);
    if (!ids) return;
    ids.delete(sessionId);
    if (ids.size === 0) viewerTerminals.delete(peer);
  };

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
      else untrackViewerTerminal(peer, sessionId);
      app.terminalExited(peer, sessionId, side);
    },
    async recoverTerminal(peer: string, sessionId: string) {
      const session = ingress(peer);
      if (!session || !this.client(peer)) return;
      const active = recoveringTerminals.get(session) ?? new Set<string>();
      recoveringTerminals.set(session, active);
      const id = JSON.stringify([peer, sessionId]);
      if (active.has(id)) return;
      active.add(id);
      try {
        await this.remotePty(peer, unsupported).snapshot!({ sessionId });
      } finally {
        active.delete(id);
      }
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
      const current = () => {
        const client = this.client(peer);
        if (!client) throw new CommandError(E.ERR_PEER_DISCONNECTED);
        const link = ingress(peer);
        if (!link) throw new CommandError(E.ERR_PEER_DISCONNECTED);
        const catalog = terminalCatalogs.get(link) ?? new Map<string, string>();
        terminalCatalogs.set(link, catalog);
        const id = (sessionId: string) => JSON.stringify([peer, sessionId]);
        function remember({ sessionId, lease }: Terminal) {
          if (catalog.size >= 256) catalog.delete(catalog.keys().next().value!);
          catalog.set(id(sessionId), lease);
        }
        async function binding(sessionId: string, liveOnly = false) {
          const { items } = await client!.read({ tag: "pty.list", selector: {} });
          const live = items.find(item => item.sessionId === sessionId);
          const lease = catalog.get(id(sessionId));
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
            if (status === "running") trackViewerTerminal(peer, sessionId);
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
            if (!pwf3StreamId && terminal) {
              const { session, screen, timestamp, truncated, pendingEscape } = await client.read({
                tag: "pty.snapshot", selector: { sessionId, lease: terminal.lease, lastOutputSeq: 0n },
              });
              if (session.cwd === undefined || session.shell === undefined || timestamp === undefined || truncated === undefined
                || session.sessionId !== sessionId || session.outputSeq > Number.MAX_SAFE_INTEGER) {
                throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
              }
              remember(session);
              return { sessionId, cwd: session.cwd, shell: session.shell, foregroundCommand: session.foregroundCommand, status: session.status, snapshot: {
                cols: session.columns, rows: session.rows, seq: Number(session.outputSeq), timestamp, truncated,
                data: Buffer.from(screen).toString("utf8"), pendingEscape,
              } };
            }
            if (!pwf3StreamId) throw new CommandError(E.ERR_PEER_DISCONNECTED);
            const receipt = await client.command({
              ...admission(client), tag: "pty.reattach", target: { sessionId },
              typedInput: { streamId: pwf3StreamId, ...(terminal && { lease: terminal.lease }), lastOutputSeq: 0n },
            });
            if (receipt.tag !== "pty.reattach" || receipt.outcome !== "completed" || !receipt.result) {
              throw new Error("Terminal reattach was not confirmed.");
            }
            const { session, screen, timestamp, truncated, pendingEscape } = receipt.result;
            if (session.cwd === undefined || session.shell === undefined || timestamp === undefined || truncated === undefined
              || session.sessionId !== sessionId || session.outputSeq > Number.MAX_SAFE_INTEGER) {
              throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
            }
            remember(session);
            if (session.status !== "running") untrackViewerTerminal(peer, sessionId);
            return { sessionId, cwd: session.cwd, shell: session.shell, foregroundCommand: session.foregroundCommand, status: session.status, snapshot: {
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
            untrackViewerTerminal(peer, sessionId);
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
    },
    client(peer: string) {
      // Test transport identity before authorization. A denied native call
      // must never become a legacy request on the same route.
      if (!app.navigation(peer) && !app.reader(peer)) return;
      return createDesktopClient(app, peer, digests, async (request, load) => {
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
      }, signal => waitForPeerSession(peer, signal), () => ingress(peer));
    },
    dispose() {
      viewerTerminals.clear();
      pending.clear();
      reconnectWaiters.clear();
      leaseTarget.disable();
      terminals.dispose();
      unsubscribe();
      for (const watch of commands.values()) watch.feed.close();
      publisher.dispose();
      links.clear();
      feeds.clear();
      sessions.clear();
      app.dispose();
    },
  };
}

type ChangeInterest = {
  [K in keyof SubscriptionChange]: { topic: K } & (K extends "factory" ? { projectKey: string }
    : K extends "checkout" ? { resourceId: string } : object)
}[keyof SubscriptionChange];

export function createDesktopClient(
  app: Application,
  peer: string,
  digests: SubmissionDigests,
  shareRead: ShareRead,
  reconnect?: (signal: AbortSignal) => Promise<void>,
  currentSession?: () => Session | undefined,
) {
  const domain = app.domain(peer);
  const history = app.history(peer);
  const navigation = app.navigation(peer) ?? app.reader(peer);
  if (!domain || !history || !navigation) throw new CommandError(E.ERR_SCOPE_DENIED);
  let activeSession = currentSession?.();
  let activeDomain = domain;
  const resolveDomain = () => {
    const live = currentSession?.();
    if (live && live !== activeSession) {
      activeSession = live;
      activeDomain = app.domain(peer) ?? activeDomain;
    }
    return activeDomain;
  };
  const transfers = desktopTransfers(app.resources, peer);
  return {
    peer, domain, history, navigation, transfers, shareRead, digests, resources: app.resources,
    subscriptions: app.subscriptions, reconnect,
    async read<Q extends DomainRead>(query: Q, signal = AbortSignal.timeout(30000)) {
      return unwrap(await resolveDomain().read(query, 30000, signal));
    },
    async dispatch(command: DesktopCommand, signal?: AbortSignal) {
      return this.command({ ...command, owner: peer, payloadHash: new Uint8Array(32) }, signal);
    },
    async receipt(lookup: Lookup, signal = AbortSignal.timeout(5000)) {
      if (lookup.owner !== peer) throw new CommandError(E.ERR_SCOPE_DENIED);
      return unwrap(await resolveDomain().receipt(lookup, 5000, signal));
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
        apply(state, batch) {
          for (const receipt of batch.events) changed(receipt);
          return batch.events.at(-1) ?? state;
        },
      });
    },
    subscribeThread(
      thread: ThreadKey,
      changed: (turn: HistoryWindow["turns"][number]) => void,
      failed: (error: unknown) => void,
      acknowledged?: () => void,
    ) {
      return app.subscriptions.create<null, HistoryWindow["turns"][number]>({
        owner: peer, topic: "thread", scope: thread, failed, acknowledged,
        async read(signal) {
          const current = app.history(peer);
          if (!current) throw new CommandError(E.ERR_PEER_DISCONNECTED);
          const page = unwrap(await current.read({ thread, limit: 1 }, 5000, signal));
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
      const report = reconnect ? { progress: () => {}, reconnect } : undefined;
      const ref = await transfers.messagingAttachment(target, "original", mediaType, data, signal, report);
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
      const request = structuredClone(input);
      if (request.owner !== peer) throw new CommandError(E.ERR_SCOPE_DENIED);
      const payloadHash = await commandHash(request, encodeCbor);
      // Resolve the live authenticated route on dispatch so a batch upload
      // that survived a reconnect submits against the replacement session.
      const route = resolveDomain();
      if (!route) throw new CommandError(E.ERR_PEER_DISCONNECTED);
      const result = await route.dispatch({ ...request, payloadHash }, budget, active);
      if (result.ok) return result.value;
      if (result.error.retryable && !active.aborted) {
        const { owner, tag, target, requestId, callerScope } = request;
        const identity = { owner, tag, target, requestId, ...(callerScope && { callerScope }) } as Lookup;
        for (let delay = 100; !active.aborted; delay = Math.min(delay * 2, 2000)) {
          const remaining = Math.floor(budget - (performance.now() - started));
          if (remaining <= 0) break;
          const found = await app.domain(peer)?.receipt(identity, Math.min(5000, remaining), active);
          if (!found?.ok || !Buffer.from(payloadHash).equals(found.value.payloadHash)) break;
          if (!long || found.value.state === "completed" || found.value.result) return found.value;
          await waitForReceipt(delay, undefined, { signal: active });
        }
      }
      throw Object.assign(new Error("PWF3 command failed (" + result.error.code + ")"), result.error, { requestId: request.requestId });
    },
  };
}

type TerminalState = QueryResult<"pty.state">["typedState"];
type Terminal = QueryResult<"pty.list">["items"][number];
type Publisher = ReturnType<typeof createDesktopEventPublisher>;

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

type Snapshots = NonNullable<DesktopPlatformServices["snapshots"]>;

function desktopSnapshots(desktop: DesktopEngineServices, ports: DesktopPlatformServices, publisher: Publisher,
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

class SubmissionDigests {
  private readonly pending = new Map<string, { hash: string; result: Promise<Receipt> }>();
  private nextSweep = 0;

  constructor(private readonly root: string) {}

  key(request: Lookup | Dispatch) {
    const { owner, tag, target, requestId } = request;
    return digest([owner, tag, target, requestId, request.callerScope]);
  }

  async read(id: string) {
    const day = 86400000;
    const today = Math.floor(Date.now() / day);
    for (let n = today; n >= today - DURABLE_TURN_REQUEST_RETENTION_MS / day; n--) {
      try {
        const data = await readFile(join(this.root, String(n), id), "utf8");
        const record = JSON.parse(data) as { hash: string; native: string; expires: number };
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
    const native = Buffer.from(await commandHash(command, encodeCbor)).toString("hex");
    const expires = Number(command.createdAtMs) + DURABLE_TURN_REQUEST_RETENTION_MS;
    const temp = join(folder, randomUUID());
    await writeFile(temp, JSON.stringify({ hash, native, expires }), { mode: 0o600, flag: "wx" });
    await rename(temp, join(folder, id));
  }

  async run(id: string, hash: string, submit: () => Promise<Receipt>) {
    const active = this.pending.get(id);
    if (active) {
      if (active.hash !== hash) throw new CommandError(E.ERR_CONFLICT);
      return active.result;
    }
    const result = submit();
    this.pending.set(id, { hash, result });
    try { return await result; }
    finally { this.pending.delete(id); }
  }
}
