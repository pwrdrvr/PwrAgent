import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolvePwragentRoot } from "../profile";
import { PWRAGENT_NATIVE_SKILLS, type BundledSkill } from "./pwragent-workflow-skills";

/**
 * The Claude Code plugin that carries the bundled skills. PwrAgent owns it.
 * Its manifest points at `bundled/`, so every harness reads the same files.
 */
export function bundledSkillPluginRoot(pwragentRoot = resolvePwragentRoot()): string {
  return path.join(pwragentRoot, "skills");
}

/** The folder Codex and OpenCode scan for the skills PwrAgent ships. PwrAgent owns it. */
export function bundledSkillRoot(pwragentRoot = resolvePwragentRoot()): string {
  return path.join(bundledSkillPluginRoot(pwragentRoot), "bundled");
}

/** Claude Code names each skill of this plugin `pwragent:<native name>`. */
export const BUNDLED_SKILL_PLUGIN_NAME = "pwragent";

const BUNDLED_SKILL_PLUGIN_MANIFEST = `${JSON.stringify({
  name: BUNDLED_SKILL_PLUGIN_NAME,
  description: "Workflow skills PwrAgent ships for its own threads.",
  author: { name: "PwrDrvr LLC" },
  skills: "./bundled",
}, null, 2)}\n`;

/**
 * The bundled root as configured and, when a symlink is on the way, as the
 * real path. Codex may report a skill under either, and a root moved with
 * `PWRAGENT_HOME` under `/tmp` on macOS is already `/private/tmp` to Codex.
 */
export function bundledSkillRootAliases(root = bundledSkillRoot()): string[] {
  let real: string | undefined;
  try {
    real = realpathSync(root);
  } catch {
    // Not written yet: Codex has listed nothing under it either.
  }
  return real && real !== root ? [root, real] : [root];
}

async function readIfPresent(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** How long a staged file is another writer's work in progress, not debris from a crash. */
export const STAGED_FILE_GRACE_MS = 60_000;
const STAGED_FILE = /\.\d+\.[0-9a-f]{8}\.tmp$/u;

async function isLiveStagedFile(file: string, now: number): Promise<boolean> {
  if (!STAGED_FILE.test(file)) return false;
  const stat = await fs.stat(file).catch(() => undefined);
  return stat !== undefined && now - stat.mtimeMs < STAGED_FILE_GRACE_MS;
}

async function writeIfChanged(file: string, text: string, mode: number): Promise<void> {
  if (await readIfPresent(file) !== text) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    // Codex may read the folder while another PwrAgent process writes it.
    const staged = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(staged, text, { mode });
    await fs.rename(staged, file);
  }
  await fs.chmod(file, mode);
}

/**
 * Writes the bundled skills into `root`, one folder per skill, and returns
 * `root`. A file is rewritten only when its content differs. Anything else
 * inside `root` is a skill or file an earlier PwrAgent shipped and is removed,
 * except a file another writer is still staging.
 */
export async function materializeBundledSkills(
  root: string,
  skills: readonly BundledSkill[] = PWRAGENT_NATIVE_SKILLS,
  now = Date.now(),
): Promise<string> {
  await fs.mkdir(root, { recursive: true });
  const expected = new Map<string, { text: string; mode: number }>();
  for (const skill of skills) {
    for (const file of skill.native.files) {
      expected.set(path.join(root, skill.native.name, ...file.path.split("/")), {
        text: file.text,
        mode: file.executable ? 0o755 : 0o644,
      });
    }
  }
  const skillNames = new Set(skills.map((skill) => skill.native.name));
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (!skillNames.has(entry.name)) {
      await fs.rm(path.join(root, entry.name), { recursive: true, force: true });
    }
  }
  for (const name of skillNames) {
    const folder = path.join(root, name);
    const present = await fs.readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
    for (const entry of present) {
      const file = path.join(entry.parentPath, entry.name);
      if (entry.isDirectory() || expected.has(file) || await isLiveStagedFile(file, now)) continue;
      await fs.rm(file, { force: true });
    }
  }
  for (const [file, { text, mode }] of expected) {
    await writeIfChanged(file, text, mode);
  }
  return root;
}

/**
 * Writes the bundled skills and the manifest that makes `pluginRoot` a local
 * Claude Code plugin, and returns `pluginRoot`. PwrAgent passes it to Claude
 * Code for its own sessions only; nothing is installed for the operator's
 * other Claude Code sessions.
 */
export async function materializeBundledSkillPlugin(
  pluginRoot = bundledSkillPluginRoot(),
  skills: readonly BundledSkill[] = PWRAGENT_NATIVE_SKILLS,
): Promise<string> {
  await materializeBundledSkills(path.join(pluginRoot, "bundled"), skills);
  await writeIfChanged(path.join(pluginRoot, ".claude-plugin", "plugin.json"), BUNDLED_SKILL_PLUGIN_MANIFEST, 0o644);
  return pluginRoot;
}
