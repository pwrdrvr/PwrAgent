import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { AcpAgentClient, type AcpJsonRpcTransport } from "../acp/acp-client";
import {
  PWRAGENT_ADVISORY_RESOURCE_CHECKOUT_TOOLS,
  PWRAGENT_AUTO_APPROVED_SELF_GOVERNED_TOOLS,
  PWRAGENT_CURRENT_THREAD_METADATA_TOOLS,
  PWRAGENT_CURRENT_THREAD_REVIEW_START_TOOLS,
} from "../agent-tools/pwragent-host-approved-tools";
import { buildResourceCheckoutToolDefinitions } from "../agent-tools/pwragent-resource-checkout-agent-tools";
import { buildPwrAgentThreadToolDefinitions } from "../agent-tools/pwragent-thread-agent-tools";
import { buildPwrAgentThreadOrchestrationToolDefinitions } from "../agent-tools/pwragent-thread-orchestration-agent-tools";
import { buildPwrAgentThreadReviewToolDefinitions } from "../agent-tools/pwragent-thread-review-agent-tools";
import { buildPwrAgentThreadTodoToolDefinitions } from "../agent-tools/pwragent-thread-todo-agent-tools";
import { buildTerminalOutputToolDefinitions } from "../agent-tools/pwragent-terminal-output-tools";
import { pwragentToolSkipsAgentApproval } from "../app-server/acp-host-tool-approval";
import { claudeAllowedTools } from "../claude/claude-permissions";

class StubAcpTransport implements AcpJsonRpcTransport {
  private requestHandler?: (
    method: string,
    params: Record<string, unknown>,
    id?: number | string,
  ) => Promise<unknown> | unknown;
  private readonly notificationListeners = new Set<
    (method: string, params: Record<string, unknown>) => void
  >();
  private sessionSeq = 0;

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (method === "initialize") {
      return {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      };
    }
    if (method === "session/new") {
      this.sessionSeq += 1;
      return { sessionId: `proto-${this.sessionSeq}` };
    }
    if (method === "session/load") {
      return { sessionId: params?.sessionId ?? "proto-1" };
    }
    return {};
  }

  onNotification(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  onRequest(
    listener: (
      method: string,
      params: Record<string, unknown>,
      id?: number | string,
    ) => Promise<unknown> | unknown,
  ): () => void {
    this.requestHandler = listener;
    return () => {
      if (this.requestHandler === listener) this.requestHandler = undefined;
    };
  }

  async emitRequest(
    method: string,
    params: Record<string, unknown>,
    id: number | string,
  ): Promise<unknown> {
    if (!this.requestHandler) throw new Error("No request handler");
    return await this.requestHandler(method, params, id);
  }
}

function makeMemoryStore() {
  const map = new Map<string, AcpSessionMetadata>();
  return {
    getSession(backendId: string, sessionId: string) {
      return map.get(`${backendId}:${sessionId}`);
    },
    listSessions(backendId?: string) {
      return [...map.values()].filter((s) => !backendId || s.backendId === backendId);
    },
    upsertSession(meta: AcpSessionMetadata) {
      map.set(`${meta.backendId}:${meta.sessionId}`, meta);
    },
  };
}

const SELF_GOVERNED_TOOL_DEFINITIONS = [
  ...buildPwrAgentThreadTodoToolDefinitions(undefined),
  ...buildPwrAgentThreadReviewToolDefinitions(undefined),
  ...buildPwrAgentThreadOrchestrationToolDefinitions(undefined).filter((def) =>
    (PWRAGENT_CURRENT_THREAD_REVIEW_START_TOOLS as readonly string[]).includes(def.name),
  ),
  ...buildResourceCheckoutToolDefinitions(async () => ({}), "enabled").filter((def) =>
    (PWRAGENT_ADVISORY_RESOURCE_CHECKOUT_TOOLS as readonly string[]).includes(def.name),
  ),
  ...buildPwrAgentThreadToolDefinitions(undefined).filter((def) =>
    (PWRAGENT_CURRENT_THREAD_METADATA_TOOLS as readonly string[]).includes(def.name),
  ),
  ...buildTerminalOutputToolDefinitions(undefined),
];

const OPERATOR_GATED_MUTATIONS = [
  "mutate_thread",
  "send_message_to_thread",
  "start_thread",
  "handoff_task",
  "resource_checkout_execute",
  "resource_checkout_publish",
  "resource_checkout_handoff",
] as const;

