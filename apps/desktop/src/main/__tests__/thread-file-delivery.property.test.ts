import { expect, it, vi } from "vitest";
import { buildPwrAgentThreadOrchestrationToolRouter } from "../agent-tools/pwragent-thread-orchestration-agent-tools";
import { buildPwrAgentFederationToolRouter } from "../agent-tools/pwragent-federation-agent-tools";
import path from "node:path";

const target = { backend: "codex", threadId: "other", prompt: "Review" };
it.each([
  ["steer_thread", { ...target, requestId: "request" }],
  ["send_message_to_thread", target],
  ["handoff_task", { task: "Review" }],
  ["create_instance_thread", { instanceId: "local", projectKey: "project", input: "Review" }],
] as const)("%s preserves the entire file list or refuses the call", async (tool, args) => {
  const handler = vi.fn(async () => ({ ok: false as const, error: { code: "internal_error" as const, message: "fixture" } }));
  const router = tool === "create_instance_thread"
    ? buildPwrAgentFederationToolRouter(handler)
    : buildPwrAgentThreadOrchestrationToolRouter(handler);
  const send = (attachments: Array<Record<string, string>> | null) => router.handleDynamicToolCall({
    backend: "codex",
    call: { threadId: "caller", turnId: "turn", callId: "call", namespace: "pwragent", tool, arguments: { ...args, attachments } },
  });
  const files = ["big.py", "data.bin"].map((name) => ({ sourcePath: path.resolve(name) }));
  await send(files);
  expect(handler).toHaveBeenCalledWith(expect.objectContaining({ args: expect.objectContaining({ attachments: files }) }));
  handler.mockClear();
  for (const invalid of [[], null, [...files, { sourcePath: "relative" }], Array.from({ length: 9 }, () => files[0]!), [{ ...files[0], destination: "/tmp" }]]) {
    await send(invalid);
  }
  expect(handler).not.toHaveBeenCalled();
});
