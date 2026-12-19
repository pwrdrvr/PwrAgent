import { isSecretFieldName } from "@pwragent/shared/secret-field-names";
import path from "node:path";
import { factoryPrompt, factoryPrompts } from "@pwragent/shared/factory-prompts";
import {
  isPromptValues, previewPromptTemplate, renderPromptTemplate, selectPrompt,
  type PromptInput, type PromptMode, type PromptReceipt, type PromptScope,
  type PromptSelection, type PromptTemplate, type PromptValues,
} from "@pwragent/shared/prompt-template";
import { isSavedPromptName, toSavedPromptName, type SavedPrompt, type SavedPromptSaveRequest } from "@pwragent/shared/saved-prompts";
import { promptContextTokens, type PromptContext } from "./prompt-context-tokens";
import { MissingPromptRevision, promptHistory, promptVersion, rejectLink } from "./prompt-history";
import {
  deleteSavedPrompt, listSavedPrompts, parseSavedPromptSaveRequest,
  promptConflict, resolveSavedPromptsDirectory, saveSavedPrompt,
} from "./saved-prompts-store";

type RenderOptions = { vars?: PromptValues; context?: PromptContext; record?: (receipt: PromptReceipt) => void };
type Edit = Pick<SavedPromptSaveRequest, "name" | "body" | "description" | "variables" | "expectedVersion">
  & { scope?: PromptScope; reason?: string; mode?: PromptMode };
type Scoped = SavedPrompt & { scope: PromptScope };
type Selected = Scoped | ReturnType<typeof builtin>;

type Draft = PromptTemplate & { key?: string; scope?: PromptScope; mode?: PromptMode };

export function checkPromptData(data: unknown, depth = 0): void {
  if (depth > 20) throw new Error("Prompt data is too deeply nested.");
  // Display redaction intentionally over-matches prose such as "token usage".
  // At admission look for credential syntax and recognizable token prefixes.
  if (typeof data === "string" && (/\b(?:(?:sk-|github_pat_|gh[pousr]_|xox[baprs]-)[\w-]{8,}|AKIA[A-Z0-9]{16})/.test(data)
    || /\b(?:[\w-]{1,64}[_-])?(?:api[_-]?key|token|password|passphrase|passcode|secret|authorization)["']?\s*[:=]\s*["']?[^\s"'{}]+/i.test(data)
    || /(?:^|\s)--?(?:api[_-]?key|token|password|passphrase|passcode|secret|authorization)\s+\S/i.test(data)
    || /\bbearer\s+[\w.+/=-]{8,}|-----BEGIN (?:\w+ )?PRIVATE KEY-----|:\/\/[^/\s:@]+:[^/\s@]+@/i.test(data))) {
    throw new Error("Remove credentials from prompt data.");
  }
  if (data && typeof data === "object") {
    for (const [field, value] of Object.entries(data)) {
      if (isSecretFieldName(field)) throw new Error("Remove sensitive fields from prompt data.");
      checkPromptData(value, depth + 1);
    }
  }
}

// A single old description or a quoted YAML error must not expose its
// contents or prevent the rest of the library from loading.
export function safePromptLabel(text: string) {
  try {
    checkPromptData(text);
    return text;
  } catch {
    return "[redacted]";
  }
}

function builtin(prompt: typeof factoryPrompts[number]) {
  return { ...prompt, source: "builtin" as const, scope: "builtin" as const, version: promptVersion(JSON.stringify(prompt)) };
}

function key(name: string, rule = false) {
  const normalized = factoryPrompt(name)?.name ?? name;
  if (isSavedPromptName(normalized) || (rule && (name === "*" || (name.endsWith(".*")
    && name.length <= 64 && isSavedPromptName(name.slice(0, -2)))))) return normalized;
  throw new Error("Invalid prompt name.");
}

export class PromptSkipped extends Error {
  constructor() { super("Prompt dispatch suppressed by override."); }
}

export function promptReceipt(text: string, selections: PromptSelection[] = [], skipped = false): PromptReceipt {
  return { selections, digest: promptVersion(text), ...(skipped ? { skipped } : {}) };
}

