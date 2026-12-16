import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAN_APPROVAL_TEXT, planRevisionText } from "@pwragent/shared/plan-review-replies";
import { AcpAgentClient } from "../acp/acp-client";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpSessionStore } from "../storage/acp-session-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

// Rule: a Grok plan turn ends with the plan, like Claude's and Codex's. Its
// `_x.ai/exit_plan_mode` request is answered at once (no operator card), the
// plan Grok wrote to its session plan.md is drawn as a proposed plan, and the
// request is accepted only after the operator's approval reply.

let tempDir: string;
let workspaceDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "pwragent-grok-plan-"));
  workspaceDir = path.join(tempDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function startGrok() {
  const db = openInMemoryStateDb();
  const store = new AcpSessionStore(db);
  const transport = new FakeAcpAgentTransport();
  // Each prompt gets a short reply, so the turn completes as a real one does.
  const baseRequest = transport.request.bind(transport);
  vi.spyOn(transport, "request").mockImplementation(async (method, params, timeoutMs) => {
    if (method === "session/prompt") {
      transport.emitSessionUpdate(String(params?.sessionId), {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the plan." },
      });
      return { stopReason: "end_turn" };
    }
    return await baseRequest(method, params, timeoutMs);
  });
  const onRequest = vi.fn(async () => ({ decision: "accept" }));
  const client = new AcpAgentClient({
    backendId: "acp:grok",
    store,
    transport,
    onRequest,
  });
  await client.initialize();
  const session = await client.startSession({ cwd: workspaceDir, executionMode: "default" });
  const close = async () => {
    await client.dispose();
    db.close();
  };
  return { client, close, onRequest, session, transport };
}

const PLAN = "# Plan\n\nUpdate the example and run its tests.";
const PLAN_PATH = "/home/operator/.grok/sessions/%2Fwork/01a27f20/plan.md";

/** Grok's own events for a plan turn (Grok 1.0.92 capture): the plan file edit, then the exit call. */
function emitPlanTurnEvents(transport: FakeAcpAgentTransport, sessionId: string, toolCallId: string, plan: string): void {
  transport.emitSessionUpdate(sessionId, {
    sessionUpdate: "tool_call", toolCallId: `${toolCallId}-edit`, status: "completed",
    rawInput: { variant: "SearchReplace", file_path: PLAN_PATH, old_string: "", new_string: plan },
    _meta: { "x.ai/tool": { name: "search_replace" } },
  });
  transport.emitSessionUpdate(sessionId, {
    sessionUpdate: "tool_call", toolCallId, title: "exit_plan_mode", rawInput: {},
    _meta: { "x.ai/tool": { name: "exit_plan_mode", kind: "exit_plan" } },
  });
}

describe("Grok exit_plan_mode", () => {
  it("ends the turn without asking the operator and shows the plan Grok wrote", async () => {
    const { client, close, onRequest, session, transport } = await startGrok();
    await client.prompt({ sessionId: session.sessionId, prompt: "Plan the retry change." });
    emitPlanTurnEvents(transport, session.sessionId, "call-2", PLAN);

    const response = await transport.emitRequest("_x.ai/exit_plan_mode", {
      sessionId: session.sessionId,
      toolCallId: "call-2",
      planContent: PLAN,
    }, 21) as Record<string, unknown>;

    expect(response).toMatchObject({ outcome: "abandoned" });
    expect(response).not.toHaveProperty("approved");
    expect(String(response.feedback)).toMatch(/wait for their reply/);
    expect(onRequest).not.toHaveBeenCalled();
    const plans = client.readReplay(session.sessionId).entries.filter((entry) => entry.type === "plan");
    expect(plans).toEqual([expect.objectContaining({ markdown: PLAN, steps: [] })]);
    await close();
  });

  it("accepts the request once the operator's latest reply approves the plan", async () => {
    const { client, close, onRequest, session, transport } = await startGrok();
    await client.prompt({ sessionId: session.sessionId, prompt: PLAN_APPROVAL_TEXT });

    await expect(transport.emitRequest("_x.ai/exit_plan_mode", {
      sessionId: session.sessionId,
      toolCallId: "call-3",
      planContent: PLAN,
    }, 22)).resolves.toEqual({ outcome: "accepted", approved: true });
    expect(onRequest).not.toHaveBeenCalled();
    await close();
  });

  it("shows the revised plan after a revision request", async () => {
    const { client, close, session, transport } = await startGrok();
    await client.prompt({ sessionId: session.sessionId, prompt: planRevisionText("Keep the budget configurable.") });
    const revised = `${PLAN}\n\nThe retry budget is configurable.`;
    emitPlanTurnEvents(transport, session.sessionId, "call-4", revised);

    const response = await transport.emitRequest("x.ai/exit_plan_mode", {
      session_id: session.sessionId,
      tool_call_id: "call-4",
      planContent: revised,
    }, 23);

    expect(response).toMatchObject({ outcome: "abandoned" });
    expect(client.readReplay(session.sessionId).entries.filter((entry) => entry.type === "plan"))
      .toEqual([expect.objectContaining({ markdown: revised })]);
    await close();
  });
});
