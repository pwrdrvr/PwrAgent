import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { ASSIGNED_AGENT_SLUG_PATTERN, type AssignedAgent, type TaskThread } from "@pwragent/shared/assigned-agents";
import { readDocument, writeDocument } from "../app-server/agent-memory-store";
import { memoryDirectory, memorySegment } from "../app-server/scoped-memory-store";
import { resolveActiveProfilePath } from "../profile";

const hash = (key: string) => createHash("sha256").update(key).digest("hex");
const filename = (ref: TaskThread) => hash(JSON.stringify([ref.backend, ref.threadId])) + ".json";
const validSlug = new RegExp(ASSIGNED_AGENT_SLUG_PATTERN);

// A display name or a model-supplied slug never establishes membership.
// Persist only the owner's binding so isolated runs and restarted Leads can
// resolve the same role without modifying their thread notes or the database.
export class AssignedMemory {
  constructor(private readonly root = resolveActiveProfilePath("state")) {}

  async bind(ref: TaskThread, agent: AssignedAgent) {
    const directory = await memoryDirectory(this.root, ["memory-assignments"], true);
    if (!directory) throw Error("Cannot record memory assignment.");
    const file = path.join(directory, filename(ref));
    const data = JSON.stringify({ id: agent.id, slug: agent.slug, projectKey: agent.projectKey });
    if ((await readDocument(file, 16384)).content !== data) await writeDocument(file, data);
  }

  async purge(ref: TaskThread, assertOwner: () => void) {
    const directory = await memoryDirectory(this.root, ["memory-assignments"], false);
    if (!directory) return;
    const file = path.join(directory, filename(ref));
    if (!(await readDocument(file, 16384)).exists) return;
    assertOwner();
    await rm(file, { force: true });
  }

  async scopes(ref: TaskThread, projectKey: string | undefined,
    lookup: (slug: string, projectKey?: string) => AssignedAgent | undefined) {
    const project = projectKey ? hash(projectKey) : undefined;
    const directory = await memoryDirectory(this.root, ["memory-assignments"], false);
    const data = directory && (await readDocument(path.join(directory, filename(ref)), 16384)).content;
    if (!data) return { project };
    const binding = JSON.parse(data) as Pick<AssignedAgent, "id" | "slug" | "projectKey">;
    if (typeof binding.slug !== "string" || !validSlug.test(binding.slug)) throw Error("Invalid assigned role slug.");
    const agent = lookup(binding.slug, binding.projectKey);
    if (!agent || agent.id !== binding.id || agent.projectKey !== binding.projectKey
      || (agent.projectKey && agent.projectKey !== projectKey)
      || (agent.mode === "singleton" && (agent.activeSingletonThreadRef?.threadId !== ref.threadId
        || agent.activeSingletonThreadRef.backend !== ref.backend))
      || (agent.toolAllowlist && !agent.toolAllowlist.includes("agent_memory"))) return {};
    // PWR-787 allows equal slugs in different projects and case variants.
    // Qualify with the immutable definition id, even on case-folding disks.
    return { role: memorySegment(agent.slug + "-" + hash(agent.id).slice(0, 32)), project };
  }
}
