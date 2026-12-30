import { THREAD_EXECUTION_MODES_BY_ACCESS as modes } from "@pwragent/shared/thread-execution-mode";
import { expect, it } from "vitest";
import { allowsAgentTurnPermissions } from "../federation/pwf3-full-access";

it("keeps raw Codex settings within the explicit access of a thread agent", () => {
  const sourceThread = { backend: "codex", threadId: "source" };
  const agent = { kind: "agent", sourceThread };
  const callers = [agent, undefined, { kind: "agent" }, { kind: "automation", sourceThread }, { kind: "sub-agent", sourceThread }];
  const granular = { granular: {
    sandbox_approval: true, rules: true, skill_approval: true, request_permissions: true, mcp_elicitations: true,
  } };
  for (const backend of ["codex", "claude"]) {
    for (const messageOrigin of callers) {
      for (const executionMode of [undefined, ...modes]) {
        const full = executionMode === "full-access";
        for (const [approvalPolicy, approvalAllowed] of [
          [undefined, true], ["on-request", true], ["untrusted", true], ["never", full], ["on-failure", full],
          ["unknown", false], [granular, false],
        ] as const) {
          for (const [sandbox, sandboxAllowed] of [
            [undefined, true], ["read-only", true], ["workspace-write", true], ["danger-full-access", full], ["unknown", false],
          ] as const) {
            const turn = { messageOrigin, executionMode, approvalPolicy, sandbox };
            const expected = (approvalPolicy === undefined && sandbox === undefined)
              || (backend === "codex" && messageOrigin === agent && approvalAllowed && sandboxAllowed);
            expect(allowsAgentTurnPermissions(backend, turn), JSON.stringify({ backend, turn })).toBe(expected);
          }
        }
      }
    }
  }
});
