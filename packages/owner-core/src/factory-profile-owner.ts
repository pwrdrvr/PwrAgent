import { randomUUID } from "node:crypto";
import type { FactoryProfileOwnerStatus } from "@pwragent/shared/factory-autopilot";
import type { RuntimeLeaseManager } from "./runtime-lease-manager";

/** All local Factory authorities consult the same persisted process lease. */
export class FactoryProfileOwner {
  private generation?: string;
  private readonly listeners = new Set<() => void>();

  get leaseId() {
    return this.generation;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private observe(held: boolean) {
    if (held === !!this.generation) return;
    this.generation = held ? randomUUID() : undefined;
    // A lease read can be inside a transaction. Run projections after it exits.
    if (this.listeners.size) queueMicrotask(() => {
      for (const listener of this.listeners) {
        try { listener(); } catch { /* A closed subscriber cannot undo a lease change. */ }
      }
    });
  }

  constructor(
    private readonly leases: Pick<RuntimeLeaseManager, "snapshot" | "acquire" | "shouldRetryAcquisition" | "takeOverFactoryLease">,
    private readonly active: () => boolean = () => true,
  ) {}

  status(): FactoryProfileOwnerStatus {
    if (!this.active()) {
      this.observe(false);
      return { held: false };
    }
    const lease = this.leases.snapshot("factory");
    this.observe(lease.leaseHeld);
    const holder = lease.leaseHolder;
    return {
      held: lease.leaseHeld,
      ...(holder ? {
        holder: {
          runtimeInstanceId: holder.instanceId,
          deviceName: holder.deviceName ?? "another device",
          processId: holder.processId,
        },
      } : {}),
    };
  }

  recover(): boolean {
    const current = this.status();
    if (current.held) return true;
    if (this.active() && !current.holder && this.leases.shouldRetryAcquisition("factory")) {
      return this.leases.acquire("factory").acquired && this.status().held;
    }
    return false;
  }

  require(): void {
    const owner = this.status();
    if (!owner.held) {
      throw new Error(owner.holder
        ? `Factory is owned by ${owner.holder.deviceName}.`
        : "Factory requires the active owner profile lease.");
    }
  }

  takeOver(expectedOwnerInstanceId: string): FactoryProfileOwnerStatus {
    if (!this.active()) return { held: false };
    this.status();
    const result = this.leases.takeOverFactoryLease(expectedOwnerInstanceId);
    if (!result.acquired && result.blocker === "provider_owner") {
      const label = result.holder.deviceName ?? "another device";
      throw new Error(`PwrAgent on ${label} still controls local threads. Quit that process before taking over Factory.`);
    }
    if (!result.acquired && result.blocker === "dispatch_pending") {
      throw new Error("The Factory owner is recording a dispatch. Try taking over when it finishes.");
    }
    return this.status();
  }
}
