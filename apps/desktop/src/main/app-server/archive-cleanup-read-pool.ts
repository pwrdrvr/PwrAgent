import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";

type ArchiveMembership = {
  threadIds: ReadonlySet<string>;
  coveredThreadIds?: ReadonlySet<string>;
  isCurrent?: () => boolean;
};
type ArchiveEvidence = ArchiveMembership & { generation: number };
type Scope = {
  generation: number;
  expiresAt: number;
  evidence?: ArchiveEvidence;
  pending?: { generation: number; result: Promise<ArchiveEvidence> };
};

/** Archive membership has a different lifetime from turn/display metadata. */
export class ArchiveCleanupReadPool {
  private readonly scopes = new Map<AppServerBackendKind, Scope>();

  constructor(
    private readonly reuseWindowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(backend?: AppServerBackendKind): void {
    const scopes = backend ? [this.scope(backend)] : this.scopes.values();
    for (const scope of scopes) {
      scope.generation += 1;
      scope.evidence = undefined;
      scope.expiresAt = 0;
      // Keep ownership of a stale physical read until it settles. Otherwise a
      // replacement can attach to the provider's still-pending stale listing.
    }
  }

  invalidateExcept(preserved: AppServerBackendKind): void {
    for (const backend of this.scopes.keys()) {
      if (backend !== preserved) this.invalidate(backend);
    }
  }

  generation(backend: AppServerBackendKind): number {
    return this.scope(backend).generation;
  }

  isCurrent(backend: AppServerBackendKind, evidence: ArchiveEvidence): boolean {
    return this.scope(backend).generation === evidence.generation && (evidence.isCurrent?.() ?? true);
  }

  supersededRead(backend: AppServerBackendKind): Promise<ArchiveEvidence> | undefined {
    const { generation, pending } = this.scope(backend);
    if (pending && pending.generation !== generation) return pending.result;
    return undefined;
  }

  async read(
    backend: AppServerBackendKind,
    candidates: ReadonlySet<string>,
    load: (candidates: ReadonlySet<string>) => Promise<ArchiveMembership>,
  ): Promise<ArchiveEvidence> {
    const scope = this.scope(backend);
    const coversCandidates = ({ coveredThreadIds }: ArchiveEvidence) => !coveredThreadIds
      || [...candidates].every(id => coveredThreadIds.has(id));
    // Background cleanup has no user cancellation owner. Bound retries under
    // sustained archive mutations; a later active refresh can try again.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (scope.evidence && scope.expiresAt > this.now()
        && this.isCurrent(backend, scope.evidence) && coversCandidates(scope.evidence)) return scope.evidence;
      if (!scope.pending) {
        const generation = scope.generation;
        const pending = Promise.resolve().then(() => load(candidates)).then((membership) => {
          const evidence = { generation, ...membership };
          if (this.isCurrent(backend, evidence)) {
            scope.evidence = evidence;
            scope.expiresAt = this.now() + this.reuseWindowMs;
          }
          return evidence;
        }).finally(() => {
          if (scope.pending?.result === pending) scope.pending = undefined;
        });
        scope.pending = { generation, result: pending };
      }
      const { generation, result } = scope.pending;
      try {
        const evidence = await result;
        if (this.isCurrent(backend, evidence) && coversCandidates(evidence)) return evidence;
      } catch (error) {
        if (scope.generation === generation) throw error;
      }
    }
    throw new Error("Could not settle archive membership within three cleanup reads; retry on the next refresh.");
  }

  private scope(backend: AppServerBackendKind): Scope {
    let scope = this.scopes.get(backend);
    if (!scope) {
      scope = { generation: 0, expiresAt: 0 };
      this.scopes.set(backend, scope);
    }
    return scope;
  }
}
