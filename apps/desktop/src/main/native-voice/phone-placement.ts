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
  private readonly excluded = new Map<string, symbol>();
  private readonly starts = new Map<string, number>();
  // Continue only the exact listing the owner paged. A cursor is single-use.
  private readonly listings = new Map<string, { expires: number; rows: Instance[] }>();

  resume(cursor: unknown, now: number): Instance[] | undefined {
    if (cursor === undefined) return [];
    if (typeof cursor !== "string") return undefined;
    const prior = this.listings.get(cursor);
    this.listings.delete(cursor);
    return prior && prior.expires > now ? prior.rows : undefined;
  }

  remember(cursor: string, rows: Instance[], now: number) {
    // Bound abandoned listings even when the worker starts fresh searches.
    for (const [key, entry] of this.listings) if (entry.expires <= now) this.listings.delete(key);
    if (this.listings.size >= 8) this.listings.delete(this.listings.keys().next().value!);
    this.listings.set(cursor, { rows, expires: now + 60_000 });
  }

  private key(id: string) {
    return this.hardware.get(id) ?? "instance:" + id;
  }

  exclude(id: string) {
    this.excluded.set(this.key(id), Symbol());
  }

  /** An allow may clear only the exact exclusion it saw before the sharing probe. */
  prepareAllow(id: string) {
    const key = this.key(id);
    const observed = this.excluded.get(key);
    return () => {
      if (this.key(id) !== key || this.excluded.get(key) !== observed) return false;
      this.excluded.delete(key);
      return true;
    };
  }

  excludes(id: string) {
    return this.excluded.has(this.key(id));
  }

  /** An unlisted profile may share hardware with any exclusion. */
  needsMachineIdentity(id: string) {
    return this.excluded.size > 0 && (!this.hardware.has(id)
      || [...this.excluded.keys()].some(key => key.startsWith("instance:")));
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
      if (this.excluded.has(old)) {
        this.excluded.set(key, Symbol());
        if (!this.hardware.has(id)) this.excluded.delete(old);
      }
      if (!this.hardware.has(id) && this.starts.has(old)) {
        this.starts.set(key, (this.starts.get(key) ?? 0) + this.starts.get(old)!);
        this.starts.delete(old);
      }
      this.hardware.set(id, key);
    }
    // A profile timeout must not erase another profile's measured load.
    // Resolve ties conservatively so input order cannot change the ranking.
    const loads = new Map<string, { at: number; value: number }>();
    for (const row of rows) {
      const value = cpuLoad(row, now);
      if (value === null || !row.load) continue;
      const key = this.key(row.instanceId);
      const at = row.load.sampledAt;
      const known = loads.get(key);
      if (!known || at > known.at || (at === known.at && value > known.value)) loads.set(key, { at, value });
    }
    const instances = rows.map(row => {
      const excluded = this.excludes(row.instanceId);
      const eligible = canManage(row.instanceId) && !excluded && !this.needsMachineIdentity(row.instanceId) && !row.shutdown
        && row.assignedRoleMismatch !== "refused"
        && (row.isLocal || (row.capabilities.includes("thread_navigation")
          && row.capabilities.includes("turn_control") && row.capabilities.includes("launchpad_metadata")));
      return {
        ...row,
        placement: {
          eligible, excluded, startsThisCall: this.starts.get(this.key(row.instanceId)) ?? 0,
          cpuLoad: loads.get(this.key(row.instanceId))?.value ?? null, connection: row.connection ?? null,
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
      || Number(b.profileName === "default") - Number(a.profileName === "default")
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
