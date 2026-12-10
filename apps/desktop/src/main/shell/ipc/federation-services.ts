import { ipcMain } from "electron";
import { openExternal } from "../open-external";
import type { ServiceUiRequest, ServiceUiResponse } from "@pwragent/shared/contracts/federation-services";
import { FEDERATION_SERVICES_CHANNEL } from "../../../shared/ipc";
import { getDesktopFederationRuntime } from "../../federation/federation-runtime";

const watchedWindows = new Map<number, () => void>();

function destroyedViewerResponse(action: ServiceUiRequest["action"]): ServiceUiResponse {
  if (action === "watch") return { services: [], forwards: [], cancelled: true };
  if (action === "leave") return { services: [], forwards: [] };
  throw new Error("Service viewer closed.");
}

export function registerFederationServicesIpc(): void {
  ipcMain.removeHandler(FEDERATION_SERVICES_CHANNEL);
  ipcMain.handle(FEDERATION_SERVICES_CHANNEL, async (event, input: ServiceUiRequest) => {
    if (!input || typeof input.viewId !== "string" || !input.viewId || input.viewId.length > 128 || !["watch", "list", "connect", "disconnect", "open", "remove", "leave"].includes(input.action)
      || (input.instanceId !== undefined && (typeof input.instanceId !== "string" || input.instanceId.length > 256))) {
      throw new Error("Invalid service action.");
    }
    const runtime = getDesktopFederationRuntime();
    const windowId = event.sender.id;
    if (event.sender.isDestroyed()) {
      runtime.leaveThreadServices(windowId);
      return destroyedViewerResponse(input.action);
    }
    if (!watchedWindows.has(windowId)) {
      const sender = event.sender;
      const leaveWindow = (): void => {
        getDesktopFederationRuntime().leaveThreadServices(windowId);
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
    return result;
  });
}

export function disposeFederationServicesIpc(): void {
  ipcMain.removeHandler(FEDERATION_SERVICES_CHANNEL);
  for (const detach of [...watchedWindows.values()]) detach();
  watchedWindows.clear();
}
