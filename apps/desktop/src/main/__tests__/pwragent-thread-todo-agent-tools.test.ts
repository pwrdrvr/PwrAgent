import * as containment from "../member-containment";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import {
  THREAD_TODO_ITEM_TEXT_MAX_LENGTH,
  THREAD_TODO_MAX_ITEMS,
  THREAD_TODO_MAX_PREREQUISITES,
} from "@pwragent/shared/contracts/thread-todos";
import type { AgentToolCallContext } from "../agent-tools/agent-tool-definition";
import {
  buildPwrAgentThreadTodoToolDefinitions,
  normalizeAddTodoArgs,
  normalizePullRequestReference,
  normalizeUpdateTodoArgs,
  type PwrAgentThreadTodoHandler,
} from "../agent-tools/pwragent-thread-todo-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { runGitCommand } from "../app-server/git-executable";
import * as gitRemote from "../pr-status/git-remote";
import { GithubPrFetcher } from "../pr-status/github-pr-fetcher";
import { PullRequestRepositoryAliases } from "../pr-status/pr-repository-aliases";
import * as appState from "../state/app-state";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import type { ThreadTodoFeedOwner } from "../thread-todos/thread-todo-feed";
import { ThreadTodoError, ThreadTodoService } from "../thread-todos/thread-todo-service";
import {
  installThreadTodoRuntime,
  resetThreadTodoServiceForTests,
  setThreadTodoMergeOfferGate,
} from "../thread-todos/thread-todo-runtime";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const CONTEXT: AgentToolCallContext = {
  backend: "codex",
  threadId: "thread-a",
  transport: "codex_dynamic_tool",
};

const TODO: ThreadTodo = {
  id: "todo-1",
  backend: "codex",
  threadId: "thread-a",
  kind: "reminder",
  status: "open",
  title: "Check the docs",
  createdAt: 1,
  updatedAt: 1,
};

function tool(
  name: "add_todo" | "update_todo" | "list_todos" | "resolve_todo",
  handler: PwrAgentThreadTodoHandler | undefined,
) {
  const definition = buildPwrAgentThreadTodoToolDefinitions(handler)
    .find((entry) => entry.name === name);
  if (!definition) throw new Error(`missing ${name}`);
  return definition;
}

function createHandler(): PwrAgentThreadTodoHandler {
  return {
    add: vi.fn(async () => ({ todo: TODO, created: true })),
    update: vi.fn(async () => TODO),
    list: vi.fn(() => [TODO]),
    resolve: vi.fn(() => ({ ...TODO, status: "done" as const })),
  };
}

function reviewPr(number: number, repo = "widgets"): PrSummary {
  return {
    provider: "github.com", org: "acme", repo, number, state: "passing",
    url: `https://github.com/acme/${repo}/pull/${number}`,
  };
}

async function reviewTodoRuntime(
  cwd: string,
  prs: PrSummary[] = [],
  aliases = new PullRequestRepositoryAliases(),
  director = false,
  mergeOfferGate?: (thread: { backend: string; threadId: string }, pullRequest: string) => Promise<string | undefined>,
) {
  const db = openInMemoryStateDb();
  onTestFinished(() => {
    setThreadTodoMergeOfferGate(undefined);
    resetThreadTodoServiceForTests();
    vi.restoreAllMocks();
    db.close();
  });
  const overlay = new SqliteOverlayStore(db);
  vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
  vi.spyOn(appState, "getAppOverlayStore").mockReturnValue(overlay);
  if (prs.length) await overlay.setThreadPullRequests({ ...CONTEXT, prs });
  let handler: PwrAgentThreadTodoHandler | undefined;
  const registry = {
    onEvent: () => () => {},
    isPrivateDirectorWorker: (_backend: string, threadId: string) => director && threadId === "private-worker",
    canDirectorOpenThread: ({ turnId }: { turnId?: string }) => director && turnId === "active-turn",
    resolveAgentCallerExecutionMode: async () => "default",
    setPwrAgentThreadTodoHandler: (value: PwrAgentThreadTodoHandler) => { handler = value; },
    resolveThreadWorkspaceCwd: async () => cwd,
    resolveThreadPrimaryDirectory: async () => undefined,
    canonicalizeNavigationPullRequests: async (rows: PrSummary[]) => rows.map((row) => aliases.canonicalize(row)),
  };
  const federation = vi.fn(async () => ({
    ok: true as const, data: {
      instanceId: "studio", instanceLabel: "Studio", isLocal: false, complete: true,
      backends: [{ backend: "claude" as const, label: "Claude", models: ["studio-model"],
        modelOptions: [{ id: "studio-model", reasoningEfforts: ["high", "medium"] }] }],
      projects: [{ key: "directory:/studio", label: "Studio project", path: "/studio", kind: "directory" as const, backend: "codex" as const, hasLaunchpad: true },
        { key: "workspace:/scratch", kind: "workspace" as const, label: "Scratch", path: "/scratch", hasLaunchpad: true }],
    },
  }));
  setThreadTodoMergeOfferGate(mergeOfferGate);
  const loadOwners = vi.fn<() => Promise<ThreadTodoFeedOwner[]>>(async () => []);
  const broadcast = vi.fn();
  installThreadTodoRuntime({
    registry: registry as unknown as DesktopBackendRegistry,
    ...(director ? { federation } : {}),
    broadcast, listProjects: async () => [], readDefaultMergeMethod: () => "squash",
    feed: { loadOwners, managedThreadKeys: () => new Set(), onDelta: () => {} },
  });
  return {
    overlay, loadOwners, broadcast,
    // Public placement writes always record a backend and reject cycles.
    // Seed legacy and cyclic rows in the same storage the tools actually read.
    seedLink(threadId: string, parentThreadId: string, backend: "claude" | "codex" = "claude", handoff = false) {
      db.raw.prepare("INSERT OR REPLACE INTO threads(thread_id, payload) VALUES (?, ?)").run(
        backend + ":" + threadId, JSON.stringify({
          backend, threadId, parentThreadId, parentThreadBackend: backend === "codex" ? backend : undefined,
          executionMode: "default", extraLinkedDirectories: [],
          ...(handoff ? {
            handoffOrigin: {
              sourceBackend: backend, sourceThreadId: parentThreadId, groupingMode: "subthread", seedMode: "clean",
              createdAt: 1, workspace: {
                mode: "none", git: { kind: "none", worktreeCreationAvailable: false, unavailableReason: "none" },
              },
            },
          } : {}),
        }),
      );
    },
    handler: () => handler!,
    dispatchAdd: (args: Record<string, unknown>, context: AgentToolCallContext) => tool("add_todo", handler).dispatch(args, context),
    federation,
    openCards: () => new ThreadTodoStore(db).list({ status: "open" }),
    add: (pullRequest: string | number) => tool("add_todo", handler).dispatch({
      title: "Review the PR", action: { type: "start_review", pullRequest },
    }, CONTEXT),
    stored: () => new ThreadTodoStore(db).list({ ...CONTEXT, status: "open" }),
  };
}

