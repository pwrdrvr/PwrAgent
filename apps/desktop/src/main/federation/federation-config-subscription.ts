import { isDeepStrictEqual } from "node:util";
import type { DesktopSettingsConfigPatch } from "@pwragent/shared/contracts/settings";
import type { DesktopConfigStore } from "../settings/config-store/desktop-config-store";

type Runtime = {
  restart: () => Promise<void>;
  applyCloudflareGatewaySetting: () => Promise<void>;
  reconcileOutpostModelProxies?: () => Promise<unknown>;
};

export function applyFederationConfigPatch(
  runtime: Runtime,
  patch: NonNullable<DesktopSettingsConfigPatch["federation"]>,
): Promise<void> {
  const keys = Object.keys(patch);
  const needsFullRestart = keys.some(
    (key) => key !== "cloudflareGatewayEnabled"
      && key !== "outpostModelProxies"
      && key !== "resourceCheckoutsEnabled",
  );
  if (needsFullRestart) {
    return runtime.restart();
  }
  const tasks: Promise<void>[] = [];
  if (patch.cloudflareGatewayEnabled !== undefined) {
    tasks.push(runtime.applyCloudflareGatewaySetting());
  }
  if (patch.outpostModelProxies !== undefined && runtime.reconcileOutpostModelProxies) {
    tasks.push(runtime.reconcileOutpostModelProxies().then(() => undefined));
  }
  return Promise.all(tasks).then(() => undefined);
}

export function subscribeFederationConfig(
  store: DesktopConfigStore,
  runtime: Runtime,
  onError: (error: unknown) => void,
): () => void {
  let previous = store.read("federation");
  return store.subscribe(["federation"], ({ values }) => {
    const {
      cloudflareGatewayEnabled: beforeEnabled,
      outpostModelProxies: beforeProxies,
      resourceCheckoutsEnabled: _beforeCheckouts,
      ...before
    } = previous;
    const {
      cloudflareGatewayEnabled: afterEnabled,
      outpostModelProxies: afterProxies,
      resourceCheckoutsEnabled: _afterCheckouts,
      ...after
    } = values.federation;
    previous = values.federation;
    // Restarting destroys every peer's remote terminals. Changes scoped to the
    // live Cloudflare ingress switch or Outpost model proxies reconcile in place.
    // Resource checkout tools read their setting live.
    if (!isDeepStrictEqual(before, after)) {
      void runtime.restart().catch(onError);
      return;
    }
    if ((beforeEnabled !== false) !== (afterEnabled !== false)) {
      void runtime.applyCloudflareGatewaySetting().catch(onError);
    }
    if (!isDeepStrictEqual(beforeProxies, afterProxies)) {
      void runtime.reconcileOutpostModelProxies?.().catch(onError);
    }
  });
}