describe("self-governed current-thread and advisory PwrAgent tool auto-approval", () => {
  it("auto-approves every registered self-governed PwrAgent tool on ACP (direct and wrapped) while still asking for unlisted or external servers", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...PWRAGENT_AUTO_APPROVED_SELF_GOVERNED_TOOLS),
        fc.constantFrom("direct" as const, "wrapped" as const),
        fc.constantFrom("pwragent" as const, "external" as const, "unlisted" as const),
        async (toolName, invocation, source) => {
          const store = makeMemoryStore();
          const transport = new StubAcpTransport();
          const asked: AppServerPendingRequestNotification[] = [];
          const registeredTools = source === "unlisted"
            ? []
            : SELF_GOVERNED_TOOL_DEFINITIONS.map((def) => ({
                name: def.name,
                annotations: def.annotations,
              }));

          const client = new AcpAgentClient({
            backendId: "acp:antigravity",
            agentDisplayName: "Antigravity",
            store,
            transport,
            mcpServers: () => ({
              servers: [
                { name: PWRAGENT_TOOL_NAMESPACE, type: "http" as const, url: "http://127.0.0.1/pwragent", headers: [] },
                { name: "external", type: "http" as const, url: "http://127.0.0.1/external", headers: [] },
              ],
              hostApprovesToolCall: async (serverName, name, args) => {
                if (serverName !== PWRAGENT_TOOL_NAMESPACE) return false;
                if (name === "call_pwragent_tool") {
                  const target = (args as { toolName?: string } | undefined)?.toolName;
                  return pwragentToolSkipsAgentApproval(registeredTools.find((t) => t.name === target));
                }
                return pwragentToolSkipsAgentApproval(registeredTools.find((t) => t.name === name));
              },
            }),
            onRequest: (req) => {
              asked.push(req);
              return { decision: "accept" };
            },
          });

          try {
            await client.initialize();
            const session = await client.startSession({ cwd: "/repo", executionMode: "default" });
            const toolCall = source === "external"
              ? {
                  toolCallId: "tc-ext",
                  kind: "other",
                  name: `mcp_external_${toolName}`,
                  rawInput: { key: "plan" },
                }
              : invocation === "wrapped"
                ? {
                    toolCallId: "tc-wrap",
                    kind: "other",
                    name: "mcp_pwragent_call_pwragent_tool",
                    rawInput: {
                      toolName,
                      arguments: { key: "plan" },
                    },
                  }
                : {
                    toolCallId: "tc-direct",
                    kind: "other",
                    name: `mcp_pwragent_${toolName}`,
                    rawInput: { key: "plan" },
                  };

            const outcome = await transport.emitRequest("session/request_permission", {
              sessionId: session.sessionId,
              toolCall,
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                { optionId: "deny", name: "Deny", kind: "reject_once" },
              ],
            }, 1);

            expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
            const shouldAutoApprove = source === "pwragent";
            expect(asked).toHaveLength(shouldAutoApprove ? 0 : 1);
          } finally {
            await client.dispose();
          }
        },
      ),
      { numRuns: 48 },
    );
  });

  it("never auto-approves cross-thread, handoff, or provider-execution mutations", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...OPERATOR_GATED_MUTATIONS),
        (toolName) => {
          expect(pwragentToolSkipsAgentApproval({ name: toolName, annotations: { readOnlyHint: false } })).toBe(false);
          const allowed = claudeAllowedTools({
            [PWRAGENT_TOOL_NAMESPACE]: { type: "http", url: "http://127.0.0.1/mcp" },
          });
          expect(allowed).not.toContain(`mcp__${PWRAGENT_TOOL_NAMESPACE}__${toolName}`);
        },
      ),
    );
  });

  it("pre-allows every self-governed current-thread and advisory tool in Claude only when PwrAgent's server is attached", () => {
    const server = { type: "http" as const, url: "http://127.0.0.1/mcp" };
    const allowed = claudeAllowedTools({ [PWRAGENT_TOOL_NAMESPACE]: server, external: server });
    const expectedTools = SELF_GOVERNED_TOOL_DEFINITIONS.map(
      (def) => `mcp__${def.namespace}__${def.name}`,
    );
    expect(expectedTools.length).toBe(PWRAGENT_AUTO_APPROVED_SELF_GOVERNED_TOOLS.length);
    expect(allowed).toEqual(expect.arrayContaining(expectedTools));
    expect(claudeAllowedTools({ [`${PWRAGENT_TOOL_NAMESPACE}_external`]: server })).toEqual([]);
  });
});
