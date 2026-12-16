import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolvePwragentRoot } from "../profile";
import { PWRAGENT_NATIVE_SKILLS, type BundledSkill } from "./pwragent-workflow-skills";

/** Claude Code names each skill of this plugin `pwragent:<native name>`. */
export const BUNDLED_SKILL_PLUGIN_NAME = "pwragent";

const BUNDLED_SKILL_PLUGIN_MANIFEST = `${JSON.stringify({
  name: BUNDLED_SKILL_PLUGIN_NAME,
  description: "Workflow skills PwrAgent ships for its own threads.",
  author: { name: "PwrDrvr LLC" },
  skills: "./skills",
}, null, 2)}\n`;

/**
 * How long another build's skill set may go unused before a build removes
 * it. A build marks its set in use each time it writes it.
 */
export const BUNDLED_SKILL_SET_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const skillSetIds = new WeakMap<readonly BundledSkill[], string>();

/** Names a skill set by its content, so builds with different skills never share a folder. */
function skillSetId(skills: readonly BundledSkill[]): string {
  let id = skillSetIds.get(skills);
  if (!id) {
    const hash = createHash("sha256").update(BUNDLED_SKILL_PLUGIN_MANIFEST);
    for (const skill of skills) {
      for (const file of skill.native.files) {
        hash.update(JSON.stringify([skill.native.name, file.path, file.executable, file.text]));
      }
    }
    id = hash.digest("hex").slice(0, 16);
    skillSetIds.set(skills, id);
  }
  return id;
}

function bundledSkillSetsRoot(pwragentRoot: string): string {
  return path.join(pwragentRoot, "skills", "sets");
}

/**
 * The Claude Code plugin that carries this build's skills. PwrAgent owns it.
 *
 * Profiles share the PwrAgent root, so a release and a development build can
 * run at once. Each build writes its own skill set to a folder named by the
 * set's content and never sweeps another build's, so neither deletes the
 * skills the other's sessions are reading.
 */
export function bundledSkillPluginRoot(
  pwragentRoot = resolvePwragentRoot(),
  skills: readonly BundledSkill[] = PWRAGENT_NATIVE_SKILLS,
): string {
  return path.join(bundledSkillSetsRoot(pwragentRoot), skillSetId(skills));
}

/** The folder Codex and OpenCode scan for this build's skills. PwrAgent owns it. */
export function bundledSkillRoot(
  pwragentRoot = resolvePwragentRoot(),
  skills: readonly BundledSkill[] = PWRAGENT_NATIVE_SKILLS,
): string {
  return path.join(bundledSkillPluginRoot(pwragentRoot, skills), "skills");
}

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
 * Writes this build's skill set: the skills, and the manifest that makes the
 * set a local Claude Code plugin. Marks the set in use and removes other
 * builds' sets unused for `BUNDLED_SKILL_SET_RETENTION_MS`. PwrAgent passes
 * these folders to its own sessions only; nothing is installed for the
 * operator's other Codex, Claude Code or OpenCode sessions.
 */
export async function materializeBundledSkillSet(
  pwragentRoot = resolvePwragentRoot(),
  skills: readonly BundledSkill[] = PWRAGENT_NATIVE_SKILLS,
  now = Date.now(),
): Promise<{ pluginRoot: string; skillRoot: string }> {
  // Sessions of several harnesses can launch at once. They share one write
  // of the set rather than each repeating it.
  const pluginRoot = bundledSkillPluginRoot(pwragentRoot, skills);
  const running = skillSetWrites.get(pluginRoot);
  if (running) return await running;
  const write = writeBundledSkillSet(pwragentRoot, skills, pluginRoot, now);
  skillSetWrites.set(pluginRoot, write);
  try {
    return await write;
  } finally {
    skillSetWrites.delete(pluginRoot);
  }
}

const skillSetWrites = new Map<string, Promise<{ pluginRoot: string; skillRoot: string }>>();

async function writeBundledSkillSet(
  pwragentRoot: string,
  skills: readonly BundledSkill[],
  pluginRoot: string,
  now: number,
): Promise<{ pluginRoot: string; skillRoot: string }> {
  const skillRoot = path.join(pluginRoot, "skills");
  const inUse = now / 1000;
  // Another build may prune this set while it was idle and is being written
  // again: the prune moves the folder away, so a write that saw unchanged
  // files would leave them missing. Write again until the folder this write
  // started in is still the set's folder.
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.mkdir(pluginRoot, { recursive: true });
      const started = await fs.stat(pluginRoot);
      await fs.utimes(pluginRoot, inUse, inUse);
      await materializeBundledSkills(skillRoot, skills, now);
      await writeIfChanged(path.join(pluginRoot, ".claude-plugin", "plugin.json"), BUNDLED_SKILL_PLUGIN_MANIFEST, 0o644);
      await fs.utimes(pluginRoot, inUse, inUse);
      const finished = await fs.stat(pluginRoot);
      if (finished.dev === started.dev && finished.ino === started.ino) break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt >= MAX_SKILL_SET_WRITES) throw error;
      continue;
    }
    if (attempt >= MAX_SKILL_SET_WRITES) {
      throw new Error("Another PwrAgent build kept removing this skill set while it was written.");
    }
  }
  await pruneIdleSkillSets(bundledSkillSetsRoot(pwragentRoot), pluginRoot, now);
  return { pluginRoot, skillRoot };
}

const MAX_SKILL_SET_WRITES = 3;
const PRUNED_SET_PREFIX = ".pruned-";

/**
 * Removes other builds' sets unused for the retention window. A set is first
 * renamed away, which is atomic, so a build writing it again at that moment
 * finds its folder replaced rather than half deleted, and is put back if its
 * build marked it in use meanwhile. A leftover renamed set is debris from an
 * interrupted prune.
 */
async function pruneIdleSkillSets(setsRoot: string, keep: string, now: number): Promise<void> {
  for (const entry of await fs.readdir(setsRoot, { withFileTypes: true })) {
    const set = path.join(setsRoot, entry.name);
    if (set === keep) continue;
    if (entry.name.startsWith(PRUNED_SET_PREFIX)) {
      await fs.rm(set, { recursive: true, force: true });
      continue;
    }
    const stat = await fs.stat(set).catch(() => undefined);
    if (!stat || now - stat.mtimeMs <= BUNDLED_SKILL_SET_RETENTION_MS) continue;
    const pruned = path.join(setsRoot, `${PRUNED_SET_PREFIX}${entry.name}.${process.pid}.${randomBytes(4).toString("hex")}`);
    try {
      await fs.rename(set, pruned);
    } catch {
      // Another build pruned it first.
      continue;
    }
    // Its owner may have written it again between the age check and the
    // rename. Its write marks the set in use, so put a set that is in use back.
    const moved = await fs.stat(pruned).catch(() => undefined);
    if (moved && now - moved.mtimeMs <= BUNDLED_SKILL_SET_RETENTION_MS) {
      // Fails when the owner has already written the set again in its place.
      const restored = await fs.rename(pruned, set).then(() => true, () => false);
      if (restored) continue;
    }
    await fs.rm(pruned, { recursive: true, force: true });
  }
}
