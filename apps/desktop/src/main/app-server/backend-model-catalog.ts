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

const HOUR_MS = 60 * 60_000;

/**
 * Codex answers `model/list` from its built-in list until it has fetched the
 * account's catalog, and that list carries no access programs. The reply still
 * succeeds, so without this check a start with no network looks current.
 */
export function isProvisionalCodexCatalog(models: readonly BackendModelOption[]): boolean {
  const own = models.filter((model) => !model.providerId);
  return own.length > 0 && !own.some((model) => model.availableAccessPrograms);
}

/** The account changed, so what the old one could use says nothing about the new one. */
export function withoutAccountAccess(models: readonly BackendModelOption[]): BackendModelOption[] {
  return models.map(({ availableAccessPrograms: _access, ...model }) => model);
}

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
  private accountRevision = 0;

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

    const accountRevision = this.accountRevision;
    state.promise = client
      .listModels({
        callerReason,
        ownerId: this.ownerId,
      })
      .then((reply) => {
        const read = accountRevision === this.accountRevision ? reply : withoutAccountAccess(reply);
        const previous = state.snapshot;
        // Keep the account's own catalog, and its age, over the built-in list.
        // Provider rows come from another source, so they are always current.
        const retained = previous && !isProvisionalCodexCatalog(previous.models) && isProvisionalCodexCatalog(read)
          ? previous
          : undefined;
        const models = retained
          ? [...retained.models.filter((model) => !model.providerId), ...read.filter((model) => model.providerId)]
          : read;
        state.snapshot = { models, checkedAt: retained?.checkedAt ?? performance.now() };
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

  /** A catalog Codex could not confirm is due at once; a confirmed one hourly. */
  isDue(backend: BackendModelCatalogBackend, now = performance.now()): boolean {
    const snapshot = this.readSnapshot(backend);
    return snapshot !== undefined
      && (isProvisionalCodexCatalog(snapshot.models) || now - snapshot.checkedAt >= HOUR_MS);
  }

  /** Forget what the previous account could use, including in a read already in flight. */
  forgetAccountAccess(backend: BackendModelCatalogBackend = "codex"): void {
    this.accountRevision += 1;
    const state = this.states[backend];
    if (state.snapshot) state.snapshot = { ...state.snapshot, models: withoutAccountAccess(state.snapshot.models) };
  }

  /** Taken before a read whose result is published after other replies arrive. */
  accountMark(): number {
    return this.accountRevision;
  }

  /** What a finished read may still claim if the account changed since `mark`. */
  modelsForAccount(
    backend: BackendModelCatalogBackend,
    models: BackendModelOption[],
    mark: number,
  ): BackendModelOption[] {
    if (mark === this.accountRevision) return models;
    return this.readSnapshot(backend)?.models ?? withoutAccountAccess(models);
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