async function reviewTodoGitCheckout() {
  const cwd = await mkdtemp(join(tmpdir(), "pwragent-todo-review-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => runGitCommand(cwd, args);
  await git("init", "--quiet");
  return { cwd, git };
}

describe("normalizePullRequestReference", () => {
  it("accepts an existing thread request and rejects invalid destinations", () => {
    const action = { type: "send_message", prompt: "Refresh #42", target: { backend: "codex", threadId: "owner", title: "PR owner" } };
    expect(normalizeAddTodoArgs({ title: "Refresh the PR", action })).toMatchObject({ ok: true, value: { action } });
    for (const target of [null, {}, { backend: "unknown", threadId: "owner" }, { backend: "codex", threadId: " " }]) {
      expect(normalizeAddTodoArgs({ title: "Refresh", action: { ...action, target } }).ok).toBe(false);
    }
  });
  it.each([
    [42, "42"],
    ["42", "42"],
    ["#42", "42"],
    [" #7 ", "7"],
    ["https://github.com/acme/widgets/pull/42", "https://github.com/acme/widgets/pull/42"],
    ["https://github.com/acme/widgets/pull/42/", "https://github.com/acme/widgets/pull/42"],
  ])("accepts %j", (input, expected) => {
    expect(normalizePullRequestReference(input)).toBe(expected);
  });

  it.each([
    0,
    -3,
    1.5,
    "",
    "feature/branch",
    "042",
    "https://gitlab.com/acme/widgets/-/merge_requests/4",
    "https://github.com/acme/widgets/issues/42",
    "https://github.com/acme/widgets/pull/42/files",
  ])("refuses %j", (input) => {
    expect(normalizePullRequestReference(input)).toBeUndefined();
  });
});

describe("normalizeAddTodoArgs", () => {
  it("requires a title", () => {
    expect(normalizeAddTodoArgs({ title: "   " })).toMatchObject({ ok: false });
  });

  it("proposes a hands-off rule with the repository normalized, and refuses one it cannot hold", () => {
    expect(normalizeAddTodoArgs({
      title: "Leave taken-over PRs to their maintainers",
      action: { type: "add_forge_hands_off_rule", repository: "https://github.com/upstream/t3code.git", label: " takeover:* " },
    })).toEqual({
      ok: true,
      value: {
        title: "Leave taken-over PRs to their maintainers",
        action: { type: "add_forge_hands_off_rule", repository: "upstream/t3code", label: "takeover:*" },
      },
    });
    expect(normalizeAddTodoArgs({
      title: "Every upstream PR", action: { type: "add_forge_hands_off_rule", repository: "upstream/t3code", label: "  " },
    })).toMatchObject({ ok: true, value: { action: { type: "add_forge_hands_off_rule", repository: "upstream/t3code" } } });
    for (const action of [
      { type: "add_forge_hands_off_rule" },
      { type: "add_forge_hands_off_rule", repository: "t3code" },
      { type: "add_forge_hands_off_rule", repository: "upstream/t3code", label: 7 },
      { type: "add_forge_hands_off_rule", repository: "upstream/t3code", label: "x".repeat(201) },
    ]) {
      expect(normalizeAddTodoArgs({ title: "Rule", action })).toMatchObject({ ok: false });
    }
  });

  it("leaves the merge method to the operator", () => {
    expect(normalizeAddTodoArgs({
      title: "Merge",
      action: { type: "merge_pull_request", pullRequest: 12, method: "rebase" },
    })).toEqual({
      ok: true,
      value: {
        title: "Merge",
        action: { type: "merge_pull_request", pullRequest: "12" },
      },
    });
  });

  it("retains the PR identity for every valid review URL", () => {
    fc.assert(fc.property(fc.nat({ max: 1_000_000 }), fc.boolean(), (index, trailingSlash) => {
      const pullRequest = `https://github.com/acme/widgets/pull/${index + 1}`;
      expect(normalizeAddTodoArgs({
        title: "Review the PR",
        action: { type: "start_review", pullRequest: trailingSlash ? `${pullRequest}/` : pullRequest },
      })).toMatchObject({ ok: true, value: { action: { type: "start_review", pullRequest } } });
    }));
  });

  it("still allows a review card with no PR specified", () => {
    const action = { type: "start_review" };
    expect(normalizeAddTodoArgs({ title: "Review the patch", action }))
      .toMatchObject({ ok: true, value: { action } });
  });

  it("keeps a handoff's optional fields and drops blank ones", () => {
    expect(normalizeAddTodoArgs({
      title: "Hand off",
      detail: "  ",
      key: "handoff",
      action: {
        type: "start_thread",
        prompt: "Write the tests",
        model: "",
        workMode: "worktree",
      },
    })).toEqual({
      ok: true,
      value: {
        title: "Hand off",
        key: "handoff",
        action: { type: "start_thread", prompt: "Write the tests", workMode: "worktree" },
      },
    });
  });

  it("passes a named project through for the runtime to resolve", () => {
    expect(normalizeAddTodoArgs({ title: "Build it", project: " PwrSnap " })).toEqual({
      ok: true,
      value: { title: "Build it", project: "PwrSnap" },
    });
    expect(normalizeAddTodoArgs({ title: "Build it", project: "x".repeat(1_001) }))
      .toMatchObject({ ok: false });
  });

  it("keeps a handoff's permissions and refuses an unknown one", () => {
    expect(normalizeAddTodoArgs({
      title: "Hand off",
      action: { type: "start_thread", prompt: "Go", executionMode: "auto" },
    })).toMatchObject({
      ok: true,
      value: { action: { type: "start_thread", prompt: "Go", executionMode: "auto" } },
    });
    expect(normalizeAddTodoArgs({
      title: "Hand off",
      action: { type: "start_thread", prompt: "Go", executionMode: "yolo" },
    })).toMatchObject({ ok: false });
  });

  it("refuses an unknown action type and a bad work mode", () => {
    expect(normalizeAddTodoArgs({ title: "x", action: { type: "deploy" } }))
      .toMatchObject({ ok: false });
    expect(normalizeAddTodoArgs({
      title: "x",
      action: { type: "start_thread", prompt: "go", workMode: "cloud" },
    })).toMatchObject({ ok: false });
  });
});

describe("checklist arguments", () => {
  it("takes steps as trimmed strings within the limits", () => {
    expect(normalizeAddTodoArgs({ title: "Ship", items: ["  Run the tests ", "Docs"] }))
      .toEqual({ ok: true, value: { title: "Ship", items: ["Run the tests", "Docs"] } });
    expect(normalizeAddTodoArgs({ title: "Ship", items: [] }))
      .toEqual({ ok: true, value: { title: "Ship", items: [] } });
    for (const items of [
      "Run the tests",
      ["Run the tests", ""],
      [{ text: "Run the tests" }],
      ["x".repeat(THREAD_TODO_ITEM_TEXT_MAX_LENGTH + 1)],
      Array.from({ length: THREAD_TODO_MAX_ITEMS + 1 }, (_, index) => `Step ${index}`),
    ]) {
      expect(normalizeAddTodoArgs({ title: "Ship", items })).toMatchObject({ ok: false });
    }
  });

  it("takes prerequisites beside the steps", () => {
    expect(normalizeAddTodoArgs({ title: "Build", items: ["Implement"], prerequisites: [" Clone "] }))
      .toEqual({ ok: true, value: { title: "Build", items: ["Implement"], prerequisites: ["Clone"] } });
    expect(normalizeAddTodoArgs({ title: "Build", prerequisites: "Clone" })).toMatchObject({ ok: false });
    // They show in full on a resting card, so they have a smaller cap.
    const tooMany = Array.from({ length: THREAD_TODO_MAX_PREREQUISITES + 1 }, (_, index) => `P${index}`);
    expect(normalizeAddTodoArgs({ title: "Build", prerequisites: tooMany })).toMatchObject({
      ok: false,
      message: `add_todo prerequisites may hold at most ${THREAD_TODO_MAX_PREREQUISITES} steps.`,
    });
    expect(normalizeUpdateTodoArgs({ id: "todo-1", prerequisites: [] }))
      .toEqual({ ok: true, target: { id: "todo-1" }, value: { prerequisites: [] } });
    expect(normalizeUpdateTodoArgs({ id: "todo-1", prerequisites: [""] })).toMatchObject({ ok: false });
  });

  it("reads restated steps and step ids to tick on update", () => {
    expect(normalizeUpdateTodoArgs({ key: "ship", items: ["A"], check: ["s-1", "s-1"], uncheck: [] }))
      .toEqual({ ok: true, target: { key: "ship" }, value: { items: ["A"], check: ["s-1"] } });
    expect(normalizeUpdateTodoArgs({ id: "todo-1", uncheck: ["s-2"] }))
      .toEqual({ ok: true, target: { id: "todo-1" }, value: { uncheck: ["s-2"] } });
    expect(normalizeUpdateTodoArgs({ id: "todo-1", check: "s-1" })).toMatchObject({ ok: false });
    expect(normalizeUpdateTodoArgs({ id: "todo-1", check: [""] })).toMatchObject({ ok: false });
    expect(normalizeUpdateTodoArgs({ id: "todo-1", check: [] })).toMatchObject({ ok: false });
  });

  it("describes steps, ticking and the override in the schemas", () => {
    const add = tool("add_todo", undefined).inputSchema as {
      properties: { items: { type: string; maxItems: number; description: string } };
    };
    expect(add.properties.items).toMatchObject({ type: "array", maxItems: THREAD_TODO_MAX_ITEMS });
    expect(add.properties.items.description).toContain("keeps its id and checked state");
    const update = tool("update_todo", undefined).inputSchema as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(update.properties)).toEqual(
      expect.arrayContaining(["items", "prerequisites", "check", "uncheck"]),
    );
    expect(Object.keys(add.properties)).toContain("prerequisites");
    // Steps on a handoff are the new thread's work; only prerequisites block.
    expect(tool("add_todo", undefined).description)
      .toContain("items are the new thread's plan and never block starting it");
    const resolve = tool("resolve_todo", undefined).inputSchema as {
      properties: Record<string, { type: string }>;
    };
    expect(resolve.properties.allowOpenItems).toMatchObject({ type: "boolean" });
    expect(tool("resolve_todo", undefined).description).toContain("unchecked");
  });
});

describe("normalizeUpdateTodoArgs", () => {
  it("reads only the fields given, as a patch", () => {
    expect(normalizeUpdateTodoArgs({
      id: "todo-1",
      model: "GPT-6.1-Sol",
      reasoningEffort: "xhigh",
      executionMode: "auto",
    })).toEqual({
      ok: true,
      target: { id: "todo-1" },
      value: { action: { model: "GPT-6.1-Sol", reasoningEffort: "xhigh", executionMode: "auto" } },
    });
  });

  it("clears an optional field with an empty string", () => {
    expect(normalizeUpdateTodoArgs({
      key: "handoff",
      detail: "",
      project: "",
      model: "",
      executionMode: "",
    })).toEqual({
      ok: true,
      target: { key: "handoff" },
      value: { detail: null, project: null, action: { model: null, executionMode: null } },
    });
  });

  it("needs a target and something to change, and refuses bad values", () => {
    expect(normalizeUpdateTodoArgs({ model: "x" })).toMatchObject({ ok: false });
    expect(normalizeUpdateTodoArgs({ id: "todo-1" })).toMatchObject({ ok: false });
    expect(normalizeUpdateTodoArgs({ id: "todo-1", title: " " })).toMatchObject({ ok: false });
    expect(normalizeUpdateTodoArgs({ id: "todo-1", prompt: "" })).toMatchObject({ ok: false });
    expect(normalizeUpdateTodoArgs({ id: "todo-1", executionMode: "yolo" }))
      .toMatchObject({ ok: false });
    expect(normalizeUpdateTodoArgs({ id: "todo-1", pullRequest: "main" }))
      .toMatchObject({ ok: false });
  });
});

describe("thread to-do tool dispatch", () => {
  it.each([
    { name: "an unattached PR's explicit URL", reference: "https://github.com/acme/widgets/pull/41/", storedNumber: 41 },
    { name: "an attached PR number", reference: 42, storedNumber: 42 },
    { name: "a PR number in the checkout's repository", reference: "#43", storedNumber: 43 },
    { name: "a missing PR number", reference: 44, error: "Could not resolve PR #44" },
    { name: "an ambiguous PR number", reference: 45, error: "PR #45 matches multiple attached PRs" },
    { name: "a branch name", reference: "main", error: "must be a PR number or a github.com pull request URL" },
    { name: "an unsafe PR number", reference: 1e21, error: "must be a PR number or a github.com pull request URL" },
  ])("resolves or refuses $name before storing a review card", async ({ reference, storedNumber, error }) => {
    const cwd = "/repo/worktree";
    const runtime = await reviewTodoRuntime(cwd, [reviewPr(42), reviewPr(45), reviewPr(45, "other")]);
    const resolveRepo = vi.spyOn(gitRemote, "resolveGitHubRepoForCheckoutAction")
      .mockResolvedValue({ host: "github.com", owner: "acme", repo: "widgets" });
    const fetchPr = vi.spyOn(GithubPrFetcher.prototype, "fetchPullRequestByUrl")
      .mockImplementation(async ({ url }) => url === reviewPr(43).url ? reviewPr(43) : undefined);
    const result = await runtime.add(reference);

    if (storedNumber !== undefined) {
      const action = { type: "start_review", pullRequest: reviewPr(storedNumber).url };
      expect(result).toMatchObject({ ok: true, data: { todo: { action } } });
      expect(runtime.stored().map((todo) => todo.action)).toEqual([action]);
    } else {
      expect(result).toMatchObject({ ok: false, code: "invalid_arguments", message: expect.stringContaining(error!) });
      expect(runtime.stored()).toEqual([]);
    }
    if (reference === "#43" || reference === 44) {
      expect(resolveRepo).toHaveBeenCalledWith(cwd);
      expect(fetchPr).toHaveBeenCalledWith({ cwd, url: reviewPr(storedNumber ?? 44).url });
    } else {
      expect(resolveRepo).not.toHaveBeenCalled();
      expect(fetchPr).not.toHaveBeenCalled();
    }
  });

  it.each([false, true])("stores the picker URL after a repository rename when the current URL is already stored: %s", async (hasCurrentRow) => {
    const old = reviewPr(42, "old-widgets");
    const current = reviewPr(42);
    const aliases = new PullRequestRepositoryAliases();
    aliases.learn(old.url, current);
    const runtime = await reviewTodoRuntime("/repo/worktree", hasCurrentRow ? [old, current] : [old], aliases);
    expect((await runtime.add(42)).ok).toBe(true);
    expect(runtime.stored().map((todo) => todo.action)).toEqual([
      { type: "start_review", pullRequest: current.url },
    ]);
  });

  it("uses Git's current origin after a cached origin is replaced", async () => {
    const { cwd, git } = await reviewTodoGitCheckout();
    const old = reviewPr(42, "old-widgets");
    const current = reviewPr(42);
    await git("remote", "add", "origin", "https://github.com/acme/old-widgets.git");
    await expect(gitRemote.resolveGitHubRepoForDirectory(cwd)).resolves.toMatchObject({ repo: old.repo });
    await git("remote", "set-url", "origin", "https://github.com/acme/widgets.git");
    await git("remote", "add", "upstream", "https://github.com/acme/other.git");
    const runtime = await reviewTodoRuntime(cwd);
    const fetchPr = vi.spyOn(GithubPrFetcher.prototype, "fetchPullRequestByUrl")
      .mockImplementation(async ({ url }) => [old, current].find((pr) => pr.url === url));

    expect((await runtime.add(42)).ok).toBe(true);
    expect(fetchPr).toHaveBeenCalledExactlyOnceWith({ cwd, url: current.url });
    expect(runtime.stored().map((todo) => todo.action)).toEqual([
      { type: "start_review", pullRequest: current.url },
    ]);
  });

  it.each([
    { name: "upstream as the only remote", remotes: { upstream: "github.com/acme/widgets" }, resolves: true },
    { name: "a GitLab origin and two names for one GitHub repo", remotes: {
      origin: "gitlab.com/acme/widgets", upstream: "github.com/acme/widgets", backup: "github.com/ACME/Widgets",
    }, resolves: true },
    { name: "two different GitHub remotes", remotes: {
      upstream: "github.com/acme/widgets", backup: "github.com/acme/other",
    }, resolves: false },
  ])("resolves against Git with $name", async ({ remotes, resolves }) => {
    const { cwd, git } = await reviewTodoGitCheckout();
    for (const [name, repo] of Object.entries(remotes)) {
      await git("remote", "add", name, `https://${repo}.git`);
    }
    const runtime = await reviewTodoRuntime(cwd);
    const pr = reviewPr(42);
    const fetchPr = vi.spyOn(GithubPrFetcher.prototype, "fetchPullRequestByUrl")
      .mockImplementation(async ({ url }) => url.toLowerCase() === pr.url ? pr : undefined);

    const result = await runtime.add(42);
    if (resolves) {
      expect(result.ok).toBe(true);
      expect(runtime.stored().map((todo) => todo.action)).toEqual([
        { type: "start_review", pullRequest: pr.url },
      ]);
    } else {
      expect(result).toMatchObject({ ok: false, code: "invalid_arguments" });
      expect(fetchPr).not.toHaveBeenCalled();
      expect(runtime.stored()).toEqual([]);
    }
  });

  it("updates one of the calling thread's cards", async () => {
    const handler = createHandler();
    const result = await tool("update_todo", handler).dispatch(
      { id: "todo-1", executionMode: "auto", threadId: "someone-else" },
      CONTEXT,
    );

    expect(result).toMatchObject({ ok: true, data: { todo: { id: "todo-1" } } });
    expect(handler.update).toHaveBeenCalledWith(
      { backend: "codex", threadId: "thread-a" },
      { id: "todo-1" },
      { action: { executionMode: "auto" } },
    );
  });

  it("raises a card for the calling thread, never one named in arguments", async () => {
    const handler = createHandler();
    const result = await tool("add_todo", handler).dispatch(
      { title: "Check the docs", threadId: "someone-else" },
      CONTEXT,
    );

    expect(result).toMatchObject({ ok: true, data: { created: true, todo: { id: "todo-1" } } });
    expect(handler.add).toHaveBeenCalledWith(
      { backend: "codex", threadId: "thread-a" },
      { title: "Check the docs" },
    );
  });

  it.each(["list_todos", "resolve_todo"] as const)("never joins parent links across a move in %s", async (name) => {
    const { handler, overlay } = await reviewTodoRuntime(process.cwd());
    const leaf = { backend: "codex" as const, threadId: "leaf" };
    const middle = { backend: "codex" as const, threadId: "middle" };
    const { todo } = await handler().add(leaf, { title: "Keep" });
    await overlay.setThreadParent({ ...leaf, parentThreadId: middle.threadId });
    const pending = tool(name, handler()).dispatch(name === "list_todos" ? leaf : { ...leaf, id: todo.id }, CONTEXT);
    // Both writes run synchronously before the next microtask. Neither the
    // original tree nor either subsequent tree puts leaf under the caller.
    const moved = overlay.setThreadParent({ ...leaf, parentThreadId: "side" });
    const attached = overlay.setThreadParent({ ...middle, parentThreadId: CONTEXT.threadId });
    await Promise.all([moved, attached]);
    expect(await pending).toMatchObject({ ok: false, code: "not_found" });
    expect(await handler().list(leaf, "open")).toMatchObject([{ id: todo.id }]);
  });

  it("indexes owner rows once per concurrent legacy batch and refreshes on the next call", async () => {
    const { handler, loadOwners, seedLink } = await reviewTodoRuntime(process.cwd());
    const list = tool("list_todos", handler());
    let visits = 0;
    const owners = Array.from({ length: 8 }, (_, i) => ({
      source: "codex" as const, title: "Owner",
      get id() { visits++; return i ? String(i) : CONTEXT.threadId; },
    }));
    loadOwners.mockResolvedValue(owners);
    const targets = ["first", "second", "third"].map((threadId) => {
      seedLink(threadId, CONTEXT.threadId);
      return { backend: "claude" as const, threadId };
    });
    const results = await Promise.all(targets.map((target) => list.dispatch(target, CONTEXT)));
    expect(results.every((result) => result.ok)).toBe(true);
    expect(visits).toBe(owners.length);
    loadOwners.mockResolvedValue([]);
    expect(await list.dispatch(targets[0]!, CONTEXT)).toMatchObject({ ok: false });
  });

  it("revokes both tools when a persisted handoff is detached", async () => {
    const { overlay, handler } = await reviewTodoRuntime(process.cwd());
    const target = { backend: "codex" as const, threadId: "handoff" };
    await overlay.setThreadParent({ ...target, parentThreadId: CONTEXT.threadId });
    await overlay.setThreadHandoffOrigin({
      ...target,
      handoffOrigin: {
        sourceBackend: CONTEXT.backend, sourceThreadId: CONTEXT.threadId, groupingMode: "subthread",
        seedMode: "clean", createdAt: 1, workspace: {
          mode: "none", git: { kind: "none", worktreeCreationAvailable: false, unavailableReason: "none" },
        },
      },
    });
    const { todo } = await handler().add(target, { title: "Keep" });
    const list = tool("list_todos", handler());
    expect(await list.dispatch(target, CONTEXT)).toMatchObject({ ok: true });
    await overlay.setThreadParent({ ...target, parentThreadId: null });
    expect((await overlay.getThreadOverlayState(target))?.handoffOrigin).toBeDefined();
    expect(await list.dispatch(target, CONTEXT)).toMatchObject({ ok: false, code: "not_found" });
    expect(await tool("resolve_todo", handler()).dispatch({ ...target, id: todo.id }, CONTEXT))
      .toMatchObject({ ok: false, code: "not_found" });
    expect(await handler().list(target, "open")).toMatchObject([{ id: todo.id }]);
  });

  it.each([true, false])("allows a remote edge above the caller (immediate=%s)", async (immediate) => {
    const { overlay, handler } = await reviewTodoRuntime(process.cwd());
    const target = { backend: "codex" as const, threadId: "local" };
    await overlay.setThreadParent({ ...target, parentThreadId: CONTEXT.threadId });
    if (!immediate) await overlay.setThreadParent({ ...CONTEXT, parentThreadId: "root" });
    await overlay.setThreadParent({
      backend: CONTEXT.backend, threadId: immediate ? CONTEXT.threadId : "root",
      parentThreadId: "remote", parentThreadInstanceId: "peer",
    });
    const { todo } = await handler().add(target, { title: "Local" });
    expect(await tool("list_todos", handler()).dispatch(target, CONTEXT)).toMatchObject({ ok: true });
    expect(await tool("resolve_todo", handler()).dispatch({ ...target, id: todo.id }, CONTEXT))
      .toMatchObject({ ok: true });
  });

  it.each([
    { sources: ["codex"], allowed: true },
    { sources: ["codex", "claude"], allowed: false },
    { sources: ["codex", "acp:other"], allowed: false },
    { sources: [], allowed: false },
  ] as const)("resolves legacy Claude parents against local owners $sources", async ({ sources, allowed }) => {
    const { seedLink, handler, loadOwners } = await reviewTodoRuntime(process.cwd());
    const target = { backend: "claude" as const, threadId: "legacy" };
    seedLink(target.threadId, CONTEXT.threadId);
    loadOwners.mockResolvedValue([
      ...sources.map((source) => ({ source, id: CONTEXT.threadId, title: "Parent" })),
      { source: "claude", id: CONTEXT.threadId, title: "Peer", federation: {} },
    ]);
    const { todo } = await handler().add(target, { title: "Legacy" });
    expect(await tool("list_todos", handler()).dispatch(target, CONTEXT)).toMatchObject({ ok: allowed });
    expect(await tool("resolve_todo", handler()).dispatch({ ...target, id: todo.id }, CONTEXT))
      .toMatchObject({ ok: allowed });
  });

  it.each(["parent", "handoff"] as const)("scopes both tools to the current subtree via %s", async (edge) => {
    const runtime = await reviewTodoRuntime(process.cwd());
    const handler = runtime.handler();
    const ref = (threadId: string) => ({ backend: "codex" as const, threadId });
    const parents = new Map([
      ["child", "thread-a"], ["leaf", "child"], ["sibling", "root"], ["thread-a", "root"],
      ["cycle", "loop"], ["loop", "cycle"], ["remote", "thread-a"], ["unrelated", "other-root"],
    ]);
    for (const [id, parent] of parents) {
      if (id === "remote") {
        await runtime.overlay.setThreadParent({ ...ref(id), parentThreadId: parent, parentThreadInstanceId: "peer" });
      } else {
        runtime.seedLink(id, parent, "codex", edge === "handoff");
      }
    }
    const list = tool("list_todos", handler);
    const resolve = tool("resolve_todo", handler);
    for (const [id, status] of [["child", "dismissed"], ["leaf", "done"]] as const) {
      const target = ref(id);
      const { todo } = await handler.add(target, { title: id, key: "shared" });
      expect(await list.dispatch(target, CONTEXT)).toMatchObject({ ok: true, data: { todos: [{ id: todo.id }] } });
      expect(await resolve.dispatch({ ...target, key: "shared", status }, CONTEXT)).toMatchObject({ ok: true });
      expect(await handler.list(target, status)).toMatchObject([{ id: todo.id }]);
    }
    const { todo } = await handler.add(ref("thread-a"), { title: "Keep", key: "shared" });
    for (const target of [
      ref("root"), ref("sibling"), ref("unrelated"), ref("missing"), ref("cycle"), ref("remote"),
    ]) {
      const denied = { ok: false, code: "not_found" };
      expect(await list.dispatch(target, CONTEXT)).toMatchObject(denied);
      expect(await resolve.dispatch({ ...target, key: "shared" }, CONTEXT)).toMatchObject(denied);
    }
    for (const target of [
      { ...ref("child"), instanceId: "peer" }, { ...ref("child"), backend: "invalid" },
      { threadId: "child" }, { backend: "codex" },
    ]) {
      const invalid = { ok: false, code: "invalid_arguments" };
      expect(await list.dispatch(target, CONTEXT)).toMatchObject(invalid);
      expect(await resolve.dispatch({ ...target, key: "shared" }, CONTEXT)).toMatchObject(invalid);
    }
    const leaf = ref("leaf");
    const card = await handler.add(leaf, { title: "Still open" });
    expect(await resolve.dispatch({ ...leaf, id: todo.id }, CONTEXT)).toMatchObject({ ok: false });
    expect(await resolve.dispatch({ ...leaf, id: card.todo.id, resolution: "sent_here" }, CONTEXT))
      .toMatchObject({ ok: false, code: "invalid_arguments" });
    runtime.seedLink("root", "leaf", "codex");
    expect(await list.dispatch(leaf, CONTEXT)).toMatchObject({ ok: false, code: "not_found" });
    expect(await resolve.dispatch({ ...leaf, id: card.todo.id }, CONTEXT))
      .toMatchObject({ ok: false, code: "not_found" });
    expect(await handler.list(leaf, "open")).toMatchObject([{ id: card.todo.id }]);
    expect(await handler.list(CONTEXT, "open")).toMatchObject([{ id: todo.id }]);
  });

  it("defaults list to open and resolve to done", async () => {
    const handler = createHandler();
    await tool("list_todos", handler).dispatch({}, CONTEXT);
    expect(handler.list).toHaveBeenCalledWith({ backend: "codex", threadId: "thread-a" }, "open");

    await tool("resolve_todo", handler).dispatch({ key: "review" }, CONTEXT);
    expect(handler.resolve).toHaveBeenCalledWith(
      { backend: "codex", threadId: "thread-a" },
      { key: "review", status: "done" },
    );
  });

  it("points a card's project at list_instance_projects", () => {
    const add = tool("add_todo", undefined);
    expect(add.description).toContain("list_instance_projects");
    for (const name of ["add_todo", "update_todo"] as const) {
      const schema = tool(name, undefined).inputSchema as {
        properties: { project: { description: string } };
      };
      expect(schema.properties.project.description).toContain("list_instance_projects");
    }
  });

  it("refuses to reopen through the tool", async () => {
    const result = await tool("resolve_todo", createHandler())
      .dispatch({ id: "todo-1", status: "open" }, CONTEXT);
    expect(result).toMatchObject({ ok: false, code: "invalid_arguments" });
  });

  it("reports the service's error code", async () => {
    const handler = createHandler();
    handler.add = vi.fn(async () => {
      throw new ThreadTodoError("limit_reached", "Too many.");
    });
    const result = await tool("add_todo", handler).dispatch({ title: "One more" }, CONTEXT);
    expect(result).toEqual({ ok: false, code: "limit_reached", message: "Too many." });
  });

  it("passes the open-steps override through, and only as true", async () => {
    const handler = createHandler();
    await tool("resolve_todo", handler).dispatch({ id: "todo-1", allowOpenItems: true }, CONTEXT);
    expect(handler.resolve).toHaveBeenLastCalledWith(
      { backend: "codex", threadId: "thread-a" },
      { id: "todo-1", status: "done", allowOpenItems: true },
    );
    await tool("resolve_todo", handler).dispatch({ id: "todo-1", allowOpenItems: false }, CONTEXT);
    expect(handler.resolve).toHaveBeenLastCalledWith(
      { backend: "codex", threadId: "thread-a" },
      { id: "todo-1", status: "done" },
    );
    expect(await tool("resolve_todo", handler).dispatch({ id: "todo-1", allowOpenItems: "yes" }, CONTEXT))
      .toMatchObject({ ok: false, code: "invalid_arguments" });
  });

  it("lets a thread claim a card it was asked to do here", async () => {
    const handler = createHandler();
    await tool("resolve_todo", handler).dispatch({ id: "todo-1", resolution: "sent_here" }, CONTEXT);
    expect(handler.resolve).toHaveBeenLastCalledWith(
      { backend: "codex", threadId: "thread-a" },
      { id: "todo-1", status: "done", resolution: "sent_here" },
    );
    expect(await tool("resolve_todo", handler).dispatch({ id: "todo-1", resolution: "handled_elsewhere" }, CONTEXT))
      .toMatchObject({ ok: false, code: "invalid_arguments" });
    expect(await tool("resolve_todo", handler).dispatch(
      { id: "todo-1", status: "dismissed", resolution: "sent_here" },
      CONTEXT,
    )).toMatchObject({ ok: false, code: "invalid_arguments" });
    // Read before resolve_todo, on a backend that loads schemas on demand.
    for (const operation of ["add_todo", "list_todos", "resolve_todo"] as const) {
      expect(tool(operation, handler).description).toContain("resolution sent_here");
    }
  });

  it("raises, ticks, re-raises and resolves a checklist card end to end", async () => {
    const db = openInMemoryStateDb();
    try {
      let ids = 0;
      const service = new ThreadTodoService({
        store: new ThreadTodoStore(db),
        newId: () => `id-${++ids}`,
      });
      const handler: PwrAgentThreadTodoHandler = {
        add: async (context, input) => service.add({ ...context, input }),
        update: async (context, target, input) =>
          service.update({ id: service.findForThread({ ...context, ...target }).id, ...input }),
        list: (context, status) => service.list({ ...context, status }),
        resolve: (context, target) => service.resolveFromThread({ ...context, ...target }),
      };
      const raised = await tool("add_todo", handler).dispatch({
        key: "ship",
        title: "Ship the release",
        items: ["Run the tests", "Update the docs", "Tag the release"],
      }, CONTEXT);
      expect(raised).toMatchObject({
        ok: true,
        data: {
          created: true,
          todo: {
            items: [
              { id: "id-2", text: "Run the tests", checked: false },
              { id: "id-3", text: "Update the docs", checked: false },
              { id: "id-4", text: "Tag the release", checked: false },
            ],
          },
        },
      });

      await tool("update_todo", handler).dispatch({ key: "ship", check: ["id-2", "id-3"] }, CONTEXT);
      const refused = await tool("resolve_todo", handler).dispatch({ key: "ship" }, CONTEXT);
      expect(refused).toMatchObject({ ok: false, code: "open_items" });
      expect(refused.ok ? "" : refused.message).toContain('"Tag the release" (id-4)');

      // Restating the list keeps the ticks of unchanged steps.
      const reraised = await tool("add_todo", handler).dispatch({
        key: "ship",
        title: "Ship the release",
        items: ["Run the tests", "Update the docs", "Tag v2", "Announce it"],
      }, CONTEXT);
      expect(reraised).toMatchObject({
        ok: true,
        data: {
          created: false,
          todo: {
            items: [
              { id: "id-2", checked: true },
              { id: "id-3", checked: true },
              { id: "id-5", text: "Tag v2", checked: false },
              { id: "id-6", text: "Announce it", checked: false },
            ],
          },
        },
      });

      await tool("update_todo", handler).dispatch({ key: "ship", check: ["id-5", "id-6"] }, CONTEXT);
      expect(await tool("resolve_todo", handler).dispatch({ key: "ship" }, CONTEXT))
        .toMatchObject({ ok: true, data: { todo: { status: "done" } } });
    } finally {
      db.close();
    }
  });

  it("returns a handoff's prerequisites apart from its steps", async () => {
    const db = openInMemoryStateDb();
    try {
      let ids = 0;
      const service = new ThreadTodoService({
        store: new ThreadTodoStore(db),
        newId: () => `id-${++ids}`,
      });
      const handler: PwrAgentThreadTodoHandler = {
        add: async (context, input) => service.add({ ...context, input }),
        update: async (context, target, input) =>
          service.update({ id: service.findForThread({ ...context, ...target }).id, ...input }),
        list: (context, status) => service.list({ ...context, status }),
        resolve: (context, target) => service.resolveFromThread({ ...context, ...target }),
      };
      const raised = await tool("add_todo", handler).dispatch({
        key: "build",
        title: "Build it in PwrSnap",
        items: ["Implement", "Test"],
        prerequisites: ["Clone PwrSnap"],
        action: { type: "start_thread", prompt: "Build it" },
      }, CONTEXT);
      expect(raised).toMatchObject({
        ok: true,
        data: {
          todo: {
            items: [
              { id: "id-3", text: "Implement", checked: false },
              { id: "id-4", text: "Test", checked: false },
            ],
            prerequisites: [{ id: "id-2", text: "Clone PwrSnap", checked: false }],
          },
        },
      });
      const refused = await tool("resolve_todo", handler).dispatch({ key: "build" }, CONTEXT);
      expect(refused.ok ? "" : refused.message).toContain('1 unchecked prerequisite: "Clone PwrSnap"');
      await tool("update_todo", handler).dispatch({ key: "build", check: ["id-2"] }, CONTEXT);
      // The new thread's steps do not hold the card open.
      expect(await tool("resolve_todo", handler).dispatch({ key: "build" }, CONTEXT))
        .toMatchObject({ ok: true, data: { todo: { status: "done" } } });
    } finally {
      db.close();
    }
  });

  it("fails cleanly before the runtime installs a handler", async () => {
    const result = await tool("list_todos", undefined).dispatch({}, CONTEXT);
    expect(result).toMatchObject({ ok: false, code: "internal_error" });
  });
});

it.each(["directory", "workspace"] as const)("lets a thread propose an exact remote %s without launching it", async kind => {
  const runtime = await reviewTodoRuntime("/sample", [], new PullRequestRepositoryAliases(), true);
  const project = kind === "workspace" ? "workspace:/scratch" : "directory:/studio";
  const args = {
    title: "Start echo", instanceId: "studio", project,
    action: { type: "start_thread", prompt: "Run the helper.", executionMode: "full-access", workMode: "local" },
  };
  await expect(runtime.dispatchAdd(args, CONTEXT)).resolves.toMatchObject({ ok: true });
  expect(runtime.federation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    operation: "list_instance_projects", args: { instanceId: "studio", projectKey: project },
  }));
  expect(runtime.openCards()).toEqual([expect.objectContaining({
    threadId: CONTEXT.threadId, status: "open", targetProject: expect.objectContaining({ key: project }),
    action: expect.objectContaining({ directorDestination: expect.objectContaining({ instanceId: "studio" }),
      prompt: "Run the helper.", executionMode: "full-access", placement: "top_level" }),
  })]);
});

