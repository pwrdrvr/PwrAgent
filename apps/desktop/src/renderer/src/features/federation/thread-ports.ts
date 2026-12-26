import { useEffect, useMemo, useSyncExternalStore } from "react";
import type {
  ServiceForward,
  ServiceInboundForward,
  ServiceUiRequest,
  ServiceUiResponse,
  ThreadServer,
  ThreadService,
} from "@pwragent/shared/contracts/federation-services";
import type { DesktopApi } from "../../lib/desktop-api";

const WATCH_BASE_POLL_MS = 3_000;
const WATCH_MAX_ERROR_BACKOFF_MS = 30_000;

function nextWatchDelayMs(consecutiveErrors: number): number {
  if (consecutiveErrors <= 0) return WATCH_BASE_POLL_MS;
  return Math.min(WATCH_BASE_POLL_MS * 2 ** consecutiveErrors, WATCH_MAX_ERROR_BACKOFF_MS);
}

export type ThreadPortsTarget = {
  api: NonNullable<DesktopApi["threadServices"]>;
  backend: ServiceUiRequest["backend"];
  threadId: string;
  instanceId?: string;
};

export type ThreadPortsAction = Pick<
  ServiceUiRequest,
  "action" | "serviceId" | "forwardId" | "serverId" | "port" | "url"
>;

export type ThreadPortsSnapshot = {
  services: readonly ThreadService[];
  servers: readonly ThreadServer[];
  forwards: readonly ServiceForward[];
  inbound: readonly ServiceInboundForward[];
  forwarding?: ServiceUiResponse["forwarding"];
  /** The last look at this thread's ports failed. */
  error?: string;
  /** What the last click could not do, and the port it was for. */
  actionError?: { port: number; message: string };
  busy: boolean;
  /** This thread has had a server worth listing since it was opened. */
  hadPorts: boolean;
};

const EMPTY: ThreadPortsSnapshot = {
  services: [], servers: [], forwards: [], inbound: [], busy: false, hadPorts: false,
};

/** One port of a row. `service` is set when the agent declared it, or a link did. */
export type ThreadPortEntry = {
  port: number;
  protocol: ThreadService["protocol"];
  service?: ThreadService;
  server?: ThreadServer;
  forward?: ServiceForward;
  inUseBy: readonly string[];
};

export type ThreadPortRow = {
  key: string;
  name: string;
  description?: string;
  /** The process behind the row, when this thread runs it. */
  server?: ThreadServer;
  ports: ThreadPortEntry[];
  shortLived: boolean;
};

/**
 * One row per declared service, and one per process nobody declared. The other
 * ports of a process join its row, so a dev server with a second socket reads
 * as one server.
 */
export function threadPortRows(snapshot: ThreadPortsSnapshot): ThreadPortRow[] {
  const { services, servers, forwards, inbound } = snapshot;
  const rows: ThreadPortRow[] = [];
  const byProcess = new Map<string, ThreadPortRow>();
  const declared = new Set<number>();
  for (const service of services) {
    const server = servers.find((candidate) => candidate.port === service.port);
    declared.add(service.port);
    // A click on a port or a link declares it under this name, which says less than the process does.
    const unnamed = service.name === `Port ${service.port}`;
    const row: ThreadPortRow = {
      key: `service:${service.serviceId}`,
      name: unnamed ? server?.command || service.name : service.name,
      description: unnamed ? undefined : service.description || undefined,
      server,
      ports: [{
        port: service.port,
        protocol: service.protocol,
        service,
        server,
        forward: forwards.find((entry) => entry.service.serviceId === service.serviceId),
        inUseBy: inbound.find((entry) => entry.serviceId === service.serviceId)?.peerLabels ?? [],
      }],
      shortLived: false,
    };
    rows.push(row);
    if (server && !byProcess.has(server.serverId)) byProcess.set(server.serverId, row);
  }
  for (const server of servers) {
    if (declared.has(server.port)) continue;
    let row = byProcess.get(server.serverId);
    if (!row) {
      row = {
        key: `server:${server.serverId}`,
        name: server.command || `Port ${server.port}`,
        server,
        ports: [],
        shortLived: true,
      };
      rows.push(row);
      byProcess.set(server.serverId, row);
    }
    row.ports.push({ port: server.port, protocol: "http", server, inUseBy: [] });
    if (!server.shortLived) row.shortLived = false;
  }
  return rows;
}

export type ThreadPortsSummary = {
  rows: ThreadPortRow[];
  shortLived: ThreadPortRow[];
  /** Whether the thread has anything to show a Ports control for. */
  visible: boolean;
  /** A port is reachable from another machine now, in either direction. */
  live: boolean;
};

export function summarizeThreadPorts(snapshot: ThreadPortsSnapshot): ThreadPortsSummary {
  const all = threadPortRows(snapshot);
  const rows = all.filter((row) => !row.shortLived);
  return {
    rows,
    shortLived: all.filter((row) => row.shortLived),
    visible: rows.length > 0 || snapshot.hadPorts,
    live: rows.some((row) => row.ports.some((entry) => entry.forward !== undefined || entry.inUseBy.length > 0)),
  };
}

/** Byte counts move on every poll of a forward and nothing shows them, so they are not a change. */
function fingerprint(snapshot: ThreadPortsSnapshot): string {
  return JSON.stringify({
    ...snapshot,
    forwards: snapshot.forwards.map(({ sentBytes: _sent, receivedBytes: _received, ...forward }) => forward),
  });
}

