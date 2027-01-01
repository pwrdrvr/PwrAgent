import path from "node:path";
import { expect, it, vi } from "vitest";
import { createDesktopBackendRegistry } from "../../apps/desktop/src/main/app-server/backend-registry-wiring";
import { buildAgentToolStdioServer } from "../../apps/desktop/src/main/agent-tools/agent-tool-mcp-stdio";
import { ClaudeSessionStore } from "../../apps/desktop/src/main/claude/claude-session-store";
import { issueProviderDiscoveryPermit } from "../../apps/desktop/src/main/settings/provider-discovery-permit";
import { createOverlayStoreMock, emitStartedTurn, MockBackendClient, nonRepositoryCwd } from "../../apps/desktop/src/main/__tests__/helpers/backend-registry-fixture";
import { runClient } from "./client.mjs";

it("replays one Codex Code Mode handoff through the same registered MCP client", async () => {
  const home = process.env.HANDOFF_PROBE_HOME;
  const args = {
    task: "Inspect this isolated fixture", backend: "claude", model: "claude-opus-5-6[1m]", reasoningEffort: "high",
    workspaceMode: "same_workspace", groupingMode: "subthread", environment: "none", seedMode: "clean",
  };
  const key = "fixture-handoff-1";
  const keyed = { ...args, idempotencyKey: key };
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/start", "thread/list", "turn/start"] },
  });
  const store = new ClaudeSessionStore(path.join(home, "sessions"));
  const queries = [];
  const prompts = [];
  const allowPromptRead = Promise.withResolvers();
  const promptReceived = Promise.withResolvers();
  const registry = createDesktopBackendRegistry({
    codexClient, overlayStore: createOverlayStoreMock(), createScratchProjectDirectory: async () => nonRepositoryCwd,
    threadTitleGenerationService: null, pdfToolMcpServer: null,
    claudeBackendOptions: {
      store,
      getSessionInfo: async () => undefined,
      inspectInstallation: async () => ({ executable: "/fixture/claude", version: "2.1.330", authStatus: "signed-in" }),
      discoverModels: async () => [{ id: args.model, label: "Fixture", current: true, supportsReasoning: true, reasoningEfforts: ["high"] }],
      query: ({ options, prompt }) => {
        queries.push({ id: options.sessionId, cwd: options.cwd, model: options.model, effort: options.effort });
        async function* messages() {
          yield { type: "system", subtype: "init", session_id: options.sessionId };
          // The handoff can be acknowledged and replayed while the SDK is still processing init.
          await allowPromptRead.promise;
          for await (const input of prompt) {
            prompts.push(input);
            promptReceived.resolve();
            yield { type: "result", subtype: "success", is_error: false, user_message_uuid: input.uuid, result: "Done" };
          }
        }
        return Object.assign(messages(), {
          initializationResult: async () => ({ mcp_servers_applied: true }),
          close: vi.fn(), accountInfo: vi.fn(), setPermissionMode: vi.fn(),
        });
      },
    },
  });
  try {
    await registry.listBackends({ refreshModels: "claude" }, issueProviderDiscoveryPermit("settings-user-action"));
    const registration = await registry.agentToolMcpServer.registerClient({ backend: "codex" });
    const { server } = registration;
    const { command, args: relayArgs, env } = buildAgentToolStdioServer(server);
    let threadId;
    let id = 100;
    async function native(input, metadataKey) {
      const response = await fetch(server.url, {
        method: "POST",
        headers: {
          ...Object.fromEntries(server.headers.map(h => [h.name, h.value])),
          "Content-Type": "application/json", Accept: "application/json, text/event-stream",
          "Mcp-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "handoff_task",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: {
          name: "handoff_task", arguments: input, _meta: {
            threadId, "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {}, "com.pwrdrvr.pwragent/idempotencyKey": metadataKey,
          },
        } }),
      });
      expect(response.status).toBe(200);
      const body = await response.text();
      const reply = JSON.parse(body.split("\n").findLast(line => line.startsWith("data:"))?.slice(5) ?? body);
      return reply.result.structuredContent;
    }
    await runClient({
      home, relay: { command, args: relayArgs, env }, args: keyed,
      bind(id) {
        threadId = id;
        registration.bindThread(id);
        const linked = { kind: "local", label: "fixture", path: nonRepositoryCwd, id: nonRepositoryCwd };
        codexClient.setThreads([{ id, title: "Fixture", titleSource: "explicit", source: "codex", cwd: nonRepositoryCwd, linkedDirectories: [linked], updatedAt: 1000 }]);
      },
      started: (parent, turn) => emitStartedTurn(registry, "codex", parent, turn),
      async verify({ first, retry, changed }) {
        expect(first).not.toHaveProperty("turnStartFailure");
        expect(first).not.toHaveProperty("turnError");
        expect(first).toMatchObject({
          threadId: expect.any(String), handoffId: expect.any(String), backend: "claude",
          turnId: expect.stringMatching(/\S/),
          seedMode: "clean", groupingMode: "subthread", groupedUnderThreadId: threadId,
          origin: { workspace: { mode: "same_workspace" } },
        });
        expect(retry).toEqual(first);
        expect(changed).toMatchObject({ code: "invalid_arguments", message: expect.stringMatching(/different arguments/) });
        expect(await native(args, key)).toEqual(first);
        expect(await native(keyed, "another-key")).toMatchObject({ code: "invalid_arguments" });
        expect(queries).toEqual([{ id: expect.any(String), cwd: nonRepositoryCwd, model: "claude-opus-5-6", effort: "high" }]);
        allowPromptRead.resolve();
        await promptReceived.promise;
        expect(prompts).toMatchObject([{
          type: "user", uuid: first.turnId,
          message: { role: "user", content: expect.arrayContaining([{ type: "text", text: expect.stringContaining(args.task) }]) },
        }]);
        expect((await store.list()).map(row => row.thread.id)).toEqual([first.threadId]);
      },
    });
    expect(codexClient.startTurnCalls).toHaveLength(0);
  } finally {
    allowPromptRead.resolve();
    await registry.close();
  }
  // The first receipt wakes verify. Count any further deliveries through shutdown.
  expect(prompts).toHaveLength(1);
}, 60000);
