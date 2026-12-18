import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { PromptCommand } from "@pwragent/shared/prompt-template";
import { promptCommand } from "../../agent-tools/pwragent-prompt-template-agent-tools";
import { PromptTemplateService } from "../../saved-prompts/prompt-template-service";
import { ipcMain } from "electron";
import {
  FACTORY_PROMPT_CHANNEL,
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
  ipcMain.removeHandler(FACTORY_PROMPT_CHANNEL);
  ipcMain.handle(FACTORY_PROMPT_CHANNEL, async (_event, { actor, action, args, project }: PromptCommand) => {
    const { getDesktopBackendRegistry } = await import("../../app-server/backend-registry");
    const registry = getDesktopBackendRegistry();
    registry.assertOwnerAdmission();
    if (!actor) {
      if (project !== undefined) throw new Error("Select an Agent linked to the project.");
      return promptCommand(new PromptTemplateService(resolvePwragentRoot()), "full-access", action, args);
    }
    const { backend, threadId } = actor;
    if (!isAppServerBackendKind(backend) || typeof threadId !== "string" || !threadId
      || !await registry.getThreadAgentMetadata({ backend, threadId })) throw new Error("Select an active Agent.");
    const allowed = registry.assignedAgents?.store.tools({ backend, threadId });
    if (allowed && !allowed.includes("prompt_template_" + action)) throw new Error("Tool outside assigned role.");
    const { service, mode } = await registry.promptTemplateOwner({
      backend, threadId, transport: "mcp", scriptProject: project,
    }, action === "preview");
    const result = await promptCommand(service.asOperator(), mode, action, args);
    return action === "list" ? { ...result, projects: await registry.resolveThreadFileAccessRoots(backend, threadId) } : result;
  });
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
    await saveSavedPrompt({ directory: directory(), request: parseSavedPromptSaveRequest(payload),
      change: { author: "Operator", reason: "Save from composer" } }));
  ipcMain.handle(SAVED_PROMPTS_DELETE_CHANNEL, async (_event, payload: unknown) => {
    await deleteSavedPrompt({ directory: directory(), request: parseSavedPromptDeleteRequest(payload),
      change: { author: "Operator", reason: "Remove from composer" } });
  });
}
