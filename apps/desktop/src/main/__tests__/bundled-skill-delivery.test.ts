import { EventEmitter } from "node:events";
import os from "node:os";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { AcpAgentClient } from "../acp/acp-client";
import { AcpStdioJsonRpcTransport } from "../acp/acp-stdio-transport";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { agentToolSuccess, type AgentToolDefinition } from "../agent-tools/agent-tool-definition";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import {
  buildPwrAgentSkillListing,
  codexSkillIndex,
  PWRAGENT_NATIVE_SKILLS_LINE,
} from "../agent-tools/pwragent-workflow-skills";
import { AcpSessionStore } from "../storage/acp-session-store";
import { createAcpPromptSettlement } from "./fixtures/acp-prompt-settlement";
import { openInMemoryStateDb } from "./sqlite-test-utils";

// The skill index tells an agent PwrAgent's skills are installed only when its
// harness loaded them. Where they were written but not loaded, it lists where
// each SKILL.md is instead.

const SKILL_ROOT = "/fixture/pwragent/skills/sets/0/skills";
const LISTING = buildPwrAgentSkillListing(SKILL_ROOT);

function tool(name: string): AgentToolDefinition {
  return {
    namespace: "pwragent", name, description: "fixture", inputSchema: { type: "object" },
    dispatch: async () => agentToolSuccess({}),
  };
}

function skillServer() {
  return new AgentToolMcpServer({
    resolveCatalogs: () => [{ id: "thread_orchestration", router: new AgentToolRouter([tool("handoff_task"), tool("read_tool_guide")]) }],
    resolveCallContext: () => undefined,
    resolveBundledSkillRoot: async () => SKILL_ROOT,
  });
}

describe("bundled skill delivery reaches the agent's first prompt", () => {
  it.each([
    [true, "native"],
    [false, "listed"],
  ] as const)("an OpenCode process started with the skills=%s gets the %s index", async (loaded, expected) => {
    const server = skillServer();
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const settlement = createAcpPromptSettlement();
    const transport = Object.assign(new FakeAcpAgentTransport({
      initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    }), { pwragentSkillsLoaded: loaded });
    const request = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeout) => {
      const reply = await request(method, params, timeout);
      if (method !== "session/prompt") return reply;
      transport.emitSessionUpdate(String(params?.sessionId), {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" },
      });
      return { stopReason: "end_turn" };
    });
    const registration = await server.registerClient({ backend: "acp:opencode", threadId: "thread" });
    const client = new AcpAgentClient({
      backendId: "acp:opencode", store, transport, ...settlement.callbacks,
      mcpServers: () => ({ servers: [], readCapabilityOrientation: registration.readCapabilityOrientation }),
    });
    try {
      await client.initialize();
      const { sessionId } = await client.startSession({ cwd: os.tmpdir(), executionMode: "default" });
      await settlement.finish(client, { sessionId, prompt: "OK" });
      const prompt = JSON.stringify(transport.requests.find(({ method }) => method === "session/prompt")?.params);
      expect({ native: prompt.includes(JSON.stringify(PWRAGENT_NATIVE_SKILLS_LINE).slice(1, -1)), listed: prompt.includes("PwrAgent skills: when a description matches") })
        .toEqual({ native: expected === "native", listed: expected === "listed" });
    } finally {
      await client.dispose();
      await server.close();
      db.close();
    }
  });

  it.each([
    ["native", PWRAGENT_NATIVE_SKILLS_LINE],
    ["listed", LISTING],
    ["none", undefined],
  ] as const)("a Claude turn whose skills were %s gets that index", async (delivery, expected) => {
    const server = skillServer();
    try {
      const registration = await server.registerClient({ backend: "claude", threadId: "thread" });
      const orientation = await registration.readCapabilityOrientation?.({ skillDelivery: delivery });
      expect({
        native: orientation?.includes(PWRAGENT_NATIVE_SKILLS_LINE) ?? false,
        listed: orientation?.includes(LISTING) ?? false,
      }).toEqual({ native: expected === PWRAGENT_NATIVE_SKILLS_LINE, listed: expected === LISTING });
    } finally {
      await server.close();
    }
  });

  it("names Codex skills as loaded only when the App Server registered them", () => {
    expect(codexSkillIndex({ roots: [SKILL_ROOT], registered: true })).toBe(PWRAGENT_NATIVE_SKILLS_LINE);
    // A Codex without skills/extraRoots/set: the files exist, so list them.
    expect(codexSkillIndex({ roots: [SKILL_ROOT], registered: false })).toBe(LISTING);
    // Nothing was written: no index.
    expect(codexSkillIndex(undefined)).toBeUndefined();
    expect(codexSkillIndex({ roots: [], registered: false })).toBeUndefined();
  });
});

describe("an OpenCode process reports whether it started with the skills", () => {
  function fakeSpawn(capture: { env?: NodeJS.ProcessEnv }) {
    return (_command: string, _args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      capture.env = options.env;
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        pid: undefined as number | undefined, exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null, killed: false,
        kill: () => {
          child.killed = true;
          child.exitCode = 0;
          queueMicrotask(() => {
            child.emit("exit", 0, null);
            child.emit("close", 0, null);
          });
          return true;
        },
      });
      return child as unknown as ChildProcess;
    };
  }

  it.each([
    ["the skills are staged", {}, async () => [SKILL_ROOT], true],
    // The operator's own OPENCODE_CONFIG wins, so nothing is staged.
    ["the operator set OPENCODE_CONFIG", { OPENCODE_CONFIG: "/operator/opencode.json" }, async () => [SKILL_ROOT], false],
    ["the skills could not be written", {}, async () => { throw new Error("read-only root"); }, false],
  ] as const)("when %s", async (_label, baseEnv, resolveOpenCodeSkillRoots, loaded) => {
    const capture: { env?: NodeJS.ProcessEnv } = {};
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: {
        backendId: "acp:opencode", registryId: "opencode", distributionKind: "local",
        command: "/fake/opencode", args: ["acp"], env: {},
      },
      baseEnv: { ...baseEnv },
      resolveOpenCodeSkillRoots,
      spawn: fakeSpawn(capture),
    });
    try {
      await transport.connect();
      expect(transport.pwragentSkillsLoaded).toBe(loaded);
      const operatorConfig = (baseEnv as NodeJS.ProcessEnv).OPENCODE_CONFIG;
      if (operatorConfig) expect(capture.env?.OPENCODE_CONFIG).toBe(operatorConfig);
    } finally {
      await transport.close();
    }
  });
});
