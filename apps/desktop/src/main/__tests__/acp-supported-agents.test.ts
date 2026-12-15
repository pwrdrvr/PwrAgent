import path from "node:path";
import os from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { AcpAgentClient } from "../acp/acp-client";
import { isBannedAcpRegistryId } from "../acp/acp-agent-allowlist";
import { ACP_LOCAL_AGENT_STRATEGIES } from "../acp/acp-local-strategies";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpSessionStore } from "../storage/acp-session-store";
import { createAcpPromptSettlement } from "./fixtures/acp-prompt-settlement";
import { openInMemoryStateDb } from "./sqlite-test-utils";

// The ACP agents PwrAgent supports, one per key of the settings contract's
// `acpAgents`. The record type makes this list fail typecheck when the
// contract gains or loses an agent; the test below makes it fail when the
// local strategy catalog does.
const CONTRACT_ACP_AGENTS: Record<keyof DesktopSettingsSnapshot["acpAgents"], true> = {
  antigravity: true,
  gemini: true,
  grok: true,
  kimi: true,
  opencode: true,
  qwen: true,
};

const fallbackRoutes = ["gemini", "grok", "kimi", "opencode", "qwen"] as const;

describe("supported ACP agents", () => {
  it("uses the same local agents for discovery and the settings contract", () => {
    const strategies = ACP_LOCAL_AGENT_STRATEGIES
      .map((strategy) => strategy.id)
      .filter((id) => !isBannedAcpRegistryId(id))
      .sort();
    expect(strategies).toEqual(Object.keys(CONTRACT_ACP_AGENTS).sort());
    expect(["antigravity", ...fallbackRoutes].sort()).toEqual(strategies);
  });

  it.each([
    ["resume", false, true],
    ["load", true, false],
    ["load", true, true],
  ] as const)("Antigravity %s restores orientation once (outline %s to %s)", async (method, before, after) => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const settlement = createAcpPromptSettlement();
    const connect = async (outline: boolean) => {
      const orientation = "PwrAgent capabilities. handoff_task" + (outline ? " file_outline" : "");
      const transport = new FakeAcpAgentTransport({
        initialize: { protocolVersion: 1, agentCapabilities: {
          loadSession: true, sessionCapabilities: { resume: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        } },
      });
      const request = transport.request.bind(transport);
      vi.spyOn(transport, "request").mockImplementation(async (name, params, timeout) => {
        const reply = await request(name, params, timeout);
        if (name !== "session/prompt") return reply;
        transport.emitSessionUpdate(String(params?.sessionId), {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" },
        });
        return { stopReason: "end_turn" };
      });
      const client = new AcpAgentClient({
        backendId: "acp:antigravity", store, transport, ...settlement.callbacks,
        mcpServers: () => ({ servers: [], readCapabilityOrientation: async () => orientation }),
      });
      await client.initialize();
      return { client, transport, orientation };
    };
    let connection = await connect(before);
    try {
      const { sessionId } = await connection.client.startSession({ cwd: os.tmpdir(), executionMode: "default" });
      const prompt = () => settlement.finish(connection.client, { sessionId, prompt: "OK", agentInstructions: "persona" });
      await prompt();
      const frames = (name: string) => connection.transport.requests.filter(r => r.method === name).map(r => JSON.stringify(r.params));
      expect(frames("session/new")[0]).toContain(connection.orientation);
      expect(frames("session/prompt")[0]).not.toContain(connection.orientation);
      await connection.client.dispose();
      connection = await connect(after);
      await connection.client.ensureSession(store.getSession("acp:antigravity", sessionId)!, { preferResume: method === "resume", suppressTranscriptReplay: true });
      expect(frames("session/" + method)).toHaveLength(1);
      await prompt();
      await prompt();
      const [first, second] = frames("session/prompt");
      expect(first).toContain(connection.orientation);
      expect(first?.includes("file_outline")).toBe(after);
      expect(first).not.toContain("persona");
      expect(second).not.toContain(connection.orientation);
    } finally {
      await connection.client.dispose();
      db.close();
    }
  });

  it.each(fallbackRoutes)("%s scopes ACP new, prompt and load to their own workspace (protocol contract)", async (route) => {
    const backendId = `acp:${route}` as const;
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const settlement = createAcpPromptSettlement();
    const workspaces = new Map([
      ["orchard", path.join(os.tmpdir(), "acp-fixture-orchard")],
      ["garden", path.join(os.tmpdir(), "acp-fixture-garden")],
      ["scratch", path.join(os.tmpdir(), "acp-fixture-scratch")],
    ]);
    const orientation = "PwrAgent capabilities. Discover handoff_task and create_monitor_delegation with read_tool_guide.";
    const connect = async () => {
      const transport = new FakeAcpAgentTransport({
        initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      });
      const request = transport.request.bind(transport);
      vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
        const reply = await request(method, params, timeout);
        if (method === "session/new") return { sessionId: path.basename(String(params?.cwd)) };
        if (method === "session/prompt") {
          transport.emitSessionUpdate(String(params?.sessionId), {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" },
          });
          return { stopReason: "end_turn" };
        }
        return reply;
      });
      const client = new AcpAgentClient({
        backendId, store, transport, ...settlement.callbacks,
        mcpServers: () => ({ servers: [], readCapabilityOrientation: async () => orientation }),
      });
      await client.initialize();
      return { client, transport };
    };
    let connection = await connect();
    try {
      const sessions = await Promise.all([...workspaces].map(async ([name, cwd]) =>
        ({ name, cwd, ...(await connection.client.startSession({ cwd, executionMode: "default" })) })));
      expect(connection.transport.requests.filter(({ method }) => method === "session/new").map(({ params }) => params?.cwd).sort())
        .toEqual([...workspaces.values()].sort());
      const prompt = async (name: string, sessionId: string) => await settlement.finish(connection.client, {
        sessionId, prompt: "Reply OK", agentInstructions: `fixture-${name}-persona`,
      });
      await Promise.all(sessions.map(({ name, sessionId }) => prompt(name, sessionId)));
      for (const { name, sessionId } of sessions) {
        const wire = JSON.stringify(connection.transport.requests.find(({ method, params }) =>
          method === "session/prompt" && params?.sessionId === sessionId)?.params);
        expect(wire).toContain(orientation);
        for (const candidate of workspaces.keys()) {
          expect(wire.includes(`fixture-${candidate}-persona`)).toBe(candidate === name);
        }
      }
      await connection.client.dispose();
      connection = await connect();
      await Promise.all(sessions.map(async ({ name, sessionId }) => {
        await connection.client.ensureSession(store.getSession(backendId, sessionId)!);
        await prompt(name, sessionId);
      }));
      for (const { cwd, sessionId } of sessions) {
        expect(connection.transport.requests.find(({ method, params }) =>
          method === "session/load" && params?.sessionId === sessionId)?.params?.cwd).toBe(cwd);
        expect(connection.transport.requests.find(({ method, params }) =>
          method === "session/prompt" && params?.sessionId === sessionId)?.params?.prompt)
          .toEqual([{ type: "text", text: "Reply OK" }]);
      }
    } finally {
      await connection.client.dispose();
      db.close();
    }
  });
});
