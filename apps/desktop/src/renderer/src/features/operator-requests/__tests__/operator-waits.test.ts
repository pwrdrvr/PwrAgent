import { describe, expect, it } from "vitest";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { OperatorServerRequest } from "@pwragent/shared/contracts/operator-requests";
import {
  OPERATOR_WAIT_LABELS,
  buildOperatorWaits,
  isBlockingWait,
  leadingOperatorWait,
  operatorWaitLabel,
} from "@pwragent/shared/operator-waits";

function serverRequest(
  method: string,
  params: Record<string, unknown>,
  createdAt = 1_000,
): OperatorServerRequest {
  return {
    backend: "codex",
    createdAt,
    notification: {
      method,
      params: { threadId: "thread-a", turnId: "turn-1", requestId: `req-${createdAt}`, ...params },
    } as unknown as AppServerPendingRequestNotification,
  };
}

function mcpRequest(params: Record<string, unknown>, createdAt?: number): OperatorServerRequest {
  return serverRequest("mcpServer/elicitation/request", {
    serverName: "playwright",
    mode: "form",
    _meta: null,
    message: "Allow the playwright MCP server to run tool \"browser_tabs\"?",
    requestedSchema: { type: "object", properties: {} },
    ...params,
  }, createdAt);
}

function waitsFor(serverRequests: OperatorServerRequest[]) {
  return buildOperatorWaits({ serverRequests, questions: [], seenKeys: [] });
}

describe("buildOperatorWaits", () => {
  it("titles a command approval by its command", () => {
    const [wait] = waitsFor([serverRequest("item/commandExecution/requestApproval", {
      command: "/bin/zsh -lc 'pnpm test'",
    })]);
    expect(wait).toMatchObject({
      kind: "approval",
      key: "request:codex:thread-a:req-1000",
      threadKey: "codex:thread-a",
      title: "Run pnpm test",
      detail: "command",
    });
  });

  it("titles a file-change approval", () => {
    const [wait] = waitsFor([serverRequest("item/fileChange/requestApproval", {})]);
    expect(wait).toMatchObject({ kind: "approval", title: "Apply file changes" });
  });

  it("tells an MCP approval from an MCP form and a sign-in link", () => {
    const waits = waitsFor([
      mcpRequest({}, 1),
      mcpRequest({
        message: "Pick a branch",
        requestedSchema: { type: "object", properties: { branch: { type: "string" } } },
      }, 2),
      mcpRequest({
        mode: "url",
        message: "Authorize GitHub access.",
        requestedSchema: undefined,
        url: "https://example.test/oauth/start",
        elicitationId: "login",
      }, 3),
    ]);
    expect(waits.map((wait) => [wait.kind, wait.title, wait.detail])).toEqual([
      ["mcp-approval", "Allow the playwright MCP server to run tool \"browser_tabs\"?", "playwright"],
      ["mcp-input", "Authorize GitHub access.", "opens example.test"],
      ["mcp-input", "Pick a branch", "playwright · 1 field"],
    ]);
    // Each surface names a request as its card does; an empty form from a
    // server is a confirmation, not a tool approval.
    expect(waits.map(operatorWaitLabel)).toEqual(["MCP confirmation", "MCP link", "MCP input"]);
    const [approval] = waitsFor([mcpRequest({ _meta: { codex_approval_kind: "mcp_tool_call" } }, 1)]);
    expect(operatorWaitLabel(approval!)).toBe("Tool approval");
    expect(operatorWaitLabel({ kind: "approval" })).toBe("Approval");
  });

  it("names a questionnaire by its first question", () => {
    const [wait] = waitsFor([serverRequest("item/tool/requestUserInput", {
      questions: [
        { id: "q1", header: "Scope", question: "Which packages?" },
        { id: "q2", header: "Tests", question: "Run them?" },
      ],
    })]);
    expect(wait).toMatchObject({ kind: "questionnaire", title: "Which packages?", detail: "2 questions" });
  });

  it("orders paused turns first and leaves a question last", () => {
    const waits = buildOperatorWaits({
      serverRequests: [
        serverRequest("item/tool/requestUserInput", { questions: [{ question: "Why?" }] }, 5),
        serverRequest("item/commandExecution/requestApproval", { command: "ls" }, 1),
      ],
      questions: [{
        backend: "codex",
        threadId: "thread-a",
        messageId: "msg-1",
        questions: [{ title: "Ship it?", options: null }],
        createdAt: 9,
      }],
      seenKeys: [],
    });
    expect(waits.map((wait) => wait.kind)).toEqual(["approval", "questionnaire", "question"]);
    expect(waits.map(isBlockingWait)).toEqual([true, true, false]);
    expect(leadingOperatorWait([...waits].reverse())?.kind).toBe("approval");
    expect(OPERATOR_WAIT_LABELS[waits[2]!.kind]).toBe("Question");
    expect(waits[2]!.key).toBe("question:codex:thread-a:msg-1");
  });

  it("skips a request without a thread or request id", () => {
    expect(waitsFor([{
      backend: "codex",
      createdAt: 1,
      notification: {
        method: "item/commandExecution/requestApproval",
        params: { command: "ls" },
      } as unknown as AppServerPendingRequestNotification,
    }])).toEqual([]);
  });

  it("names outside-sandbox and distinct-reason details on command approval waits", () => {
    const waits = waitsFor([
      serverRequest("item/commandExecution/requestApproval", {
        command: ".local/bench/target/release/profile_tree /",
        bypassSandbox: true,
      }, 2_000),
      serverRequest("item/commandExecution/requestApproval", {
        command: "npm view pwragent version",
        reason: "Needs network access to query the npm registry.",
      }, 1_000),
    ]);

    expect(waits[0]).toMatchObject({
      title: "Run .local/bench/target/release/profile_tree /",
      detail: "outside sandbox",
    });
    expect(waits[1]).toMatchObject({
      title: "Run npm view pwragent version",
      detail: "Needs network access to query the npm registry.",
    });

    const [mcpWarningWait] = waitsFor([
      serverRequest("item/commandExecution/requestApproval", {
        acpMcpToolName: "slack / post_message",
        securityWarning: "Posts to a public channel.",
      }, 3_000),
    ]);
    expect(mcpWarningWait).toMatchObject({
      title: "Use slack / post_message",
      detail: "MCP tool · Posts to a public channel.",
    });
  });
});
