export const baselineByteLimit = 16 * 1024 * 1024;

type Baseline = {
  id: string;
  scope: string;
  bytes: Uint8Array;
  older?: Baseline;
  newer?: Baseline;
};

// One global recency order across scopes. Charge encoded payload bytes and
// own the allocation so a tiny view cannot keep a large transport frame alive.
export class NavigationBaselineLruCache {
  private readonly entries = new Map<string, Baseline>();
  private oldest?: Baseline;
  private newest?: Baseline;
  private readonly idsByScope = new Map<string, Set<string>>();
  private retained = 0;

  private readonly scopeBytes = new Map<string, number>();

  constructor(private readonly capacity = baselineByteLimit, private readonly scopeLimit = capacity) {
    if (!Number.isSafeInteger(scopeLimit) || scopeLimit < 0) throw new RangeError("Invalid scope limit");
    if (!Number.isSafeInteger(capacity) || capacity < 0 || capacity > baselineByteLimit) {
      throw new RangeError("Invalid baseline cache capacity");
    }
  }

  get retainedBytes(): number {
    return this.retained;
  }

  get(scope: string, key: string): Uint8Array | undefined {
    const id = JSON.stringify([scope, key]);
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry !== this.newest) {
      const ids = this.idsByScope.get(scope)!;
      ids.delete(id);
      ids.add(id);
      this.unlink(entry);
      this.append(entry);
    }
    return entry.bytes.slice();
  }

  set(scope: string, key: string, value: Uint8Array): boolean {
    if (!value.byteLength || value.byteLength > Math.min(this.capacity, this.scopeLimit)) return false;
    const bytes = new Uint8Array(value);
    const id = JSON.stringify([scope, key]);
    this.remove(id);
    while (this.scopeLimit < this.capacity && (this.scopeBytes.get(scope) ?? 0) + bytes.byteLength > this.scopeLimit) {
      this.remove(this.idsByScope.get(scope)!.values().next().value!);
    }
    // Restarting Map.keys() scans deleted slots on every eviction.
    while (this.oldest && this.retained + bytes.byteLength > this.capacity) {
      this.remove(this.oldest.id);
    }
    let ids = this.idsByScope.get(scope);
    if (!ids) {
      ids = new Set();
      this.idsByScope.set(scope, ids);
    }
    ids.add(id);
    this.scopeBytes.set(scope, (this.scopeBytes.get(scope) ?? 0) + bytes.byteLength);
    const entry = { id, scope, bytes };
    this.entries.set(id, entry);
    this.append(entry);
    this.retained += bytes.byteLength;
    return true;
  }

  private append(entry: Baseline): void {
    entry.older = this.newest;
    entry.newer = undefined;
    if (this.newest) this.newest.newer = entry;
    else this.oldest = entry;
    this.newest = entry;
  }

  private unlink(entry: Baseline): void {
    if (entry.older) entry.older.newer = entry.newer;
    else this.oldest = entry.newer;
    if (entry.newer) entry.newer.older = entry.older;
    else this.newest = entry.older;
  }

  private remove(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.unlink(entry);
    const { scope } = entry;
    const ids = this.idsByScope.get(scope);
    ids?.delete(id);
    if (ids?.size === 0) {
      this.idsByScope.delete(scope);
      this.scopeBytes.delete(scope);
    } else {
      this.scopeBytes.set(scope, this.scopeBytes.get(scope)! - entry.bytes.byteLength);
    }
    this.retained -= entry.bytes.byteLength;
    return this.entries.delete(id);
  }

  delete(scope: string, key: string): boolean {
    return this.remove(JSON.stringify([scope, key]));
  }

  invalidateScope(scope: string): void {
    const ids = this.idsByScope.get(scope);
    if (!ids) return;
    // remove deletes the current ID from this set and unlinks the empty scope.
    for (const id of ids) this.remove(id);
  }

  clear(): void {
    this.oldest = undefined;
    this.newest = undefined;
    this.entries.clear();
    this.idsByScope.clear();
    this.scopeBytes.clear();
    this.retained = 0;
  }
}

export type ProjectionSnapshot<T> = Readonly<{
  generation: number;
  state: T;
  rangeRev: Uint8Array;
  resumeSeq: bigint;
}>;

export type ProjectionSlot<T> = {
  transportHealthy: boolean;
  current: ProjectionSnapshot<T> & { readonly fresh: boolean };
};

// Capture the baseline at read dispatch. Replacing current on scope change,
// invalidation or another commit fences all outstanding reads of that baseline.
export async function commitProjectionUpdate<T>(
  slot: ProjectionSlot<T>,
  baseline: ProjectionSnapshot<T>,
  update: Pick<ProjectionSnapshot<T>, "rangeRev" | "resumeSeq">,
  apply: (draft: T) => T | Promise<T>,
  signal?: AbortSignal,
): Promise<boolean> {
  const valid = () => slot.current === baseline && !signal?.aborted;
  const { generation } = baseline;
  const { resumeSeq } = update;
  if (!valid()) return false;
  if (resumeSeq < 0n || resumeSeq > 0xffffffffffffffffn) throw new RangeError("Invalid resume sequence");
  if (resumeSeq < baseline.resumeSeq) return false;
  if (update.rangeRev.length !== 32) throw new RangeError("Invalid range revision");
  const rangeRev = new Uint8Array(update.rangeRev);
  const state = await apply(structuredClone(baseline.state));
  if (!valid() || slot.current.generation !== generation) return false;
  slot.current = { state, rangeRev, resumeSeq, generation, fresh: true };
  return true;
}
