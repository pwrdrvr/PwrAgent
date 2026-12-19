import { defineScript } from "@pwragent/owner-core/script-registry";

export const memoryConsolidate = defineScript({
  slug: "memory-consolidate", name: "Consolidate shared memory",
  description: "Preview project or role memory cleanup. Set scope to role or project and supply the preview revision with dryRun false to apply.",
  capabilities: { tools: ["agent_memory"] },
}, `export default async function(ctx) {
  const { scope = "project", dryRun = true, revision } = ctx.input;
  if ((scope !== "role" && scope !== "project") || typeof dryRun !== "boolean") throw Error("Invalid scope or dryRun");
  const { memory } = await ctx.tools.agent_memory({ action: "consolidate", scope, dryRun, revision });
  if (!memory?.plan) throw Error("Memory consolidation unavailable");
  return { scope, revision: memory.revision, undoRevision: memory.undoRevision, ...memory.plan };
}`);
