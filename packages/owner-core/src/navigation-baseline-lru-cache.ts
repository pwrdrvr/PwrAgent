export const baselineByteLimit = 16 * 1024 * 1024;

// One global insertion order across scopes. Charge encoded payload bytes and
// own the allocation so a tiny view cannot keep a large transport frame alive.
export class NavigationBaselineLruCache {
  private readonly entries = new Map<string, { scope: string; bytes: Uint8Array }>();
  private retained = 0;

  constructor(private readonly capacity = baselineByteLimit) {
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
    this.entries.delete(id);
    this.entries.set(id, entry);
    return entry.bytes.slice();
  }

  set(scope: string, key: string, value: Uint8Array): boolean {
    if (!value.byteLength || value.byteLength > this.capacity) return false;
    const bytes = new Uint8Array(value);
    const id = JSON.stringify([scope, key]);
    this.remove(id);
    for (const oldest of this.entries.keys()) {
      if (this.retained + bytes.byteLength <= this.capacity) break;
      this.remove(oldest);
    }
    this.entries.set(id, { scope, bytes });
    this.retained += bytes.byteLength;
    return true;
  }

  private remove(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.retained -= entry.bytes.byteLength;
    return this.entries.delete(id);
  }

  delete(scope: string, key: string): boolean {
    return this.remove(JSON.stringify([scope, key]));
  }

  invalidateScope(scope: string): void {
    for (const [id, entry] of this.entries) {
      if (entry.scope === scope) this.remove(id);
    }
  }

  clear(): void {
    this.entries.clear();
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