it("settles pinned effort edits against the named machine's model", async () => {
  const runtime = await reviewTodoRuntime("/sample", [], new PullRequestRepositoryAliases(), true);
  const args = {
    key: "helper", title: "Start echo", instanceId: "studio", project: "directory:/studio",
    action: { type: "start_thread", prompt: "Start echo", backend: "claude", model: "studio-model" },
  };
  await expect(runtime.dispatchAdd(args, CONTEXT)).resolves.toMatchObject({ ok: true });
  const update = tool("update_todo", runtime.handler());
  await expect(update.dispatch({ key: "helper", reasoningEffort: "medium" }, CONTEXT)).resolves.toMatchObject({ ok: true });
  await expect(update.dispatch({ key: "helper", reasoningEffort: "low" }, CONTEXT)).resolves.toMatchObject({ ok: false });
  expect(runtime.openCards()).toMatchObject([{ action: { backend: "claude", model: "studio-model", reasoningEffort: "medium" } }]);
});

it("never redirects a reviewed machine-specific card by reusing its key", async () => {
  const runtime = await reviewTodoRuntime("/sample", [], new PullRequestRepositoryAliases(), true);
  const args = {
    key: "helper", title: "Start echo", instanceId: "studio", project: "workspace:/scratch",
    action: { type: "start_thread", prompt: "Start echo", executionMode: "full-access" },
  };
  await expect(runtime.dispatchAdd(args, CONTEXT)).resolves.toMatchObject({ ok: true });
  await expect(runtime.dispatchAdd({ ...args, title: "Revised" }, CONTEXT)).resolves.toMatchObject({ ok: true });
  await expect(runtime.dispatchAdd({ ...args, project: "directory:/studio" }, CONTEXT)).resolves.toMatchObject({ ok: false });
  expect(runtime.openCards()).toMatchObject([{ title: "Revised", targetProject: { key: args.project } }]);
});

