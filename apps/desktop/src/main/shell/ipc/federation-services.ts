import { ipcMain, shell } from "electron";
import type { ServiceUiRequest, ServiceUiResponse } from "@pwragent/shared/contracts/federation-services";
import { FEDERATION_SERVICES_CHANNEL } from "../../../shared/ipc";
import { getDesktopFederationRuntime } from "../../federation/federation-runtime";

const watchedWindows = new Set<number>();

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
      watchedWindows.add(windowId);
      event.sender.once("destroyed", () => {
        watchedWindows.delete(windowId);
        runtime.leaveThreadServices(windowId);
      });
      event.sender.on("render-process-gone", () => runtime.leaveThreadServices(windowId));
      event.sender.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) runtime.leaveThreadServices(windowId);
      });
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
      await shell.openExternal(forward.url);
    }
    return result;
  });
}

export function disposeFederationServicesIpc(): void {
  ipcMain.removeHandler(FEDERATION_SERVICES_CHANNEL);
  watchedWindows.clear();
}
