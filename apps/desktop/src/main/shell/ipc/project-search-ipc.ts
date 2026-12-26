import { ipcMain } from "electron";
import type { ProjectSearchRequest, ProjectSearchResponse } from "@pwragent/shared/contracts/project-search";
import { PROJECT_SEARCH_CANCEL_CHANNEL, PROJECT_SEARCH_CHANNEL } from "../../../shared/ipc";

/** One search per window. A newer one, or closing the window, stops the last. */
export function registerProjectSearchIpcHandlers(
  search: (request: ProjectSearchRequest, signal: AbortSignal) => Promise<ProjectSearchResponse>,
): void {
  const controllers = new Map<number, AbortController>();
  ipcMain.removeHandler(PROJECT_SEARCH_CANCEL_CHANNEL);
  ipcMain.handle(PROJECT_SEARCH_CANCEL_CHANNEL, (event) => {
    controllers.get(event.sender.id)?.abort(new Error("Search cancelled."));
  });
  ipcMain.removeHandler(PROJECT_SEARCH_CHANNEL);
  ipcMain.handle(PROJECT_SEARCH_CHANNEL, async (event, request: ProjectSearchRequest) => {
    const { sender } = event;
    controllers.get(sender.id)?.abort(new Error("Search replaced."));
    const controller = new AbortController();
    controllers.set(sender.id, controller);
    const abort = (): void => controller.abort(new Error("Search window closed."));
    sender.once("destroyed", abort);
    try {
      return await search(request, controller.signal);
    } finally {
      sender.removeListener("destroyed", abort);
      if (controllers.get(sender.id) === controller) controllers.delete(sender.id);
    }
  });
}
