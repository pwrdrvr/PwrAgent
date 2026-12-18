import path from "node:path";
import { RUNTIME_LEASE_DEAD_OWNER_GRACE_MS } from "./runtime-lease-storage";
import type {
  AppRuntimeInstanceRecord,
  RuntimeLeaseStorage,
  AppRuntimeMessagingDisabledReason,
  MessagingLeaseAcquireResult,
  MessagingRuntimeLeaseRecord,
  RuntimeLeaseAcquisition,
  FactoryTakeoverBlocker,
} from "./runtime-lease-storage";

const RUNTIME_BOOT_TIME_TOLERANCE_MS = 5_000;

/**
 * `background` covers profile-wide work that must run in one instance but has
 * no on/off setting of its own, scheduled automations today. Messaging,
 * federation and MCP connections keep their own leases because each can be
 * enabled, disabled or fail independently of the others.
 */
export type RuntimeLeaseKind = "messaging" | "federation" | "mcp_connections" | "background" | "factory";
export type RuntimeLeaseClaim = "runtime" | "thread_owner" | "connect" | "connect_enrollment";

export type RuntimeLeaseHolder = {
  instanceId: string;
  processId?: number;
  cwdHint?: string;
  deviceName?: string;
  startedAt?: number;
};

export type RuntimeLeaseAcquireResult =
  | { acquired: true }
  | { acquired: false; holder: RuntimeLeaseHolder; blocker?: FactoryTakeoverBlocker };

export type RuntimeLeaseSnapshot = {
  instanceId: string;
  leaseHeld: boolean;
  leaseHolder?: RuntimeLeaseHolder;
};

export type RuntimeLeaseManagerOptions = {
  instanceId: string;
  profileName: string;
  processId: number;
  startedAt: number;
  cwd: string;
  deviceName?: string;
  now?: () => number;
  store: RuntimeLeaseStorage;
  runtimeIdentityIsAlive: (owner: AppRuntimeInstanceRecord) => boolean;
  systemBootedAt: number;
  /**
   * Runtime instances proven gone by evidence stronger than PID identity,
   * such as a kernel-released lock their process held for its whole life.
   * A container reuses PID 1 for every owner it runs, so a PID check cannot
   * tell a replaced owner from a live one.
   */
  exitedInstanceIds?: Iterable<string>;
};

/**
 * One process-level owner for every profile-scoped runtime lease.
 *
 * Ownership is registered once in sqlite and remains valid while the owning
 * process has a fresh profile marker matching its PID, instance ID, and start
 * time. A matching live identity remains authoritative across wall-clock
 * corrections. Once that identity is absent, an owner from before the current
 * OS boot is conclusively dead and can be replaced immediately. Otherwise the
 * first challenger persists the absent identity observation; after a one-
 * minute safety grace, a challenger may replace the dead owner inside the
 * store's atomic acquisition transaction. This deliberately favors single-
 * owner safety over taking work away from a process that is alive but
 * temporarily hung. A host may also name instances it has proven gone
 * (`exitedInstanceIds`); those are replaced immediately, like an owner from
 * before the current boot.
 */
export class RuntimeLeaseManager {
  private readonly instanceId: string;
  private readonly profileName: string;
  private readonly processId: number;
  private readonly startedAt: number;
  private readonly cwd: string;
  private readonly deviceName?: string;
  private readonly now: () => number;
  private readonly store: RuntimeLeaseStorage;
  private readonly runtimeIdentityIsAlive: (
    owner: AppRuntimeInstanceRecord,
  ) => boolean;
  private readonly systemBootedAt: number;
  private readonly exitedInstanceIds: ReadonlySet<string>;
  private readonly heldLeases = new Set<RuntimeLeaseKind>();
  private readonly claims = new Map<RuntimeLeaseKind, Set<RuntimeLeaseClaim>>();
  private instanceRecorded = false;
  private instanceExited = false;
  private factoryDispatches = 0;
  private releaseFactoryAfterDispatch = false;

