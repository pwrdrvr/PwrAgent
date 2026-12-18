import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { PendingServerRequest } from "./backend-registry-types";

type Card = { key: string; older?: Card; newer?: Card };
type Identity = { elicitationId?: unknown; requestId?: unknown; serverName?: unknown };

// Register both scoped and legacy identities. A named server can only complete its own elicitation.
function completionKeys(backend: AppServerBackendKind, threadId: string, identity: Identity, registering: boolean): string[] {
  const keys: string[] = [];
  if (typeof identity.elicitationId === "string") {
    if (identity.serverName !== undefined) {
      keys.push(JSON.stringify([backend, threadId, "server", identity.serverName, identity.elicitationId]));
    }
    if (registering || identity.serverName === undefined) {
      keys.push(JSON.stringify([backend, threadId, "id", identity.elicitationId]));
    }
  }
  if ((registering || identity.serverName === undefined) && typeof identity.requestId === "string") {
    keys.push(JSON.stringify([backend, threadId, "request", identity.requestId]));
  }
  return keys;
}

/** Track presentation order separately from the provider identity of a routed URL request. */
export class PendingServerRequests extends Map<string, PendingServerRequest> {
  private readonly cards = new Map<string, Card>();
  private readonly latest = new Map<string, Card>();
  private readonly requestsByIdentity = new Map<string, Set<string>>();

  latestFor(backend: AppServerBackendKind, threadId: string): PendingServerRequest | undefined {
    const card = this.latest.get(buildThreadIdentityKey(backend, threadId));
    return card && this.get(card.key);
  }

  /** The keys of every request whose card is on this thread, newest first. */
  keysOnThread(backend: AppServerBackendKind, threadId: string): string[] {
    const keys: string[] = [];
    for (let card = this.latest.get(buildThreadIdentityKey(backend, threadId)); card; card = card.older) keys.push(card.key);
    return keys;
  }

  completions(backend: AppServerBackendKind, threadId: string, identity: Identity): Set<string> {
    const matches = new Set<string>();
    for (const index of completionKeys(backend, threadId, identity, false)) {
      for (const key of this.requestsByIdentity.get(index) ?? []) matches.add(key);
    }
    return matches;
  }

  forEndedTurn(backend: AppServerBackendKind, threadId: string, turnId: string): ReadonlySet<string> | undefined {
    return this.requestsByIdentity.get(JSON.stringify([backend, threadId, "turn", turnId]));
  }

  /**
   * Codex requests raised on this thread, wherever they wait. Codex keeps a
   * thread loaded while one of its requests waits, so once the thread
   * unloads none of them can take an answer. The thread a routed request
   * waits on unloading ends nothing: Codex keeps the worker, and its
   * request, alive after that thread unloads.
   */
  forUnloadedThread(backend: AppServerBackendKind, threadId: string): ReadonlySet<string> {
    return new Set(this.requestsByIdentity.get(JSON.stringify([backend, threadId, "raised-on"])) ?? []);
  }

  /**
   * Codex requests raised by this turn that its end did not withdraw. A
   * thread not yet known to be a worker keeps them, as any thread does; if
   * it turns out to be one, they must not move to its owner.
   */
  forRaisedTurn(backend: AppServerBackendKind, threadId: string, turnId: string): ReadonlySet<string> {
    return new Set(this.requestsByIdentity.get(JSON.stringify([backend, threadId, "raised-turn", turnId])) ?? []);
  }

  private requestKeys(pending: PendingServerRequest): string[] {
    // A workflow can still be answered after the provider unloads its thread
    // or completes the turn that triggered it. Keep its card in presentation
    // order without registering any provider completion or withdrawal keys.
    if (pending.workflow) return [];
    const { notification, owner } = pending;
    const elicitation = notification.method === "mcpServer/elicitation/request";
    const { requestId, serverName, elicitationId } = notification.params;
    const backend = owner?.backend ?? pending.backend;
    const threadId = owner?.threadId ?? notification.params.threadId;
    const keys: string[] = [];
    const raisedTurnId = owner ? owner.turnId : notification.params.turnId;
    if (backend === "codex") {
      keys.push(JSON.stringify([backend, threadId, "raised-on"]));
      if (raisedTurnId) keys.push(JSON.stringify([backend, threadId, "raised-turn", raisedTurnId]));
    }
    // An answerable request outlives its turn; only an MCP elicitation, or a
    // request a sub-agent raised, ends with the turn that raised it.
    if (!elicitation && !pending.subAgent) return keys;
    const turnId = owner ? owner.turnId : notification.params.turnId;
    if (elicitation && notification.params.mode === "url") {
      keys.push(...completionKeys(backend, threadId, { requestId, serverName, elicitationId: owner?.elicitationId ?? elicitationId }, true));
    }
    if (turnId) keys.push(JSON.stringify([backend, threadId, "turn", turnId]));
    return keys;
  }

  private unindex(key: string, pending: PendingServerRequest): void {
    for (const index of this.requestKeys(pending)) {
      const keys = this.requestsByIdentity.get(index);
      keys?.delete(key);
      if (keys?.size === 0) this.requestsByIdentity.delete(index);
    }
  }

  override set(key: string, pending: PendingServerRequest): this {
    const previous = this.get(key);
    if (previous) this.unindex(key, previous);
    else {
      const thread = buildThreadIdentityKey(pending.backend, pending.notification.params.threadId);
      const older = this.latest.get(thread);
      const card: Card = { key, older };
      if (older) older.newer = card;
      this.latest.set(thread, card);
      this.cards.set(key, card);
    }
    for (const index of this.requestKeys(pending)) {
      const keys = this.requestsByIdentity.get(index) ?? new Set<string>();
      keys.add(key);
      this.requestsByIdentity.set(index, keys);
    }
    return super.set(key, pending);
  }

  override delete(key: string): boolean {
    const pending = this.get(key);
    const card = this.cards.get(key);
    if (!pending || !card) return false;
    this.unindex(key, pending);
    if (card.older) card.older.newer = card.newer;
    if (card.newer) card.newer.older = card.older;
    else {
      const thread = buildThreadIdentityKey(pending.backend, pending.notification.params.threadId);
      if (card.older) this.latest.set(thread, card.older);
      else this.latest.delete(thread);
    }
    this.cards.delete(key);
    return super.delete(key);
  }

  override clear(): void {
    super.clear();
    this.cards.clear();
    this.latest.clear();
    this.requestsByIdentity.clear();
  }
}