/**
 * One thread's ports, for whichever place shows them. It lives outside React
 * state because its owner is ThreadView: a poll that found nothing new must
 * not render the transcript.
 */
export class ThreadPortsStore {
  private snapshot = EMPTY;
  private readonly listeners = new Set<() => void>();
  private viewId = "";
  private requestSeq = 0;
  private appliedSeq = 0;

  constructor(private readonly target: ThreadPortsTarget) {}

  /** Another machine runs this thread. */
  get remote(): boolean { return this.target.instanceId !== undefined; }

  readonly getSnapshot = (): ThreadPortsSnapshot => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Watches until the returned function is called. */
  start(): () => void {
    const { api, backend, threadId, instanceId } = this.target;
    const viewId = crypto.randomUUID();
    this.viewId = viewId;
    this.appliedSeq = ++this.requestSeq;
    this.update({ busy: false });
    let alive = true;
    let consecutiveErrors = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async (): Promise<void> => {
      // A list read while a click is under way may lack what the click does, and its answer brings a list.
      if (this.snapshot.busy) {
        timer = setTimeout(() => { void refresh(); }, WATCH_BASE_POLL_MS);
        return;
      }
      const seq = ++this.requestSeq;
      try {
        // Registration is idempotent. Re-establish it after runtime restarts,
        // which clear watches and forwards without remounting this view.
        const result = await api({
          action: "watch", viewId, backend, threadId, instanceId, discover: !document.hidden,
        });
        consecutiveErrors = 0;
        if (alive && !result.cancelled) {
          this.apply(seq, result);
          this.dropSettledError();
        }
      } catch (cause) {
        consecutiveErrors += 1;
        if (alive && seq >= this.appliedSeq) {
          this.appliedSeq = seq;
          this.update({
            services: [], servers: [], forwards: [], inbound: [], forwarding: undefined,
            error: cause instanceof Error ? cause.message : "Ports are unavailable.",
          });
        }
      } finally {
        if (alive) timer = setTimeout(() => { void refresh(); }, nextWatchDelayMs(consecutiveErrors));
      }
    };
    void refresh();
    return () => {
      alive = false;
      this.appliedSeq = ++this.requestSeq;
      if (this.viewId === viewId) this.viewId = "";
      clearTimeout(timer);
      void api({ action: "leave", viewId, backend, threadId, instanceId }).catch(() => undefined);
    };
  }

  /** `port` is the one clicked, so a failure shows on its row. */
  async act(port: number, request: ThreadPortsAction): Promise<void> {
    const { viewId, target: { api, backend, threadId, instanceId } } = this;
    if (!viewId || this.snapshot.busy) return;
    // The poll under way may lack what this does too, so its answer no longer counts.
    const seq = this.appliedSeq = ++this.requestSeq;
    const view = { viewId, backend, threadId, instanceId };
    this.update({ busy: true, actionError: undefined });
    try {
      let result = await api({ ...request, ...view });
      // Opening a link reports that link alone, not every port of the thread.
      // Asking for a view it left would take the window from the thread it shows now.
      if (request.action === "open_link" && this.viewId === viewId) result = await api({ action: "watch", discover: true, ...view });
      if (this.viewId === viewId && !result.cancelled) this.apply(seq, result);
    } catch (cause) {
      if (this.viewId === viewId) {
        this.update({ actionError: { port, message: cause instanceof Error ? cause.message : "That did not work. Try again." } });
      }
    } finally {
      if (this.viewId === viewId) this.update({ busy: false });
    }
  }

  private apply(seq: number, result: ServiceUiResponse): void {
    if (seq < this.appliedSeq) return;
    this.appliedSeq = seq;
    const next = {
      services: result.services,
      forwards: result.forwards,
      // A window that did not look for servers keeps the ones it last found.
      servers: result.servers ?? this.snapshot.servers,
      inbound: result.inbound ?? [],
      forwarding: result.forwarding,
      error: undefined,
    };
    const listed = threadPortRows({ ...this.snapshot, ...next }).some((row) => !row.shortLived);
    this.update({ ...next, hadPorts: this.snapshot.hadPorts || listed });
  }

  /** What a click could not do to a port stops mattering once a later look finds the port gone. */
  private dropSettledError(): void {
    const { actionError, services, servers } = this.snapshot;
    if (actionError && ![...services, ...servers].some(({ port }) => port === actionError.port)) this.update({ actionError: undefined });
  }

  private update(change: Partial<ThreadPortsSnapshot>): void {
    const next = { ...this.snapshot, ...change };
    if (fingerprint(next) === fingerprint(this.snapshot)) return;
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
}

/** The selected thread's ports. A new thread, or the new-thread composer, has a store of its own or none. */
export function useThreadPorts(target: {
  api?: DesktopApi["threadServices"];
  backend?: ServiceUiRequest["backend"];
  threadId?: string;
  instanceId?: string;
}): ThreadPortsStore | undefined {
  const { api, backend, threadId, instanceId } = target;
  const store = useMemo(
    () => api && backend && threadId ? new ThreadPortsStore({ api, backend, threadId, instanceId }) : undefined,
    [api, backend, threadId, instanceId],
  );
  useEffect(() => store?.start(), [store]);
  return store;
}

const subscribeToNothing = (): (() => void) => () => undefined;
const readNothing = (): ThreadPortsSnapshot => EMPTY;

export function useThreadPortsSnapshot(store: ThreadPortsStore | undefined): ThreadPortsSnapshot {
  return useSyncExternalStore(store?.subscribe ?? subscribeToNothing, store?.getSnapshot ?? readNothing);
}
