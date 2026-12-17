import { appServerService } from "../../app-server/desktop-app-server-service";
import { LocalOwnerNavigationTransport } from "../../federation/local-owner-navigation-transport";

// Keep window cancellation, owner routing and local reads on the same service.
export const ownerNavigationTransport = new LocalOwnerNavigationTransport({
  getNavigationQueryPage: (request, options) => appServerService.getNavigationQueryWirePage(request, options?.localConsumerId),
  getNavigationSelectedDetail: (request, options) => appServerService.getNavigationSelectedDetail(request, options?.localConsumerId),
  getNavigationQueueProjection: (request, options) => appServerService.getNavigationQueueProjection(request, options?.localConsumerId),
  getNavigationLaunchpadConfig: (request, options) => appServerService.getNavigationLaunchpadConfig(request, options?.localConsumerId),
});
