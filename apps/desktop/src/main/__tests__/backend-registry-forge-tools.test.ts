import { headlessAutomationRecords } from "./helpers/headless-automation-records";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import {
  DEFAULT_FORGE_AGENT_TOOL_POLICY,
  type ForgeAgentToolPolicy,
} from "@pwragent/shared/contracts/forge-agent-tools";
import {
  type AppServerMcpElicitationRequestNotification,
  type AppServerNotification,
  type AppServerPendingRequestNotification,
  type ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ForgeToolBridge } from "../app-server/forge-tool-bridge";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb } from "./sqlite-test-utils";
import type { ForgePrToolHandler, ForgePrToolPreflight } from "../agent-tools/pwragent-forge-pr-agent-tools";
import type { ForgeReadHandler } from "../agent-tools/pwragent-forge-agent-tools";
import { ForgeReadError } from "../pr-status/forge-tool-contract";
import { FORGE_PR_WRITE_OPERATIONS, type ForgePrToolArgs } from "../pr-status/forge-pr-tool-contract";

type DynamicResult = { success: boolean; contentItems: Array<{ type: string; text?: string }> };

describe("backend forge tool dispatch", () => {
  let directory: string;
  let db: StateDb;
  let overlayStore: SqliteOverlayStore;
  let registry: DesktopBackendRegistry;
  let policy: ForgeAgentToolPolicy;
  let forgeRead: ReturnType<typeof vi.fn<ForgeReadHandler>>;
  let github: ReturnType<typeof vi.fn<ForgePrToolHandler>>;
  let mergeTodoAdd: ReturnType<typeof vi.fn>;
  let watchPr: ReturnType<typeof vi.fn>;
  let attach: ReturnType<typeof vi.fn<ForgeToolBridge["handleAttachThreadPullRequestInspectionRequest"]>>;
  let realAttach: ForgeToolBridge["handleAttachThreadPullRequestInspectionRequest"];
  let bridge: ForgeToolBridge;
  let startCodexTurn: ReturnType<typeof vi.fn<(params: { threadId: string }) => Promise<{ threadId: string; turnId: string }>>>;
  let codexNotification: (notification: AppServerNotification) => Promise<void>;
  let lifecycleTurnSequence: number;
  let internals: {
    claudeBackend: {
      sessions: Map<string, { config: { permissionMode: "plan" } }>;
      executionMode(threadId: string): Promise<ThreadExecutionMode>;
    };
    handleServerRequest(backend: "codex", request: AppServerPendingRequestNotification): Promise<DynamicResult>;
  };
  const request = (tool: string, args: Record<string, unknown>, callId: string): AppServerPendingRequestNotification => ({
    method: "item/tool/call", params: { threadId: "thread-1", turnId: "turn-1", requestId: callId, callId, namespace: "pwragent", tool, arguments: args },
  });
  const text = (result: DynamicResult) => result.contentItems.map((item) => item.text ?? "").join("");

  beforeEach(() => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const fixture = createTempStateDb("pwragent-forge-dispatch-");
    directory = fixture.tempDir;
    db = StateDb.open(fixture.dbPath);
    overlayStore = new SqliteOverlayStore(db);
    startCodexTurn = vi.fn(async ({ threadId }) => ({ threadId, turnId: "turn-2" }));
    lifecycleTurnSequence = 0;
    registry = createDesktopBackendRegistry({
      codexClient: {
        close: async () => {}, getInitializeResult: async () => ({ methods: [] }),
        listThreads: async () => [{ id: "thread-1", title: "Fixture work", titleSource: "explicit", source: "codex", linkedDirectories: [] }],
        onNotification: (listener: (notification: AppServerNotification) => Promise<void>) => {
          codexNotification = listener;
          return () => {};
        },
        onPendingRequest: () => () => {}, readConfiguredMcpServerNames: async () => [],
        readThread: async ({ threadId }: { threadId: string }) => ({
          thread: { id: threadId, title: "Fixture work", titleSource: "explicit", source: "codex", linkedDirectories: [] }, entries: [],
        }),
        listModels: async () => [], startTurn: startCodexTurn,
      } as never,
      overlayStore, isBootstrapMode: () => false, resolveTokenMiserEnabled: () => false,
    });
    internals = registry as unknown as typeof internals;
    bridge = registryModules(registry).forgeToolBridge;
    registryModules(registry).turnState.registerTurn("codex:thread-1:turn-1");
    registryModules(registry).turnState.acceptExecution("thread-1:turn-1", "default");
    policy = structuredClone(DEFAULT_FORGE_AGENT_TOOL_POLICY);
    forgeRead = vi.fn<ForgeReadHandler>(async () => ({ source: "cache", observations: [] }));
    github = vi.fn<ForgePrToolHandler>(async (operation) => operation === "create_pull_request"
      ? { created: true, url: "https://github.com/fixture/project/pull/9" }
      : { ok: true });
    attach = vi.fn<ForgeToolBridge["handleAttachThreadPullRequestInspectionRequest"]>(async () => ({ ok: true }) as never);
    realAttach = bridge.handleAttachThreadPullRequestInspectionRequest.bind(bridge);
    bridge.handleAttachThreadPullRequestInspectionRequest = attach;
    registry.setForgeReadHandlers(forgeRead, forgeRead);
    registry.setForgePrToolHandler(github);
    registry.setForgeToolPolicyResolver(() => policy);
    mergeTodoAdd = vi.fn(async (_context: unknown, input: Record<string, unknown>) => ({ todo: { id: "todo-merge-1", ...input }, created: true }));
    registry.setPwrAgentThreadTodoHandler({ add: mergeTodoAdd, update: vi.fn(), list: vi.fn(() => []), resolve: vi.fn() } as never);
    watchPr = vi.fn(async () => ({ ok: true, data: { pullRequestWatch: { armed: true, watchId: "watch-merge-1" } } }));
    registry.setThreadPullRequestWatchToolHandler(watchPr as never);
  });

  afterEach(async () => {
    await registry.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function nextApproval() {
    return new Promise<AppServerMcpElicitationRequestNotification>((resolve) => {
      registry.onEvent((event) => {
        if (event.notification.method === "mcpServer/elicitation/request") resolve(event.notification as AppServerMcpElicitationRequestNotification);
      });
    });
  }
  async function answer(notification: AppServerMcpElicitationRequestNotification, action: "accept" | "decline", persist?: "session") {
    await registry.submitServerRequest({
      backend: "codex", threadId: "thread-1", turnId: "turn-1", requestId: String(notification.params.requestId),
      response: { action, content: action === "accept" ? {} : null, _meta: persist ? { persist } : null },
    });
  }

  it("routes Codex calls to the forge read tools instead of failing with no handler", async () => {
    const result = await internals.handleServerRequest("codex", request("get_forge_status", {}, "call-read"));
    expect(text(result)).not.toContain("No PwrAgent handler");
    expect(result.success).toBe(true);
    expect(forgeRead).toHaveBeenCalledWith("get_forge_status", {}, expect.objectContaining({ threadId: "thread-1", turnId: "turn-1" }));
  });

  it.each(["github", "gitlab"] as const)("asks once per CI rerun with the %s scope and repository on the card", async (provider) => {
    const repository = { provider, host: provider === "github" ? "github.com" : "gitlab.example.test", owner: "fixture", repo: "project" };
    registry.setForgePrToolHandler(github, async (_operation, args) => ({ repository, args }));
    const prompt = nextApproval();
    const pending = internals.handleServerRequest("codex", request("rerun_failed_ci_jobs", { runId: 42 }, "call-rerun"));
    const notification = await prompt;
    expect(notification.params.message).toBe(provider === "github"
      ? "Allow the agent to rerun failed jobs and their dependents in GitHub Actions run 42?"
      : "Allow the agent to retry failed and canceled jobs in GitLab pipeline 42?");
    expect(notification.params._meta).toMatchObject({ connector_name: "fixture/project", tool_params_display: [{ name: "runId", value: "42" }] });
    expect(notification.params._meta).not.toHaveProperty("persist");
    expect(github).not.toHaveBeenCalled();
    await answer(notification, "accept");
    expect((await pending).success).toBe(true);
    expect(github).toHaveBeenCalledWith("rerun_failed_ci_jobs", { runId: 42, repository }, expect.objectContaining({ threadId: "thread-1" }));
    expect(attach).not.toHaveBeenCalled();
  });

  it("refuses CI reruns when off or declined while leaving CI reads available", async () => {
    policy.access.ci = "off";
    const off = await internals.handleServerRequest("codex", request("rerun_failed_ci_jobs", { runId: 42 }, "call-rerun-off"));
    expect(text(off)).toContain("CI reruns is Off");
    expect((await internals.handleServerRequest("codex", request("get_ci_run", { runId: 42 }, "call-ci-read"))).success).toBe(true);
    policy.access.ci = "ask";
    const prompt = nextApproval();
    const pending = internals.handleServerRequest("codex", request("rerun_failed_ci_jobs", { runId: 42 }, "call-rerun-decline"));
    await answer(await prompt, "decline");
    expect(text(await pending)).toContain("declined");
    expect(github).not.toHaveBeenCalled();
  });

  it("gates artifact downloads with the existing forge read access setting", async () => {
    const args = { runId: 9, artifactId: 12 };
    const allowed = await internals.handleServerRequest("codex", request("download_ci_artifact", args, "call-artifact"));
    expect(allowed.success).toBe(true);
    expect(forgeRead).toHaveBeenCalledWith("download_ci_artifact", args, expect.objectContaining({ threadId: "thread-1" }));
    forgeRead.mockClear();
    policy.access.read = "off";
    const denied = await internals.handleServerRequest("codex", request("download_ci_artifact", args, "call-artifact-off"));
    expect(text(denied)).toContain("tools_disabled");
    expect(forgeRead).not.toHaveBeenCalled();
  });

  it("refuses every forge tool, including a stale schema, while the family is off", async () => {
    policy.enabled = false;
    const read = await internals.handleServerRequest("codex", request("list_ci_runs", {}, "call-off-read"));
    const write = await internals.handleServerRequest("codex", request("add_issue_comment", { number: 3, body: "Fixed." }, "call-off-write"));
    expect(text(read)).toContain("tools_disabled");
    expect(text(write)).toContain("Settings → Git");
    expect(forgeRead).not.toHaveBeenCalled();
    expect(github).not.toHaveBeenCalled();
  });

  it("refuses a group set to Off and runs one set to Allow without asking", async () => {
    policy.access.issues = "off";
    policy.access.comments = "allow";
    const prompts = vi.fn();
    registry.onEvent((event) => { if (event.notification.method === "mcpServer/elicitation/request") prompts(); });
    const off = await internals.handleServerRequest("codex", request("create_issue", { title: "Flaky test" }, "call-issue"));
    expect(text(off)).toContain("Issues is Off");
    const allowed = await internals.handleServerRequest("codex", request("add_issue_comment", { number: 3, body: "Fixed." }, "call-comment"));
    expect(allowed.success).toBe(true);
    expect(github).toHaveBeenCalledTimes(1);
    expect(prompts).not.toHaveBeenCalled();
  });

  it("asks before opening a pull request, then links it to the thread", async () => {
    const prompt = nextApproval();
    const pending = internals.handleServerRequest("codex", request("create_pull_request", { title: "fix: tests", head: "fix/tests", draft: true }, "call-pr"));
    const notification = await prompt;
    expect(notification.params.message).toBe("Allow the agent to open a pull request on GitHub?");
    expect(notification.params._meta).toMatchObject({ pwragent_approval_kind: "mcp_tool_call", tool_params_display: [{ name: "title", value: "fix: tests" }, { name: "head", value: "fix/tests" }, { name: "draft", value: "true" }] });
    expect(notification.params._meta).not.toHaveProperty("persist");
    expect(github).not.toHaveBeenCalled();
    await answer(notification, "accept");
    const result = await pending;
    expect(result.success).toBe(true);
    expect(text(result)).toMatch(/"attachedToThread":\s*true/);
    // The forge returned this URL, so the attach does not ask it again.
    expect(attach).toHaveBeenCalledWith(
      { backend: "codex", threadId: "thread-1", url: "https://github.com/fixture/project/pull/9" },
      { forgeUrl: true },
    );
  });

  it("asks for approval in Default Access before registering the ordered GitHub stack", async () => {
    const args = { pullRequests: [4658, 4665] };
    const repository = { provider: "github" as const, host: "github.com", owner: "fixture", repo: "project" };
    registry.setForgePrToolHandler(github, async (_operation, input) => ({ repository, args: input }));
    const prompt = nextApproval();
    const pending = internals.handleServerRequest("codex", request("create_pull_request_stack", args, "call-stack"));
    const notification = await prompt;
    expect(notification.params.message).toContain("register these pull requests as a GitHub stack");
    expect(notification.params._meta).toMatchObject({
      connector_name: "fixture/project",
      tool_params_display: [{ name: "pullRequests", value: "[4658,4665]" }],
    });
    expect(github).not.toHaveBeenCalled();
    await answer(notification, "accept");
    expect((await pending).success).toBe(true);
    expect(github).toHaveBeenCalledWith("create_pull_request_stack", { ...args, repository }, expect.objectContaining({ threadId: "thread-1" }));
  });

  it("shows the whole body and every inline comment on the approval card", async () => {
    const body = `## Summary\n\n${"Moves every macOS job onto the hosted runner. ".repeat(20)}\n\n<!-- end -->`;
    const pr = nextApproval();
    const opening = internals.handleServerRequest("codex", request("create_pull_request", { title: "ci: hosted runners", head: "ci/hosted-runners", body }, "call-pr-body"));
    const prNotification = await pr;
    expect(prNotification.params._meta).toMatchObject({ tool_params_display: [{ name: "title", value: "ci: hosted runners" }, { name: "head", value: "ci/hosted-runners" }, { name: "body", value: body, format: "markdown" }] });
    await answer(prNotification, "decline");
    await opening;

    const review = nextApproval();
    const reviewing = internals.handleServerRequest("codex", request("submit_pull_request_review", {
      number: 9,
      event: "COMMENT",
      body: "Two notes.",
      comments: [
        { path: "src/auth/password-reset.ts", line: 41, body: "Rename **this**." },
        { path: "scripts/sign.mjs", startLine: 88, line: 96, body: "Keep the unlock." },
      ],
    }, "call-review-comments"));
    const reviewNotification = await review;
    expect((reviewNotification.params._meta as { tool_params_display: unknown[] }).tool_params_display).toEqual(expect.arrayContaining([
      { name: "body", value: "Two notes.", format: "markdown" },
      { name: "comment", location: "src/auth/password-reset.ts:41", value: "Rename **this**.", format: "markdown" },
      { name: "comment", location: "scripts/sign.mjs:88–96", value: "Keep the unlock.", format: "markdown" },
    ]));
    await answer(reviewNotification, "decline");
    await reviewing;
    expect(github).not.toHaveBeenCalled();
  });

  it("budgets creating a pull request and attaching it through the real SQLite store", async () => {
    policy.access.pull_requests = "allow";
    bridge.handleAttachThreadPullRequestInspectionRequest = realAttach;

    const { result, writes } = await measureSqliteWrites(() => internals.handleServerRequest(
      "codex", request("create_pull_request", { title: "fix: tests", head: "fix/tests", draft: true }, "call-pr-budget"),
    ));

    expect(result.success).toBe(true);
    expect(JSON.parse(text(result))).toMatchObject({ created: true, attachedToThread: true });
    expect(github).toHaveBeenCalledExactlyOnceWith(
      "create_pull_request", { title: "fix: tests", head: "fix/tests", draft: true },
      expect.objectContaining({ backend: "codex", threadId: "thread-1", turnId: "turn-1" }),
    );
    const overlay = await overlayStore.getThreadOverlayState({ backend: "codex", threadId: "thread-1" });
    expect(overlay?.prs).toEqual([expect.objectContaining({
      provider: "github.com", org: "fixture", repo: "project", number: 9,
      url: "https://github.com/fixture/project/pull/9", explicitlyAttached: true,
    })]);
    expect(attach).not.toHaveBeenCalled();
    expectSqliteWriteBudget({
      scenario: "forge-create-pull-request-attach",
      writes,
      note: "One allowed create_pull_request through registry dispatch and real SQLite attachment: 1 commit/16,480 bytes WAL; 20 PR creations/day = 0.3296 MB/day. Provider creation is stubbed; setup and overlay verification are excluded.",
    });
  });

  it("raises a durable GitLab merge to-do card asynchronously instead of blocking", async () => {
    const repository = { provider: "gitlab" as const, host: "gitlab.example.test", owner: "group/sub", repo: "project" };
    registry.setForgePrToolHandler(github, async (_operation, args) => ({ repository, args: { ...args, method: "squash" } }));
    const prompts = vi.fn();
    registry.onEvent((event) => { if (event.notification.method === "mcpServer/elicitation/request") prompts(); });
    const sha = "b".repeat(40);
    const result = await internals.handleServerRequest("codex", request("merge_pull_request", { number: 4, expectedHeadSha: sha }, "call-gitlab"));
    expect(result.success).toBe(true);
    expect(prompts).not.toHaveBeenCalled();
    expect(github).not.toHaveBeenCalled();
    expect(watchPr).not.toHaveBeenCalled();
    expect(JSON.parse(text(result))).toMatchObject({
      status: "approval_requested",
      merged: false,
      queued: false,
      number: 4,
      url: "https://gitlab.example.test/group/sub/project/-/merge_requests/4",
      expectedHeadSha: sha,
      method: "squash",
      todoId: "todo-merge-1",
      notifyOnMerge: false,
      watchArmed: false,
    });
    expect(mergeTodoAdd).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ backend: "codex", threadId: "thread-1", turnId: "turn-1", bypassMergeOfferGate: true }),
      expect.objectContaining({
        title: "Merge !4",
        detail: expect.stringContaining("group/sub/project !4"),
        action: {
          type: "merge_pull_request",
          pullRequest: "https://gitlab.example.test/group/sub/project/-/merge_requests/4",
          expectedHeadSha: sha,
        },
      }),
    );
  });

  it("raises a durable GitHub merge card with commit metadata and opt-in merge watch only when notifyOnMerge is true", async () => {
    const repository = { provider: "github" as const, host: "github.com", owner: "fixture", repo: "project" };
    registry.setForgePrToolHandler(github, async (_operation, args) => ({
      repository,
      args: { ...args, method: "squash" },
      mergeMethods: { offered: ["squash", "rebase", "merge"] },
    }));
    const sha = "a".repeat(40);
    const result = await internals.handleServerRequest("codex", request("merge_pull_request", {
      number: 9,
      expectedHeadSha: sha,
      commitTitle: "fix: land cleanly",
      commitMessage: "Verified all invariants.",
      notifyOnMerge: true,
    }, "call-merge-optin"));
    expect(result.success).toBe(true);
    expect(github).not.toHaveBeenCalled();
    expect(JSON.parse(text(result))).toMatchObject({
      status: "approval_requested",
      merged: false,
      number: 9,
      url: "https://github.com/fixture/project/pull/9",
      todoId: "todo-merge-1",
      notifyOnMerge: true,
      watchArmed: true,
      watchId: "watch-merge-1",
    });
    expect(mergeTodoAdd).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ backend: "codex", threadId: "thread-1", bypassMergeOfferGate: true }),
      expect.objectContaining({
        title: "Merge #9",
        action: {
          type: "merge_pull_request",
          pullRequest: "https://github.com/fixture/project/pull/9",
          expectedHeadSha: sha,
          commitTitle: "fix: land cleanly",
          commitMessage: "Verified all invariants.",
        },
      }),
    );
    expect(watchPr).toHaveBeenCalledExactlyOnceWith({
      backend: "codex",
      threadId: "thread-1",
      action: "watch",
      url: "https://github.com/fixture/project/pull/9",
      notifyOn: ["merged", "closed"],
    });
  });

  it("labels a merge-queue PR appropriately on the durable merge card", async () => {
    const repository = { provider: "github" as const, host: "github.com", owner: "fixture", repo: "project" };
    registry.setForgePrToolHandler(github, async (_operation, args) => ({
      repository,
      args,
      mergeQueue: { kind: "merge_queue", baseRef: "main" },
    }));
    const result = await internals.handleServerRequest("codex", request("merge_pull_request", {
      number: 12,
      expectedHeadSha: "c".repeat(40),
    }, "call-merge-queue"));
    expect(result.success).toBe(true);
    expect(JSON.parse(text(result))).toMatchObject({
      status: "approval_requested",
      mergeQueue: { kind: "merge_queue", baseRef: "main" },
      notifyOnMerge: false,
      watchArmed: false,
    });
    expect(mergeTodoAdd).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ title: "Add #12 to merge queue" }),
    );
  });

  it("never emits a blocking elicitation for merge_pull_request across every policy, execution mode, and notifyOnMerge combination", async () => {
    const repository = { provider: "github" as const, host: "github.com", owner: "fixture", repo: "project" };
    registry.setForgePrToolHandler(github, async (_operation, args) => ({ repository, args: { ...args, method: "squash" } }));
    const prompts = vi.fn();
    registry.onEvent((event) => { if (event.notification.method === "mcpServer/elicitation/request") prompts(); });
    let callSeq = 0;
    const accesses = ["allow", "auto", "ask", "off"] as const;
    const modes: readonly ThreadExecutionMode[] = ["default", "auto", "full-access"];
    const notifyChoices = [undefined, false, true] as const;
    for (const access of accesses) {
      for (const mode of modes) {
        for (const notifyOnMerge of notifyChoices) {
          github.mockClear();
          mergeTodoAdd.mockClear();
          watchPr.mockClear();
          prompts.mockClear();
          policy.access.approve_merge = access;
          registryModules(registry).turnState.acceptExecution("thread-1:turn-1", mode);
          const result = await internals.handleServerRequest("codex", request("merge_pull_request", {
            number: 9,
            expectedHeadSha: "a".repeat(40),
            ...(notifyOnMerge !== undefined ? { notifyOnMerge } : {}),
          }, `call-merge-matrix-${++callSeq}`));
          expect(prompts).not.toHaveBeenCalled();
          if (access === "off") {
            expect(text(result)).toContain("Approve and merge is Off");
            expect(github).not.toHaveBeenCalled();
            expect(mergeTodoAdd).not.toHaveBeenCalled();
            expect(watchPr).not.toHaveBeenCalled();
            continue;
          }
          const immediate = access === "allow" || (access === "auto" && mode === "full-access");
          expect(result.success).toBe(true);
          if (immediate) {
            expect(github).toHaveBeenCalledTimes(1);
            expect(mergeTodoAdd).not.toHaveBeenCalled();
            expect(watchPr).not.toHaveBeenCalled();
          } else {
            expect(github).not.toHaveBeenCalled();
            expect(mergeTodoAdd).toHaveBeenCalledTimes(1);
            expect(watchPr).toHaveBeenCalledTimes(notifyOnMerge === true ? 1 : 0);
          }
        }
      }
    }
  });

  it("runs a write in the approved repository and scopes conversation grants to it", async () => {
    const repoA = { provider: "github" as const, host: "github.com", owner: "acme", repo: "app" };
    const repoB = { provider: "github" as const, host: "github.com", owner: "acme", repo: "site" };
    let next = repoA;
    registry.setForgePrToolHandler(github, async (_operation, args) => ({ repository: next, args }));
    const first = nextApproval();
    const pendingA = internals.handleServerRequest("codex", request("add_issue_comment", { number: 1, body: "Fixed." }, "call-grant-a"));
    await answer(await first, "accept", "session");
    expect((await pendingA).success).toBe(true);
    expect(github).toHaveBeenLastCalledWith("add_issue_comment", { number: 1, body: "Fixed.", repository: repoA }, expect.anything());
    expect((await internals.handleServerRequest("codex", request("add_issue_comment", { number: 2, body: "Again." }, "call-grant-a2"))).success).toBe(true);
    next = repoB;
    const second = nextApproval();
    const pendingB = internals.handleServerRequest("codex", request("add_issue_comment", { number: 3, body: "Elsewhere." }, "call-grant-b"));
    const notification = await second;
    expect(notification.params._meta).toMatchObject({ connector_name: "acme/site" });
    await answer(notification, "decline");
    expect(text(await pendingB)).toContain("declined");
    expect(github).toHaveBeenCalledTimes(2);
  });

  it("fails a write with no single target before asking", async () => {
    const prompts = vi.fn();
    registry.onEvent((event) => { if (event.notification.method === "mcpServer/elicitation/request") prompts(); });
    registry.setForgePrToolHandler(github, async () => { throw new ForgeReadError("ambiguous_repository", "Select repository from: github:github.com/a/b, gitlab:gitlab.com/a/b."); });
    const result = await internals.handleServerRequest("codex", request("create_issue", { title: "Bug" }, "call-ambiguous"));
    expect(text(result)).toContain("ambiguous_repository");
    expect(prompts).not.toHaveBeenCalled();
    expect(github).not.toHaveBeenCalled();
  });

  it("refuses a pull request without head before asking, so the agent names the branch it opens from", async () => {
    const prompts = vi.fn();
    registry.onEvent((event) => { if (event.notification.method === "mcpServer/elicitation/request") prompts(); });
    const preflight = vi.fn<ForgePrToolPreflight>(async (_operation, args) => ({ repository: { provider: "github", host: "github.com", owner: "fixture", repo: "project" }, args }));
    registry.setForgePrToolHandler(github, preflight);
    const result = await internals.handleServerRequest("codex", request("create_pull_request", { title: "Fix" }, "call-no-head"));
    expect(text(result)).toContain("requires head");
    expect(preflight).not.toHaveBeenCalled();
    expect(prompts).not.toHaveBeenCalled();
    expect(github).not.toHaveBeenCalled();
  });

  it("refuses an unpushed head before asking, so a retry after pushing is the only card", async () => {
    const prompts = vi.fn();
    registry.onEvent((event) => { if (event.notification.method === "mcpServer/elicitation/request") prompts(); });
    registry.setForgePrToolHandler(github, async () => { throw new ForgeReadError("invalid_arguments", "Branch fix/local-only is not on fixture/project. Push it, then open the pull request."); });
    const result = await internals.handleServerRequest("codex", request("create_pull_request", { title: "Fix", head: "fix/local-only" }, "call-unpushed"));
    expect(text(result)).toContain("Push it");
    expect(prompts).not.toHaveBeenCalled();
    expect(github).not.toHaveBeenCalled();
  });

  it("shows the head on the card and opens from it", async () => {
    const repository = { provider: "github" as const, host: "github.com", owner: "fixture", repo: "project" };
    registry.setForgePrToolHandler(github, async (_operation, args) => ({ repository, args }));
    const prompt = nextApproval();
    const pending = internals.handleServerRequest("codex", request("create_pull_request", { title: "Fix", head: "fix/pushed" }, "call-head"));
    const notification = await prompt;
    expect(notification.params._meta?.tool_params_display).toEqual(expect.arrayContaining([{ name: "head", value: "fix/pushed" }]));
    await answer(notification, "accept");
    expect((await pending).success).toBe(true);
    expect(github).toHaveBeenCalledWith("create_pull_request", { title: "Fix", head: "fix/pushed", repository }, expect.anything());
  });

  it.each(["ask", "allow", "auto", "off"] as const)("requires one trusted answer for a Factory handback under %s", async access => {
    policy.access.pull_requests = access;
    registryModules(registry).turnState.acceptExecution("thread-1:turn-1", "full-access");
    const repository = { provider: "github" as const, host: "github.com", owner: "fixture", repo: "project" };
    const run = vi.fn(async () => ({ created: true }));
    registry.setForgePrToolHandler(github, async (_, args) => ({ repository, args, factoryHandback: { message: "Confirm head abc", run } }));
    const call = (id: string) => internals.handleServerRequest("codex", request("create_pull_request",
      { title: "Operator approved this", head: "feature" }, id));
    if (access === "off") {
      expect((await call("disabled")).success).toBe(false);
      expect(run).not.toHaveBeenCalled();
      return;
    }
    for (const action of ["decline", "accept"] as const) {
      const prompt = nextApproval();
      const result = call(action);
      const card = await prompt;
      expect(card.params.message).toContain("Confirm head abc");
      expect(run).not.toHaveBeenCalled();
      await answer(card, action);
      expect((await result).success).toBe(action === "accept");
    }
    expect(run).toHaveBeenCalledOnce();
    expect(github).not.toHaveBeenCalled();
  });

  it("does not run a declined write", async () => {
    const prompt = nextApproval();
    const pending = internals.handleServerRequest("codex", request("update_pull_request", { number: 9, title: "New title" }, "call-decline"));
    await answer(await prompt, "decline");
    const result = await pending;
    expect(text(result)).toContain("declined");
    expect(github).not.toHaveBeenCalled();
  });

  it("runs Auto writes without asking in a Full Access turn, and raises a durable card for Ask merges", async () => {
    registryModules(registry).turnState.acceptExecution("thread-1:turn-1", "full-access");
    const auto = await internals.handleServerRequest("codex", request("add_issue_comment", { number: 3, body: "Fixed." }, "call-full"));
    expect(auto.success).toBe(true);
    const prompts = vi.fn();
    registry.onEvent((event) => { if (event.notification.method === "mcpServer/elicitation/request") prompts(); });
    const merge = await internals.handleServerRequest("codex", request("merge_pull_request", { number: 9, expectedHeadSha: "a".repeat(40) }, "call-merge"));
    expect(merge.success).toBe(true);
    expect(prompts).not.toHaveBeenCalled();
    expect(JSON.parse(text(merge))).toMatchObject({ status: "approval_requested", merged: false, todoId: "todo-merge-1" });
    expect(mergeTodoAdd).toHaveBeenCalledTimes(1);
    expect(github).toHaveBeenCalledTimes(1);
  });

  it("runs Auto writes without asking in a Codex Auto turn, except approve and merge", async () => {
    registryModules(registry).turnState.acceptExecution("thread-1:turn-1", "auto");
    const prompts = vi.fn();
    registry.onEvent((event) => { if (event.notification.method === "mcpServer/elicitation/request") prompts(); });
    const created = await internals.handleServerRequest("codex", request("create_pull_request", { title: "fix: tests", head: "fix/tests", draft: true }, "call-auto-pr"));
    expect(created.success).toBe(true);
    const comment = await internals.handleServerRequest("codex", request("add_issue_comment", { number: 3, body: "Fixed." }, "call-auto-comment"));
    expect(comment.success).toBe(true);
    expect(prompts).not.toHaveBeenCalled();
    expect(github).toHaveBeenCalledTimes(2);

    policy.access.approve_merge = "auto";
    const merge = await internals.handleServerRequest("codex", request("merge_pull_request", { number: 9, expectedHeadSha: "a".repeat(40) }, "call-auto-merge"));
    expect(merge.success).toBe(true);
    expect(JSON.parse(text(merge))).toMatchObject({ status: "approval_requested", merged: false });
    expect(prompts).not.toHaveBeenCalled();
    expect(mergeTodoAdd).toHaveBeenCalledTimes(1);
    expect(github).toHaveBeenCalledTimes(2);

    policy.access.pull_requests = "ask";
    const askPrompt = nextApproval();
    const asked = internals.handleServerRequest("codex", request("update_pull_request", { number: 9, title: "New title" }, "call-auto-ask"));
    await answer(await askPrompt, "accept");
    expect((await asked).success).toBe(true);
    expect(github).toHaveBeenCalledTimes(3);
  });

  it("refuses Auto writes from an Auto-mode automation, which no one can review", async () => {
    registryModules(registry).turnState.acceptExecution("thread-1:turn-1", "auto");
    headlessAutomationRecords(registry).set("codex:thread-1:turn-1", {
      agentThreadId: "thread-1", automationRunId: "run-1", executionMode: "auto", queueEntryId: "queue-1",
    });
    const result = await internals.handleServerRequest("codex", request("create_pull_request", { title: "fix: tests", head: "fix/tests", draft: true }, "call-automation-pr"));
    expect(text(result)).toContain("approval_required");
    expect(github).not.toHaveBeenCalled();
  });

  describe.each(["codex", "claude"] as const)("%s plan-turn forge invariant", (backend) => {
    const writeArgs: ForgePrToolArgs = {
      number: 9, title: "Fixture fix", head: "fix/fixture", body: "Fixture comment", runId: 42,
      commentId: 1, reviewThreadId: "review-1", resolved: true, expectedHeadSha: "a".repeat(40),
    };

    async function refusesWrite(operation: typeof FORGE_PR_WRITE_OPERATIONS[number], event: ForgePrToolArgs["event"] = "COMMENT") {
      const abort = new AbortController();
      const prompts = vi.fn();
      const unsubscribe = registry.onEvent((value) => {
        if (value.notification.method === "mcpServer/elicitation/request") {
          prompts();
          // An unexpected card must fail the invariant instead of waiting for a person.
          abort.abort();
        }
      });
      try {
        await expect(bridge.gatedForgePrToolHandler(operation, { ...writeArgs, event }, {
          backend, threadId: "thread-1", turnId: "turn-1", transport: backend === "codex" ? "codex_dynamic_tool" : "mcp", signal: abort.signal,
        })).rejects.toMatchObject({ code: "plan_mode", message: expect.stringContaining("Put this step in your plan") });
        expect(prompts).not.toHaveBeenCalled();
        expect(github).not.toHaveBeenCalled();
        expect(attach).not.toHaveBeenCalled();
      } finally {
        unsubscribe();
      }
    }

    beforeEach(() => {
      // Plan mode must win over the turn's approval mode.
      if (backend === "codex") {
        registryModules(registry).turnState.setCollaboration("codex:thread-1:turn-1", "plan");
      } else {
        internals.claudeBackend.sessions.set("thread-1", { config: { permissionMode: "plan" } });
        vi.spyOn(internals.claudeBackend, "executionMode").mockResolvedValue("full-access");
      }
    });

    afterEach(() => {
      internals.claudeBackend.sessions.delete("thread-1");
    });

    it.each(["allow", "auto", "ask"] as const)("refuses every write without a card at %s", async (level) => {
      for (const group of ["pull_requests", "comments", "issues", "ci", "approve_merge"] as const) policy.access[group] = level;
      registryModules(registry).turnState.acceptExecution("thread-1:turn-1", "full-access");
      for (const operation of FORGE_PR_WRITE_OPERATIONS) {
        for (const event of operation === "submit_pull_request_review" ? ["COMMENT", "APPROVE", "REQUEST_CHANGES"] as const : ["COMMENT"] as const) {
          await refusesWrite(operation, event);
        }
      }
      await bridge.gatedForgePrToolHandler("get_pull_request", { number: 9 }, {
        backend, threadId: "thread-1", turnId: "turn-1", transport: "mcp",
      });
      expect(github).toHaveBeenCalledTimes(1);
    });

    it("never widens plan access when the write, level, or execution mode changes", async () => {
      await fc.assert(fc.asyncProperty(
        fc.constantFrom(...FORGE_PR_WRITE_OPERATIONS),
        fc.constantFrom("allow", "auto", "ask"),
        fc.constantFrom("default", "auto", "full-access"),
        fc.constantFrom("COMMENT", "APPROVE", "REQUEST_CHANGES"),
        async (operation, level, mode, event) => {
          for (const group of ["pull_requests", "comments", "issues", "ci", "approve_merge"] as const) policy.access[group] = level;
          registryModules(registry).turnState.acceptExecution("thread-1:turn-1", mode);
          await refusesWrite(operation, event);
        },
      ), { numRuns: 25 });
    });
  });

  async function assertCodexPlanLifecycle({ startNotification, terminal, pendingResponse = false }: {
    startNotification: boolean;
    terminal: "completed" | "idle";
    pendingResponse?: boolean;
  }) {
    registryModules(registry).turnState.unregisterTurn("codex:thread-1:turn-1");
    registryModules(registry).turnState.forgetExecution("thread-1:turn-1");
    policy.access.pull_requests = "allow";
    const turnId = `lifecycle-turn-${++lifecycleTurnSequence}`;
    const nextTurnId = `lifecycle-turn-${++lifecycleTurnSequence}`;
    const writesBefore = github.mock.calls.length;
    const context = { backend: "codex", threadId: "thread-1", turnId, transport: "codex_dynamic_tool" } as const;
    const args = { title: "Fixture fix", head: "fix/fixture" };
    const refused = () => expect(bridge.gatedForgePrToolHandler("create_pull_request", args, context))
      .rejects.toMatchObject({ code: "plan_mode" });
    startCodexTurn.mockReset();
    startCodexTurn.mockImplementationOnce(async ({ threadId }) => {
      // A tool can arrive before either the start notification or the start response.
      await refused();
      if (startNotification) {
        await codexNotification({
          method: "turn/started", params: { threadId, turnId, turn: { id: turnId } },
        });
      }
      await refused();
      // This is the client's fallback when the start response has no turn id.
      return { threadId, turnId: pendingResponse ? `pending:${threadId}` : turnId };
    });
    await registry.startTurn({ backend: "codex", threadId: "thread-1", collaborationMode: { mode: "plan" }, input: [{ type: "text", text: "Plan the fix" }] });
    await refused();
    if (pendingResponse && !startNotification) {
      expect(registryModules(registry).turnState.hasRegisteredTurn("codex:thread-1:pending:thread-1")).toBe(true);
      await codexNotification({
        method: "turn/started", params: { threadId: "thread-1", turnId, turn: { id: turnId } },
      });
      await refused();
    }
    expect(registryModules(registry).turnState.collaborationMode(`codex:thread-1:${turnId}`)).toBe("plan");
    expect((registryModules(registry).turnState.collaborationMode("codex:thread-1:pending:thread-1") !== undefined)).toBe(false);
    expect(registryModules(registry).turnState.ownsExecution("thread-1:pending:thread-1")).toBe(false);
    expect(registryModules(registry).turnState.hasRegisteredTurn("codex:thread-1:pending:thread-1")).toBe(false);
    expect(registry.getActiveTurnForThread(context)?.turnId).toBe(turnId);
    expect(github).toHaveBeenCalledTimes(writesBefore);
    await bridge.gatedForgePrToolHandler("get_pull_request", { number: 9 }, context);
    expect(github).toHaveBeenLastCalledWith("get_pull_request", { number: 9 }, context);
    await codexNotification(terminal === "idle"
      ? { method: "thread/status/changed", params: { threadId: "thread-1", status: { type: "idle" } } }
      : { method: "turn/completed", params: { threadId: "thread-1", turnId, turn: { id: turnId, status: "completed", output: [] } } });
    expect(registryModules(registry).turnState.collaborationKeys().length).toBe(0);
    startCodexTurn.mockResolvedValueOnce({ threadId: "thread-1", turnId: nextTurnId });
    await registry.startTurn({ backend: "codex", threadId: "thread-1", input: [{ type: "text", text: "Implement the fix" }] });
    await bridge.gatedForgePrToolHandler("create_pull_request", args, { ...context, turnId: nextTurnId });
    expect(github).toHaveBeenCalledTimes(writesBefore + 2);
    await codexNotification({
      method: "turn/completed", params: { threadId: "thread-1", turnId: nextTurnId, turn: { id: nextTurnId, status: "completed", output: [] } },
    });
    expect(registryModules(registry).turnState.collaborationKeys().length).toBe(0);
  }

  it.each([
    { startNotification: true, terminal: "completed" },
    { startNotification: false, terminal: "completed" },
    { startNotification: true, terminal: "idle" },
    { startNotification: false, terminal: "idle" },
  ] as const)("keeps the Codex plan rule through turn start and clears it before the next default turn (start notification: $startNotification, terminal: $terminal)", assertCodexPlanLifecycle);

  it("keeps the Codex plan guard when a pending start response precedes the real turn id", async () => {
    await assertCodexPlanLifecycle({ startNotification: false, terminal: "completed", pendingResponse: true });
  });

  it("follows the provider's real-id binding for either start-response order", async () => {
    await fc.assert(fc.asyncProperty(fc.record({
      startNotification: fc.boolean(), pendingResponse: fc.boolean(), terminal: fc.constantFrom("completed", "idle"),
    }), async (lifecycle) => {
      try {
        await assertCodexPlanLifecycle(lifecycle);
      } finally {
        // A failed run must not leave an occupied turn for the next shrink.
        await codexNotification({ method: "thread/status/changed", params: { threadId: "thread-1", status: { type: "idle" } } });
      }
    }), { numRuns: 25 });
  });

  it("forgets Codex plan mode when turn start fails", async () => {
    registryModules(registry).turnState.unregisterTurn("codex:thread-1:turn-1");
    registryModules(registry).turnState.forgetExecution("thread-1:turn-1");
    startCodexTurn.mockRejectedValueOnce(new Error("Fixture start failure"));
    await expect(registry.startTurn({
      backend: "codex", threadId: "thread-1", collaborationMode: { mode: "plan" }, input: [{ type: "text", text: "Plan the fix" }],
    })).rejects.toThrow("Fixture start failure");
    expect(registryModules(registry).turnState.collaborationKeys().length).toBe(0);
  });

  it.each([
    { pendingResponse: false, replayPreviousTurn: false },
    { pendingResponse: true, replayPreviousTurn: false },
    { pendingResponse: true, replayPreviousTurn: true },
  ])("does not resurrect Codex plan mode when the turn completes before its start response (pending response: $pendingResponse, replay: $replayPreviousTurn)", async ({ pendingResponse, replayPreviousTurn }) => {
    registryModules(registry).turnState.unregisterTurn("codex:thread-1:turn-1");
    registryModules(registry).turnState.forgetExecution("thread-1:turn-1");
    const threadId = "thread-1";
    const deliverTurn = async (turnId: string) => {
      await codexNotification({
        method: "turn/started", params: { threadId, turnId, turn: { id: turnId } },
      });
      await codexNotification({
        method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
      });
    };
    if (replayPreviousTurn) await deliverTurn("turn-1");
    startCodexTurn.mockImplementationOnce(async () => {
      if (replayPreviousTurn) await deliverTurn("turn-1");
      await deliverTurn("turn-2");
      return { threadId, turnId: pendingResponse ? `pending:${threadId}` : "turn-2" };
    });
    const identity = { backend: "codex" as const, threadId };
    await expect(registry.startTurn({
      ...identity, collaborationMode: { mode: "plan" }, input: [{ type: "text", text: "Plan the fix" }],
    })).resolves.toEqual({ ...identity, turnId: "turn-2" });
    const { turnState } = registryModules(registry);
    expect(turnState.collaborationKeys()).toEqual([]);
    expect(turnState.retryOperation(threadId)).toBeUndefined();
    expect(registry.isThreadTurnOccupied(identity)).toBe(false);
  });

  describe("in a Claude thread", () => {
    type ClaudeModes = {
      liveExecutionMode(threadId: string): ThreadExecutionMode | undefined;
      executionMode(threadId: string): Promise<ThreadExecutionMode>;
    };
    let live: ThreadExecutionMode | undefined;
    let saved: ThreadExecutionMode;
    let prompts: ReturnType<typeof vi.fn<() => void>>;
    const claudeCall = (operation: Parameters<ForgePrToolHandler>[0], args: Parameters<ForgePrToolHandler>[1]) =>
      registryModules(registry).forgeToolBridge.gatedForgePrToolHandler(
        operation, args, { backend: "claude", threadId: "thread-1", turnId: "turn-1", transport: "mcp" });
    const createPr = () => claudeCall("create_pull_request", { title: "fix: tests", head: "fix/tests", draft: true });
    const merge = () => claudeCall("merge_pull_request", { number: 9, expectedHeadSha: "a".repeat(40) });
    async function decline(call: Promise<unknown>, approval: Promise<AppServerMcpElicitationRequestNotification>) {
      const notification = await approval;
      await registry.submitServerRequest({
        backend: "claude", threadId: "thread-1", turnId: "turn-1", requestId: String(notification.params.requestId),
        response: { action: "decline", content: null, _meta: null },
      });
      await expect(call).rejects.toMatchObject({ code: "declined" });
    }

    beforeEach(() => {
      live = undefined;
      saved = "default";
      const claude = (registry as unknown as { claudeBackend: ClaudeModes }).claudeBackend;
      vi.spyOn(claude, "liveExecutionMode").mockImplementation(() => live);
      vi.spyOn(claude, "executionMode").mockImplementation(async () => saved);
      prompts = vi.fn<() => void>();
      registry.onEvent((event) => { if (event.notification.method === "mcpServer/elicitation/request") prompts(); });
    });

    it("runs every Auto group without asking under bypass permissions, merging included", async () => {
      live = "full-access";
      policy.access.approve_merge = "auto";
      await createPr();
      await merge();
      expect(prompts).not.toHaveBeenCalled();
      expect(github).toHaveBeenCalledTimes(2);
    });

    it("runs Auto groups without asking in Claude's Auto mode, and raises a durable merge card for approve_merge", async () => {
      live = "auto";
      policy.access.approve_merge = "auto";
      await createPr();
      expect(prompts).not.toHaveBeenCalled();
      const mergeResult = await merge();
      expect(mergeResult).toMatchObject({ status: "approval_requested", merged: false });
      expect(prompts).not.toHaveBeenCalled();
      expect(mergeTodoAdd).toHaveBeenCalledTimes(1);
      expect(github).toHaveBeenCalledTimes(1);
    });

    it("asks in a Default Access turn", async () => {
      live = "default";
      await decline(createPr(), nextApproval());
      expect(github).not.toHaveBeenCalled();
    });

    // Claude launches with the forge tools pre-allowed (`claudeAllowedTools`),
    // so this gate is the only one: Allow must run, and Ask must card.
    it("runs reads and Allow groups without a card in a Default Access turn", async () => {
      live = "default";
      policy.access.comments = "allow";
      await claudeCall("get_pull_request", { number: 9 });
      await claudeCall("add_issue_comment", { number: 9, body: "Fixed." });
      expect(prompts).not.toHaveBeenCalled();
      expect(github).toHaveBeenCalledTimes(2);
    });

    it.each(["default", "auto"] as const)("raises a durable merge card and keeps approving reviews on a card in a %s turn", async (mode) => {
      live = mode;
      policy.access.comments = "allow";
      policy.access.approve_merge = "auto";
      expect(await merge()).toMatchObject({ status: "approval_requested", merged: false });
      expect(mergeTodoAdd).toHaveBeenCalledTimes(1);
      await decline(claudeCall("submit_pull_request_review", { number: 9, event: "APPROVE" }), nextApproval());
      expect(prompts).toHaveBeenCalledTimes(1);
      expect(github).not.toHaveBeenCalled();
    });

    it("refuses an Off group's tool by name without a card", async () => {
      live = "default";
      policy.access.issues = "off";
      policy.access.read = "off";
      await expect(claudeCall("create_issue", { title: "Flaky test" })).rejects.toMatchObject({ code: "tools_disabled" });
      await expect(claudeCall("get_issue", { number: 3 })).rejects.toMatchObject({ code: "tools_disabled" });
      expect(prompts).not.toHaveBeenCalled();
      expect(github).not.toHaveBeenCalled();
    });

    it("follows the open process over the saved mode, and the saved mode with no process", async () => {
      saved = "full-access";
      live = "default";
      await decline(createPr(), nextApproval());
      expect(github).not.toHaveBeenCalled();
      live = undefined;
      await createPr();
      expect(github).toHaveBeenCalledTimes(1);
    });

    it("refuses Auto writes from an Auto-mode automation, which no one can review", async () => {
      live = "auto";
      headlessAutomationRecords(registry).set("claude:thread-1:turn-1", {
        agentThreadId: "thread-1", automationRunId: "run-1", executionMode: "auto", queueEntryId: "queue-1",
      });
      await expect(createPr()).rejects.toMatchObject({ code: "approval_required" });
      expect(github).not.toHaveBeenCalled();
    });
  });

  it("treats an approving review as an approve-and-merge decision", async () => {
    policy.access.comments = "allow";
    policy.access.approve_merge = "off";
    const comment = await internals.handleServerRequest("codex", request("submit_pull_request_review", { number: 9, event: "COMMENT", body: "Looks close." }, "call-review-comment"));
    expect(comment.success).toBe(true);
    const approve = await internals.handleServerRequest("codex", request("submit_pull_request_review", { number: 9, event: "APPROVE" }, "call-review-approve"));
    expect(text(approve)).toContain("Approve and merge is Off");
  });

  it("remembers a conversation grant for comments until the setting changes", async () => {
    const first = nextApproval();
    const pending = internals.handleServerRequest("codex", request("reply_to_review_comment", { number: 9, commentId: 4, body: "Fixed." }, "call-reply-1"));
    const notification = await first;
    expect(notification.params._meta).toMatchObject({ persist: ["session"] });
    await answer(notification, "accept", "session");
    expect((await pending).success).toBe(true);
    expect((await internals.handleServerRequest("codex", request("reply_to_review_comment", { number: 9, commentId: 5, body: "Done." }, "call-reply-2"))).success).toBe(true);
    expect(github).toHaveBeenCalledTimes(2);
    policy.access.comments = "ask";
    const again = nextApproval();
    const third = internals.handleServerRequest("codex", request("reply_to_review_comment", { number: 9, commentId: 6, body: "Also done." }, "call-reply-3"));
    await answer(await again, "accept");
    expect((await third).success).toBe(true);
  });

  describe("an approval still open when the turn ends", () => {
    let addTodo: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      addTodo = vi.fn(async (_context: unknown, input: { title: string }) => ({ todo: { id: "todo-1", ...input }, created: true }));
      registry.setPwrAgentThreadTodoHandler({ add: addTodo, update: vi.fn(), list: vi.fn(() => []), resolve: vi.fn() } as never);
    });
    const endTurn = async (status: "completed" | "interrupted") => await registry.publishLocalEvent({
      backend: "codex",
      notification: { method: "turn/completed", params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status, output: [] } } },
    });

    it("leaves the operator a to-do saying the request was withdrawn", async () => {
      const prompt = nextApproval();
      const pending = internals.handleServerRequest("codex", request("create_pull_request", { title: "fix: tests", head: "fix/tests" }, "call-pr-ended"));
      await prompt;
      await endTurn("completed");
      await pending;
      expect(github).not.toHaveBeenCalled();
      expect(registry.getPendingRequestForThread({ backend: "codex", threadId: "thread-1" })).toBeUndefined();
      await vi.waitFor(() => expect(addTodo).toHaveBeenCalledTimes(1));
      const [context, input] = addTodo.mock.calls[0]!;
      expect(context).toEqual({ backend: "codex", threadId: "thread-1" });
      expect(input).toMatchObject({ key: "forge-approval-withdrawn", title: "Reply to retry the withdrawn GitHub request" });
      expect(input.detail).toContain("Allow the agent to open a pull request on GitHub?");
      expect(input.detail).toContain("nothing ran");
      expect(input).not.toHaveProperty("action");
    });

    it("leaves the to-do when the turn fails while the card waits", async () => {
      const prompt = nextApproval();
      const pending = internals.handleServerRequest("codex", request("create_pull_request", { title: "fix: tests", head: "fix/tests" }, "call-pr-failed"));
      await prompt;
      await registry.publishLocalEvent({
        backend: "codex",
        notification: { method: "turn/failed", params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "failed", error: { message: "Connection lost" } } } },
      });
      await pending;
      await vi.waitFor(() => expect(addTodo).toHaveBeenCalledTimes(1));
    });

    it("leaves no to-do when the operator stopped the turn", async () => {
      const prompt = nextApproval();
      const pending = internals.handleServerRequest("codex", request("create_pull_request", { title: "fix: tests", head: "fix/tests" }, "call-pr-stopped"));
      await prompt;
      await endTurn("interrupted");
      await pending;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(addTodo).not.toHaveBeenCalled();
    });

    it.each(["completed", "failed", "interrupted", "cancelled"] as const)("handles an MCP tool timeout abort before a %s turn end", async (terminal) => {
      addTodo.mockClear();
      const controller = new AbortController();
      const prompt = nextApproval();
      const pending = bridge.gatedForgePrToolHandler(
        "create_pull_request",
        { title: "fix: tests", head: "fix/tests" },
        { backend: "codex", threadId: "thread-1", turnId: "turn-1", transport: "mcp", signal: controller.signal },
      );
      await prompt;
      // Simulate a 60-minute MCP tool timeout aborting the request before the turn finishes.
      controller.abort(new DOMException("The MCP request timed out.", "TimeoutError"));
      await expect(pending).rejects.toBeDefined();
      if (terminal === "failed") {
        await registry.publishLocalEvent({
          backend: "codex",
          notification: { method: "turn/failed", params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "failed", error: { message: "Timed out" } } } },
        });
      } else if (terminal === "cancelled") {
        await registry.publishLocalEvent({
          backend: "codex",
          notification: { method: "turn/cancelled", params: { threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "cancelled" } } },
        });
      } else {
        await endTurn(terminal);
      }
      const shouldRaise = terminal === "completed" || terminal === "failed";
      if (shouldRaise) {
        await vi.waitFor(() => expect(addTodo).toHaveBeenCalledTimes(1));
      } else {
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(addTodo).not.toHaveBeenCalled();
      }
    });

    it("tells the agent in get_thread_status that its call waits on the operator", async () => {
      const prompt = nextApproval();
      const pending = internals.handleServerRequest("codex", request("create_pull_request", { title: "fix: tests", head: "fix/tests" }, "call-pr-status"));
      await prompt;
      const status = JSON.parse(text(await internals.handleServerRequest("codex", request("get_thread_status", {}, "call-status")))) as {
        thread: { pendingApprovals?: Array<{ serverName?: string; message?: string }>; pendingApprovalGuidance?: string };
      };
      expect(status.thread.pendingApprovals).toEqual([
        { method: "mcpServer/elicitation/request", serverName: "GitHub", message: "Allow the agent to open a pull request on GitHub?" },
      ]);
      expect(status.thread.pendingApprovalGuidance).toContain("withdrawn");
      await endTurn("interrupted");
      await pending;
    });
  });

  it("hides tools the policy turned off from new turns", async () => {
    policy.access.read = "off";
    policy.access.approve_merge = "off";
    const internalsWithCatalog = registry as unknown as { buildCodexParentDynamicTools(tokenMiser: boolean, discovery?: boolean): Promise<Array<{ name: string; tools?: Array<{ name: string }> }>> };
    const names = (await internalsWithCatalog.buildCodexParentDynamicTools(false, false)).flatMap((tool) => tool.tools?.map((nested) => nested.name) ?? [tool.name]);
    expect(names).toContain("create_pull_request");
    expect(names).toContain("submit_pull_request_review");
    expect(names).not.toContain("get_forge_status");
    expect(names).not.toContain("get_pull_request");
    expect(names).not.toContain("merge_pull_request");
  });
});
