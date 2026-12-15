import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { AcpAgentClient } from "../acp/acp-client";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpSessionStore } from "../storage/acp-session-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

// Grok's `_x.ai/exit_plan_mode` request reaches the transcript's plan card as
// an approval carrying the plan, and the card's answer goes back to Grok as
// `{ outcome, approved, feedback? }`. These pin both directions of that wire.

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

describe("Grok exit_plan_mode through the ACP client", () => {
  async function startGrok(onRequest: (request: AppServerPendingRequestNotification) => Promise<unknown>) {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transport = new FakeAcpAgentTransport();
    const client = new AcpAgentClient({ backendId: "acp:grok", store, transport, onRequest });
    await client.initialize();
    const session = await client.startSession({ cwd: workspaceDir, executionMode: "default" });
    return { client, db, session, transport };
  }

  it("hands the card the plan and returns Request changes' notes to Grok", async () => {
    const seen: AppServerPendingRequestNotification[] = [];
    const { client, db, session, transport } = await startGrok(async (request) => {
      seen.push(request);
      return { decision: "decline", feedback: "Keep the retry budget configurable." };
    });
    await expect(transport.emitRequest("_x.ai/exit_plan_mode", {
      sessionId: session.sessionId,
      plan: "## Retry uploads\n1. Add RetryPolicy",
    }, 21)).resolves.toEqual({
      outcome: "rejected",
      approved: false,
      feedback: "Keep the retry budget configurable.",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].params).toMatchObject({
      acpMethod: "_x.ai/exit_plan_mode",
      acpPlanMarkdown: "## Retry uploads\n1. Add RetryPolicy",
      requestId: "21",
    });
    await client.dispose();
    db.close();
  });

  it("approves without feedback", async () => {
    const { client, db, session, transport } = await startGrok(async () => ({ decision: "accept" }));
    await expect(transport.emitRequest("x.ai/exit_plan_mode", {
      session_id: session.sessionId,
      summary: "Ship it",
    }, 22)).resolves.toEqual({ outcome: "accepted", approved: true });
    await client.dispose();
    db.close();
  });

  it("omits the plan field when Grok sends none", async () => {
    const seen: AppServerPendingRequestNotification[] = [];
    const { client, db, session, transport } = await startGrok(async (request) => {
      seen.push(request);
      return { decision: "accept" };
    });
    await transport.emitRequest("_x.ai/exit_plan_mode", { sessionId: session.sessionId }, 23);
    expect(seen[0].params).not.toHaveProperty("acpPlanMarkdown");
    await client.dispose();
    db.close();
  });
});