  constructor(options: RuntimeLeaseManagerOptions) {
    this.now = options.now ?? Date.now;
    this.instanceId = options.instanceId;
    this.profileName = options.profileName;
    this.processId = options.processId;
    this.startedAt = options.startedAt;
    this.cwd = options.cwd;
    this.deviceName = options.deviceName;
    this.store = options.store;
    this.systemBootedAt = options.systemBootedAt;
    this.runtimeIdentityIsAlive = options.runtimeIdentityIsAlive;
    this.exitedInstanceIds = new Set(options.exitedInstanceIds);
  }

  get id(): string {
    return this.instanceId;
  }

  get profile(): string {
    return this.profileName;
  }

  recordMessagingState(params: {
    desiredMessagingEnabled: boolean;
    effectiveMessagingEnabled: boolean;
    disabledReason?: AppRuntimeMessagingDisabledReason;
  }): void {
    if (this.instanceExited) {
      return;
    }
    const now = this.now();
    if (!this.instanceRecorded) {
      this.store.recordInstanceStart({
        instanceId: this.instanceId,
        profileName: this.profileName,
        processId: this.processId,
        cwd: this.cwd,
        deviceName: this.deviceName,
        startedAt: this.startedAt,
        desiredMessagingEnabled: params.desiredMessagingEnabled,
        effectiveMessagingEnabled: params.effectiveMessagingEnabled,
        disabledReason: params.disabledReason,
      });
      this.instanceRecorded = true;
      return;
    }
    this.store.markDesiredMessaging({
      instanceId: this.instanceId,
      desiredMessagingEnabled: params.desiredMessagingEnabled,
      effectiveMessagingEnabled: params.effectiveMessagingEnabled,
      disabledReason: params.disabledReason,
      now,
    });
  }

  acquire(kind: RuntimeLeaseKind, claim: RuntimeLeaseClaim = "runtime"): RuntimeLeaseAcquireResult {
    return this.acquireWithOwner(kind, claim);
  }

  takeOverFactoryLease(expectedOwnerInstanceId: string): RuntimeLeaseAcquireResult {
    return this.acquireWithOwner("factory", "runtime", expectedOwnerInstanceId);
  }

  /** Hold Factory ownership from dispatch admission through the receipt write. */
  reserveFactoryDispatch(): () => void {
    if (!this.snapshot("factory").leaseHeld
      || (this.factoryDispatches === 0 && !this.store.reserveFactoryDispatch({ instanceId: this.instanceId, now: this.now() }))) {
      throw new Error("Factory lost ownership before reserving dispatch.");
    }
    this.factoryDispatches += 1;
    return () => {
      this.factoryDispatches -= 1;
      if (this.factoryDispatches !== 0) return;
      this.store.releaseFactoryDispatch({ instanceId: this.instanceId, now: this.now() });
      if (this.releaseFactoryAfterDispatch) {
        this.releaseFactoryAfterDispatch = false;
        this.release("factory");
      }
      if (this.instanceExited && this.instanceRecorded) {
        this.store.markInstanceExited({ instanceId: this.instanceId, now: this.now() });
      }
    };
  }

