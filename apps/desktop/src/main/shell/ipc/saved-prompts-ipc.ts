import { ipcMain } from "electron";
import {
  FACTORY_ROUTING_CHANNEL,
  SAVED_PROMPTS_DELETE_CHANNEL,
  SAVED_PROMPTS_LIST_CHANNEL,
  SAVED_PROMPTS_SAVE_CHANNEL,
} from "../../../shared/ipc";
import { factoryRouting } from "../../factory-routing";
import { resolvePwragentRoot } from "../../profile";
import {
  deleteSavedPrompt,
  listSavedPrompts,
  parseSavedPromptDeleteRequest,
  parseSavedPromptSaveRequest,
  parseSavedPromptsListRequest,
  resolveSavedPromptsDirectory,
  saveSavedPrompt,
} from "../../saved-prompts/saved-prompts-store";

export function registerSavedPromptsIpcHandlers(options: { directory?: string } = {}): void {
  const directory = () => options.directory ?? resolveSavedPromptsDirectory(resolvePwragentRoot());
  ipcMain.removeHandler(FACTORY_ROUTING_CHANNEL);
  ipcMain.handle(FACTORY_ROUTING_CHANNEL, async (_event, payload: unknown) => {
    const { getDesktopBackendRegistry } = await import("../../app-server/backend-registry");
    const registry = getDesktopBackendRegistry();
    registry.assertOwnerAdmission();
    if (!registry.turnRouting) throw new Error("Turn routing is unavailable.");
    return factoryRouting(registry.turnRouting, payload);
  });
  ipcMain.removeHandler(SAVED_PROMPTS_LIST_CHANNEL);
  ipcMain.removeHandler(SAVED_PROMPTS_SAVE_CHANNEL);
  ipcMain.removeHandler(SAVED_PROMPTS_DELETE_CHANNEL);
  ipcMain.handle(SAVED_PROMPTS_LIST_CHANNEL, async (_event, payload: unknown) =>
    await listSavedPrompts({ directory: directory(), request: parseSavedPromptsListRequest(payload) }));
  ipcMain.handle(SAVED_PROMPTS_SAVE_CHANNEL, async (_event, payload: unknown) =>
    await saveSavedPrompt({ directory: directory(), request: parseSavedPromptSaveRequest(payload) }));
  ipcMain.handle(SAVED_PROMPTS_DELETE_CHANNEL, async (_event, payload: unknown) => {
    await deleteSavedPrompt({ directory: directory(), request: parseSavedPromptDeleteRequest(payload) });
  });
}
