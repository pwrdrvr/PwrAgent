import fc from "fast-check";
import type { CanUseTool, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { resolveCodexNativeSubAgentRequestOwner } from "../app-server/codex-native-subagents";
import { createClaudePermissionHandler } from "../claude/claude-permissions";
import { ClaudeTaskTracker } from "../claude/claude-tasks";

/** The obvious version: follow links, giving up after visiting every node once. */
function walkOracle(threadId: string, parents: ReadonlyMap<string, string>): string | undefined {
  if (!parents.has(threadId)) return undefined;
  const seen = new Set<string>([threadId]);
  let current = parents.get(threadId)!;
  while (parents.has(current)) {
    if (seen.has(current)) return undefined;
    seen.add(current);
    current = parents.get(current)!;
  }
  return seen.has(current) ? undefined : current;
}

describe("resolveCodexNativeSubAgentRequestOwner", () => {
  it("returns the thread at the top of the worker chain, never a worker, and nothing for a cycle", () => {
    const node = fc.constantFrom<string>("a", "b", "c", "d", "e", "root");
    fc.assert(fc.property(
      fc.array(fc.tuple(node, node), { maxLength: 8 }),
      node,
      (links, start) => {
        const parents = new Map(links);
        const owner = resolveCodexNativeSubAgentRequestOwner(start, parents);
        expect(owner).toBe(walkOracle(start, parents));
        // The owner has no parent link of its own: it is a visible thread.
        if (owner !== undefined) {
          expect(parents.has(owner)).toBe(false);
          expect(owner).not.toBe(start);
        }
      },
    ));
  });

  it.each([
    ["a direct worker", [["w", "root"]], "w", "root"],
    ["a nested worker", [["w2", "w1"], ["w1", "root"]], "w2", "root"],
    ["a thread that is not a worker", [["w", "root"]], "root", undefined],
    ["a self link", [["w", "w"]], "w", undefined],
    ["a cycle above the worker", [["w", "a"], ["a", "b"], ["b", "a"]], "w", undefined],
  ] as const)("resolves %s", (_name, links, start, expected) => {
    expect(resolveCodexNativeSubAgentRequestOwner(start, new Map(links))).toBe(expected);
  });
});

describe("Claude sub-agent approvals name the sub-agent", () => {
  const context = (agentID?: string): Parameters<CanUseTool>[2] => ({
    signal: new AbortController().signal,
    toolUseID: "tool-1",
    requestId: "sdk-1",
    ...(agentID ? { agentID } : {}),
  });

  function handlerWith(tasks: ClaudeTaskTracker) {
    const asked: AppServerPendingRequestNotification[] = [];
    const handler = createClaudePermissionHandler({
      threadId: "claude-thread",
      turnId: () => "turn-1",
      describeSubAgent: (agentId) => tasks.describeSubAgent(agentId),
      request: async (request) => {
        // What Federation and IPC carry: JSON, nothing else.
        asked.push(JSON.parse(JSON.stringify(request)) as AppServerPendingRequestNotification);
        return { decision: "decline" };
      },
      cancelRequest: async () => {},
    });
    return { asked, handler };
  }

  it("carries the sub-agent's task and type on a request it raised", async () => {
    const tasks = new ClaudeTaskTracker(() => 1);
    tasks.apply({
      type: "system", subtype: "task_started", task_id: "agent-7", tool_use_id: "agent-call",
      task_type: "local_agent", subagent_type: "Explore", description: "Survey the API surface",
    } as unknown as SDKMessage);
    const { asked, handler } = handlerWith(tasks);
    await handler("Bash", { command: "rg -n export" }, context("agent-7"));
    expect(asked[0]?.params.subAgent).toEqual({ kind: "claude", label: "Survey the API surface", role: "Explore" });
  });

  it("marks an unknown sub-agent without naming it, and leaves the session's own request unmarked", async () => {
    const { asked, handler } = handlerWith(new ClaudeTaskTracker(() => 1));
    await handler("Bash", { command: "ls" }, context("agent-unknown"));
    await handler("Bash", { command: "ls" }, context());
    expect(asked[0]?.params.subAgent).toEqual({ kind: "claude" });
    expect(asked[1]?.params).not.toHaveProperty("subAgent");
  });
});