it("requires a live Director turn for a private worker to propose higher access without dispatching the task", async () => {
  const runtime = await reviewTodoRuntime("/sample", [], new PullRequestRepositoryAliases(), true);
  const args = {
    title: "Run the requested task", instanceId: "studio", project: "directory:/studio",
    action: { type: "start_thread", prompt: "Run the requested task.", executionMode: "full-access" },
  };
  const director: AgentToolCallContext = { ...CONTEXT, threadId: "private-worker", turnId: "active-turn" };
  await expect(runtime.dispatchAdd({ ...args, project: undefined }, CONTEXT)).resolves.toMatchObject({ ok: false });
  await expect(runtime.dispatchAdd(args, { ...director, turnId: "ended" })).resolves.toMatchObject({ ok: false });
  await expect(runtime.dispatchAdd({ ...args, action: { ...args.action, executionMode: "default" } }, director))
    .resolves.toMatchObject({ ok: false });
  expect(runtime.federation).not.toHaveBeenCalled();
  expect(runtime.openCards()).toEqual([]);
  await expect(runtime.dispatchAdd(args, director)).resolves.toMatchObject({ ok: true });
  expect(runtime.federation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operation: "list_instance_projects" }));
  expect(runtime.openCards()).toEqual([expect.objectContaining({
    ownerKind: "project", status: "open", action: expect.objectContaining({
      directorDestination: expect.objectContaining({ instanceId: "studio" }),
      prompt: "Run the requested task.", executionMode: "full-access",
    }),
  })]);
});