  private acquireWithOwner(
    kind: RuntimeLeaseKind, claim: RuntimeLeaseClaim, expectedOwnerInstanceId?: string,
  ): RuntimeLeaseAcquireResult {
    if (this.instanceExited) {
      this.heldLeases.delete(kind);
      this.claims.delete(kind);
      const lease = this.readLease(kind);
      const fallbackCwdHint = this.getInstance()?.cwdHint ?? sanitizeCwdHint(this.cwd);
      return {
        acquired: false,
        holder: lease?.status === "active"
          ? this.describeLeaseHolder(lease, kind)
          : {
              instanceId: this.instanceId,
              processId: this.processId,
              ...(fallbackCwdHint ? { cwdHint: fallbackCwdHint } : {}),
              startedAt: this.startedAt,
            },
      };
    }
    // Repeated thread operations only read the held lease. Service acquisition
    // retains its original persistence lifecycle and write budget.
    if (claim !== "runtime" && this.snapshot(kind).leaseHeld) {
      this.addClaim(kind, claim);
      return { acquired: true };
    }
    this.ensureInstanceRecorded();
    const params = {
      instanceId: this.instanceId,
      isOwnerAlive: (owner: AppRuntimeInstanceRecord) =>
        this.isOwnerAlive(owner),
      canReclaimOwnerImmediately: (owner: AppRuntimeInstanceRecord) =>
        this.ownerIsConclusivelyGone(owner),
      now: this.now(),
    };
    const result = kind === "factory"
      ? this.store.acquireFactoryLease({ ...params, expectedOwnerInstanceId })
      : this.acquireStoredLease(kind, params);
    if (result.acquired) {
      this.heldLeases.add(kind);
      this.addClaim(kind, claim);
      return { acquired: true };
    }
    if (result.reason === "held") {
      this.heldLeases.delete(kind);
      this.claims.delete(kind);
    }
    return {
      acquired: false,
      holder: this.describeLeaseHolder(result.holder, kind),
      ...(result.reason !== "held" ? { blocker: result.reason } : {}),
    };
  }

  release(kind: RuntimeLeaseKind, claim: RuntimeLeaseClaim = "runtime"): boolean {
    if (kind === "factory" && this.factoryDispatches > 0) {
      this.releaseFactoryAfterDispatch = true;
      return false;
    }
    const claims = this.claims.get(kind);
    // Keep claims on a statement failure so a later close can retry release.
    if (claims && [...claims].some(held => held !== claim)) {
      claims.delete(claim);
      return false;
    }
    const now = this.now();
    const params = { instanceId: this.instanceId, now };
    const released = this.releaseStoredLease(kind, params);
    this.heldLeases.delete(kind);
    this.claims.delete(kind);
    return released;
  }

  snapshot(kind: RuntimeLeaseKind): RuntimeLeaseSnapshot {
    const lease = this.readLease(kind);
    const leaseHeld =
      !this.instanceExited
      && lease?.status === "active"
      && lease.ownerInstanceId === this.instanceId
      && this.heldLeases.has(kind);
    if (!leaseHeld) {
      this.heldLeases.delete(kind);
      this.claims.delete(kind);
    }
    const leaseHolder =
      lease
      && lease.status === "active"
      && lease.ownerInstanceId !== this.instanceId
      && this.holderIsAlive(lease)
        ? this.describeLeaseHolder(lease, kind)
        : undefined;
    return {
      instanceId: this.instanceId,
      leaseHeld,
      ...(leaseHolder ? { leaseHolder } : {}),
    };
  }

  getInstance(): AppRuntimeInstanceRecord | undefined {
    return this.store.getInstance(this.instanceId);
  }

  /** Avoid repeated acquisition writes while an owner is live or in its grace. */
  shouldRetryAcquisition(kind: RuntimeLeaseKind): boolean {
    if (this.instanceExited) return false;
    const lease = this.readLease(kind);
    if (!lease || lease.status !== "active") return true;
    const owner = this.store.getInstance(lease.ownerInstanceId);
    if (!owner) {
      const now = this.now();
      return lease.expiresAt === Number.MAX_SAFE_INTEGER
        || now >= lease.expiresAt
        || lease.expiresAt > now + RUNTIME_LEASE_DEAD_OWNER_GRACE_MS;
    }
    if (this.isOwnerAlive(owner)) return false;
    const now = this.now();
    return owner.exitedAt === undefined
      || owner.exitedAt > now
      || this.ownerIsConclusivelyGone(owner)
      || now >= owner.exitedAt + RUNTIME_LEASE_DEAD_OWNER_GRACE_MS;
  }

  private holderIsAlive(lease: MessagingRuntimeLeaseRecord): boolean {
    const owner = this.store.getInstance(lease.ownerInstanceId);
    return Boolean(owner && this.isOwnerAlive(owner));
  }

