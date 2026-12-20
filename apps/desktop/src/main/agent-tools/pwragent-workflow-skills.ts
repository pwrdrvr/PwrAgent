import { createHash } from "node:crypto";
import path from "node:path";
import setup from "./skills/setup/SKILL.md?raw";
import factoryProjectSetup from "./skills/factory-project-setup/SKILL.md?raw";
import waitingOnWork from "./skills/waiting-on-work/SKILL.md?raw";
import toolGuide from "./skills/tool-guide/SKILL.md?raw";
import outpostSecurityResearch from "./skills/outpost-security-research/SKILL.md?raw";
import providerTuning from "./skills/provider-tuning/SKILL.md?raw";
import federationObservability from "./skills/federation-observability/SKILL.md?raw";
import outpostDockerfile from "./skills/outpost-security-research/Dockerfile?raw";
import outpostCompose from "./skills/outpost-security-research/compose.yaml?raw";
import outpostComposeEnv from "./skills/outpost-security-research/compose.env.example?raw";
import outpostTcpRelay from "./skills/outpost-security-research/scripts/tcp-relay.mjs?raw";
import outpostModelKeyProxy from "./skills/outpost-security-research/scripts/model-key-proxy.mjs?raw";
import outpostPushRepo from "./skills/outpost-security-research/scripts/push-repo.sh?raw";
import outpostPullBranch from "./skills/outpost-security-research/scripts/pull-branch.sh?raw";
import outpostDepsHelper from "./skills/outpost-security-research/scripts/deps-helper.sh?raw";

export { MCP_SKILLS_EXTENSION as PWRAGENT_SKILLS_EXTENSION } from "../mcp-connections/mcp-skills-relay";

type BundledSkillFile = {
  /** Path inside the skill folder, with forward slashes. */
  path: string;
  text: string;
  mimeType: string;
  executable: boolean;
};

export type BundledSkill = ReturnType<typeof bundledSkill>;

function canonicalText(source: string): string {
  // Git may check files out with CRLF on Windows. Serve canonical LF on
  // every platform so frontmatter, sizes, and digests stay consistent.
  return source.replace(/\r\n/gu, "\n");
}

function supportingFile(path: string, source: string): BundledSkillFile {
  const executable = path.endsWith(".sh");
  const mimeType = executable
    ? "text/x-shellscript"
    : path.endsWith(".mjs") ? "text/javascript" : "text/plain";
  return { path, text: canonicalText(source), mimeType, executable };
}

/**
 * The name a harness loads the skill under. Harnesses key skills by name
 * across every folder they scan, and OpenCode 1.19.6 keeps the copy from a
 * config path over the operator's `~/.agents/skills` or `~/.claude/skills`
 * one, so an unprefixed name could shadow the operator's own skill. MCP
 * `skill://` URIs keep the plain name.
 */
export function nativeSkillName(name: string): string {
  return name.startsWith("pwragent-") ? name : `pwragent-${name}`;
}

