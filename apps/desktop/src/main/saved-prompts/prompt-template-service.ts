import { factoryPrompt, factoryPrompts } from "@pwragent/shared/factory-prompts";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { previewPromptTemplate, renderPromptTemplate, type PromptTemplate, type PromptValues } from "@pwragent/shared/prompt-template";
import { isSavedPromptName, toSavedPromptName, type SavedPromptSaveRequest } from "@pwragent/shared/saved-prompts";
import { promptContextTokens, type PromptContext } from "./prompt-context-tokens";
import {
  deleteSavedPrompt, listSavedPrompts, parseSavedPromptSaveRequest,
  promptConflict, promptVersion, resolveSavedPromptsDirectory, saveSavedPrompt,
} from "./saved-prompts-store";

type RenderOptions = { vars?: PromptValues; context?: PromptContext };

function builtin(prompt: typeof factoryPrompts[number]) {
  return { ...prompt, source: "builtin" as const, version: promptVersion(JSON.stringify(prompt)) };
}

async function rejectLink(directory: string) {
  const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info?.isSymbolicLink()) throw new Error("Linked prompt directory is not supported.");
}

/** Bind the storage root and live context at the owner boundary, never from MCP arguments. */
export class PromptTemplateService {
  private readonly directory: string;

  constructor(root: string, private readonly context: PromptContext = {}) {
    this.directory = resolveSavedPromptsDirectory(root);
  }

  async list(context = this.context) {
    await rejectLink(this.directory);
    const projectPath = context.projectPath ?? context.repo?.path;
    if (projectPath) {
      await rejectLink(path.join(projectPath, ".agents"));
      await rejectLink(path.join(projectPath, ".agents", "prompts"));
    }
    return await listSavedPrompts({ directory: this.directory, request: { projectPath, includeRepository: true } });
  }

  async catalog() {
    const { prompts, errors } = await this.list();
    const personal = prompts.filter(p => !factoryPrompt(p.name) || (p.source === "personal" && !p.projectPath));
    const names = new Set(personal.map(p => p.name));
    const stock = factoryPrompts.filter(p => !names.has(p.name)).map(builtin);
    return { prompts: [...personal, ...stock], errors };
  }

  private async find(name: string, context = this.context, writing = false) {
    if (factoryPrompt(name)) context = {};
    const { prompts, errors } = await this.list(context);
    const matches = prompts.filter((entry) => entry.name === name);
    const personal = matches.filter((entry) => entry.source === "personal");
    const candidates = personal.length ? personal : matches;
    if (candidates.length > 1) throw new Error("Ambiguous prompt name: " + name);
    const prompt = candidates[0];
    if (writing && prompt?.source === "repository") throw new Error("Repository prompts are read-only.");
    if (!prompt) {
      const failure = errors?.find(({ filePath }) => {
        const { name: stem, ext } = path.parse(filePath);
        // A directory failure prevents determining whether the name exists.
        return ext.toLowerCase() !== ".md" || toSavedPromptName(stem) === name;
      });
      if (failure) throw new Error(failure.message);
    }
    return prompt;
  }

  async get(name: string, context = this.context) {
    const stock = factoryPrompt(name);
    const prompt = await this.find(stock?.name ?? name, context);
    if (!prompt && stock) return builtin(stock);
    if (!prompt) throw new Error("Unknown prompt: " + name);
    return prompt;
  }

  async upsert(input: Pick<SavedPromptSaveRequest, "name" | "body" | "description" | "variables" | "expectedVersion">) {
    const { name, body, description, variables, expectedVersion } = parseSavedPromptSaveRequest(input);
    if (!isSavedPromptName(name)) throw new Error("Invalid prompt name: " + name);
    previewPromptTemplate({ body, variables });
    const current = await this.find(name, this.context, true);
    const stock = factoryPrompt(name);
    if (expectedVersion && !current && expectedVersion !== "new" && (!stock || builtin(stock).version !== expectedVersion)) {
      throw new Error(promptConflict);
    }
    return await saveSavedPrompt({
      directory: this.directory,
      request: {
        name, body, description, variables, id: current?.id, projectPath: current?.projectPath,
        expectedVersion: expectedVersion && !current ? "new" : expectedVersion,
      },
      upsertByName: true,
    });
  }

  async delete(name: string, expectedVersion?: string) {
    const current = await this.find(name, this.context, true);
    if (!current) throw new Error("Unknown prompt: " + name);
    await deleteSavedPrompt({ directory: this.directory, request: { id: current.id, expectedVersion } });
    return { deleted: name };
  }

  async preview(name: string, { vars, context = this.context }: RenderOptions = {}) {
    const prompt = await this.get(name, context);
    const result = previewPromptTemplate(prompt, { ...promptContextTokens(context), ...vars });
    return { ...result, name: prompt.name, source: prompt.source, version: prompt.version };
  }

  previewDraft(template: PromptTemplate, vars?: PromptValues) {
    const result = previewPromptTemplate(template, { ...promptContextTokens(this.context), ...vars });
    return { ...result, source: "draft" };
  }

  renderBuiltin(body: string, vars: PromptValues) {
    return renderPromptTemplate({ body }, { ...promptContextTokens(this.context), ...vars });
  }

  async render(name: string, { vars, context = this.context }: RenderOptions = {}) {
    return renderPromptTemplate(await this.get(name, context), { ...promptContextTokens(context), ...vars });
  }
}
