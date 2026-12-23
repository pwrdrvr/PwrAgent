import {
  MAX_FACTORY_WORK_HOLDERS,
  type FactoryWorkHolder,
} from "@pwragent/shared/factory-dispatch";
import { mapLimited } from "./map-limited";

export interface FactoryWorkHolderStore {
  read(repositoryKey: string, workItemKey: string): FactoryWorkHolder | undefined;
  /** Newest first. */
  list(repositoryKey: string, limit: number): FactoryWorkHolder[];
  /** Keeps the newer entry for each item. Writes nothing when none is newer. Must survive a crash once it returns. */
  merge(holders: readonly FactoryWorkHolder[], now: number): void;
}

export interface FactoryPlacedWork {
  repositoryKey: string;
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
  /** Items this instance placed before the projects were shared. */
  placedWork(repositoryKeys: readonly string[]): Promise<FactoryPlacedWork[]>;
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
  /** Entries by item that wait for the one request in flight to the same pair. */
  const sending = new Map<string, { waiting: Map<string, FactoryWorkHolder>; done: Promise<void> }>();

  /** Sends one request at a time, so an answer can only settle the entries of its own request. */
  function send(instanceId: string, repositoryKey: string, holders: readonly FactoryWorkHolder[]): Promise<void> {
    const key = `${instanceId} ${repositoryKey}`;
    const active = sending.get(key);
    if (active) {
      for (const holder of holders) active.waiting.set(holder.workItemKey, holder);
      return active.done;
    }
    const lane = { waiting: new Map(holders.map((holder) => [holder.workItemKey, holder])), done: Promise.resolve() };
    sending.set(key, lane);
    lane.done = (async () => {
      try {
        let tried = false;
        // After a failure only a new entry or offer is worth another request.
        while (lane.waiting.size || (behind.has(key) && !tried)) {
          const all = behind.delete(key);
          const entries = all ? ports.store.list(repositoryKey, MAX_FACTORY_WORK_HOLDERS) : [...lane.waiting.values()];
          lane.waiting.clear();
          tried = false;
          if (!entries.length) continue;
          const accepted = await ports.send(instanceId, repositoryKey, entries).catch((error: unknown) => {
            ports.onError("Factory work holders were not delivered", error);
            return false;
          });
          if (accepted) continue;
          // An offer that arrived meanwhile asks for one more request.
          tried = !behind.has(key);
          behind.add(key);
        }
      } finally {
        sending.delete(key);
      }
    })();
    return lane.done;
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

  /** Records work placed before the projects were shared. A known item writes nothing. */
  async function adoptPlacedWork(repositoryKeys: readonly string[]): Promise<void> {
    const me = ports.localId();
    const shared = repositoryKeys.filter((repositoryKey) => ports.isShared(repositoryKey));
    if (!me || !shared.length) return;
    const placed = await ports.placedWork(shared);
    ports.store.merge(placed
      .filter((work) => !ports.store.read(work.repositoryKey, work.workItemKey))
      .map((work): FactoryWorkHolder => ({
        repositoryKey: work.repositoryKey,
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

    /**
     * The machine runs the item for this coordinator now, whoever placed it there first.
     * An earlier coordinator that learns its own dispatch never started can then no longer withdraw the record.
     */
    confirm(repositoryKey: string, workItemKey: string, holderInstanceId: string, refineryEpoch: number): void {
      const me = ports.localId();
      const known = ports.store.read(repositoryKey, workItemKey);
      if (!me || !ports.isShared(repositoryKey)) return;
      if (known?.holderInstanceId !== holderInstanceId || known.coordinatorId === me) return;
      publish({ ...known, coordinatorId: me, ...stamp(known, refineryEpoch) });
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

    /** Everything known about the projects, for machines that may have missed some of it. */
    async offer(instanceIds: readonly string[], repositoryKeys: readonly string[]): Promise<void> {
      // The holders already known are still worth sending when the local work cannot be listed.
      await adoptPlacedWork(repositoryKeys).catch((error: unknown) => {
        ports.onError("Factory placed work could not be listed", error);
      });
      // Each machine has its own queue, so a slow one does not hold back the others.
      await Promise.all(instanceIds.map(async (instanceId) => await mapLimited(repositoryKeys, async (repositoryKey) => {
        if (!ports.audience(repositoryKey).includes(instanceId)) return;
        behind.add(`${instanceId} ${repositoryKey}`);
        await send(instanceId, repositoryKey, []);
      })));
    },
  };
}

export type FactoryWorkHolders = ReturnType<typeof createFactoryWorkHolders>;
