import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { CODEX_THREAD_DISCOVERY_PAGE_SIZE } from "@pwragent/owner-core/codex-app-server/client";

type ArchiveMembership = {
  threadIds: ReadonlySet<string>;
  coveredThreadIds?: ReadonlySet<string>;
  isCurrent?: () => boolean;
};
type ArchiveEvidence = ArchiveMembership & { generation: number };
type PendingRead = {
  generation: number;
  ownerCandidates: ReadonlySet<string>;
  candidates: Set<string>;
  started: boolean;
  result: Promise<ArchiveEvidence | undefined>;
};
type Scope = {
  generation: number;
  expiresAt: number;
  evidence?: ArchiveEvidence;
  pending?: PendingRead;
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

  supersededRead(backend: AppServerBackendKind): Promise<ArchiveEvidence | undefined> | undefined {
    const { generation, pending } = this.scope(backend);
    if (pending && pending.generation !== generation) return pending.result;
    return undefined;
  }

  async read(
    backend: AppServerBackendKind,
    candidates: ReadonlySet<string>,
    load: (candidates: ReadonlySet<string>) => Promise<ArchiveMembership | undefined>,
  ): Promise<ArchiveEvidence> {
    const scope = this.scope(backend);
    const coversCandidates = (coveredThreadIds?: ReadonlySet<string>) => {
      if (coveredThreadIds) {
        for (const id of candidates) if (!coveredThreadIds.has(id)) return false;
      }
      return true;
    };
    // Background cleanup has no user cancellation owner. Bound retries under
    // sustained archive mutations. Waiting for another scope costs no attempt.
    let attempts = 0;
    while (attempts < 3) {
      if (scope.evidence && scope.expiresAt > this.now()
        && this.isCurrent(backend, scope.evidence) && coversCandidates(scope.evidence.coveredThreadIds)) return scope.evidence;
      if (!scope.pending) {
        const generation = scope.generation;
        const pending: PendingRead = {
          generation,
          ownerCandidates: candidates,
          candidates: new Set(candidates),
          started: false,
          result: Promise.resolve().then(async () => {
            pending.started = true;
            const membership = await load(pending.candidates);
            if (!membership) return undefined;
            const evidence = { generation, ...membership };
            if (this.isCurrent(backend, evidence)) {
              scope.evidence = evidence;
              scope.expiresAt = this.now() + this.reuseWindowMs;
            }
            return evidence;
          }).finally(() => {
            if (scope.pending === pending) scope.pending = undefined;
          }),
        };
        scope.pending = pending;
      } else if (backend === "codex" && !scope.pending.started && scope.pending.generation === scope.generation) {
        // Callers released from the previous physical read can share the next
        // page before it starts. Keep a small scope on the indexed path.
        const batch = scope.pending.candidates;
        if (candidates.size <= CODEX_THREAD_DISCOVERY_PAGE_SIZE && batch.size < CODEX_THREAD_DISCOVERY_PAGE_SIZE) {
          const additional = [...candidates].filter(id => !batch.has(id));
          if (batch.size + additional.length <= CODEX_THREAD_DISCOVERY_PAGE_SIZE) {
            for (const id of additional) batch.add(id);
          }
        }
      }
      const { generation, result, ownerCandidates, candidates: batch } = scope.pending;
      let coverage: ReadonlySet<string> | undefined = batch;
      try {
        const evidence = await result;
        if (evidence) {
          coverage = evidence.coveredThreadIds;
          if (this.isCurrent(backend, evidence) && coversCandidates(coverage)) return evidence;
        }
      } catch (error) {
        if (scope.generation === generation && coversCandidates(ownerCandidates)) throw error;
        coverage = ownerCandidates;
      }
      if (coversCandidates(coverage)) attempts += 1;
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