/** Bind scope and identity at the owner boundary, never from tool arguments. */
export class PromptTemplateService {
  private readonly directory: string;
  private readonly agentDirectory?: string;

  constructor(private readonly root: string, private readonly context: PromptContext = {},
    private readonly owner: { author: string; agentId?: string } = { author: "Operator" }) {
    this.directory = resolveSavedPromptsDirectory(root);
    if (owner.agentId) this.agentDirectory = path.join(this.directory, ".agent-" + promptVersion(owner.agentId));
  }

  asOperator() {
    return new PromptTemplateService(this.root, this.context, { ...this.owner, author: "Operator" });
  }

  private location(scope: PromptScope) {
    const directory = scope === "agent" ? this.agentDirectory : this.directory;
    if (!directory) throw new Error("Agent scope requires an applied Agent.");
    const projectPath = scope === "repository" ? this.context.projectPath ?? this.context.repo?.path : undefined;
    if (scope === "repository" && !projectPath) throw new Error("Repository scope requires a linked project.");
    return { directory, projectPath };
  }

  async list(context = this.context, includeRepository = true) {
    await rejectLink(this.directory);
    const projectPath = context.projectPath ?? context.repo?.path;
    if (includeRepository && projectPath) {
      await rejectLink(path.join(projectPath, ".agents"));
      await rejectLink(path.join(projectPath, ".agents", "prompts"));
    }
    if (this.agentDirectory) await rejectLink(this.agentDirectory);
    const [shared, agent] = await Promise.all([
      listSavedPrompts({ directory: this.directory, request: { projectPath, includeRepository }, includeRules: true }),
      this.agentDirectory ? listSavedPrompts({ directory: this.agentDirectory, request: {}, includeRules: true }) : undefined,
    ]);
    const prompts: Scoped[] = shared.prompts.map(p => ({ ...p, scope: p.projectPath ? "repository" : "global" }));
    for (const p of agent?.prompts ?? []) prompts.push({ ...p, scope: "agent" });
    const errors = [...shared.errors ?? [], ...agent?.errors ?? []].map(({ filePath, message }) => ({
      filePath, message: safePromptLabel(message.split("\n", 1)[0] ?? "Unreadable prompt."),
    }));
    return { prompts, errors: errors.length ? errors : undefined };
  }

  private async index(context = this.context, draft?: Draft, trustedOnly = false) {
    const { prompts, errors } = await this.list(context, !trustedOnly);
    const { directory, agentDirectory } = this;
    const byKey = new Map<string, Scoped[]>();
    for (const p of prompts) {
      if (p.source === "repository" && factoryPrompt(p.name)) continue;
      const id = p.scope + ":" + p.name;
      const rows = byKey.get(id) ?? [];
      rows.push(p);
      byKey.set(id, rows);
    }
    if (draft?.key && draft.scope) {
      this.location(draft.scope);
      const name = key(draft.key, true);
      byKey.set(draft.scope + ":" + name, [{
        ...draft, name, scope: draft.scope, version: "draft", source: "personal", id: "", filePath: "",
      }]);
    }
    function lookup(name: string, scope: PromptScope, trusted = false) {
      const rows = byKey.get(scope + ":" + name) ?? [];
      const owned = rows.filter(p => p.source === "personal");
      const candidates = owned.length || trusted ? owned : rows;
      if (candidates.length > 1) throw new Error("Ambiguous prompt name: " + name);
      if (!candidates.length) {
        const failure = errors?.find(({ filePath }) => {
          const { dir, name: stem, ext } = path.parse(filePath);
          const fromAgent = filePath === agentDirectory || dir === agentDirectory;
          const fromPersonal = filePath === directory || dir === directory;
          if (fromAgent ? scope !== "agent" : fromPersonal ? scope === "agent" : trusted || scope !== "repository") return false;
          return ext.toLowerCase() !== ".md" || toSavedPromptName(stem) === name;
        });
        if (failure) throw new Error(failure.message);
      }
      return candidates[0];
    }
    function find(name: string, trusted = false): Selected {
      const stock = factoryPrompt(name);
      const winner = selectPrompt(key(name), (k, s) => lookup(k, s, trusted || !!stock));
      if (winner) return winner;
      if (stock) return builtin(stock);
      throw new Error("Unknown prompt: " + name);
    }
    return { find, lookup, prompts, errors };
  }