  markExited(): void {
    const wasExited = this.instanceExited;
    this.instanceExited = true;
    this.heldLeases.clear();
    this.claims.clear();
    if (!this.instanceRecorded || wasExited || this.factoryDispatches > 0) {
      return;
    }
    this.store.markInstanceExited({
      instanceId: this.instanceId,
      now: this.now(),
    });
  }

  ensureInstanceRecorded(): void {
    if (this.instanceExited || this.instanceRecorded) {
      return;
    }
    this.recordMessagingState({
      desiredMessagingEnabled: false,
      effectiveMessagingEnabled: false,
    });
  }

  private addClaim(kind: RuntimeLeaseKind, claim: RuntimeLeaseClaim): void {
    let claims = this.claims.get(kind);
    if (!claims) this.claims.set(kind, claims = new Set());
    claims.add(claim);
  }

  private isOwnerAlive(owner: AppRuntimeInstanceRecord): boolean {
    if (owner.exitedAt !== undefined || this.exitedInstanceIds.has(owner.instanceId)) {
      return false;
    }
    if (owner.processId === this.processId) {
      return owner.instanceId === this.instanceId;
    }
    return this.runtimeIdentityIsAlive(owner);
  }

  /** No hung-process grace applies: this owner cannot still be running. */
  private ownerIsConclusivelyGone(owner: AppRuntimeInstanceRecord): boolean {
    return this.exitedInstanceIds.has(owner.instanceId)
      || owner.startedAt < this.systemBootedAt - RUNTIME_BOOT_TIME_TOLERANCE_MS;
  }

  private acquireStoredLease(
    kind: Exclude<RuntimeLeaseKind, "factory">,
    params: RuntimeLeaseAcquisition,
  ): MessagingLeaseAcquireResult {
    switch (kind) {
      case "messaging": return this.store.acquireMessagingLease(params);
      case "federation": return this.store.acquireFederationLease(params);
      case "mcp_connections": return this.store.acquireMcpConnectionsLease(params);
      case "background": return this.store.acquireBackgroundLease(params);
    }
  }

  private releaseStoredLease(
    kind: RuntimeLeaseKind,
    params: { instanceId: string; now: number },
  ): boolean {
    switch (kind) {
      case "messaging": return this.store.releaseMessagingLease(params);
      case "federation": return this.store.releaseFederationLease(params);
      case "mcp_connections": return this.store.releaseMcpConnectionsLease(params);
      case "background": return this.store.releaseBackgroundLease(params);
      case "factory": return this.store.releaseFactoryLease(params);
    }
  }

  private readLease(kind: RuntimeLeaseKind): MessagingRuntimeLeaseRecord | undefined {
    switch (kind) {
      case "messaging": return this.store.getMessagingLease();
      case "federation": return this.store.getFederationLease();
      case "mcp_connections": return this.store.getMcpConnectionsLease();
      case "background": return this.store.getBackgroundLease();
      case "factory": return this.store.getFactoryLease();
    }
  }

  private describeLeaseHolder(
    lease: MessagingRuntimeLeaseRecord,
    kind: RuntimeLeaseKind,
  ): RuntimeLeaseHolder {
    const holder = this.store.getInstance(lease.ownerInstanceId);
    return {
      instanceId: lease.ownerInstanceId,
      ...(holder?.processId ? { processId: holder.processId } : {}),
      ...(holder?.cwdHint ? { cwdHint: holder.cwdHint } : {}),
      ...(kind === "factory" && holder?.deviceName ? { deviceName: holder.deviceName } : {}),
      ...(holder?.startedAt ? { startedAt: holder.startedAt } : {}),
    };
  }
}

function sanitizeCwdHint(cwd: string | undefined): string | undefined {
  const value = cwd?.trim();
  if (!value) return undefined;
  return path.basename(value).slice(0, 120) || undefined;
}

