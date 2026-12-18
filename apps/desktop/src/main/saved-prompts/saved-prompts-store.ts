/**
 * Saved prompts on disk. The operator's own prompts are one Markdown file
 * each in `<PwrAgent root>/prompts/`, shared by every profile like the
 * keyboard shortcuts. A project's repository prompts are read from its
 * checkout's `.agents/prompts/` and never written. Prompt text never goes
 * to the state database (docs/persistence-rules.md).
 *
 * Reads happen when the composer's `/` picker opens, so there is no watcher:
 * a hand edit shows the next time the picker opens.
 */
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promptHistory, promptVersion, rejectLink, type PromptChange } from "./prompt-history";
import { lock } from "proper-lockfile";
import { parsePromptVariables } from "@pwragent/shared/prompt-template";
import {
  REPOSITORY_PROMPTS_DIRECTORY,
  SAVED_PROMPT_BODY_MAX_BYTES,
  SAVED_PROMPT_REPOSITORY_PROJECTS_MAX,
  SAVED_PROMPT_DESCRIPTION_MAX_LENGTH,
  SAVED_PROMPT_FILE_EXTENSION,
  parseSavedPromptFile,
  savedPromptsForProject,
  serializeSavedPromptFile,
  sameSavedPromptProject,
  toSavedPromptName,
  type SavedPrompt,
  type SavedPromptDeleteRequest,
  type SavedPromptSaveRequest,
  type SavedPromptSource,
  type SavedPromptsListRequest,
  type SavedPromptsListResult,
} from "@pwragent/shared/saved-prompts";

export const SAVED_PROMPTS_DIRECTORY_NAME = "prompts";
/** Enough for any real library; bounds a folder someone filled by mistake. */
export const SAVED_PROMPTS_MAX_FILES = 500;
/** Front matter on top of the largest body. */
const MAX_FILE_BYTES = SAVED_PROMPT_BODY_MAX_BYTES + 4096;
const MAX_NAME_SUFFIX = 100;

export function resolveSavedPromptsDirectory(pwragentRoot: string): string {
  return path.join(pwragentRoot, SAVED_PROMPTS_DIRECTORY_NAME);
}

export { promptVersion };

export function expectedPromptVersion(value: unknown) {
  if (value === undefined) return {};
  if (typeof value !== "string" || !/^(?:new|[a-f0-9]{64})$/.test(value)) {
    throw new Error("Invalid prompt version. Use the version returned by get or list.");
  }
  return { expectedVersion: value };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function readPromptDirectory(params: {
  directory: string;
  source: SavedPromptSource;
  projectPath?: string;
}): Promise<SavedPromptsListResult> {
  let names: string[];
  try {
    const entries = await readdir(params.directory, { withFileTypes: true });
    names = entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(SAVED_PROMPT_FILE_EXTENSION))
      .map((entry) => entry.name)
      .sort()
      .slice(0, SAVED_PROMPTS_MAX_FILES);
  } catch (error) {
    if (isMissing(error)) return { prompts: [] };
    return { prompts: [], errors: [{ filePath: params.directory, message: errorMessage(error) }] };
  }
  const prompts: SavedPrompt[] = [];
  const errors: { filePath: string; message: string }[] = [];
  await Promise.all(names.map(async (name) => {
    const filePath = path.join(params.directory, name);
    try {
      const info = await stat(filePath);
      if (info.size > MAX_FILE_BYTES) {
        errors.push({ filePath, message: `Larger than ${Math.round(MAX_FILE_BYTES / 1024)} KB` });
        return;
      }
      const text = await readFile(filePath, "utf8");
      const prompt = parseSavedPromptFile({
        text,
        filePath,
        source: params.source,
        projectPath: params.projectPath,
        updatedAt: info.mtimeMs,
      });
      // Nothing to insert. This is also a new prompt's file between being
      // claimed and being written.
      if (prompt.body.trim()) prompts.push({ ...prompt, version: promptVersion(text) });
    } catch (error) {
      // Deleted between the listing and the read: not an error.
      if (!isMissing(error)) errors.push({ filePath, message: errorMessage(error) });
    }
  }));
  return { prompts, ...(errors.length ? { errors } : {}) };
}

function optionalProjectPath(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  // A remote thread's checkout keeps its owner's path form, so a Windows
  // peer's `C:\src\app` must pass on a Mac, and the reverse.
  if (
    typeof value !== "string"
    || value.length > 4096
    || value.includes("\0")
    || !(path.posix.isAbsolute(value) || path.win32.isAbsolute(value))
  ) {
    throw new Error("A prompt's project must be an absolute checkout path.");
  }
  return value;
}

