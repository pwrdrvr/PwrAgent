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
   * Requests a sub-agent raised that wait on another thread, found by the
   * sub-agent's thread or by the thread they wait on. Either one closing
   * leaves nobody able to answer.
   */
  forSubAgentThread(backend: AppServerBackendKind, threadId: string): Set<string> {
    return new Set([
      ...this.requestsByIdentity.get(JSON.stringify([backend, threadId, "sub-agent"])) ?? [],
      ...this.requestsByIdentity.get(JSON.stringify([backend, threadId, "sub-agent-owner"])) ?? [],
    ]);
  }

  private requestKeys(pending: PendingServerRequest): string[] {
    const { notification, owner } = pending;
    const elicitation = notification.method === "mcpServer/elicitation/request";
    // An answerable request outlives its turn; only an MCP elicitation, or a
    // request a sub-agent raised, ends with the turn that raised it.
    if (!elicitation && !pending.subAgent) return [];
    const { requestId, serverName, elicitationId } = notification.params;
    const backend = owner?.backend ?? pending.backend;
    const threadId = owner?.threadId ?? notification.params.threadId;
    const turnId = owner ? owner.turnId : notification.params.turnId;
    const keys = elicitation && notification.params.mode === "url"
      ? completionKeys(backend, threadId, { requestId, serverName, elicitationId: owner?.elicitationId ?? elicitationId }, true)
      : [];
    if (turnId) keys.push(JSON.stringify([backend, threadId, "turn", turnId]));
    if (pending.subAgent) {
      keys.push(JSON.stringify([backend, threadId, "sub-agent"]));
      keys.push(JSON.stringify([pending.backend, notification.params.threadId, "sub-agent-owner"]));
    }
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
