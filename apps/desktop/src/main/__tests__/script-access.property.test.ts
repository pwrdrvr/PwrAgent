import fc from "fast-check";
import { expect, it } from "vitest";
import { defineScript } from "@pwragent/owner-core/script-registry";
import { decisionArgs, permitsScriptTool, scriptPrompt } from "@pwragent/owner-core/script-runtime";
import { scriptRequestAllowed } from "../scripts/script-access";

it("intersects tool names and caller allowlists using exact membership", () => {
  fc.assert(fc.property(fc.string(), fc.array(fc.string()), fc.array(fc.string()), fc.boolean(), fc.boolean(),
    (candidate, declared, allowed, script, caller) => {
      if (script) declared.push(candidate);
      if (caller) allowed.push(candidate);
      const intersection = new Set(declared.filter((entry) => new Set(allowed).has(entry)));
      expect(permitsScriptTool(candidate, declared, allowed)).toBe(intersection.has(candidate));
    }));
});

it("checks every caller mode, requested mode and declaration pair", () => {
  const modes = ["default", "auto", "full-access"] as const;
  for (const mode of modes) {
    for (const executionMode of modes) {
      for (const declared of [false, true]) {
        for (const allowed of [false, true]) {
          const ok = permitsScriptTool("handoff_task", declared ? ["handoff_task"] : [], allowed ? ["handoff_task"] : [])
            && scriptRequestAllowed(mode, "handoff_task", { executionMode });
          expect(ok).toBe(declared && allowed && modes.indexOf(executionMode) <= modes.indexOf(mode));
        }
      }
    }
  }
});

it("rejects missing authority, raw overrides and out-of-scope gateway calls", () => {
  expect(scriptRequestAllowed(undefined, "handoff_task", {})).toBe(false);
  expect(scriptRequestAllowed("default", "handoff_task", { sandbox: "danger-full-access" })).toBe(false);
  expect(scriptRequestAllowed("full-access", "handoff_task", { approvalPolicy: "never" }, { executionMode: "default" })).toBe(false);
  const profile = { mcpAllowlist: ["source"], toolAllowlist: ["call_mcp_tool", "read"] };
  for (const connectionId of ["source", "other"]) {
    for (const toolName of ["read", "mutate"]) {
      expect(scriptRequestAllowed("default", "call_mcp_tool", { connectionId, toolName }, profile,
        [{ name: "source", connectionId: "source" }], { tools: ["call_mcp_tool", "mcp__source__read"] }))
        .toBe(connectionId === "source" && toolName === "read");
    }
  }
});

it("accepts the same gateway aliases as an automation and rejects ambiguous names", () => {
  const servers = [{ name: "registered", connectionId: "id", aliases: ["id", "parent", "Gateway", "gateway"] }];
  const args = { connectionId: "id", toolName: "read" };
  for (const alias of ["registered", "parent", "Gateway", "gateway", "id"]) {
    const profile = { mcpAllowlist: [alias], toolAllowlist: ["mcp__" + alias + "__read"] };
    expect(scriptRequestAllowed("default", "call_mcp_tool", args, profile, servers, { tools: ["call_mcp_tool", "mcp__id__read"] })).toBe(true);
    expect(scriptRequestAllowed("default", "call_mcp_tool", { ...args, toolName: "write" }, profile, servers, { tools: ["call_mcp_tool", "mcp__id__read"] })).toBe(false);
  }
  const ambiguous = [...servers, { name: "other", connectionId: "second", aliases: ["Gateway"] }];
  expect(scriptRequestAllowed("default", "call_mcp_tool", args, { mcpAllowlist: ["Gateway"] }, ambiguous,
    { tools: ["call_mcp_tool", "mcp__id__read"] })).toBe(false);
});

