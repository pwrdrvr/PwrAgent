import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  THREAD_TODO_DETAIL_MAX_LENGTH,
  THREAD_TODO_ITEM_TEXT_MAX_LENGTH,
  THREAD_TODO_TITLE_MAX_LENGTH,
} from "@pwragent/shared/contracts/thread-todos";
import {
  buildSandboxedGitConfigTodo,
  readSandboxedGitConfigFailure,
  sandboxedGitConfigTodoKey,
} from "../acp/antigravity-sandbox-git-config";
import { managedReviewEscalationDecline } from "../app-server/managed-review-approvals";
import { buildManagedReviewPrompt } from "../app-server/managed-review";

// Captured from Antigravity 1.5.20's Auto-mode sandbox on macOS: Git stops on
// a global config include the sandbox will not let it read.
const SANDBOX_FAILURE = "fatal: unable to access '/Users/me/.gitconfig-work': Operation not permitted\n";

describe("managed review escalations", () => {
  // Rule: a review never asks the operator for more access. Before the fix
  // every one of these routed to the parent thread as an approval card.
  it.each([
    ["item/commandExecution/requestApproval", { decision: "decline" }],
    ["item/fileChange/requestApproval", { decision: "decline" }],
    ["item/permissions/requestApproval", { permissions: {}, scope: "turn" }],
  ] as const)("declines %s", (method, response) => {
    expect(managedReviewEscalationDecline({ method })).toEqual(response);
  });

  it.each([
    "item/tool/requestUserInput",
    "mcpServer/elicitation/request",
    "item/tool/call",
  ] as const)("still routes %s to the thread under review", (method) => {
    expect(managedReviewEscalationDecline({ method })).toBeUndefined();
  });
});

describe("Antigravity sandboxed Git config failure", () => {
  it("names the file from the captured failure", () => {
    expect(readSandboxedGitConfigFailure({
      command: "git diff --stat --no-ext-diff abc123 def456 --",
      output: SANDBOX_FAILURE,
    })).toBe("/Users/me/.gitconfig-work");
  });

  it.each([
    ["the operator cannot read the file either", "git log", "fatal: unable to access '/Users/me/.gitconfig-work': Permission denied\n"],
    ["a network failure", "git fetch", "fatal: unable to access 'https://github.com/o/r.git/': Operation not permitted\n"],
    ["a command other than git", "cat /Users/me/.gitconfig-work", SANDBOX_FAILURE],
    ["git named only as an argument", "echo git", SANDBOX_FAILURE],
  ])("ignores %s", (_case, command, output) => {
    expect(readSandboxedGitConfigFailure({ command, output })).toBeUndefined();
  });

  const pathArbitrary = fc.stringMatching(/^\/[A-Za-z0-9._\/-]{1,80}$/u);
  const envPrefixArbitrary = fc.constantFrom("", "GIT_PAGER=cat ", "LC_ALL=C GIT_PAGER=cat ");
  const leadArbitrary = fc.constantFrom("", "cd /repo && ", "true; ");

  it("finds the file wherever git runs in the command", () => {
    fc.assert(fc.property(pathArbitrary, envPrefixArbitrary, leadArbitrary, (path, env, lead) => {
      expect(readSandboxedGitConfigFailure({
        command: `${lead}${env}git log --oneline -2`,
        output: `fatal: unable to access '${path}': Operation not permitted\n`,
      })).toBe(path);
    }));
  });

  it("keeps the card within the to-do limits and keyed by file", () => {
    fc.assert(fc.property(fc.stringMatching(/^\/[A-Za-z0-9._\/-]{1,299}$/u), (path) => {
      const todo = buildSandboxedGitConfigTodo(path);
      expect(todo.key).toBe(sandboxedGitConfigTodoKey(path));
      expect(todo.title.length).toBeLessThanOrEqual(THREAD_TODO_TITLE_MAX_LENGTH);
      expect(todo.detail?.length ?? 0).toBeLessThanOrEqual(THREAD_TODO_DETAIL_MAX_LENGTH);
      for (const item of todo.items ?? []) {
        expect(item.length).toBeLessThanOrEqual(THREAD_TODO_ITEM_TEXT_MAX_LENGTH);
      }
    }));
  });

  it("ignores a path too long to report", () => {
    expect(readSandboxedGitConfigFailure({
      command: "git log",
      output: `fatal: unable to access '/${"a".repeat(300)}': Operation not permitted`,
    })).toBeUndefined();
  });
});

describe("Antigravity review prompt", () => {
  const target = { type: "baseBranch" as const, branch: "main" };

  it("tells an Antigravity reviewer how to run git in its sandbox", () => {
    const prompt = buildManagedReviewPrompt(target, { antigravitySandbox: true });
    expect(prompt).toContain("Never request a sandbox bypass");
    expect(prompt).toContain("GIT_CONFIG_GLOBAL=/dev/null git");
  });

  it("leaves other reviewers without the sandbox guidance", () => {
    expect(buildManagedReviewPrompt(target)).not.toContain("GIT_CONFIG_GLOBAL");
  });

  it("does not offer git to a review limited to a pinned patch", () => {
    const prompt = buildManagedReviewPrompt({
      type: "pullRequest",
      url: "https://github.com/o/r/pull/1",
      snapshot: { mergeBaseCommit: "a".repeat(40), headCommit: "b".repeat(40) },
    } as Parameters<typeof buildManagedReviewPrompt>[0], {
      antigravitySandbox: true,
      pinnedPatchFile: "review.patch",
    });
    expect(prompt).toContain("do not run git");
    expect(prompt).not.toContain("GIT_CONFIG_GLOBAL");
  });
});