  async catalog(scope?: PromptScope, includeShadowed = false) {
    if (scope) this.location(scope);
    const { prompts, errors } = await this.index();
    const visible = prompts.filter(p => (!scope || p.scope === scope) && !(p.source === "repository" && factoryPrompt(p.name)));
    const overrides = new Set(visible.filter(p => p.mode !== "fallback").map(p => p.name));
    const defaults = scope ? [] : factoryPrompts.filter(p => includeShadowed || !overrides.has(p.name)).map(builtin);
    return { prompts: [...visible, ...defaults], errors };
  }

  /** A workflow can reference the same prompt in many steps. Build each
   * lookup index once per inspection and return only the winning identity. */
  selectionReader() {
    const indices = new Map<boolean, ReturnType<typeof this.index>>();
    return async (name: string) => {
      const trusted = !!factoryPrompt(name);
      if (!indices.has(trusted)) indices.set(trusted, this.index(this.context, undefined, trusted));
      const prompt = (await indices.get(trusted)!).find(name);
      return { key: prompt.name, scope: prompt.scope, version: prompt.version!,
        ...("mode" in prompt && prompt.mode === "skip" ? { skipped: true } : {}) };
    };
  }

  builtinRevision(name: string, version?: string) {
    const prompt = factoryPrompt(name);
    const saved = prompt && builtin(prompt);
    if (!saved || saved.name !== name || (version !== undefined && saved.version !== version)) throw new Error("Unknown built-in revision.");
    return saved;
  }

  async get(name: string, context = this.context, scope?: PromptScope): Promise<Selected> {
    const index = await this.index(context, undefined, !!factoryPrompt(name));
    if (!scope) return index.find(name);
    this.location(scope);
    const prompt = index.lookup(key(name, true), scope);
    const stock = factoryPrompt(name);
    if (!prompt && scope === "global" && stock) return builtin(stock);
    if (!prompt) throw new Error("Unknown prompt: " + name);
    return prompt;
  }

  private async writable(name: string, scope?: PromptScope) {
    const { lookup } = await this.index(this.context, undefined, !!factoryPrompt(name));
    // A legacy caller has no way to identify which override it meant to edit.
    const candidates = scope ? [lookup(name, scope)] : [
      lookup(name, "agent"), lookup(name, "repository"), lookup(name, "global"),
    ].filter(Boolean);
    if (candidates.length > 1) throw new Error("Ambiguous prompt name: " + name + ". Specify a scope.");
    const current = candidates[0];
    if (current?.source === "repository") throw new Error("Repository prompts are read-only.");
    return current;
  }

  async upsert(input: Edit, restoredFrom?: string) {
    checkPromptData(input);
    const name = key(input.name, true);
    const { body, description, variables, expectedVersion } = parseSavedPromptSaveRequest({ ...input, name: "draft" });
    // Validate syntax without resolving fragments. Forward references are legal until preview/dispatch.
    previewPromptTemplate({ body, variables }, {}, () => ({ body: "" }));
    const current = await this.writable(name, input.scope);
    const scope = input.scope ?? current?.scope ?? "global";
    const { directory, projectPath } = this.location(scope);
    const stock = factoryPrompt(name);
    if (expectedVersion && !current && expectedVersion !== "new"
      && (scope !== "global" || !stock || builtin(stock).version !== expectedVersion)) throw new Error(promptConflict);
    const saved = await saveSavedPrompt({
      directory,
      request: { name, body, description, variables, id: current?.id, projectPath,
        expectedVersion: expectedVersion && !current ? "new" : expectedVersion },
      upsertByName: true, mode: input.mode,
      change: { author: this.owner.author, reason: input.reason ?? "Save prompt", restoredFrom },
    });
    return { ...saved, scope };
  }

