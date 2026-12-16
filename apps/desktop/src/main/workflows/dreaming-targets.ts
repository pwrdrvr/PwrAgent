import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { draftRule, sensitive } from "@pwragent/owner-core/dreaming-corrections";
import type { WorkflowActor } from "@pwragent/owner-core/workflow-graph-engine";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { THREAD_TODO_DETAIL_MAX_LENGTH } from "@pwragent/shared/contracts/thread-todos";
import { correctionTargets, type CorrectionCluster, type CorrectionTarget } from "@pwragent/shared/dreaming-corrections";
import { workflowObject } from "@pwragent/shared/workflow-graph";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { runGitCommand } from "../app-server/git-executable";
import { resolvePwragentRoot } from "../profile";

export function safeTarget(file: string) {
  return /^(?:AGENTS\.md|docs\/[a-z0-9-]+\.md|(?:~\/\.claude|~\/\.agents|\.agents)\/skills\/[a-z0-9-]+\/SKILL\.md|prompts\/[a-z0-9-]+\.md|agent\.instructions)$/.test(file)
    && !file.split("/").some(sensitive);
}

// Match scripts/check-agent-instructions-size.mjs, including overrides.
// Memoize each directory's inherited bytes for sibling and deep chains.
export function fitsGuidance(sizes: Record<string, number>) {
  if ((sizes["AGENTS.md"] ?? 0) > 24 * 1024 || (sizes["apps/desktop/AGENTS.md"] ?? 0) > 16 * 1024) return false;
  const totals = new Map<string, number>();
  function count(dir: string): number {
    const cached = totals.get(dir);
    if (cached !== undefined) return cached;
    const parent = dir ? count(dir.slice(0, dir.lastIndexOf("/", dir.length - 2) + 1)) : 0;
    const total = parent + (sizes[dir + "AGENTS.override.md"] ?? sizes[dir + "AGENTS.md"] ?? 0);
    totals.set(dir, total);
    return total;
  }
  return Object.keys(sizes).every(file => count(file.slice(0, file.lastIndexOf("/") + 1)) <= 32 * 1024);
}

export async function validSkill(text: string, name: string) {
  const header = /^---\n([\s\S]+?)\n---\n/.exec(text);
  if (!header || sensitive(text)) return false;
  try {
    const { parse } = await import("yaml");
    const fields = parse(header[1]!, { maxAliasCount: 0 });
    return fields?.name === name && typeof fields.description === "string" && !!fields.description.trim();
  } catch {
    return false;
  }
}

async function inspect(root: string, file: string) {
  if (!path.isAbsolute(root) || file.includes("\\") || file.includes(":")) throw new Error("Unsafe target");
  let current = root;
  for (const segment of file.split("/")) {
    if (!segment || segment === "." || segment === "..") throw new Error("Unsafe path");
    current = path.join(current, segment);
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) return;
    if (info.isSymbolicLink()) throw new Error("Linked target");
    if (info.isFile() && current === path.join(root, file)) return info.size;
    if (!info.isDirectory()) throw new Error("Invalid file");
  }
  throw new Error("Directory target");
}

async function guidanceBudget(root: string, extra: number, signal: AbortSignal) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const { stdout } = await runGitCommand(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--",
    "AGENTS.md", "AGENTS.override.md", ":(glob)**/AGENTS.md", ":(glob)**/AGENTS.override.md"], {
    env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" }, timeout: 3000, maxBuffer: 32768, signal,
  });
  const files = new Set(stdout.split("\0").filter(Boolean));
  files.add("AGENTS.md");
  if (files.size > 128) return false;
  const sizes: Record<string, number> = {};
  for (const file of files) {
    signal.throwIfAborted();
    if (file.split("/").length > 32) return false;
    const size = await inspect(root, file);
    if (size !== undefined) sizes[file] = size;
  }
  sizes["AGENTS.md"] = (sizes["AGENTS.md"] ?? 0) + extra;
  return fitsGuidance(sizes);
}

type Proposal = CorrectionCluster & { choice: CorrectionTarget };

