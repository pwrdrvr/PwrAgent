import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { defineScript } from "@pwragent/owner-core/script-registry";
import { DEFAULT_FORGE_AGENT_TOOL_POLICY } from "@pwragent/shared/contracts/forge-agent-tools";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { runScript } from "../scripts/script-runner";

function catalogFixture() {
  const home = mkdtempSync(path.join(tmpdir(), "script-catalog-"));
  vi.stubEnv("PWRAGENT_HOME", home);
  const actor = { backend: "codex" as const, threadId: "author", turnId: "turn" };
  const forge = vi.fn(async () => ({ ok: true }));
  const policy = DEFAULT_FORGE_AGENT_TOOL_POLICY;
  let catalogs = resolveAgentToolCatalogs({
    forgeReadHandler: forge, forgeToolPolicy: { ...policy, access: { ...policy.access, read: "off" } },
  });
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => catalogs, resolveCallContext: () => actor, authorizeToolCall: () => null,
  });
  const caller = {
    project: "fixture", tool: server.callFromScript.bind(server, actor), decision: vi.fn(), prompt: vi.fn(),
  };
  const script = defineScript({
    slug: "catalog",
    capabilities: { tools: ["get_forge_status", "manage_thread_merge_holds", "get_ci_job", "get_forge_status_extra"] },
  }, `export default async function(ctx) {
    const outcomes = [];
    for (const name of ctx.input.names) {
      try { outcomes.push(await ctx.tools.call(name, {})); }
      catch (error) { outcomes.push(error.code); }
    }
    return outcomes;
  }`);
  const run = (...names: string[]) => runScript(script, { names }, caller);
  onTestFinished(async () => {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    run, forge,
    enableReads() { catalogs = resolveAgentToolCatalogs({ forgeReadHandler: forge }); },
  };
}

it("denies hidden and disabled operations without blocking a later authorized read", async () => {
  const { run, forge, enableReads } = catalogFixture();
  expect((await run("get_forge_status", "manage_thread_merge_holds")).result)
    .toEqual(["CAPABILITY_DENIED", "CAPABILITY_DENIED"]);
  expect(forge).not.toHaveBeenCalled();
  enableReads();
  expect((await run("get_forge_status")).result).toEqual([{ ok: true }]);
  expect(forge).toHaveBeenCalledOnce();
});

it("still quarantines a declared lookalike of a disabled operation", async () => {
  const { run, forge, enableReads } = catalogFixture();
  expect((await run("get_forge_status_extra")).error).toContain("UNKNOWN_OPERATION");
  enableReads();
  expect((await run("get_forge_status")).error).toContain("quarantined");
  expect(forge).not.toHaveBeenCalled();
});

it("counts real router argument errors and stops before the ninth call", async () => {
  const { run, forge, enableReads } = catalogFixture();
  enableReads();
  expect((await run("get_ci_job", "get_forge_status")).result).toEqual(["VALIDATION_ERROR", { ok: true }]);
  expect((await run(...Array(8).fill("get_ci_job"), "get_forge_status")).error).toContain("VALIDATION_LIMIT");
  expect((await run("get_forge_status")).error).toContain("quarantined");
  expect(forge).toHaveBeenCalledOnce();
});
