// Prints MCP arguments only. Use a fresh private Agent and a unique slug.
// Publish "script" first. Pass its exact returned revision to the next calls.
// No network, application, profile or workspace access.
const [operation, slug, revision] = process.argv.slice(2);
if (!/^[a-z][a-z0-9-]{0,39}$/.test(slug ?? "")) throw new Error("Expected a short disposable slug");
if (!["script", "graph", "patch", "run"].includes(operation)) throw new Error("Choose script, graph, patch or run");
if (["graph", "patch"].includes(operation) && !/^[a-f0-9]{64}$/.test(revision ?? "")) throw new Error("Expected script revision");

const source = `export default async function(ctx) {
  const action = ctx.input.action;
  if (action === "broken") throw new Error("recoverable fixture failure");
  if (action === "reset" || action === "repair") {
    await ctx.kv.set("fixed", action === "repair");
    return { ok: true };
  }
  return { approved: !ctx.input.force && (await ctx.kv.get("fixed")) === true };
}`;
const script = { slug: slug + "-check", scope: "agent", capabilities: { kv: true }, source };
const action = { type: "script", slug: script.slug, pin: { revision, scope: "agent" } };
const timeoutMs = 30000;
const checks = Array.from({ length: 100 }, (_, i) => ({
  id: "check-" + i, type: "match", path: "input.number", op: "gt", value: 0, timeoutMs,
}));
const review = { ...action, id: "review", alias: "verdict", args: { action: "review", force: false }, timeoutMs };
const graph = {
  id: slug, slug, version: 1, limits: { maxIterations: 1, maxStepsPerRun: 140 },
  inputs: { number: "number", checks: "array" },
  setup: { label: { type: "string", label: "Inspection label", default: "initial" } },
  nodes: [
    { id: "probes", type: "foreach", items: "input.checks", failure: "collect", concurrency: 1, timeoutMs,
      action: { ...action, args: { action: "$item", label: "$setup.label" } } },
    ...checks,
    review,
    { id: "choose", type: "match", op: "eq", path: "aliases.verdict.approved", value: true, timeoutMs },
    { ...action, id: "repair", args: { action: "repair", approved: { $ref: "aliases.verdict.approved", type: "boolean" } }, timeoutMs },
    { id: "continue", type: "wait", when: "timer", delayMs: 2000, timeoutMs },
    { id: "confirm", type: "approval", message: "Run the fixture review again?", timeoutMs: 1800000 },
  ],
  edges: [
    ...["ok", "partial"].map(port => ({ from: "probes", port, to: checks[0].id })),
    ...checks.flatMap(({ id }, i) => [
      { from: id, port: "true", to: checks[i + 1]?.id ?? "review" },
      { from: id, port: "false", exit: "invalid" },
    ]),
    { from: "review", port: "ok", to: "choose" },
    { from: "choose", port: "true", exit: "verified" },
    { from: "choose", port: "false", to: "repair" },
    { from: "repair", port: "ok", to: "continue" },
    { from: "continue", port: "ok", to: "confirm" },
    { from: "confirm", port: "approved", to: "review" },
    { from: "confirm", port: "rejected", exit: "stopped" },
  ],
};
const patch = { slug, version: 1, node: { ...review, args: { action: "review", force: true } } };
const run = { slug, input: { number: 8, checks: ["reset", "broken"] } };
console.log(JSON.stringify({ script, graph: { graph }, patch, run }[operation]));
