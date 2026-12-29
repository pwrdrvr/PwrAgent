import { expect, it, vi } from "vitest";
import { buildPwrAgentFactoryToolDefinitions } from "../agent-tools/pwragent-factory-agent-tools";

const reader = "read_factory_portfolio";
const manager = "manage_factory_portfolio";
const context = { backend: "codex", threadId: "operator", turnId: "plan", transport: "mcp" } as const;

it("exposes a read-only plan and rejects mutations or implicit project scope before the handler", async () => {
  const handler = vi.fn();
  const tools = new Map(buildPwrAgentFactoryToolDefinitions(handler).map(tool => [String(tool.name), tool]));
  expect(tools.get(reader)?.annotations?.readOnlyHint).toBe(true);
  expect(tools.get(manager)?.annotations?.readOnlyHint).toBe(false);
  for (const [name, args] of [
    [reader, { action: "start", name: "rust" }],
    [manager, { action: "advance", name: "rust", effortId: "v1", expectedPlanDigest: "a".repeat(64) }],
    [reader, { action: "preview", name: "rust", effortId: "v1", steps: [{ title: "Build" }] }],
    [manager, { action: "save", name: "rust", expectedRevision: 0, defaults: { coordinate: true, dreaming: false },
      members: [{ projectKey: "directory:/a", spendUsd: 99 }] }],
  ] as const) {
    expect(await tools.get(name)!.dispatch(args, context)).toMatchObject({ ok: false, code: "invalid_arguments" });
  }
  expect(handler).not.toHaveBeenCalled();
});
