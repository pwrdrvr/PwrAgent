import type { BackendModelOption } from "@pwragent/shared/contracts/backend";

export type BackendModelCatalogBackend = "codex";

export type BackendModelCatalogCallerReason =
  | "backend-summary"
  | "launchpad-defaults"
  | "thread-start-defaults"
  | "settings-refresh"
  | (string & {});

export type BackendModelCatalogClient = {
  listModels?(diagnostics?: {
    callerReason?: string;
    ownerId?: string;
  }): Promise<BackendModelOption[]>;
};

type CatalogSnapshot = {
  models: BackendModelOption[];
  checkedAt: number;
};

type ModelState = {
  snapshot?: CatalogSnapshot;
  invalidated?: boolean;
  promise?: Promise<BackendModelOption[]>;
};

let catalogSequence = 0;

export class BackendModelCatalog {
  private readonly ownerId = `backend-model-catalog-${++catalogSequence}`;
  private readonly states: Record<BackendModelCatalogBackend, ModelState> = {
    codex: {},
  };

  constructor(
    private readonly clients: Record<BackendModelCatalogBackend, BackendModelCatalogClient>,
  ) {}

  readModels(
    backend: BackendModelCatalogBackend,
    callerReason: BackendModelCatalogCallerReason,
    options?: { retainOnFailure: boolean },
  ): Promise<BackendModelOption[]> {
    const state = this.states[backend];
    if (state.snapshot && !state.invalidated) {
      return Promise.resolve(state.snapshot.models);
    }
    if (state.promise) {
      return state.promise;
    }

    const client = this.clients[backend];
    if (!client.listModels) {
      state.snapshot = { models: [], checkedAt: performance.now() };
      state.invalidated = false;
      return Promise.resolve(state.snapshot.models);
    }

    state.promise = client
      .listModels({
        callerReason,
        ownerId: this.ownerId,
      })
      .then((models) => {
        state.snapshot = { models, checkedAt: performance.now() };
        state.invalidated = false;
        state.promise = undefined;
        return models;
      })
      .catch((error) => {
        state.promise = undefined;
        // A failed refresh of a verified catalog leaves ordinary callers on
        // the published snapshot. Keep its age so the heartbeat can recover.
        if (options?.retainOnFailure && state.snapshot) state.invalidated = false;
        throw error;
      });

    return state.promise;
  }

  /** Includes the last good snapshot after a failed read, once foreground work settles. */
  readSnapshot(backend: BackendModelCatalogBackend): CatalogSnapshot | undefined {
    const state = this.states[backend];
    return state.promise ? undefined : state.snapshot;
  }

  /** A config change or another refresh owns the cache if the snapshot moved. */
  replaceSnapshot(
    backend: BackendModelCatalogBackend,
    previous: CatalogSnapshot,
    models: BackendModelOption[],
    checkedAt = performance.now(),
  ): boolean {
    const state = this.states[backend];
    if (state.promise || state.snapshot !== previous) return false;
    state.snapshot = { models, checkedAt };
    state.invalidated = false;
    return true;
  }

  invalidate(backend: BackendModelCatalogBackend = "codex"): void {
    const previous = this.states[backend].snapshot;
    // Keep a recovery point if the new read fails. A new identity fences replies
    // from before invalidation, even while the prior model values stay visible.
    this.states[backend] = previous ? { snapshot: { ...previous }, invalidated: true } : {};
  }
}
