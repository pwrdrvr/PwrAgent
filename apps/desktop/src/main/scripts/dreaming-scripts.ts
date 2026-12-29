import { correctionTargets } from "@pwragent/shared/dreaming-corrections";
import { defineScript, scriptRevision } from "@pwragent/owner-core/script-registry";

// Keep the pre-scope entry point executable only for schedules pinned to its exact manifest.
const previous = defineScript({
  slug: "dreaming", name: "Dreaming",
  description: "Schedule this script in Automations to scan for recurring spend and propose changes for review.",
  capabilities: { tools: ["workflow_trigger"] },
}, `export default async function(ctx) {
    return await ctx.tools.workflow_trigger({ slug: "dreaming" });
  }`);
export const previousDreamingSchedule = {
  ...previous, scope: "builtin" as const, revision: scriptRevision(previous.manifest),
};

export const dreamingScripts = [
  defineScript({
    slug: "dreaming", name: "Dreaming",
    description: "Schedule this script in Automations to scan for recurring spend and propose changes for review.",
    capabilities: { tools: ["workflow_trigger"] },
  }, `export default async function(ctx) {
    const input = {};
    for (const key of ["projectKey", "targetProjectKey"]) {
      if (Object.hasOwn(ctx.input, key)) input[key] = ctx.input[key];
    }
    return await ctx.tools.workflow_trigger({ slug: "dreaming", input });
  }`),
  defineScript({
    slug: "dreaming-scan", name: "Find recurring spend",
    description: "Rank repeated corrections and work from the past seven days.",
  }, `export default function(ctx) {
    const inputs = ctx.input.signals.filter(s => s.runs >= 2 && (s.source === "correction"
      ? s.citations.length >= 2 : s.micros >= 500000 || s.tokens >= 20000)).slice(0, 8);
    return { inputs, count: inputs.length };
  }`),
  defineScript({
    slug: "dreaming-select", name: "Select optimization drafts",
    description: "Pair successful classifications with their original counters. Ignore unrecognized answers.",
  }, `export default function(ctx) {
    const { inputs, results } = ctx.input;
    const proposals = [];
    for (const [index, row] of results.entries()) {
      if (!row.ok || row.index !== index || !inputs[index]) continue;
      const choice = row.answers?.[0]?.choice;
      const allowed = inputs[index].source === "correction" ? ${JSON.stringify(correctionTargets)}
        : ["script_candidate", "routing_rule_candidate", "workflow_patch_candidate"];
      if (allowed.includes(choice)) {
        proposals.push({ ...inputs[index], choice });
      }
    }
    return { proposals };
  }`),
];