export function parseSavedPromptsListRequest(payload: unknown): SavedPromptsListRequest {
  const request = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  const projectPath = optionalProjectPath(request.projectPath);
  const repositoryProjectPaths = Array.isArray(request.repositoryProjectPaths)
    ? [...new Set(request.repositoryProjectPaths
      .slice(0, SAVED_PROMPT_REPOSITORY_PROJECTS_MAX)
      .map(optionalProjectPath)
      .filter((value): value is string => value !== undefined))]
    : undefined;
  return {
    ...(projectPath ? { projectPath } : {}),
    includeRepository: request.includeRepository === true,
    ...(request.allProjects === true ? { allProjects: true } : {}),
    ...(repositoryProjectPaths?.length ? { repositoryProjectPaths } : {}),
  };
}

function readRepositoryPrompts(projectPath: string): Promise<SavedPromptsListResult> {
  return readPromptDirectory({
    directory: path.join(projectPath, ...REPOSITORY_PROMPTS_DIRECTORY.split("/")),
    source: "repository",
    projectPath,
  });
}

/** The operator's prompts that apply to the project, then the project's own. */
export async function listSavedPrompts(params: {
  directory: string;
  request: SavedPromptsListRequest;
  includeRules?: boolean;
}): Promise<SavedPromptsListResult> {
  const visible = (prompt: SavedPrompt) => params.includeRules || (!prompt.mode && !prompt.name.includes("*"));
  const { projectPath, includeRepository } = params.request;
  if (params.request.allProjects) {
    const results = await Promise.all([
      readPromptDirectory({ directory: params.directory, source: "personal" }),
      ...(params.request.repositoryProjectPaths ?? []).map(readRepositoryPrompts),
    ]);
    const errors = results.flatMap((result) => result.errors ?? []);
    return { prompts: results.flatMap((result) => result.prompts).filter(visible), ...(errors.length ? { errors } : {}) };
  }
  const [personal, repository] = await Promise.all([
    readPromptDirectory({ directory: params.directory, source: "personal" }),
    projectPath && includeRepository
      ? readRepositoryPrompts(projectPath)
      : Promise.resolve<SavedPromptsListResult>({ prompts: [] }),
  ]);
  const errors = [...personal.errors ?? [], ...repository.errors ?? []];
  return {
    prompts: savedPromptsForProject([...personal.prompts, ...repository.prompts], projectPath).filter(visible),
    ...(errors.length ? { errors } : {}),
  };
}

