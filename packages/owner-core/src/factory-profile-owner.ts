import type { FactoryProfileOwnerStatus } from "@pwragent/shared/factory-autopilot";
import type { RuntimeLeaseManager } from "./runtime-lease-manager";

/** All local Factory authorities consult the same persisted process lease. */
export class FactoryProfileOwner {
  constructor(
    private readonly leases: Pick<RuntimeLeaseManager, "snapshot" | "acquire" | "shouldRetryAcquisition" | "takeOverFactoryLease">,
    private readonly active: () => boolean = () => true,
  ) {}

  status(): FactoryProfileOwnerStatus {
    if (!this.active()) return { held: false };
    const lease = this.leases.snapshot("factory");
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
      return this.leases.acquire("factory").acquired;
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