  async delete(name: string, expectedVersion?: string, scope?: PromptScope, reason = "Reset prompt") {
    const current = await this.writable(key(name, true), scope);
    if (!current) throw new Error("Unknown prompt: " + name);
    const { directory } = this.location(current.scope);
    await deleteSavedPrompt({ directory, request: { id: current.id, expectedVersion },
      change: { author: this.owner.author, reason } });
    return { deleted: name };
  }

  async revision(name: string, scope: PromptScope, version: string) {
    const history = await this.history(name, scope);
    try {
      return await history.read(version);
    } catch (error) {
      if (!(error instanceof MissingPromptRevision) || scope !== "repository") throw error;
      // Read-only checkout files never create personal history. A scoped
      // lookup can prove the exact bytes are still available without a write.
      const prompt = await this.get(name, this.context, scope);
      if (prompt.name !== name || prompt.scope !== scope || prompt.source !== "repository"
        || prompt.version !== version || prompt.updatedAt === undefined) throw error;
      const { body, description, variables, mode } = prompt;
      return { version, author: "Repository", reason: "Checked-in prompt", timestamp: prompt.updatedAt,
        snapshot: { body, description, variables, mode } };
    }
  }

  async history(name: string, scope: PromptScope) {
    const { directory, projectPath } = this.location(scope);
    await rejectLink(this.directory);
    await rejectLink(directory);
    return promptHistory(directory, key(name, true), projectPath);
  }

  async restore(name: string, scope: PromptScope, version: string, expectedVersion: string, reason: string) {
    const { snapshot } = await (await this.history(name, scope)).read(version);
    if (!snapshot) throw new Error("Choose a saved revision to restore.");
    return this.upsert({ ...snapshot, name, scope, reason, expectedVersion }, version);
  }

  async preview(name: string | undefined, { vars, context = this.context }: RenderOptions = {}, draft?: Draft) {
    if (vars !== undefined && !isPromptValues(vars)) throw new Error("Expected named JSON prompt values.");
    checkPromptData(vars);
    const { find } = await this.index(context, draft, !!name && !!factoryPrompt(name));
    const selections = new Map<string, PromptSelection>();
    let skipped = false;
    function select(p: Selected) {
      if ("mode" in p && p.mode === "skip") skipped = true;
      selections.set(p.name, {
        key: p.name, scope: p.scope, version: p.version!,
        ...(p.scope === "repository" && { project: context.projectPath ?? context.repo?.path }),
      });
      return p;
    }
    const prompt = name ? select(find(name)) : undefined;
    const source = prompt?.version === "draft" ? "draft" : prompt?.source ?? "draft";
    const template = prompt ?? draft;
    if (!template) throw new Error("Expected a prompt template or draft.");
    const result = previewPromptTemplate(skipped ? { body: "" } : template, vars, ref => {
      const fragment = find(ref, !!name && !!factoryPrompt(name));
      if ((source === "repository") !== (fragment.source === "repository")) {
        throw new Error("Fragments cannot cross checkout trust boundaries.");
      }
      return select(fragment);
    }, promptContextTokens(context));
    const text = skipped ? "" : result.text;
    checkPromptData(text);
    return { ...result, text, name: prompt?.name, source, scope: prompt?.scope, version: prompt?.version,
      receipt: promptReceipt(text, [...selections.values()], skipped) };
  }

  renderBuiltin(body: string, vars: PromptValues) {
    return renderPromptTemplate({ body }, { ...promptContextTokens(this.context), ...vars });
  }

  async resolve(input: PromptInput, context = this.context) {
    if (input.prompt !== undefined) {
      if (input.template !== undefined || input.vars !== undefined || typeof input.prompt !== "string" || !input.prompt.trim()) {
        throw new Error("Choose a literal prompt or a template.");
      }
      checkPromptData(input.prompt);
      return { text: input.prompt, receipt: promptReceipt(input.prompt) };
    }
    const { errors, text, receipt } = await this.preview(input.template, { vars: input.vars, context });
    if (errors.length) throw new Error(errors.join("\n"));
    return { text, receipt };
  }

  async render(name: string, options: RenderOptions = {}) {
    const { text, receipt } = await this.resolve({ template: name, vars: options.vars }, options.context);
    options.record?.(receipt);
    if (receipt.skipped) throw new PromptSkipped();
    return text;
  }
}
