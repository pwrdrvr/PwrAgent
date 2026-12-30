import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { reflectProject, type ReflectionProposal, type ReflectionSource } from "@pwragent/owner-core/dreaming-reflection";
import { sensitive } from "@pwragent/owner-core/dreaming-corrections";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { THREAD_TODO_DETAIL_MAX_LENGTH, THREAD_TODO_TITLE_MAX_LENGTH } from "@pwragent/shared/contracts/thread-todos";
import { isSavedPromptName, parseSavedPromptFile } from "@pwragent/shared/saved-prompts";
import { assignedAgentStorage } from "../storage/desktop-assigned-agent-storage";
import { guidanceBudget, validSkill } from "./dreaming-targets";

export type ReflectionOptions = {
  /** Consult current local enrollment, never a project chosen by a model. */
  isRegistered: (projectKey: string) => boolean;
  store?: Pick<ReturnType<typeof assignedAgentStorage>, "reflectionOutcomes">;
  suppressed?: (keys: string[]) => ReadonlySet<string>;
  now?: number;
  signal?: AbortSignal;
};

async function localDirectory(root: string, relative: string) {
  let dir = root;
  for (const part of relative.split("/")) {
    if (!part || part === ".") continue;
    dir = path.join(dir, part);
    if (!(await lstat(dir)).isDirectory()) return;
  }
  if (await realpath(dir) === dir) return dir;
}

async function readSource(root: string, file: string) {
  const dir = await localDirectory(root, path.posix.dirname(file));
  if (!dir) return;
  const target = path.join(dir, path.posix.basename(file));
  const info = await lstat(target);
  if (!info.isFile() || info.nlink !== 1 || info.size > 65536) return;
  const handle = await open(target, "r");
  try {
    const current = await handle.stat();
    if (current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size
      || await realpath(target) !== target) return;
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== info.size) return;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, bytesRead));
    return { text, modifiedAt: Math.trunc(current.mtimeMs) };
  } finally {
    await handle.close();
  }
}

async function skillFiles(root: string) {
  const files: string[] = [];
  const dir = await localDirectory(root, ".agents/skills");
  if (!dir) return files;
  const personal = await realpath(path.join(homedir(), ".agents", "skills")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (dir === personal) return files;
  let visited = 0;
  for await (const entry of await opendir(dir)) {
    if (++visited > 128) return [];
    if (entry.isDirectory() && /^[a-z0-9-]{1,63}$/.test(entry.name) && !sensitive(entry.name)) {
      files.push(`.agents/skills/${entry.name}/SKILL.md`);
    }
  }
  return files.sort().slice(0, 16);
}

async function rootRoom(root: string, signal: AbortSignal) {
  // Avoid Git discovery in an enclosing project or appending to shadowed guidance.
  await lstat(path.join(root, ".git"));
  const override = await lstat(path.join(root, "AGENTS.override.md")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (override) return;
  const budget = await guidanceBudget(root, signal);
  return budget?.existing ? budget.remaining : undefined;
}

export async function dreamingReflection(projectKey: string, options: ReflectionOptions): Promise<ReflectionProposal[]> {
  const { signal = new AbortController().signal } = options;
  const enrolled = () => !signal.aborted && options.isRegistered(projectKey);
  if (!projectKey.startsWith("directory:") || !enrolled()) return [];
  const project = projectKey.slice("directory:".length);
  if (!path.isAbsolute(project) || canonicalizeNavigationPath(path.resolve(project)) !== project) return [];
  const root = await realpath(project).catch(() => undefined);
  if (!root || !enrolled() || (await lstat(project)).isSymbolicLink()) return [];

  const read = (file: string) => readSource(root, file).catch(() => undefined);
  return reflectProject(projectKey, {
    now: options.now ?? Date.now(), isRegistered: enrolled, suppressed: options.suppressed,
    outcomes: (key, now) => (options.store ?? assignedAgentStorage()).reflectionOutcomes(key, now),
    sources: async (templates, needsRoom) => {
      const results: ReflectionSource[] = [];
      const files = [
        "AGENTS.md",
        ...[...templates].filter(isSavedPromptName).map(name => `.agents/prompts/${name}.md`),
        ...await skillFiles(root).catch(() => []),
      ];
      for (const file of files) {
        if (!enrolled()) return [];
        const source = await read(file);
        if (!source) continue;
        const { text, modifiedAt } = source;
        if (file.startsWith(".agents/skills/")) {
          // Only the filename and line numbers leave this process. Validate
          // structure without treating URLs in the body as copied content.
          const header = /^---\n[\s\S]+?\n---\n/.exec(text.replaceAll("\r\n", "\n"))?.[0];
          if (!header || !await validSkill(header, file.split("/")[2]!)) continue;
        }
        if (file.startsWith(".agents/prompts/")) {
          try {
            const prompt = parseSavedPromptFile({ text, filePath: file, source: "repository", projectPath: project });
            if (prompt.name !== path.basename(file, ".md")) continue;
          } catch {
            // A malformed prompt cannot veto findings on other sources.
            continue;
          }
        }
        const headroom = file === "AGENTS.md" && needsRoom
          ? await rootRoom(root, signal).catch(() => undefined) : undefined;
        results.push({ file, text, headroom, modifiedAt });
      }
      return results;
    },
    reread: async file => (await read(file))?.text,
  });
}

/** Rerun scope, evidence, budget and source checks. Only return the fresh
 * canonical preview, never caller-supplied text or an executable action. */
export async function validateDreamingReflection(projectKey: string, preview: Pick<ReflectionProposal, "key" | "digest">,
  options: ReflectionOptions): Promise<ReflectionProposal | undefined> {
  const current = await dreamingReflection(projectKey, options);
  return current.find(card => card.key === preview.key && card.digest === preview.digest);
}

/** The workflow carries only an inert offer. At delivery the owner derives
 * the body again from current evidence, ignoring all proposed action fields. */
export function guidanceOffer(proposal: ReflectionProposal) {
  const { title, key, projectKey: project, digest, detail, plan, verification } = proposal;
  const body = [detail, plan, ...verification].join("\n");
  const compact = [plan, proposal.file + " @ " + digest + " · " + proposal.beforeBytes + " → " + proposal.afterBytes
    + " bytes.", verification.at(-1)].join("\n");
  return {
    key, project, title: title.slice(0, THREAD_TODO_TITLE_MAX_LENGTH),
    detail: body.length <= THREAD_TODO_DETAIL_MAX_LENGTH ? body : compact,
    action: null, evidence: { digest },
  };
}