async function preview(p: Proposal, host: DesktopBackendRegistry, actor: WorkflowActor, signal: AbortSignal) {
  const rule = draftRule(p.rule);
  if (!correctionTargets.includes(p.choice) || !rule
    || !/^correction-[a-f0-9]{64}$/.test(p.key) || p.runs < 2 || p.citations.length < 2) return;
  const name = "rule-" + p.key.slice(-12);
  let file: string;
  let root: string | undefined;
  let text = "- " + rule;
  let existing = false;
  if (p.choice.startsWith("repo_")) {
    if (!p.repo) return;
    for (const { backend, threadId } of p.citations) {
      if (!isAppServerBackendKind(backend)) return;
      const directory = host.getCachedThreadSummary({ backend, threadId })?.linkedDirectories[0]?.path;
      if (!directory || (root && directory !== root)) return;
      root = directory;
    }
    if (!root) return;
  }
  switch (p.choice) {
    case "repo_guidance":
      file = "AGENTS.md";
      existing = await inspect(root!, file) !== undefined;
      if (!await guidanceBudget(root!, Buffer.byteLength(text + "\n"), signal)) return;
      break;
    case "repo_doc": {
      const size = await inspect(root!, "AGENTS.md");
      if (!size || size > 24576) return;
      const guidance = await readFile(path.join(root!, "AGENTS.md"), "utf8");
      const links = [...guidance.matchAll(/\]\((docs\/[a-z0-9-]+\.md)\)/g)];
      const words = new Set(rule.toLowerCase().split(/\W+/));
      const linked = links.find(match => match[1]!.slice(5, -3).split("-").some(word => words.has(word)))?.[1];
      if (!linked || !safeTarget(linked) || await inspect(root!, linked) === undefined) return;
      file = linked;
      existing = true;
      break;
    }
    case "agent_instructions": {
      const agent = await host.getThreadAgentMetadata(actor);
      if (!agent || agent.instructionsDelivery === "workspace-file") return;
      file = "agent.instructions";
      existing = true;
      break;
    }
    case "prompt_template":
      root = resolvePwragentRoot();
      file = "prompts/" + name + ".md";
      text = rule;
      break;
    default: {
      const dir = p.choice === "repo_skill" ? ".agents" : p.choice === "claude_skill" ? "~/.claude" : "~/.agents";
      root ??= homedir();
      file = dir + "/skills/" + name + "/SKILL.md";
      text = ["---", "name: " + name, "description: " + JSON.stringify("Use when following this rule. " + rule),
        "---", "", rule].join("\n");
      if (!await validSkill(text, name)) return;
    }
  }
  if (!safeTarget(file) || sensitive(text)) return;
  if (!existing && await inspect(root!, file.replace(/^~\//, "")) !== undefined) return;
  const lines = text.split("\n");
  const patch = ["--- " + (existing ? "a/" + file : "/dev/null"), "+++ b/" + file,
    "@@ -0,0 +1," + lines.length + " @@", ...lines.map(line => "+" + line)].join("\n");
  const citations = p.citations.slice(0, 2).map(c => c.backend + "/" + c.threadId).join(", ");
  const detail = [
    [p.runs + " corrections in 7 days", p.reruns && p.reruns + (p.reruns === 1 ? " retry" : " retries"),
      p.declined && p.declined + (p.declined === 1 ? " declined finding" : " declined findings")].filter(Boolean).join(" · "),
    "Threads " + citations, "Review only. Apply manually and mark Done to record adoption, or dismiss.", "", patch,
  ].join("\n");
  if (detail.length > THREAD_TODO_DETAIL_MAX_LENGTH) return;
  const title = "Review " + p.choice.replaceAll("_", " ") + " · " + p.runs + " corrections";
  return { title, detail, key: p.key, action: null };
}

export async function correctionCards(output: unknown, host: DesktopBackendRegistry, actor: WorkflowActor, signal: AbortSignal) {
  const { proposals } = workflowObject(output);
  const cards = [];
  if (Array.isArray(proposals)) {
    for (const proposal of proposals) {
      if (proposal.source !== "correction") continue;
      signal.throwIfAborted();
      const card = await preview(proposal, host, actor, signal).catch(() => undefined);
      if (card) cards.push(card);
    }
  }
  return cards;
}
