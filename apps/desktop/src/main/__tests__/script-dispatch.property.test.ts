import { expect, it, vi } from "vitest";
import { ScriptCursor } from "@pwragent/owner-core/script-runtime";
import type { ScriptRunRecord } from "@pwragent/shared/scripts";
import { scriptOperations, type ScriptOperation } from "../scripts/script-bridge";
import { scriptDispatch } from "../scripts/script-dispatch";

const inputs = {
  "scripts.run": { slug: "nested", revision: "a".repeat(64) },
  "tools.call": { name: "inspect", args: {} },
  "kv.digest": { value: 1 },
  "kv.get": { key: "k" },
  "kv.set": { key: "k", value: 1 },
  "kv.delete": { key: "k" },
  "decisions.classify": { decisionId: "id", input: "yes" },
  "decisions.invoke": { decisionId: "id", input: "yes" },
  "decisions.invokeBatch": { decisionId: "id", inputs: ["yes"] },
  "decisions.available": {},
  "agent.select": { selector: "demo" },
  "agent.prompt": { prompt: "yes" },
} satisfies Record<ScriptOperation, unknown>;

it("dispatches only the requested operation with a matching grant and valid object", async () => {
  for (const op of scriptOperations) {
    for (const allowed of [false, true]) {
      for (const valid of [false, true]) {
        const record: ScriptRunRecord = {
          runId: "id", slug: "script", version: 1, status: "failed", durationMs: 0,
          logs: [], toolCallCount: 0, agentPromptCount: 0, decisionCallCount: 0,
        };
        const caller = {
          nested: vi.fn(), project: "test", decisionsAvailable: vi.fn(), select: vi.fn(), tool: vi.fn(), decision: vi.fn(async () => ({})), prompt: vi.fn(),
        };
        const cursor = new ScriptCursor("test");
        const kv = vi.spyOn(cursor, "call");
        const dispatch = scriptDispatch({
          scripts: allowed, kv: allowed, decisions: allowed, agentPrompt: allowed, tools: allowed ? ["inspect", "routing_rule_test"] : [],
        }, caller, cursor, record, new AbortController().signal, Infinity);
        if (valid && allowed) await dispatch(op, inputs[op]);
        else expect(() => dispatch(op, valid ? inputs[op] : false)).toThrow(
          expect.objectContaining({ code: valid ? "CAPABILITY_DENIED" : "VALIDATION_ERROR" }),
        );
        const method = op === "decisions.classify" ? "decisions.invoke" : op;
        for (const [prefix, spy] of [
          ["scripts.run", caller.nested], ["tools.", caller.tool], ["decisions.available", caller.decisionsAvailable],
          ["decisions.invoke", caller.decision], ["agent.select", caller.select],
          ["agent.prompt", caller.prompt], ["kv.", kv],
        ] as const) {
          expect(spy).toHaveBeenCalledTimes(Number(valid && allowed && method.startsWith(prefix)));
        }
      }
    }
  }
});
