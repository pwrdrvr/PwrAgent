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
  ): Promise<BackendModelOption[]> {
    const state = this.states[backend];
    if (state.snapshot) {
      return Promise.resolve(state.snapshot.models);
    }
    if (state.promise) {
      return state.promise;
    }

    const client = this.clients[backend];
    if (!client.listModels) {
      state.snapshot = { models: [], checkedAt: performance.now() };
      return Promise.resolve(state.snapshot.models);
    }

    state.promise = client
      .listModels({
        callerReason,
        ownerId: this.ownerId,
      })
      .then((models) => {
        state.snapshot = { models, checkedAt: performance.now() };
        state.promise = undefined;
        return models;
      })
      .catch((error) => {
        state.promise = undefined;
        throw error;
      });

    return state.promise;
  }

  readSnapshot(backend: BackendModelCatalogBackend): CatalogSnapshot | undefined {
    return this.states[backend].snapshot;
  }

  /** A config change or another refresh owns the cache if the snapshot moved. */
  replaceSnapshot(
    backend: BackendModelCatalogBackend,
    previous: CatalogSnapshot,
    models: BackendModelOption[],
  ): boolean {
    const state = this.states[backend];
    if (state.snapshot !== previous) return false;
    state.snapshot = { models, checkedAt: performance.now() };
    return true;
  }

  invalidate(backend?: BackendModelCatalogBackend): void {
    if (backend) {
      this.states[backend] = {};
      return;
    }

    this.states.codex = {};
  }
}
