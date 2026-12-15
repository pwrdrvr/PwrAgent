import { defineScript } from "@pwragent/owner-core/script-registry";

export const builtinScripts = [
  defineScript({
    slug: "pr-preflight-check", name: "PR preflight check",
    description: "Read cached forge observations for an optional url. Skip unchanged PRs.",
    capabilities: { tools: ["get_forge_status"], kv: true },
  }, `export default async function(ctx) {
    const { observations, error } = await ctx.tools.get_forge_status({ url: ctx.input.url });
    if (error) throw Error(error.message);
    const prs = observations.map(item => item.pr);
    const cursor = JSON.stringify(prs);
    if (cursor === await ctx.kv.get("head")) return { status: "no_op" };
    await ctx.kv.set("head", cursor);
    return { prs };
  }`),
  defineScript({
    slug: "ci-failure-classifier", name: "CI failure classifier",
    description: "Classify failures with a registered decisionId. Supply failures and a unique attemptId.",
    capabilities: { decisions: true, kv: true },
  }, `export default async function(ctx) {
    const { attemptId, decisionId, failures } = ctx.input;
    if (!attemptId || !Array.isArray(failures)) throw Error("Expected attemptId and failures");
    if (!failures.length || attemptId === await ctx.kv.get("attempt")) return { status: "no_op" };
    const result = failures.length === 1
      ? await ctx.decisions.invoke(decisionId, failures[0])
      : await ctx.decisions.invokeBatch(decisionId, failures);
    if (failures.length > 1 && (result.state !== "completed" || result.failed !== 0
      || result.pending !== 0 || result.succeeded !== failures.length)) {
      throw Error("Incomplete decision batch");
    }
    await ctx.kv.set("attempt", attemptId);
    return result;
  }`),
  defineScript({
    slug: "stale-todo-sweeper", name: "Stale to-do sweeper",
    description: "Report newly stale open cards older than days (default 14). Leave cards open.",
    capabilities: { tools: ["list_todos"], kv: true },
  }, `export default async function(ctx) {
    const { todos } = await ctx.tools.call("list_todos", { status: "open" });
    const cutoff = Date.now() - (ctx.input.days ?? 14) * 86400000;
    const stale = todos.filter(todo => Date.parse(todo.createdAt) < cutoff);
    const seen = new Set(await ctx.kv.get("ids") ?? []);
    const fresh = stale.filter(todo => !seen.has(todo.id));
    await ctx.kv.set("ids", stale.slice(-100).map(todo => todo.id));
    return fresh.length ? { stale: fresh.map(todo => todo.title) } : { status: "no_op" };
  }`),
];