it("resolves a live gateway inventory once per call, even with many selected aliases", () => {
  let reads = 0;
  const servers = Array.from({ length: 24 }, (_, i) => ({
    name: "server-" + i, connectionId: "id-" + i,
    get aliases() {
      reads++;
      return ["display-" + i, "display-" + i];
    },
  }));
  const profile = { mcpAllowlist: servers.map((_, i) => "display-" + i) };
  const args = { connectionId: "id-23", toolName: "read" };
  expect(scriptRequestAllowed("default", "call_mcp_tool", args, profile, servers, { tools: ["call_mcp_tool", "mcp__id-23__read"] })).toBe(true);
  expect(reads).toBeLessThanOrEqual(2 * servers.length + 1);
  // A later request sees a newly ambiguous display name, even if the
  // previous call was allowed and the requested connection still exists.
  servers.push({ name: "another", connectionId: "new", aliases: ["display-23"] });
  expect(scriptRequestAllowed("default", "call_mcp_tool", args, profile, servers, { tools: ["call_mcp_tool", "mcp__id-23__read"] })).toBe(false);
});

it("requires the exact connector grant in the declaration and every restricted role", () => {
  const args = { connectionId: "c", toolName: "read" };
  const server = { name: "server", connectionId: "c" };
  const gateway = "call_mcp_tool";
  const grant = "mcp__c__read";
  const lists = [[], ["*"], [gateway], [grant], [gateway, "mcp__d__read"], [gateway, grant]];
  for (const tools of lists) {
    for (const role of lists) {
      for (const selected of [true, false]) {
        const allowed = scriptRequestAllowed("auto", gateway, args, undefined, selected ? [server] : [], { tools }, role);
        expect(allowed).toBe(selected && [tools, role].every(list => list.includes(gateway) && list.includes(grant)));
      }
    }
  }
  for (const name of ["read_mcp_context", "search_mcp_tools", "call_pwragent_tool", "mcp__c__read"]) {
    expect(scriptRequestAllowed("full-access", name, args, undefined, [server], { tools: [name] })).toBe(false);
  }
});

it("accepts exact connector grants without opening a wildcard or host fallback", () => {
  const grant = (name: string) => defineScript({ slug: "grant", capabilities: { tools: [name] } }, "export default function() {}");
  expect(grant("mcp__selected-1__get_issue").manifest.capabilities.tools).toEqual(["mcp__selected-1__get_issue"]);
  for (const name of ["*", "call", "then", "constructor", "toString", "mcp__*__read", "mcp__id__*", "decisions_invoke"]) {
    expect(() => grant(name)).toThrow();
  }
});

it("rejects contradictory decision targets and invalid bounded prompt arguments", () => {
  for (const args of [
    {}, { decisionId: "id", definition: {}, input: 1 }, { decisionId: "id", input: 1, inputs: [2] },
    { decisionId: "id", input: "x", versoin: 2 },
  ]) {
    expect(() => decisionArgs("classify", args)).toThrow("VALIDATION_ERROR");
  }
  expect(scriptPrompt({ prompt: "ready" }).maxTokens).toBe(1024);
  for (const args of [{ maxTokens: 4097 }, { maxTokens: 0 }, { typo: true }]) {
    expect(() => scriptPrompt({ prompt: "ready", ...args })).toThrow("VALIDATION_ERROR");
  }
});

it("applies both access ceilings to script mutations of shared memory", () => {
  for (const mode of ["default", "auto", "full-access"] as const) {
    for (const executionMode of ["default", "auto", "full-access"] as const) {
      for (const scope of ["role", "project"]) {
        expect(scriptRequestAllowed(mode, "agent_memory", { scope, action: "recall" }, { executionMode })).toBe(true);
        expect(scriptRequestAllowed(mode, "agent_memory", { scope, action: "rollback" }, { executionMode }))
          .toBe(mode === "full-access" && executionMode === "full-access");
        for (const dryRun of [true, false]) {
          expect(scriptRequestAllowed(mode, "agent_memory", { scope, action: "consolidate", dryRun }, { executionMode }))
            .toBe(dryRun || (mode === "full-access" && executionMode === "full-access"));
        }
      }
    }
  }
});
