import type { PlacementReport } from "@pwragent/shared/contracts/pwf3-phone-placement";
import type { FederationInstanceDescriptor as Instance } from "@pwragent/shared/contracts/federation-tools";

/** Load and connection observations are hints. Only the owner can accept a start. */
function cpuLoad({ host, load }: Instance, now: number) {
  const cores = load?.cpuCount ?? host?.cpuCount;
  // Windows reports zero load averages even under pressure. A cursor also
  // outlives the instant at which the owner took the measurement.
  if (!load || !cores || !Number.isFinite(cores) || cores <= 0 || !host?.platform || host.platform === "win32"
    || !Number.isFinite(load.loadAvg1) || load.loadAvg1 < 0
    || !Number.isFinite(load.sampledAt) || load.sampledAt > now || now - load.sampledAt > 60_000) return null;
  return load.loadAvg1 / cores;
}

/** Load remains a separate observation. It cannot say how many units the pool can grant. */
function loadPressure(load: number | null) {
  return load === null ? 1 : load >= 1 ? 2 : 0;
}

type Cpu = NonNullable<PlacementReport["cpu"]>;
type Listing = { rows: Instance[]; includeLoad: boolean };
type Facts = {
  reservations: (Cpu & { available: number }) | null;
  availability: PlacementReport["availability"] | null;
  connectionClass: PlacementReport["connection"] | null;
};

function poolPressure(cpu: Facts["reservations"]) {
  return !cpu ? 1 : cpu.queued || !cpu.available ? 2 : 0;
}

function networkCost(connection: Facts["connectionClass"]) {
  return connection === "wired" ? 0 : connection === "metered" ? 2 : 1;
}

/** Profiles share a physical pool. Use the most restrictive fresh evidence,
 * keep the individual reports separate and never add their capacities. */
function machineFacts(reports: PlacementReport[]): Facts {
  let availability: Facts["availability"] = null;
  const networks = new Set<PlacementReport["connection"]>();
  const pools: NonNullable<Facts["reservations"]>[] = [];
  for (const { cpu, connection, availability: state } of reports) {
    if (state === "unavailable" || (state === "draining" && availability !== "unavailable")) availability = state;
    if (state === "available" && !availability) availability = state;
    if (connection) networks.add(connection);
    if (cpu) pools.push({ ...cpu, available: cpu.capacity - cpu.granted });
  }
  pools.sort((a, b) => poolPressure(b) - poolPressure(a) || a.available - b.available
    || b.queued - a.queued || a.capacity - b.capacity);
  return {
    reservations: pools[0] ?? null, availability,
    connectionClass: networks.has("metered") ? "metered" : networks.size === 1 ? networks.values().next().value! : null,
  };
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
  private readonly listings = new Map<string, Listing & { expires: number }>();

  resume(cursor: unknown, now: number, includeLoad: boolean): Listing | undefined {
    if (cursor === undefined) return { rows: [], includeLoad };
    if (typeof cursor !== "string") return undefined;
    const prior = this.listings.get(cursor);
    this.listings.delete(cursor);
    return prior && prior.expires > now ? prior : undefined;
  }

  remember(cursor: string, listing: Listing, now: number) {
    // Bound abandoned listings even when the worker starts fresh searches.
    for (const [key, entry] of this.listings) if (entry.expires <= now) this.listings.delete(key);
    if (this.listings.size >= 8) this.listings.delete(this.listings.keys().next().value!);
    this.listings.set(cursor, { ...listing, expires: now + 60_000 });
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
  page(rows: Instance[], canManage: (id: string) => boolean, now: number, reports: ReadonlyMap<string, PlacementReport> = new Map()) {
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
    const manageable = new Set(rows.filter(row => canManage(row.instanceId)).map(row => row.instanceId));
    const grouped = new Map<string, PlacementReport[]>();
    const fresh = new Set<string>();
    for (const row of rows) {
      const id = row.instanceId;
      const report = reports.get(id);
      if (!manageable.has(id) || this.excludes(id) || !report || !Number.isSafeInteger(report.sampledAt)
        || report.sampledAt > now || now - report.sampledAt > 60_000) continue;
      fresh.add(id);
      const key = this.key(id);
      const group = grouped.get(key) ?? [];
      group.push(report);
      grouped.set(key, group);
    }
    const facts = new Map([...grouped].map(([key, group]) => [key, machineFacts(group)]));
    const unknown = machineFacts([]);
    const forMachine = (id: string) => facts.get(this.key(id)) ?? unknown;
    const instances = rows.map(row => {
      const id = row.instanceId;
      const excluded = this.excludes(id);
      const machine = forMachine(id);
      const eligible = manageable.has(id) && !excluded && !this.needsMachineIdentity(id) && !row.shutdown
        && machine.availability !== "draining" && machine.availability !== "unavailable"
        && row.assignedRoleMismatch !== "refused"
        && (row.isLocal || (row.capabilities.includes("thread_navigation")
          && row.capabilities.includes("turn_control") && row.capabilities.includes("launchpad_metadata")));
      const own = fresh.has(id) ? machineFacts([reports.get(id)!]) : unknown;
      return {
        ...row,
        placement: {
          eligible, excluded, startsThisCall: this.starts.get(this.key(id)) ?? 0,
          cpuLoad: loads.get(this.key(id))?.value ?? null, connection: row.connection ?? null,
          reservations: own.reservations, connectionClass: own.connectionClass, wifi: null,
          availability: row.shutdown ?? own.availability,
        },
      };
    });
    // Keep every profile for project discovery. Recommend one per physical
    // machine so multiple profiles don't multiply a host's apparent capacity.
    const pressure = ({ instanceId, placement }: typeof instances[number]) =>
      placement.cpuLoad !== null && placement.cpuLoad >= 1 ? 2 : poolPressure(forMachine(instanceId).reservations);
    const ranked = instances.filter(row => row.placement.eligible).sort((a, b) =>
      pressure(a) - pressure(b)
      || loadPressure(a.placement.cpuLoad) - loadPressure(b.placement.cpuLoad)
      || a.placement.startsThisCall - b.placement.startsThisCall
      || networkCost(forMachine(a.instanceId).connectionClass) - networkCost(forMachine(b.instanceId).connectionClass)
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
    // Earlier pages have no reports. Explain the ranking once per machine
    // on the final page, including candidates whose row was already returned.
    const placements = suggestedInstanceIds.map(instanceId => ({ representativeInstanceId: instanceId, eligible: true, machine: forMachine(instanceId) }));
    for (const { instanceId, placement } of instances) {
      const key = this.key(instanceId);
      if (seen.has(key) || !manageable.has(instanceId) || placement.excluded) continue;
      seen.add(key);
      placements.push({ representativeInstanceId: instanceId, eligible: false, machine: forMachine(instanceId) });
    }
    return { instances, suggestedInstanceIds, placements };
  }
}
