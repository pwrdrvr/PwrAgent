import { createContext, useCallback, useContext, useMemo } from "react";
import {
  codexModelProviderLabels,
  findCodexModelProviderLabel,
  findOpenCodeModelProviderLabel,
  formatOpenCodeProviderLabel,
  openCodeModelProviderLabels,
  openCodeProviderIdOfModel,
  type ProviderPickerBackend,
} from "@pwragent/shared/provider-picker";
import { codexProviderIdOfModel } from "@pwragent/shared/codex-model-providers";
import { type AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { type BackendSummary } from "@pwragent/shared/contracts/backend";
import { type FederationTarget } from "@pwragent/shared/contracts/federation";
import { formatBackendLabel } from "./backend-label";

/**
 * The Codex model provider names a window can label a thread with, by
 * provider id: its own owner's, and each connected peer's whose threads it
 * lists.
 */
export type ThreadProviderCatalogs = {
  window: ReadonlyMap<string, string>;
  owners: ReadonlyMap<string, ReadonlyMap<string, string>>;
  openCodeWindow?: ReadonlyMap<string, string>;
  openCodeOwners?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  windowInstanceId?: string;
};

export const ThreadProviderCatalogsContext = createContext<ThreadProviderCatalogs | undefined>(undefined);

type ThreadProviderSubject = {
  source: AppServerBackendKind;
  model?: string;
  federation?: { ref: { target: FederationTarget } };
};

/**
 * The name of the provider a thread runs on. A Codex thread on a registered
 * model provider (`@mathos/…`) is named the way its owner named the
 * provider, never "OpenAI". The name comes from the thread owner's own
 * catalog: a peer's thread is not named from this window's providers, which
 * may reuse the id for another endpoint. Without the owner's catalog the
 * provider id stands in.
 */
export function formatThreadProviderLabel(
  thread: ThreadProviderSubject,
  catalogs?: ThreadProviderCatalogs,
): string {
  const target = thread.federation?.ref.target;
  const remoteOwnerId = target?.scope === "remote" && target.instanceId !== catalogs?.windowInstanceId
    ? target.instanceId
    : undefined;
  if (thread.source === "codex") {
    const providerId = codexProviderIdOfModel(thread.model);
    if (!providerId) return formatBackendLabel(thread.source);
    const ownerLabels = remoteOwnerId ? catalogs?.owners.get(remoteOwnerId) : catalogs?.window;
    return ownerLabels?.get(providerId) ?? providerId;
  }
  if (thread.source === "acp:opencode") {
    const providerId = openCodeProviderIdOfModel(thread.model);
    if (!providerId) return formatBackendLabel(thread.source);
    const ownerLabels = remoteOwnerId
      ? catalogs?.openCodeOwners?.get(remoteOwnerId)
      : catalogs?.openCodeWindow;
    return ownerLabels?.get(providerId) ?? formatOpenCodeProviderLabel(providerId);
  }
  return formatBackendLabel(thread.source);
}

/**
 * The window's provider names, kept as one value while the names stay the
 * same. Backend summaries change with every rate-limit refresh, and every
 * thread row reads this context.
 */
export function useThreadProviderCatalogs(
  windowBackends: readonly ProviderPickerBackend[],
  ownerBackends: ReadonlyMap<string, readonly ProviderPickerBackend[]>,
  windowInstanceId: string | undefined,
): ThreadProviderCatalogs {
  // Derive the names only when a backend list changes, not on every render;
  // the key then keeps one value while the names themselves are unchanged.
  const key = useMemo(() => JSON.stringify([
    windowInstanceId ?? null,
    [...codexModelProviderLabels(windowBackends)],
    [...ownerBackends].map(([instanceId, backends]) => [instanceId, [...codexModelProviderLabels(backends)]]),
    [...openCodeModelProviderLabels(windowBackends)],
    [...ownerBackends].map(([instanceId, backends]) => [instanceId, [...openCodeModelProviderLabels(backends)]]),
  ]), [ownerBackends, windowBackends, windowInstanceId]);
  return useMemo(() => {
    const [instanceId, windowLabels, owners, openCodeWindowLabels, openCodeOwners] = JSON.parse(key) as [
      string | null,
      Array<[string, string]>,
      Array<[string, Array<[string, string]>]>,
      Array<[string, string]>,
      Array<[string, Array<[string, string]>]>,
    ];
    return {
      window: new Map(windowLabels),
      owners: new Map(owners.map(([owner, labels]) => [owner, new Map(labels)])),
      openCodeWindow: new Map(openCodeWindowLabels),
      openCodeOwners: new Map(openCodeOwners.map(([owner, labels]) => [owner, new Map(labels)])),
      ...(instanceId ? { windowInstanceId: instanceId } : {}),
    };
  }, [key]);
}

export function useThreadProviderLabel(thread: ThreadProviderSubject): string {
  return formatThreadProviderLabel(thread, useContext(ThreadProviderCatalogsContext));
}

/**
 * `formatThreadProviderLabel` for a surface that names several runs or
 * sub-agents of one owner, such as a list or a ledger.
 */
export function useProviderLabelFormatter(
  federation?: ThreadProviderSubject["federation"],
): (backend: AppServerBackendKind, model: string | undefined) => string {
  const catalogs = useContext(ThreadProviderCatalogsContext);
  return useCallback(
    (backend, model) => formatThreadProviderLabel({ source: backend, model, federation }, catalogs),
    [catalogs, federation],
  );
}

/**
 * The same name, read from one owner's backend list, for a surface that has
 * the list in hand, such as the composer of a thread on that owner.
 */
export function formatOwnerProviderLabel(
  backend: AppServerBackendKind,
  model: string | undefined,
  backends: readonly BackendSummary[] | undefined,
): string {
  if (backend === "codex") {
    const providerId = codexProviderIdOfModel(model);
    if (!providerId) return formatBackendLabel(backend, backends ? [...backends] : undefined);
    return findCodexModelProviderLabel(backends, providerId) ?? providerId;
  }
  if (backend === "acp:opencode") {
    const providerId = openCodeProviderIdOfModel(model);
    if (!providerId) return formatBackendLabel(backend, backends ? [...backends] : undefined);
    return findOpenCodeModelProviderLabel(backends, providerId) ?? formatOpenCodeProviderLabel(providerId);
  }
  return formatBackendLabel(backend, backends ? [...backends] : undefined);
}