function digestOf(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

// Explicit app-bundled content, never a URI-to-filesystem mapping. Parse only
// our authored name/description frontmatter rather than arbitrary YAML.
function bundledSkill(source: string, supportingFiles: readonly BundledSkillFile[] = []) {
  const text = canonicalText(source);
  const match = /^---\nname: ([a-z-]+)\ndescription: ([^\n]+)\n---\n/u.exec(text);
  if (!match) {
    throw new Error("Invalid bundled PwrAgent skill frontmatter.");
  }
  const [, name, description] = match;
  const files: BundledSkillFile[] = [
    { path: "SKILL.md", text, mimeType: "text/markdown", executable: false },
    ...supportingFiles,
  ];
  const withUris = files.map((file) => ({
    ...file,
    uri: `skill://${name}/${file.path}`,
    size: Buffer.byteLength(file.text, "utf8"),
  }));
  const [skillFile] = withUris;
  const nativeName = nativeSkillName(name);
  return {
    name,
    /** The same files as written to disk for a harness, under `nativeName`. */
    native: {
      name: nativeName,
      files: files.map(({ path: filePath, text: fileText, executable }) => ({
        path: filePath,
        text: filePath === "SKILL.md" ? fileText.replace(`---\nname: ${name}\n`, `---\nname: ${nativeName}\n`) : fileText,
        executable,
      })),
    },
    entry: {
      uri: skillFile.uri,
      frontmatter: { name, description },
      resources: withUris.map((file) => ({
        uri: file.uri,
        digest: digestOf(file.text),
        size: file.size,
      })),
    },
    resources: withUris.map((file) => ({
      uri: file.uri,
      name: file.path === "SKILL.md" ? name : `${name}/${file.path}`,
      ...(file.path === "SKILL.md" ? { description } : {}),
      mimeType: file.mimeType,
      size: file.size,
    })),
    contents: withUris.map((file) => ({ uri: file.uri, mimeType: file.mimeType, text: file.text })),
    files: files.map(({ path, text: fileText, executable }) => ({ path, text: fileText, executable })),
    body: text.slice(match[0].length).trim(),
  };
}

const FACTORY_PROJECT_SETUP_SKILL = bundledSkill(factoryProjectSetup);
const PROVIDER_TUNING_SKILL = bundledSkill(providerTuning);
const FEDERATION_OBSERVABILITY_SKILL = bundledSkill(federationObservability);

const WORKFLOW_SKILLS = [
  bundledSkill(waitingOnWork),
  bundledSkill(toolGuide),
];

const OUTPOST_SECURITY_RESEARCH_SKILL = bundledSkill(outpostSecurityResearch, [
  supportingFile("Dockerfile", outpostDockerfile),
  supportingFile("compose.yaml", outpostCompose),
  supportingFile("compose.env.example", outpostComposeEnv),
  supportingFile("scripts/tcp-relay.mjs", outpostTcpRelay),
  supportingFile("scripts/model-key-proxy.mjs", outpostModelKeyProxy),
  supportingFile("scripts/push-repo.sh", outpostPushRepo),
  supportingFile("scripts/pull-branch.sh", outpostPullBranch),
  supportingFile("scripts/deps-helper.sh", outpostDepsHelper),
]);

/** Every skill the PwrAgent MCP server serves to clients that have its tools. */
export const PWRAGENT_WORKFLOW_SKILLS = [
  ...WORKFLOW_SKILLS,
  OUTPOST_SECURITY_RESEARCH_SKILL,
  FACTORY_PROJECT_SETUP_SKILL,
  PROVIDER_TUNING_SKILL,
  FEDERATION_OBSERVABILITY_SKILL,
  bundledSkill(setup),
];

/**
 * Skills each harness loads from disk as its own native skills: Codex through
 * an extra skill root, Claude Code through a local plugin, and OpenCode through
 * a skills path. Every bundled skill goes to every harness; see
 * docs/bundled-agent-skills.md for the rule.
 */
export const PWRAGENT_NATIVE_SKILLS: readonly BundledSkill[] = PWRAGENT_WORKFLOW_SKILLS;

/**
 * Backends whose PwrAgent threads load the bundled skills natively. Every
 * other agent gets `buildPwrAgentSkillListing` instead.
 */
const NATIVE_SKILL_BACKENDS: ReadonlySet<string> = new Set(["codex", "claude", "acp:opencode"]);

export function loadsPwrAgentSkillsNatively(backend: string): boolean {
  return NATIVE_SKILL_BACKENDS.has(backend);
}

/**
 * How a session's harness received the bundled skills: `native` when it
 * loaded them, `listed` when they were written but not loaded, `none` when
 * the session gets no skill index.
 */
export type PwrAgentSkillDelivery = "native" | "listed" | "none";

/** The one line a harness that lists native skills itself needs. */
export const PWRAGENT_NATIVE_SKILLS_LINE =
  "PwrAgent's workflow skills are installed as native skills; load one when its description matches the task.";

/**
 * The skill index for a Codex App Server: one line when it registered the
 * skill roots, the listing when they were written but not registered (a Codex
 * without `skills/extraRoots/set`), and nothing when none were written.
 */
export function codexSkillIndex(
  skillRoots: { roots: readonly string[]; registered: boolean } | undefined,
): string | undefined {
  if (!skillRoots) return undefined;
  if (skillRoots.registered) return PWRAGENT_NATIVE_SKILLS_LINE;
  const [root] = skillRoots.roots;
  return root ? buildPwrAgentSkillListing(root) : undefined;
}

/**
 * The skill index for a harness that cannot load skills natively: each
 * skill's name, description and absolute SKILL.md path under `root`, where
 * the files have been written. Agents such as Gemini CLI and Qwen Code read
 * files only inside the session's workspace, and Antigravity's sandbox cannot
 * read the PwrAgent root, so each entry also names its MCP resource.
 */
export function buildPwrAgentSkillListing(root: string, skills: readonly BundledSkill[] = PWRAGENT_NATIVE_SKILLS): string {
  return [
    "PwrAgent skills: when a description matches the task, read that skill's SKILL.md before acting."
      + " If the file is outside the folders you can read, read its skill:// resource from the pwragent MCP server.",
    ...skills.map((skill) =>
      `- ${skill.native.name}: ${skill.entry.frontmatter.description} (${path.join(root, skill.native.name, "SKILL.md")}; ${skill.entry.uri})`),
  ].join("\n");
}

// Tools-only clients can still load the same authored guidance. Keep the
// read_tool_guide response envelope and both its text and structured surfaces.
// The guide holds tool guidance only, never the operator setup skills.
export const PWRAGENT_COMPATIBILITY_TOOL_GUIDE = WORKFLOW_SKILLS
  .map((skill) => skill.body)
  .join("\n\n");
