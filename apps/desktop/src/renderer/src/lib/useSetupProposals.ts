import { federatedThreadIdentityKey, type FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { useMemo, useSyncExternalStore } from "react";
import {
  awaitsSetupApproval,
  setupProposalMatchesOwner,
  setupProposalOwnerLabel,
  type SetupProposal,
  type SetupProposalDecisionInput,
} from "@pwragent/shared/setup-proposal";
import { computeSetupTiming } from "../components/personas/setup-timing";
import { type DesktopApi, getDesktopApi } from "./desktop-api";
import { ipcErrorMessage } from "./open-path-failure";

type Snapshot = {
  proposals?: SetupProposal[];
  /** Local wall-clock instant when `proposals` was loaded (paired with each item's `ownerNow`). */
  observedAt?: number;
  busy: ReadonlySet<string>;
  errors: ReadonlyMap<string, string>;
  error?: string;
};

/** Stable store key separating remote proposals by owning instance while keeping local keys bare. */
export function setupProposalStoreKey(id: string, target?: FederationRemoteTarget): string {
  return target ? `${target.instanceId}:${id}` : id;
}

// Both mirrors share one subscription and one in-flight guard per proposal.
export function setupStore(api: DesktopApi) {
  let state: Snapshot = { busy: new Set(), errors: new Map() };
  const listeners = new Set<() => void>();
  let unsubscribe: (() => void) | undefined;
  let generation = 0;
  let latestRead = Promise.resolve();
  let expiration: ReturnType<typeof setTimeout> | undefined;
  function updateProposals(items: SetupProposal[], observedAt: number) {
    clearTimeout(expiration);
    const now = Date.now();
    let nextDelay = Infinity;
    const proposals = items.map((item): SetupProposal => {
      if (item.status !== "pending" && item.status !== "blocked") return item;
      const timing = computeSetupTiming(item, now, observedAt);
      if (timing.expired) return { ...item, status: "expired" };
      nextDelay = Math.min(nextDelay, timing.remainingMs);
      return item;
    });
    if (Number.isFinite(nextDelay) && listeners.size) {
      expiration = setTimeout(
        () => updateProposals(proposals, observedAt),
        Math.max(1, Math.min(nextDelay, 2_147_483_647)),
      );
    }
    publish({ proposals, observedAt });
  }
  function publish(patch: Partial<Snapshot>) {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  }
  function refresh() {
    latestRead = load(++generation);
    return latestRead;
  }
  async function load(request: number) {
    try {
      const proposals = await api.listSetupProposals!();
      if (generation === request) {
        const observedAt = Date.now();
        state = { ...state, error: undefined };
        updateProposals(proposals, observedAt);
      }
    } catch (error) {
      if (generation === request) publish({ error: String(error) });
    }
  }
  return {
    snapshot: () => state,
    subscribe(this: void, listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        unsubscribe = api.onSetupProposalsChanged?.(refresh);
        void refresh();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          generation++;
          clearTimeout(expiration);
          unsubscribe?.();
        }
      };
    },
    refresh,
    async decide(this: void, input: SetupProposalDecisionInput) {
      const { id, version, federationTarget } = input;
      const key = setupProposalStoreKey(id, federationTarget);
      if (!api.decideSetupProposal || state.error || state.busy.has(key)
        || !state.proposals?.some((item) =>
          item.id === id
          && item.version === version
          && setupProposalMatchesOwner(item, federationTarget))) return;
      const errors = new Map(state.errors);
      errors.delete(key);
      publish({ busy: new Set(state.busy).add(key), errors });
      try {
        await api.decideSetupProposal(input);
      } catch (error) {
        publish({ errors: new Map(state.errors).set(key, ipcErrorMessage(error)) });
      } finally {
        void refresh();
        // A newer read replaces this one. Wait for the one that is shown, or
        // the actions return while the card still has its previous version.
        for (let read; read !== latestRead;) {
          read = latestRead;
          await read;
        }
        const busy = new Set(state.busy);
        busy.delete(key);
        publish({ busy });
      }
    },
  };
}

const stores = new WeakMap<DesktopApi, ReturnType<typeof setupStore>>();
const empty = () => undefined;
const noopSubscribe = () => empty;

export function useSetupProposals() {
  const api = getDesktopApi();
  let store;
  if (api?.listSetupProposals) {
    store = stores.get(api);
    if (!store) {
      store = setupStore(api);
      stores.set(api, store);
    }
  }
  const state = useSyncExternalStore(store?.subscribe ?? noopSubscribe, store?.snapshot ?? empty);
  return { state, store, operator: Boolean(api?.decideSetupProposal) };
}

export const SELF_APPROVAL_WARNING = "Only you can approve this. The agent can’t approve its own request.";

export function useSetupApprovals() {
  const { state, operator } = useSetupProposals();
  const proposals = state?.proposals;
  const observedAt = state?.observedAt;
  return useMemo(() => operator ? proposals?.flatMap((proposal) => {
    const {
      origin, originTitle, status, id, version, plan, selfApprovalRefused,
      federationTarget, createdAt, expiresAt, ownerNow,
    } = proposal;
    return awaitsSetupApproval({ status, plan }) ? [{
      key: JSON.stringify(["setup", federationTarget?.instanceId ?? "local", id, version]),
      threadKey: federationTarget
        ? federatedThreadIdentityKey({ backend: origin.backend, threadId: origin.threadId, target: federationTarget })
        : buildThreadIdentityKey(origin.backend, origin.threadId),
      origin,
      originTitle,
      project: plan.projectKey,
      selfApprovalRefused,
      federationTarget,
      ownerLabel: setupProposalOwnerLabel(proposal),
      createdAt,
      expiresAt,
      ownerNow,
      observedAt,
    }] : [];
  }) ?? [] : [], [observedAt, operator, proposals]);
}

export function useSetupApprovalKeys(base: Record<string, boolean>) {
  const pending = useSetupApprovals();
  return useMemo(() => {
    if (!pending.length) return base;
    const keys = { ...base };
    for (const entry of pending) keys[entry.threadKey] = true;
    return keys;
  }, [base, pending]);
}