it("lets internal bypassMergeOfferGate raise a Merge card while keeping agent add_todo gated", async () => {
  const prUrl = "https://github.com/acme/widgets/pull/42";
  const mergeOfferGate = vi.fn(async () => "Run a code review first before offering to merge #42.");
  const runtime = await reviewTodoRuntime("/sample", [reviewPr(42)], new PullRequestRepositoryAliases(), false, mergeOfferGate);

  // Public add_todo schema must not expose bypassMergeOfferGate.
  const addSchema = tool("add_todo", runtime.handler()).inputSchema as { properties: Record<string, unknown> };
  expect(addSchema.properties).not.toHaveProperty("bypassMergeOfferGate");

  // Agent add_todo is still blocked by mergeOfferGate even if it attempts to pass bypassMergeOfferGate.
  const blocked = await runtime.dispatchAdd({
    title: "Merge #42",
    bypassMergeOfferGate: true,
    action: { type: "merge_pull_request", pullRequest: prUrl },
  }, CONTEXT);
  expect(blocked).toMatchObject({ ok: false, code: "conflict", message: expect.stringContaining("Run a code review first") });
  expect(mergeOfferGate).toHaveBeenCalledTimes(1);
  expect(runtime.openCards()).toEqual([]);

  // Internal forge merge approval passes bypassMergeOfferGate on ToolContext and bypasses the gate.
  const raised = await runtime.handler().add(
    { ...CONTEXT, bypassMergeOfferGate: true },
    {
      key: "forge-merge:github:acme/widgets#42",
      title: "Merge #42",
      action: { type: "merge_pull_request", pullRequest: prUrl, expectedHeadSha: "a".repeat(40) },
    },
  );
  expect(raised.created).toBe(true);
  expect(mergeOfferGate).toHaveBeenCalledTimes(1);
  expect(runtime.openCards()).toEqual([expect.objectContaining({
    key: "forge-merge:github:acme/widgets#42",
    action: expect.objectContaining({ type: "merge_pull_request", pullRequest: prUrl, expectedHeadSha: "a".repeat(40) }),
  })]);
});

