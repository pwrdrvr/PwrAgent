import { defineScript } from "@pwragent/owner-core/script-registry";

export const dreamingScripts = [
  defineScript({
    slug: "dreaming", name: "Dreaming",
    description: "Schedule this script in Automations to scan for recurring spend and propose changes for review.",
    capabilities: { tools: ["workflow_trigger"] },
  }, `export default async function(ctx) {
    return await ctx.tools.workflow_trigger({ slug: "dreaming" });
  }`),
  defineScript({
    slug: "dreaming-scan", name: "Find recurring spend",
    description: "Rank repeated work from seven days of cost and token counters.",
  }, `export default function(ctx) {
    const inputs = ctx.input.signals.filter(s => s.runs >= 2 && (s.micros >= 500000 || s.tokens >= 20000))
      .sort((a, b) => b.micros - a.micros || b.tokens - a.tokens)
      .slice(0, 8);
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
      if (["script_candidate", "routing_rule_candidate", "workflow_patch_candidate"].includes(choice)) {
        proposals.push({ ...inputs[index], choice });
      }
    }
    return { proposals };
  }`),
];
