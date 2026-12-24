import { ipcMain } from "electron";
import { openExternal } from "../open-external";
import type { ServiceUiRequest, ServiceUiResponse } from "@pwragent/shared/contracts/federation-services";
import { FEDERATION_SERVICES_CHANNEL } from "../../../shared/ipc";
import { getServicesOwner } from "../../federation/owner-access";
import { parseServiceLink } from "../../federation/federation-service-links";

const watchedWindows = new Map<number, () => void>();

function destroyedViewerResponse(action: ServiceUiRequest["action"]): ServiceUiResponse {
  if (action === "watch") return { services: [], forwards: [], cancelled: true };
  if (action === "leave") return { services: [], forwards: [] };
  throw new Error("Service viewer closed.");
}

export function registerFederationServicesIpc(): void {
  ipcMain.removeHandler(FEDERATION_SERVICES_CHANNEL);
  ipcMain.handle(FEDERATION_SERVICES_CHANNEL, async (event, input: ServiceUiRequest) => {
    if (!input || typeof input.viewId !== "string" || !input.viewId || input.viewId.length > 128 || !["watch", "list", "connect", "disconnect", "open", "remove", "leave", "open_link", "stop_server"].includes(input.action)
      || (input.instanceId !== undefined && (typeof input.instanceId !== "string" || input.instanceId.length > 256))) {
      throw new Error("Invalid service action.");
    }
    const runtime = getServicesOwner();
    const windowId = event.sender.id;
    if (event.sender.isDestroyed()) {
      runtime.leaveThreadServices(windowId);
      return destroyedViewerResponse(input.action);
    }
    if (!watchedWindows.has(windowId)) {
      const sender = event.sender;
      const leaveWindow = (): void => {
        getServicesOwner().leaveThreadServices(windowId);
      };
      const onNavigation = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
        if (isMainFrame && !isInPlace) leaveWindow();
      };
      const detach = (): void => {
        watchedWindows.delete(windowId);
        sender.off("destroyed", onDestroyed);
        sender.off("render-process-gone", leaveWindow);
        sender.off("did-start-navigation", onNavigation);
      };
      const onDestroyed = (): void => {
        detach();
        leaveWindow();
      };
      watchedWindows.set(windowId, detach);
      sender.once("destroyed", onDestroyed);
      sender.on("render-process-gone", leaveWindow);
      sender.on("did-start-navigation", onNavigation);
    }
    let result: ServiceUiResponse;
    try {
      result = await runtime.threadServiceAction(windowId, input);
    } catch (error) {
      if (event.sender.isDestroyed()) {
        runtime.leaveThreadServices(windowId);
        return destroyedViewerResponse(input.action);
      }
      throw error;
    }
    if (event.sender.isDestroyed()) {
      runtime.leaveThreadServices(windowId);
      return destroyedViewerResponse(input.action);
    }
    if (input.action === "open") {
      const forward = result.forwards.find((entry) => entry.forwardId === input.forwardId);
      if (!forward?.url || !/^https?:\/\/127\.0\.0\.1:[0-9]+\/$/.test(forward.url)) throw new Error("Connect an HTTP or HTTPS service before opening it.");
      await openExternal(forward.url);
    }
    if (input.action === "open_link") {
      if (!result.linkUrl || !parseServiceLink(result.linkUrl)) throw new Error("This link cannot be opened.");
      await openExternal(result.linkUrl);
    }
    return result;
  });
}

export function disposeFederationServicesIpc(): void {
  ipcMain.removeHandler(FEDERATION_SERVICES_CHANNEL);
  for (const detach of [...watchedWindows.values()]) detach();
  watchedWindows.clear();
}
