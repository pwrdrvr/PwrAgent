import fc from "fast-check";
import { expect, it } from "vitest";
import { permitsScriptTool } from "@pwragent/owner-core/script-runtime";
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
      expect(scriptRequestAllowed("default", "call_mcp_tool", { connectionId, toolName }, profile))
        .toBe(connectionId === "source" && toolName === "read");
    }
  }
});

it("accepts the same gateway aliases as an automation and rejects ambiguous names", () => {
  const servers = [{ name: "registered", connectionId: "id", aliases: ["id", "parent", "Gateway", "gateway"] }];
  const args = { connectionId: "id", toolName: "read" };
  for (const alias of ["registered", "parent", "Gateway", "gateway", "id"]) {
    const profile = { mcpAllowlist: [alias], toolAllowlist: ["mcp__" + alias + "__read"] };
    expect(scriptRequestAllowed("default", "call_mcp_tool", args, profile, servers)).toBe(true);
    expect(scriptRequestAllowed("default", "call_mcp_tool", { ...args, toolName: "write" }, profile, servers)).toBe(false);
  }
  const ambiguous = [...servers, { name: "other", connectionId: "second", aliases: ["Gateway"] }];
  expect(scriptRequestAllowed("default", "call_mcp_tool", args, { mcpAllowlist: ["Gateway"] }, ambiguous)).toBe(false);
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
  expect(scriptRequestAllowed("default", "call_mcp_tool", args, profile, servers)).toBe(true);
  expect(reads).toBeLessThanOrEqual(2 * servers.length + 1);
  // A later request sees a newly ambiguous display name, even if the
  // previous call was allowed and the requested connection still exists.
  servers.push({ name: "another", connectionId: "new", aliases: ["display-23"] });
  expect(scriptRequestAllowed("default", "call_mcp_tool", args, profile, servers)).toBe(false);
});
