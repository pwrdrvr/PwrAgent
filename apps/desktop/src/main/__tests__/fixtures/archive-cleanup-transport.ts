import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { JsonRpcTransport } from "@pwrdrvr/agent-transport";

type ListParams = { archived?: boolean; cursor?: string; sortKey?: string; limit?: number; sourceKinds?: string[]; searchTerm?: string; includedThreadIds?: string[] };
type ListReply = { result: unknown } | { error: { code: number; message: string } };

/** Contrived protocol data; exercises the production client paginator. */
export class ArchiveCleanupTransport implements JsonRpcTransport {
  static latest: ArchiveCleanupTransport;
  activeIds = ["active", "transition"];
  archivedIds = ["archive-one", "archive-two", "archive-three"];
  rows?: { active: Array<{ id: string; cwd: string; updatedAt?: number }>; archived: Array<{ id: string; cwd: string; updatedAt?: number }> };
  repeatActiveCursor = false;
  repeatArchivedCursor = false;
  readonly listings: Array<{ archived: boolean; cursor?: string; sortKey?: string }> = [];
  listReply?: (params: ListParams) => ListReply | undefined;
  private readonly heldKinds = new Set<boolean>();
  private readonly replies: Array<{ archived: boolean; reply: () => void }> = [];
  private readonly listingWaiters: Array<{ archived: boolean; resolve: () => void }> = [];
  private messageHandler: (message: string) => void = () => {};

  constructor() {
    ArchiveCleanupTransport.latest = this;
  }

  get userAgent(): string { return "fixture/1.0"; }

  async connect(): Promise<void> {}
  async close(): Promise<void> {}
  setCloseHandler(_handler: (error?: Error) => void): void {}
  setMessageHandler(handler: (message: string) => void): void {
    this.messageHandler = handler;
  }

  emitNotification(notification: AppServerNotification): void {
    this.messageHandler(JSON.stringify({ jsonrpc: "2.0", ...notification }));
  }

  holdNextListing(archived: boolean): void {
    this.heldKinds.add(archived);
  }

  /** Resolves once a `thread/list` of this kind has reached the transport.
   * The client issues it after work no clock can complete (the registry's
   * environment probes stat the host filesystem). */
  whenListing(archived: boolean): Promise<void> {
    if (this.listings.some((listing) => listing.archived === archived)) return Promise.resolve();
    return new Promise((resolve) => { this.listingWaiters.push({ archived, resolve }); });
  }

  releaseListings(archived?: boolean): void {
    const held = this.replies.splice(0);
    for (const response of held) {
      if (archived === undefined || response.archived === archived) response.reply();
      else this.replies.push(response);
    }
  }

  send(message: string): void {
    const request = JSON.parse(message) as {
      id?: number;
      method?: string;
      params?: ListParams & { threadId?: string };
    };
    if (request.id === undefined) return;
    let result: unknown = {};
    let override: ListReply | undefined;
    if (request.method === "initialize") {
      result = { userAgent: this.userAgent, codexHome: "/fixture", platformFamily: "unix", platformOs: "linux" };
    } else if (request.method === "thread/read") {
      const row = [...(this.rows?.active ?? []), ...(this.rows?.archived ?? [])].find((row) => row.id === request.params?.threadId);
      result = { thread: row ? { ...row, name: row.id, updatedAt: 1 } : undefined };
    } else if (request.method === "thread/list") {
      const archived = request.params?.archived === true;
      const cursor = request.params?.cursor;
      this.listings.push({ archived, cursor, sortKey: request.params?.sortKey });
      override = this.listReply?.(request.params ?? {});
      for (const waiter of this.listingWaiters.splice(0)) {
        if (waiter.archived === archived) waiter.resolve();
        else this.listingWaiters.push(waiter);
      }
      const page = cursor ? Number(cursor) : 0;
      const ids = archived ? this.archivedIds.slice(page, page + 1) : this.activeIds;
      result = {
        data: ids.map((id) => ({ id, name: id, updatedAt: 1, cwd: "/fixture/project" })),
        nextCursor: archived && page + 1 < this.archivedIds.length
          ? this.repeatArchivedCursor && cursor ? cursor : String(page + 1) : null,
      };
      if (this.rows) {
        const sourceRows = archived ? this.rows.archived : this.rows.active;
        const rows = request.params?.sortKey === "updated_at"
          ? [...sourceRows].sort((left, right) => (right.updatedAt ?? 1) - (left.updatedAt ?? 1))
          : sourceRows;
        const end = page + Math.min(request.params?.limit ?? 25, 100);
        const nextCursor = end < rows.length ? String(end) : null;
        result = { data: rows.slice(page, end).map((row) => ({ ...row, name: row.id, updatedAt: row.updatedAt ?? 1 })),
          nextCursor: !archived && this.repeatActiveCursor && cursor ? cursor : nextCursor };
      }
    }
    const reply = () => this.messageHandler(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...(override ?? { result }) }));
    if (request.method === "thread/list" && this.heldKinds.delete(request.params?.archived === true)) {
      this.replies.push({ archived: request.params?.archived === true, reply });
    } else {
      reply();
    }
  }
}
