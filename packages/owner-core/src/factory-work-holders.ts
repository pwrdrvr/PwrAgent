import {
  MAX_FACTORY_WORK_HOLDERS,
  type FactoryWorkHolder,
} from "@pwragent/shared/factory-dispatch";

export interface FactoryWorkHolderStore {
  read(repositoryKey: string, workItemKey: string): FactoryWorkHolder | undefined;
  /** Newest first. */
  list(repositoryKey: string, limit: number): FactoryWorkHolder[];
  /** Keeps the newer entry for each item. Writes nothing when none is newer. Must survive a crash once it returns. */
  merge(holders: readonly FactoryWorkHolder[], now: number): void;
}

export interface FactoryPlacedWork {
  workItemKey: string;
  holderInstanceId: string;
  holderLabel?: string;
  refineryEpoch?: number;
}

export interface FactoryWorkHoldersPorts {
  store: FactoryWorkHolderStore;
  localId(): string | undefined;
  /** Whether several machines share this project, so another one may coordinate it later. */
  isShared(repositoryKey: string): boolean;
  /** Connected machines that may coordinate the project later. */
  audience(repositoryKey: string): string[];
  /** False when the machine cannot store them yet. */
  send(instanceId: string, repositoryKey: string, holders: FactoryWorkHolder[]): Promise<boolean>;
  /** Items this instance placed before the project was shared. */
  placedWork(repositoryKey: string): Promise<FactoryPlacedWork[]>;
  now(): number;
  onError(message: string, error: unknown): void;
}

const CLOCK_TOLERANCE_MS = 24 * 60 * 60_000;

/**
 * Tells every machine of a shared project which one holds each item, so a new
 * coordinator continues placed work where it is instead of starting it again.
 *
 * An entry can only make a coordinator wait for the named machine. It grants
 * nothing, and an operator can always take the item over.
 */
export function createFactoryWorkHolders(ports: FactoryWorkHoldersPorts) {
  /** `instanceId repositoryKey` pairs that may have missed an entry. */
  const behind = new Set<string>();

  async function send(instanceId: string, repositoryKey: string, holders: FactoryWorkHolder[]): Promise<void> {
    const key = `${instanceId} ${repositoryKey}`;
    const entries = behind.has(key) ? ports.store.list(repositoryKey, MAX_FACTORY_WORK_HOLDERS) : holders;
    if (!entries.length) return;
    try {
      if (await ports.send(instanceId, repositoryKey, entries)) behind.delete(key);
      else behind.add(key);
    } catch (error) {
      behind.add(key);
      ports.onError("Factory work holders were not delivered", error);
    }
  }

  function publish(holder: FactoryWorkHolder): void {
    ports.store.merge([holder], ports.now());
    for (const instanceId of ports.audience(holder.repositoryKey)) {
      void send(instanceId, holder.repositoryKey, [holder]);
    }
  }

  /** Later than anything known, also when another machine's clock runs ahead. */
  function stamp(known: FactoryWorkHolder | undefined, refineryEpoch: number) {
    return {
      refineryEpoch: Math.max(refineryEpoch, known?.refineryEpoch ?? 0),
      updatedAt: Math.max(ports.now(), (known?.updatedAt ?? 0) + 1),
    };
  }

  /** Records work placed before the project was shared. A known item writes nothing. */
  async function adoptPlacedWork(repositoryKey: string): Promise<void> {
    const me = ports.localId();
    if (!me || !ports.isShared(repositoryKey)) return;
    const placed = await ports.placedWork(repositoryKey);
    ports.store.merge(placed
      .filter((work) => !ports.store.read(repositoryKey, work.workItemKey))
      .map((work): FactoryWorkHolder => ({
        repositoryKey,
        workItemKey: work.workItemKey,
        holderInstanceId: work.holderInstanceId,
        ...(work.holderLabel ? { holderLabel: work.holderLabel } : {}),
        coordinatorId: me,
        refineryEpoch: work.refineryEpoch ?? 0,
        updatedAt: ports.now(),
      })), ports.now());
  }

  return {
    /** The machine that holds the item because another coordinator placed it there. */
    placedByOther(repositoryKey: string, workItemKey: string): { instanceId: string; label?: string } | undefined {
      const known = ports.store.read(repositoryKey, workItemKey);
      if (!known?.holderInstanceId || known.coordinatorId === ports.localId()) return undefined;
      return { instanceId: known.holderInstanceId, ...(known.holderLabel ? { label: known.holderLabel } : {}) };
    },

    /** Records the machine before it starts the item. The next step on the same machine writes nothing. */
    claim(input: {
      repositoryKey: string; workItemKey: string; holderInstanceId: string; holderLabel?: string; refineryEpoch: number;
    }): void {
      const me = ports.localId();
      if (!me || !ports.isShared(input.repositoryKey)) return;
      const known = ports.store.read(input.repositoryKey, input.workItemKey);
      if (known?.holderInstanceId === input.holderInstanceId) return;
      publish({ ...input, coordinatorId: me, ...stamp(known, input.refineryEpoch) });
    },

    /** Withdraws this instance's own claim after proof that the machine never started the item. */
    release(repositoryKey: string, workItemKey: string, holderInstanceId: string): void {
      const me = ports.localId();
      const known = ports.store.read(repositoryKey, workItemKey);
      if (!me || known?.coordinatorId !== me || known.holderInstanceId !== holderInstanceId) return;
      publish({ repositoryKey, workItemKey, coordinatorId: me, ...stamp(known, 0) });
    },

    receive(holders: readonly FactoryWorkHolder[]): void {
      // A later claim has to be able to replace every stored entry, so one from the far future is not kept.
      const latest = ports.now() + CLOCK_TOLERANCE_MS;
      ports.store.merge(holders.filter((holder) => holder.updatedAt <= latest), ports.now());
    },

    /** Everything known about one project, for a machine that may have missed some of it. */
    async offer(instanceId: string, repositoryKey: string): Promise<void> {
      await adoptPlacedWork(repositoryKey);
      if (!ports.audience(repositoryKey).includes(instanceId)) return;
      behind.add(`${instanceId} ${repositoryKey}`);
      await send(instanceId, repositoryKey, []);
    },
  };
}

export type FactoryWorkHolders = ReturnType<typeof createFactoryWorkHolders>;