describe("contained Outpost card authority", () => {
  it.each(["codex", "acp:opencode"] as const)("binds every operation to the authenticated %s thread", async (backend) => {
    const { handler, openCards, federation, broadcast } = await reviewTodoRuntime("/work");
    const context = { ...CONTEXT, backend };
    const stale = tool("add_todo", handler());
    vi.spyOn(containment, "localMemberRole").mockReturnValue("contained");
    const action = { type: "start_thread", prompt: "Check the docs" };
    for (const extra of [
      { threadId: "foreign" }, { backend }, { instanceId: "peer" }, { project: "other" },
      { dispatch: true }, { action: { ...action, continueAfter: {} } },
      { action: { ...action, model: "chosen" } }, { action: { ...action, executionMode: "full-access" } },
      { action: { type: "send_message", prompt: "send", target: context } },
      { action: { type: "merge_pull_request", pullRequest: "12" } },
    ]) {
      expect(await stale.dispatch({ title: "Blocked", ...extra }, context), JSON.stringify(extra)).toMatchObject({ ok: false });
    }
    expect(openCards()).toEqual([]);
    const add = tool("add_todo", handler());
    expect(JSON.stringify(add.inputSchema)).not.toMatch(/send_message|instanceId|continueAfter|merge_pull_request/);
    expect(await add.dispatch({ title: "Steps", items: ["one", "two"] }, context)).toMatchObject({ ok: true });
    expect(await add.dispatch({ title: "Proposal", action }, context)).toMatchObject({ ok: true });
    const proposal = openCards().find((card) => card.title === "Proposal")!;
    expect(proposal).toMatchObject({ backend, threadId: context.threadId, action });
    const id = proposal.id;
    const foreign = { ...context, threadId: "other" };
    for (const name of ["update_todo", "resolve_todo"] as const) {
      const operation = tool(name, handler());
      expect(await operation.dispatch({ id, ...(name === "update_todo" ? { title: "wrong" } : {}) }, foreign)).toMatchObject({ ok: false });
      expect(await operation.dispatch({ id, threadId: context.threadId, backend }, foreign)).toMatchObject({ ok: false });
    }
    const list = tool("list_todos", handler());
    expect(await list.dispatch({ backend, threadId: context.threadId }, foreign)).toMatchObject({ ok: false });
    expect(await list.dispatch({}, foreign)).toMatchObject({ ok: true, data: { todos: [] } });
    expect(await tool("update_todo", handler()).dispatch({ id, prompt: "Reviewed draft" }, context)).toMatchObject({ ok: true });
    expect(openCards()).toHaveLength(2);
    const steps = openCards().find((card) => card.title === "Steps")!;
    expect(await tool("update_todo", handler()).dispatch({ id: steps.id, check: [steps.items![0]!.id] }, context))
      .toMatchObject({ ok: true });
    expect(await tool("resolve_todo", handler()).dispatch({ id, status: "dismissed" }, context)).toMatchObject({ ok: true });
    expect(broadcast).toHaveBeenCalledTimes(5);
    for (const [event] of broadcast.mock.calls) expect(event).toMatchObject({ viewerOnly: true, backend, threadId: context.threadId });
    expect(federation).not.toHaveBeenCalled();
  });
});
