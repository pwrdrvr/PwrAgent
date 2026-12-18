import type { ConfigSnapshotStorage, DurableConfigSnapshot as Snapshot } from "@pwragent/owner-core/config-snapshot-storage";
import type { ConfigDomainMap, ProviderId, ProviderProjection } from "./config-domains";

export type DurableConfigSnapshot = Snapshot<ConfigDomainMap>;
export interface DesktopConfigSnapshotStorage extends ConfigSnapshotStorage<ConfigDomainMap, ProviderId, ProviderProjection> {
  updateProvider(
    provider: ProviderId,
    update: (current: ProviderProjection) => ProviderProjection | undefined,
  ): ProviderProjection | undefined;
}
