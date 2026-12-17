import { expect, it, vi } from "vitest";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";

const actor = { backend: "codex" as const, threadId: "owner", turnId: "turn" };
const signal = new AbortController().signal;

it("never dispatches parameters rejected by the live owner schema, even to a permissive handler", async () => {
  const invoke = vi.fn(async () => ({}));
  const catalogs = resolveAgentToolCatalogs({
    openAIDecisionsHandler: {
      invoke, register: vi.fn(), list: vi.fn(), update: vi.fn(), delete: vi.fn(),
      batchResults: vi.fn(), cancelBatch: vi.fn(),
    },
  });
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => catalogs, resolveCallContext: () => actor, authorizeToolCall: () => null,
  });
  for (const args of [
    { decisionId: "triage", inputs: [] },
    { decisionId: "triage", inputs: [false] },
    { decisionId: "triage", input: [{ type: "unknown" }] },
    { decisionId: "triage", input: {}, version: 0 },
    { decisionId: "triage", input: {}, typo: true },
    { definition: { provider: "missing" }, input: {} },
  ]) {
    await expect(server.callFromScript(actor, "decisions_invoke", args, signal))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  }
  expect(invoke).not.toHaveBeenCalled();
});

it("distinguishes a missing operation from a policy refusal", async () => {
  const catalogs = resolveAgentToolCatalogs({ forgeReadHandler: vi.fn() });
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => catalogs, resolveCallContext: () => actor, authorizeToolCall: () => "denied",
  });
  for (const [name, code] of [
    ["never_registered", "UNKNOWN_OPERATION"], ["get_forge_status", "CAPABILITY_DENIED"],
  ] as const) {
    await expect(server.callFromScript(actor, name, {}, signal)).rejects.toMatchObject({ code });
  }
});

it("uses the schema of the one bound registration and rejects ambiguity", async () => {
  const forge = vi.fn(async () => ({ observations: [] }));
  const catalog = resolveAgentToolCatalogs({ forgeReadHandler: forge }).find(c => c.id === "forge")!;
  const resolveCatalogs = vi.fn(() => [catalog]);
  const server = new AgentToolMcpServer({
    resolveCatalogs, resolveCallContext: () => actor, authorizeToolCall: () => null,
    discoverScriptTools: async (_, entries) => ({
      visible: new Set(entries.map(e => e.tool)), executionMode: "default",
    }),
  });
  await expect(server.callFromScript(actor, "get_forge_status", { refresh: true }, signal)).resolves.toEqual({ observations: [] });
  expect(resolveCatalogs).toHaveBeenCalledTimes(1);
  expect(forge).toHaveBeenCalledTimes(1);
  resolveCatalogs.mockReturnValue([catalog, catalog]);
  expect(await server.scriptCatalog(actor, ["get_forge_status"])).toMatchObject({ available: false });
  await expect(server.callFromScript(actor, "get_forge_status", {}, signal)).rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
  expect(forge).toHaveBeenCalledTimes(1);
});

it("applies the registered schema before any Forge handler receives a malformed request", async () => {
  const forge = vi.fn();
  const catalogs = resolveAgentToolCatalogs({ forgeReadHandler: forge });
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => catalogs, resolveCallContext: () => actor, authorizeToolCall: () => null,
  });
  for (const args of [
    {}, { jobId: 0 }, { jobId: "4" }, { jobId: 1, extra: true },
    { jobId: 1, repository: { provider: "unknown", host: "h", owner: "o", repo: "r" } },
  ]) {
    await expect(server.callFromScript(actor, "get_ci_job", args, signal)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  }
  expect(forge).not.toHaveBeenCalled();
});
