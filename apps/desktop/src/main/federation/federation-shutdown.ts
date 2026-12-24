import { randomUUID } from "node:crypto";
import {
  FEDERATION_PROTOCOL_VERSION,
  FEDERATION_SHUTDOWN_METHOD,
  isFederationShutdownNotice,
  type FederationProtocolEnvelope,
  type FederationShutdownNotice,
  type FederationPeerShutdown,
} from "@pwragent/shared/contracts/federation";
import type { FederationRouterConnection } from "./federation-router";

/** Ephemeral control-plane state: countdown ticks never write or send traffic. */
export class FederationShutdown {
  private local?: FederationShutdownNotice;
  private drainTimer?: NodeJS.Timeout;
  private readonly received = new Map<string, FederationShutdownNotice>();
  private readonly remote = new Map<string, FederationPeerShutdown>();

  constructor(private readonly options: {
    instanceId: () => string;
    connections: () => FederationRouterConnection[];
    label: (peerId: string) => string;
    changed: (notices: FederationPeerShutdown[]) => void;
    localChanged?: () => void;
    now?: () => number;
  }) {}

  get draining(): boolean { return this.local !== undefined; }
  get phase() {
    return this.local?.state === "exiting" ? "completed" as const
      : this.local?.state === "scheduled" ? "draining" as const : "running" as const;
  }

  // A scheduled native drain belongs to the same shutdown generation.
  // A pause, cancellation or local shutdown takes precedence.
  scheduleDrain(ms: number, authorized: () => boolean, quit: () => void) {
    if (this.draining || !Number.isSafeInteger(ms) || ms < 0 || ms > 2147483647 || !authorized()) return false;
    this.begin(this.now() + ms);
    const expected = this.local;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      if (this.local !== expected) return;
      try {
        if (!authorized()) return this.cancel();
        quit();
      } catch {
        this.cancel();
      }
    }, ms).unref();
    return true;
  }

  snapshot(): FederationPeerShutdown[] { return [...this.remote.values()]; }

  begin(deadlineAt: number | null): void {
    if (this.local?.state === "scheduled" && this.local.deadlineAt === deadlineAt) return;
    this.local = {
      shutdownId: this.local?.shutdownId ?? randomUUID(),
      revision: (this.local?.revision ?? 0) + 1,
      state: "scheduled",
      reason: "quit",
      deadlineAt,
    };
    this.broadcast();
  }

  pause(): void {
    if (!this.local) return;
    this.local = { ...this.local, revision: this.local.revision + 1, deadlineAt: null };
    this.broadcast();
  }

  cancel(): void {
    if (!this.local) return;
    this.local = { ...this.local, revision: this.local.revision + 1, state: "cancelled" };
    this.broadcast();
    this.local = undefined;
  }

  exiting(): void {
    if (this.local?.state === "exiting") return;
    this.local = {
      shutdownId: this.local?.shutdownId ?? randomUUID(),
      revision: (this.local?.revision ?? 0) + 1,
      state: "exiting", reason: "quit", deadlineAt: this.now(),
    };
    this.broadcast();
  }

  connected(peerId: string): void {
    this.disconnected(peerId);
    if (this.local) this.send(peerId);
  }

  disconnected(peerId: string): void {
    this.received.delete(peerId);
    this.clearRemote(peerId);
  }

  private clearRemote(peerId: string): void {
    if (this.remote.delete(peerId)) this.options.changed(this.snapshot());
  }

  receive(envelope: FederationProtocolEnvelope, sourcePeerId: string): boolean {
    if (envelope.kind !== "notification" || envelope.method !== FEDERATION_SHUTDOWN_METHOD) return false;
    // A shutdown is about this authenticated socket's owner, never a relayed
    // assertion about another machine. It is independent of thread subscriptions.
    const connection = this.options.connections().find((peer) => peer.peerId === sourcePeerId);
    if (!connection?.capabilities.includes("shutdown_notice")
      || envelope.sourceInstanceId !== sourcePeerId
      || (envelope.targetInstanceId && envelope.targetInstanceId !== this.options.instanceId())
      || !Number.isFinite(envelope.createdAt)
      || !isFederationShutdownNotice(envelope.params)) return true;
    return this.applyNotice(sourcePeerId, envelope.params, envelope.createdAt);
  }

  localNotice() {
    return { interest: "shutdown" as const, sentAt: this.now(), ...(this.local && { notice: { ...this.local } }) };
  }

  receiveNative(sourcePeerId: string, sentAt: number, notice?: FederationShutdownNotice) {
    const connection = this.options.connections().find(peer => peer.peerId === sourcePeerId);
    if (connection?.wireVersion !== 3 || !connection.capabilities.includes("shutdown_notice")) return;
    if (!notice) return this.disconnected(sourcePeerId);
    if (isFederationShutdownNotice(notice)) this.applyNotice(sourcePeerId, notice, sentAt);
  }

  private applyNotice(sourcePeerId: string, notice: FederationShutdownNotice, sentAt: number) {
    const previous = this.received.get(sourcePeerId);
    if (previous?.shutdownId === notice.shutdownId && previous.revision >= notice.revision) return true;
    if (notice.state === "cancelled" && previous?.shutdownId !== notice.shutdownId) return true;
    this.received.set(sourcePeerId, notice);
    if (notice.state === "cancelled") {
      if (previous?.shutdownId === notice.shutdownId) this.clearRemote(sourcePeerId);
      return true;
    }
    // Count down from the sender's remaining duration, not its wall clock.
    const deadlineAt = notice.deadlineAt === null ? null
      : this.now() + Math.max(0, Math.min(300_000, notice.deadlineAt - sentAt));
    this.remote.set(sourcePeerId, {
      ...notice, deadlineAt, instanceId: sourcePeerId, label: this.options.label(sourcePeerId),
    });
    this.options.changed(this.snapshot());
    return true;
  }

  peerDraining(peerId: string): boolean { return this.remote.has(peerId); }

  private broadcast(): void {
    clearTimeout(this.drainTimer);
    this.drainTimer = undefined;
    this.options.localChanged?.();
    for (const peer of this.options.connections()) this.send(peer.peerId);
  }

  private send(peerId: string): void {
    const peer = this.options.connections().find((candidate) => candidate.peerId === peerId);
    if (!this.local || peer?.wireVersion === 3 || !peer?.capabilities.includes("shutdown_notice")) return;
    try {
      peer.sendEnvelope({
        id: `federation-shutdown:${randomUUID()}`,
        kind: "notification", method: FEDERATION_SHUTDOWN_METHOD,
        protocolVersion: FEDERATION_PROTOCOL_VERSION,
        sourceInstanceId: this.options.instanceId(), targetInstanceId: peerId,
        createdAt: this.now(), params: this.local,
      });
    } catch {
      // A disconnected or unresponsive peer must never hold quit hostage.
    }
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }
}