export function parseSavedPromptSaveRequest(payload: unknown): SavedPromptSaveRequest {
  if (!payload || typeof payload !== "object") {
    throw new Error("Saving a prompt needs a request object.");
  }
  const request = payload as Record<string, unknown>;
  if (typeof request.name !== "string" || !toSavedPromptName(request.name)) {
    throw new Error("Give the prompt a name with at least one letter or digit.");
  }
  if (typeof request.body !== "string" || !request.body.trim()) {
    throw new Error("The prompt is empty.");
  }
  if (Buffer.byteLength(request.body, "utf8") > SAVED_PROMPT_BODY_MAX_BYTES) {
    throw new Error(`A prompt can be at most ${SAVED_PROMPT_BODY_MAX_BYTES / 1024} KB.`);
  }
  if (request.description !== undefined && typeof request.description !== "string") {
    throw new Error("A prompt's description must be text.");
  }
  if (request.id !== undefined && typeof request.id !== "string") {
    throw new Error("A prompt's id must be text.");
  }
  const projectPath = optionalProjectPath(request.projectPath);
  let replace: SavedPromptSaveRequest["replace"];
  if (request.replace !== undefined) {
    const target = parseSavedPromptDeleteRequest(request.replace);
    if (!request.id || !request.expectedVersion || request.expectedVersion === "new"
      || !target.expectedVersion || target.expectedVersion === "new" || target.id === request.id) {
      throw new Error("Replacing a prompt needs both revisions.");
    }
    replace = { id: target.id, expectedVersion: target.expectedVersion };
  }
  const description = request.description?.trim().slice(0, SAVED_PROMPT_DESCRIPTION_MAX_LENGTH);
  return {
    name: request.name,
    body: request.body,
    ...expectedPromptVersion(request.expectedVersion),
    ...(replace ? { replace } : {}),
    ...(request.variables !== undefined ? { variables: parsePromptVariables(request.variables) } : {}),
    ...(description ? { description } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(request.id ? { id: request.id } : {}),
  };
}

/** The file of one of the operator's own prompts; never a repository's. */
function personalPromptFile(directory: string, id: string): string {
  const prefix = "personal:";
  const filePath = id.startsWith(prefix) ? id.slice(prefix.length) : "";
  if (
    !filePath
    || path.dirname(path.resolve(filePath)) !== path.resolve(directory)
    || !filePath.toLowerCase().endsWith(SAVED_PROMPT_FILE_EXTENSION)
  ) {
    throw new Error("Only your own saved prompts can be changed here.");
  }
  return path.resolve(filePath);
}

/** Choose an unused name under the directory lease. Publish with an
 * exclusive link so even an outside writer cannot be overwritten. */
async function newPromptPath(directory: string, name: string) {
  for (let suffix = 1; suffix <= MAX_NAME_SUFFIX; suffix++) {
    const filePath = path.join(directory, (suffix === 1 ? name : name + "-" + suffix) + SAVED_PROMPT_FILE_EXTENSION);
    try {
      await lstat(filePath);
    } catch (error) {
      if (isMissing(error)) return filePath;
      throw error;
    }
  }
  throw new Error("Too many saved prompts are named " + name);
}

async function captureCurrent(directory: string, filePath: string) {
  const info = await rejectLink(filePath);
  if (!info) return;
  if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error(promptConflict);
  const text = await readFile(filePath, "utf8");
  const { name, projectPath, body, variables, description, mode } =
    parseSavedPromptFile({ text, filePath, source: "personal" });
  const history = promptHistory(directory, name, projectPath);
  await history.capture(promptVersion(text), info.mtimeMs, { body, variables, description, mode });
  return history;
}

/** Whether a file is the one `newPromptPath` would name for `name`. */
function fileFitsName(filePath: string, name: string): boolean {
  // Case-blind: on a case-insensitive disk `Review.md` is `review.md`.
  const stem = path.basename(filePath).slice(0, -SAVED_PROMPT_FILE_EXTENSION.length).toLowerCase();
  if (stem === name) return true;
  const suffix = stem.startsWith(`${name}-`) ? stem.slice(name.length + 1) : "";
  return /^[2-9]\d*$/.test(suffix) || /^[1-9]\d+$/.test(suffix);
}

// All profiles share the Markdown directory. Queue local callers and acquire
// the directory lease before checking revisions or publishing in any owner.
const writes = new Map<string, Promise<void>>();

async function writePrompt<T>(directory: string, write: (assertCurrent: () => void) => Promise<T>): Promise<T> {
  const key = path.resolve(directory);
  const result = (writes.get(key) ?? Promise.resolve()).then(async () => {
    await rejectLink(key);
    await mkdir(key, { recursive: true });
    let compromised = false;
    const busy = "Prompts are busy in another window. Try again.";
    const release = await lock(key, {
      retries: 0,
      stale: 60_000,
      onCompromised: () => { compromised = true; },
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ELOCKED") throw new Error(busy);
      throw error;
    });
    try {
      return await write(() => {
        if (compromised) throw new Error(busy);
      });
    } finally {
      await release().catch(() => undefined);
    }
  });
  const tail = result.then(() => {}, () => {});
  writes.set(key, tail);
  try {
    return await result;
  } finally {
    if (writes.get(key) === tail) writes.delete(key);
  }
}

export const promptConflict = "Prompt changed. Reopen it to review the latest version before saving.";

async function checkFileVersion(filePath: string, expected: string | undefined) {
  if (!expected) return;
  const info = await lstat(filePath).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
  if (!info?.isFile() || info.size > MAX_FILE_BYTES || promptVersion(await readFile(filePath, "utf8")) !== expected) {
    throw new Error(promptConflict);
  }
}

/**
 * Write a prompt atomically and return it as the picker will list it.
 * Replacing a prompt under a new name moves it to a file named for the new
 * name, so the folder keeps reading like the list and the old name is free.
 */
export async function saveSavedPrompt(params: {
  directory: string;
  request: SavedPromptSaveRequest;
  upsertByName?: boolean;
  mode?: SavedPrompt["mode"];
  change?: PromptChange;
}): Promise<SavedPrompt> {
  return writePrompt(params.directory, assertCurrent => saveFile(params, assertCurrent));
}

async function saveFile(params: Parameters<typeof saveSavedPrompt>[0], assertCurrent: () => void): Promise<SavedPrompt> {
  const { directory, request } = params;
  const wildcard = params.upsertByName && request.name.endsWith("*");
  const name = wildcard ? request.name : toSavedPromptName(request.name);
  const stem = wildcard ? "rule-" + promptVersion(name) : name;
  const body = request.body.replace(/\r\n?/g, "\n");
  const serialized = serializeSavedPromptFile({
    name,
    description: request.description,
    variables: request.variables,
    body,
    projectPath: request.projectPath,
  });
  const mode = params.mode;
  const extra = mode && mode !== "render" ? "promptMode: " + mode + "\n" : "";
  // A restore is a new revision even when its Markdown body is identical.
  const text = !params.change ? serialized : serialized.replace("---\n", "---\n# revision " + randomUUID() + "\n" + extra);
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new Error("Prompt metadata is too large.");
  let replacing = request.id ? personalPromptFile(directory, request.id) : undefined;
  if (params.upsertByName && !replacing && !request.expectedVersion) {
    // A concurrent first save may have won since the owner's lookup.
    const { prompts } = await readPromptDirectory({ directory, source: "personal" });
    const current = prompts.filter(p => p.name === name && sameSavedPromptProject(p.projectPath, request.projectPath));
    if (current.length > 1) throw new Error(promptConflict);
    replacing = current[0]?.filePath;
  }
  const target = request.replace ? personalPromptFile(directory, request.replace.id) : undefined;
  if (replacing) await checkFileVersion(replacing, request.expectedVersion);
  if (request.expectedVersion && !replacing && request.expectedVersion !== "new") throw new Error(promptConflict);
  if (target || (request.expectedVersion && (!replacing || !params.upsertByName))) {
    // A guarded edit may also change the name or scope. A destination must
    // still be absent or be exactly the one the editor agreed to replace.
    const { prompts, errors } = await readPromptDirectory({ directory, source: "personal" });
    const others = prompts.filter(prompt => prompt.filePath !== replacing
      && prompt.name === name && sameSavedPromptProject(prompt.projectPath, request.projectPath));
    if (errors?.some(error => error.filePath === directory || fileFitsName(error.filePath, name))
      || (target ? !replacing || others.length !== 1 || others[0].filePath !== target
        || others[0].version !== request.replace?.expectedVersion : others.length > 0)) {
      throw new Error(promptConflict);
    }
  }
  const moving = replacing !== undefined && (target || (!params.upsertByName && !fileFitsName(replacing, name)));
  const temporary = path.join(directory, randomUUID() + ".tmp");
  const existing = target ?? (moving ? undefined : replacing);
  const filePath = existing ?? await newPromptPath(directory, stem);
  if (params.change) {
    if (replacing) await captureCurrent(directory, replacing);
    if (target) await captureCurrent(directory, target);
  }
  const publish = params.change && await promptHistory(directory, name, request.projectPath).stage(
    params.change, promptVersion(text), { body, variables: request.variables, description: request.description, mode }, filePath,
  );
  const backup = temporary + ".source";
  let staged = false;
  try {
    await writeFile(temporary, text, { encoding: "utf8", flag: "wx" });
    assertCurrent();
    if (moving && replacing) {
      await rename(replacing, backup);
      staged = true;
    }
    assertCurrent();
    if (existing) await rename(temporary, filePath);
    else await link(temporary, filePath);
  } catch (error) {
    if (staged && replacing) await rename(backup, replacing);
    await publish?.(false);
    throw error;
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  await publish?.(true);
  if (staged) await unlink(backup).catch(() => undefined);
  const info = await stat(filePath);
  const prompt = parseSavedPromptFile({ text, filePath, source: "personal", updatedAt: info.mtimeMs });
  return { ...prompt, version: promptVersion(text) };
}

export function parseSavedPromptDeleteRequest(payload: unknown): SavedPromptDeleteRequest {
  const id = payload && typeof payload === "object" ? (payload as Record<string, unknown>).id : undefined;
  if (typeof id !== "string" || !id) throw new Error("Deleting a prompt needs its id.");
  return { id, ...expectedPromptVersion((payload as Record<string, unknown>).expectedVersion) };
}

/**
 * Delete one of the operator's own prompts. Only a file directly inside the
 * prompts folder can be removed; a repository's prompt never is. A prompt
 * already gone counts as deleted.
 */
export async function deleteSavedPrompt(params: {
  directory: string;
  request: SavedPromptDeleteRequest;
  change?: PromptChange;
}): Promise<void> {
  const filePath = personalPromptFile(params.directory, params.request.id);
  await writePrompt(params.directory, async assertCurrent => {
    await checkFileVersion(filePath, params.request.expectedVersion);
    if (!params.change) {
      assertCurrent();
      return unlink(filePath).catch(error => { if (!isMissing(error)) throw error; });
    }
    const history = await captureCurrent(params.directory, filePath);
    if (!history) return;
    const publish = await history.stage(params.change, promptVersion(randomUUID()), undefined, filePath);
    try {
      assertCurrent();
      await unlink(filePath);
    } catch (error) {
      await publish?.(false);
      throw error;
    }
    await publish?.(true);
  });
}
