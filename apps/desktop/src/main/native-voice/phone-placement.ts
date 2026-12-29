import type { FederationInstanceDescriptor as Instance } from "@pwragent/shared/contracts/federation-tools";

/** Load and connection observations are hints. Only the owner can accept a start. */
function cpuLoad({ host, load }: Instance, now: number) {
  const cores = load?.cpuCount ?? host?.cpuCount;
  // Windows reports zero load averages even under pressure. A cursor also
  // outlives the instant at which the owner took the measurement.
  if (!load || !cores || !Number.isFinite(cores) || cores <= 0 || !host?.platform || host.platform === "win32"
    || !Number.isFinite(load.loadAvg1) || load.loadAvg1 < 0
    || !Number.isFinite(load.sampledAt) || Math.abs(now - load.sampledAt) > 60_000) return null;
  return load.loadAvg1 / cores;
}

/** Prefer observed spare capacity. Missing data is different from a saturated host. */
function pressure(load: number | null) {
  return load === null ? 1 : load >= 1 ? 2 : 0;
}

function pathCost(row: Instance) {
  switch (row.connection?.kind) {
    case "direct-lan": return 0;
    case "direct-wan": return 1;
    case "turn-udp":
    case "connect-relay": return 2;
    default: return 3;
  }
}

/** Owned by a single call, including short reconnects. No profile or Factory settings change. */
export class PhonePlacement {
  private readonly hardware = new Map<string, string>();
  private readonly excluded = new Set<string>();
  private readonly starts = new Map<string, number>();

  private key(id: string) {
    return this.hardware.get(id) ?? "instance:" + id;
  }

  setExcluded(id: string, exclude: boolean) {
    const key = this.key(id);
    if (exclude) this.excluded.add(key);
    else this.excluded.delete(key);
  }

  excludes(id: string) {
    return this.excluded.has(this.key(id));
  }

  started(id: string) {
    const key = this.key(id);
    this.starts.set(key, (this.starts.get(key) ?? 0) + 1);
  }

  /** Only call with rows already filtered by both the phone and owner. */
  page(rows: Instance[], canManage: (id: string) => boolean, now: number) {
    for (const row of rows) {
      if (!row.host?.machineId) continue;
      const id = row.instanceId;
      const key = "machine:" + row.host.machineId;
      const old = this.key(id);
      if (old === key) continue;
      if (this.excluded.has(old)) this.excluded.add(key);
      if (!this.hardware.has(id) && this.starts.has(old)) {
        this.starts.set(key, (this.starts.get(key) ?? 0) + this.starts.get(old)!);
        this.starts.delete(old);
      }
      this.hardware.set(id, key);
    }
    const instances = rows.map(row => {
      const excluded = this.excludes(row.instanceId);
      const eligible = canManage(row.instanceId) && !excluded && !row.shutdown
        && row.assignedRoleMismatch !== "refused"
        && (row.isLocal || (row.capabilities.includes("thread_navigation") && row.capabilities.includes("turn_control")));
      return {
        ...row,
        placement: {
          eligible, excluded, startsThisCall: this.starts.get(this.key(row.instanceId)) ?? 0,
          cpuLoad: cpuLoad(row, now), connection: row.connection ?? null,
          // No phone grant for the checkout broker or Factory's private plans.
          reservations: null, wifi: null, availability: row.shutdown ?? null,
        },
      };
    });
    // Keep every profile for project discovery. Recommend one per physical
    // machine so multiple profiles don't multiply a host's apparent capacity.
    const ranked = instances.filter(row => row.placement.eligible).sort((a, b) =>
      pressure(a.placement.cpuLoad) - pressure(b.placement.cpuLoad)
      || a.placement.startsThisCall - b.placement.startsThisCall
      || (a.placement.cpuLoad ?? 0) - (b.placement.cpuLoad ?? 0)
      || pathCost(a) - pathCost(b)
      || a.instanceId.localeCompare(b.instanceId));
    const seen = new Set<string>();
    const suggestedInstanceIds = ranked.flatMap(({ instanceId }) => {
      const key = this.key(instanceId);
      if (seen.has(key)) return [];
      seen.add(key);
      return [instanceId];
    });
    return { instances, suggestedInstanceIds };
  }
}
