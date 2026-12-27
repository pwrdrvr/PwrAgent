import { getThreadTodoService } from "../../thread-todos/thread-todo-runtime";
import { getNotificationsOwner } from "../../federation/owner-access";
import { FederatedThreadTodoService, type ThreadTodoOperation } from "../../federation/federation-thread-todos";
import { localThreadTodoOperations } from "../../thread-todos/thread-todo-operations";
import { ThreadTodoViewHub } from "../../thread-todos/thread-todo-views";
import { getDesktopOverlayStore } from "../../storage/desktop-overlay-store";
import { getMainLogger } from "../../log";
import { ipcMain } from "electron";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type {
  ThreadTodoFeedDelta,
  ThreadTodoFeedSnapshot,
  ThreadTodosChangedEvent,
} from "@pwragent/shared/contracts/thread-todos";
import {
  THREAD_TODOS_CHANGED_EVENT_CHANNEL,
  THREAD_TODOS_DELTA_EVENT_CHANNEL,
  THREAD_TODOS_SNAPSHOT_CHANNEL,
  THREAD_TODOS_LIST_CHANNEL,
  THREAD_TODOS_LIST_PROJECTS_CHANNEL,
  THREAD_TODOS_RESOLVE_CHANNEL,
  THREAD_TODOS_RESOLVE_BATCH_CHANNEL,
  THREAD_TODOS_RUN_ACTION_CHANNEL,
  THREAD_TODOS_SET_ITEM_CHECKED_CHANNEL,
  THREAD_TODOS_SET_ACCESS_CHANNEL,
  THREAD_TODOS_SET_PROJECT_CHANNEL,
  THREAD_TODOS_REVIEW_CI_DEPLOYMENT_CHANNEL,
  THREAD_TODOS_LIST_DISPATCH_ENVIRONMENTS_CHANNEL,
  THREAD_REVIEWS_LIST_CHANNEL,
  THREAD_REVIEWS_UPDATE_CHANNEL,
  THREAD_REVIEWS_READ_AUTO_FIX_CHANNEL,
  THREAD_REVIEWS_DISARM_AUTO_FIX_CHANNEL,
} from "../../../shared/ipc";
import { expectedNavigationReadFailure } from "../../../shared/navigation-ipc-result";
import type { OwnerQueueEvents } from "../../owner-queue-services";
import { federationTargetForChannelSubscriber, subscribersForChannel } from "../window-channels";

let disposeSubscriptions: (() => void) | undefined;
const todoLog = getMainLogger("pwragent:thread-todos");
const channels = {
  listReviews: THREAD_REVIEWS_LIST_CHANNEL, updateReview: THREAD_REVIEWS_UPDATE_CHANNEL,
  readReviewAutoFix: THREAD_REVIEWS_READ_AUTO_FIX_CHANNEL,
  disarmReviewAutoFix: THREAD_REVIEWS_DISARM_AUTO_FIX_CHANNEL,
  listTodos: THREAD_TODOS_LIST_CHANNEL, resolveTodo: THREAD_TODOS_RESOLVE_CHANNEL,
  resolveTodosBatch: THREAD_TODOS_RESOLVE_BATCH_CHANNEL,
  runAction: THREAD_TODOS_RUN_ACTION_CHANNEL, listProjects: THREAD_TODOS_LIST_PROJECTS_CHANNEL,
  setItemChecked: THREAD_TODOS_SET_ITEM_CHECKED_CHANNEL, setProject: THREAD_TODOS_SET_PROJECT_CHANNEL,
  setAccess: THREAD_TODOS_SET_ACCESS_CHANNEL,
  listDispatchEnvironments: THREAD_TODOS_LIST_DISPATCH_ENVIRONMENTS_CHANNEL,
  reviewCiDeployment: THREAD_TODOS_REVIEW_CI_DEPLOYMENT_CHANNEL,
} as const;

export function disposeThreadTodoIpcHandlers(): void {
  ipcMain.removeHandler(THREAD_TODOS_SNAPSHOT_CHANNEL);
  for (const channel of Object.values(channels)) ipcMain.removeHandler(channel);
  disposeSubscriptions?.();
  disposeSubscriptions = undefined;
}

/**
 * A federation viewer hears only its owner's changes. `everyWindow` is for
 * reconnection, after which every window reloads its owner's state.
 */
function broadcastThreadTodosChanged(event: ThreadTodosChangedEvent, everyWindow = false): void {
  for (const webContents of subscribersForChannel(
    THREAD_TODOS_CHANGED_EVENT_CHANNEL,
  )) {
    const windowTarget = federationTargetForChannelSubscriber(webContents);
    if (!everyWindow && windowTarget
      && windowTarget.instanceId !== event.federationTarget?.instanceId) continue;
    if (!webContents.isDestroyed()) {
      webContents.send(THREAD_TODOS_CHANGED_EVENT_CHANNEL, event);
    }
  }
}

/** A window hears only its own view's deltas: its owner's, or the main window's. */
function sendThreadTodoDelta(target: FederationRemoteTarget | undefined, delta: ThreadTodoFeedDelta): void {
  for (const webContents of subscribersForChannel(THREAD_TODOS_DELTA_EVENT_CHANNEL)) {
    if (federationTargetForChannelSubscriber(webContents)?.instanceId !== target?.instanceId) continue;
    if (!webContents.isDestroyed()) webContents.send(THREAD_TODOS_DELTA_EVENT_CHANNEL, delta);
  }
}

