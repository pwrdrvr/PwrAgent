import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { useMemo, useSyncExternalStore } from "react";
import type { SetupProposal, SetupProposalDecision } from "@pwragent/shared/setup-proposal";
import { type DesktopApi, getDesktopApi } from "./desktop-api";
import { isFederationViewerWindow } from "./federation-window";

type Snapshot = {
  proposals?: SetupProposal[];
  busy: ReadonlySet<string>;
  errors: ReadonlyMap<string, string>;
  error?: string;
};

// Both mirrors share one subscription and one in-flight guard per proposal.
export function setupStore(api: DesktopApi) {
  let state: Snapshot = { busy: new Set(), errors: new Map() };
  const listeners = new Set<() => void>();
  let unsubscribe: (() => void) | undefined;
  let generation = 0;
  function publish(patch: Partial<Snapshot>) {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  }
  async function refresh() {
    const request = ++generation;
    try {
      const proposals = await api.listSetupProposals!();
      if (generation === request) publish({ proposals, error: undefined });
    } catch (error) {
      if (generation === request) publish({ error: String(error) });
    }
  }
  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        unsubscribe = api.onSetupProposalsChanged?.(refresh);
        void refresh();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          generation++;
          unsubscribe?.();
        }
      };
    },
    refresh,
    async decide(input: SetupProposalDecision) {
      const { id, version } = input;
      if (!api.decideSetupProposal || state.error || state.busy.has(id)
        || !state.proposals?.some((item) => item.id === id && item.version === version)) return;
      const errors = new Map(state.errors);
      errors.delete(id);
      publish({ busy: new Set(state.busy).add(id), errors });
      try {
        await api.decideSetupProposal(input);
      } catch (error) {
        publish({ errors: new Map(state.errors).set(id, String(error)) });
      } finally {
        await refresh();
        const busy = new Set(state.busy);
        busy.delete(id);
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
  if (api?.listSetupProposals && !isFederationViewerWindow()) {
    store = stores.get(api);
    if (!store) {
      store = setupStore(api);
      stores.set(api, store);
    }
  }
  const state = useSyncExternalStore(store?.subscribe ?? noopSubscribe, store?.snapshot ?? empty);
  return { state, store, operator: Boolean(api?.decideSetupProposal) };
}

export function useSetupApprovals() {
  const { state, operator } = useSetupProposals();
  const proposals = state?.proposals;
  return useMemo(() => operator ? proposals?.flatMap(({ origin, status, id, version, plan }) =>
    status === "pending" || status === "blocked" ? [{
      key: JSON.stringify(["setup", id, version]),
      threadKey: buildThreadIdentityKey(origin.backend, origin.threadId),
      origin, project: plan.projectKey,
    }] : []) ?? [] : [], [operator, proposals]);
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
