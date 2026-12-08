import { ipcMain } from "electron";
import {
  SAVED_PROMPTS_DELETE_CHANNEL,
  SAVED_PROMPTS_LIST_CHANNEL,
  SAVED_PROMPTS_SAVE_CHANNEL,
} from "../../../shared/ipc";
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