function hasThreadTodoViewers(target: FederationRemoteTarget | undefined): boolean {
  return subscribersForChannel(THREAD_TODOS_DELTA_EVENT_CHANNEL).some((webContents) =>
    federationTargetForChannelSubscriber(webContents)?.instanceId === target?.instanceId);
}

export function registerThreadTodoIpcHandlers(events: OwnerQueueEvents): void {
  disposeThreadTodoIpcHandlers();
  const runtime = getNotificationsOwner();
  let disposed = false;
  const mountedThreads = async () => {
    const pins = await getDesktopOverlayStore().listRemoteThreadPins();
    if (disposed) return [];
    return pins.filter((pin) => pin.ref.target.scope === "remote")
      .map((pin) => ({ ...pin.ref, target: pin.ref.target as FederationRemoteTarget }));
  };
  const onUnavailable = (error: unknown) => {
    if (!disposed && expectedNavigationReadFailure(error)?.code !== "FEDERATION_PEER_UNAVAILABLE") {
      todoLog.warn("mounted thread to-dos unavailable", { error: String(error) });
    }
  };
  const hub = new ThreadTodoViewHub({
    local: { snapshot: () => localThreadTodoOperations.snapshotFeed() },
    remote: {
      supportsFeed: (target) => runtime.remotePeerSupportsTodoFeed(target),
      watchFeeds: (targets) => runtime.setTodoFeedWatches(targets.map((target) => target.instanceId)),
      snapshot: (target) => runtime.requestThreadTodoOperation(target, "snapshotFeed", {}),
      list: (target, request) => runtime.requestThreadTodoOperation(target, "listTodos", request),
    },
    peerLabel: (id) => runtime.peerErrorLabel(id),
    mountedThreads,
    hasViewers: hasThreadTodoViewers,
    send: sendThreadTodoDelta,
    onUnavailable,
  });
  const onLocalChange = (event: ThreadTodosChangedEvent): void => {
    broadcastThreadTodosChanged(event);
    hub.localChanged();
  };
  const onLocalDelta = (delta: ThreadTodoFeedDelta): void => hub.localDelta(delta);
  events.on("threadTodosChanged", onLocalChange);
  events.on("threadTodoDelta", onLocalDelta);

  const service = new FederatedThreadTodoService({
    local: localThreadTodoOperations,
    startReviewedProposal: (todo, request) => getThreadTodoService().startReviewedProposal(todo, request),
    remote: (target, operation, request) => runtime.requestThreadTodoOperation(target, operation, request),
    peerLabel: (id) => runtime.peerErrorLabel(id),
    mountedThreads,
    federationPeers: () => runtime.listVisiblePeers(),
    onUnavailable,
  });
  const unsubscribeRemoteTodos = runtime.onRemoteBackendEvent((event) => {
    // A transcript switch alone requires neither a new feed snapshot nor a list per pin.
    if (event.notification.method === "federation/eventStream/changed" && event.notification.params.fullNavigationContinuous) return;
    hub.handleRemoteEvent(event);
    if (event.notification.method === "thread/todos/changed" || event.notification.method === "thread/todoDetails/changed") {
      broadcastThreadTodosChanged({ ...(event.notification.params as ThreadTodosChangedEvent), federationTarget: event.federationTarget?.scope === "remote"
        ? event.federationTarget : undefined });
    } else if (event.notification.method === "thread/todos/delta") {
      const delta = event.notification.params as Partial<ThreadTodoFeedDelta>;
      const federationTarget = event.federationTarget?.scope === "remote" ? event.federationTarget : undefined;
      broadcastThreadTodosChanged(delta.backend !== undefined && delta.threadId !== undefined
        ? { at: Date.now(), backend: delta.backend, threadId: delta.threadId, federationTarget }
        : { at: Date.now(), federationTarget });
    } else if (event.notification.method === "federation/eventStream/changed") {
      broadcastThreadTodosChanged({ at: Date.now(),
        federationTarget: event.federationTarget?.scope === "remote" ? event.federationTarget : undefined,
      });
    }
  });
  const unsubscribePeerStatus = runtime.onPeerStatusChanged((instanceId, status) => {
    broadcastThreadTodosChanged({ at: Date.now() }, true);
    hub.peerStatusChanged();
    if (status === "connected") service.retryStartCompletions(instanceId);
  });
  disposeSubscriptions = () => {
    disposed = true;
    events.off("threadTodosChanged", onLocalChange);
    events.off("threadTodoDelta", onLocalDelta);
    unsubscribeRemoteTodos();
    unsubscribePeerStatus();
    hub.close();
  };
  ipcMain.handle(THREAD_TODOS_SNAPSHOT_CHANNEL, (event): Promise<ThreadTodoFeedSnapshot> =>
    hub.snapshot(federationTargetForChannelSubscriber(event.sender)));
  // The feed snapshot has its own per-window channel above.
  for (const operation of Object.keys(channels) as Array<keyof typeof channels & ThreadTodoOperation>) {
    ipcMain.handle(channels[operation], async (event, request = {}) => {
      try {
        return await service.request(operation, request, federationTargetForChannelSubscriber(event.sender));
      } catch (error) {
        // A busy or offline owner is expected, not a handler fault. The
        // listing crosses as data, and the preload restores a coded rejection
        // the panel can recognize and retry.
        const expected = operation === "listTodos" ? expectedNavigationReadFailure(error) : undefined;
        if (expected) return expected;
        throw error;
      }
    });
  }
}
