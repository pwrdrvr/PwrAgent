import path from "node:path";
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
import { antigravityReviewCommands, buildManagedReviewPrompt } from "../app-server/managed-review";
import { resolvePwragentRoot } from "../profile";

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
    expect(readSandboxedGitConfigFailure(SANDBOX_FAILURE)).toBe("/Users/me/.gitconfig-work");
  });

  it.each([
    ["the operator cannot read the file either", "fatal: unable to access '/Users/me/.gitconfig-work': Permission denied\n"],
    ["a network failure", "fatal: unable to access 'https://github.com/o/r.git/': Operation not permitted\n"],
    ["a quoted mention inside other text", "echo \"fatal: unable to access '/x': Operation not permitted\" done\n"],
    ["no output", undefined],
  ])("ignores %s", (_case, output) => {
    expect(readSandboxedGitConfigFailure(output)).toBeUndefined();
  });

  it("finds the file on a last line without a newline", () => {
    expect(readSandboxedGitConfigFailure(SANDBOX_FAILURE.trimEnd())).toBe("/Users/me/.gitconfig-work");
  });

  it("finds a path with an apostrophe", () => {
    expect(readSandboxedGitConfigFailure(
      "fatal: unable to access '/Users/o'neil/.gitconfig-work': Operation not permitted\n",
    )).toBe("/Users/o'neil/.gitconfig-work");
  });

  // The fatal line is Git's own, so it is found whatever wrapped the command
  // and whatever else the command printed around it.
  const pathArbitrary = fc.stringMatching(/^\/[A-Za-z0-9._'\/ -]{1,80}$/u);
  const lineArbitrary = fc.constantFrom("", "warning: something\n", "On branch main\n");
  const endingArbitrary = fc.constantFrom("\n", "\r\n");

  it("finds the file in any surrounding output", () => {
    fc.assert(fc.property(pathArbitrary, lineArbitrary, lineArbitrary, endingArbitrary, (path, before, after, ending) => {
      expect(readSandboxedGitConfigFailure(
        `${before}fatal: unable to access '${path}': Operation not permitted${ending}${after}`,
      )).toBe(path);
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

  // Rule: a denied file inside the PwrAgent root is PwrAgent's own (the
  // bundled Git's generated system config), not an include in the operator's
  // ~/.gitconfig, so the card must not tell them to fix their config.
  it("ignores a file inside the PwrAgent root", () => {
    const root = resolvePwragentRoot();
    const segmentArbitrary = fc.stringMatching(/^[A-Za-z0-9._-]{1,20}$/u).filter((segment) => segment !== "..");
    fc.assert(fc.property(fc.array(segmentArbitrary, { minLength: 1, maxLength: 4 }), (segments) => {
      expect(readSandboxedGitConfigFailure(
        `fatal: unable to access '${path.join(root, ...segments)}': Operation not permitted\n`,
      )).toBeUndefined();
    }));
    expect(readSandboxedGitConfigFailure(
      `fatal: unable to access '${path.join(root, "git", "gitconfig-f517516a20c87ae6")}': Operation not permitted\n`,
    )).toBeUndefined();
  });

  // A dev profile with its own PWRAGENT_HOME can inherit the installed app's
  // generated config, which lives under the other root.
  it("ignores a system config generated under another PwrAgent root", () => {
    fc.assert(fc.property(fc.stringMatching(/^[0-9a-f]{16}$/u), (hash) => {
      expect(readSandboxedGitConfigFailure(
        `fatal: unable to access '/Users/me/.pwragent/git/gitconfig-${hash}': Operation not permitted\n`,
      )).toBeUndefined();
    }));
    expect(readSandboxedGitConfigFailure(
      "fatal: unable to access '/Users/me/.gitconfig-work': Operation not permitted\n",
    )).toBe("/Users/me/.gitconfig-work");
  });

  it("still reports a file beside the PwrAgent root", () => {
    const sibling = `${resolvePwragentRoot()}-work.gitconfig`;
    expect(readSandboxedGitConfigFailure(
      `fatal: unable to access '${sibling}': Operation not permitted\n`,
    )).toBe(sibling);
  });

  it("ignores a path too long to report", () => {
    expect(readSandboxedGitConfigFailure(
      `fatal: unable to access '/${"a".repeat(300)}': Operation not permitted`,
    )).toBeUndefined();
  });
});

describe("Antigravity review prompt", () => {
  const target = { type: "baseBranch" as const, branch: "main" };

  it("tells an Antigravity reviewer how to run git in its sandbox", () => {
    const prompt = buildManagedReviewPrompt(target, { antigravityCommands: "sandboxed" });
    expect(prompt).toContain("Never request a sandbox bypass");
    expect(prompt).toContain("GIT_CONFIG_GLOBAL=/dev/null git");
  });

  // Rule: the prompt describes the commands the reviewer can actually run.
  // Default and Plan ask for every command, and a review declines them all.
  it("tells an Antigravity reviewer without Auto that shell commands are unavailable", () => {
    const prompt = buildManagedReviewPrompt(target, { antigravityCommands: "unavailable" });
    expect(prompt).toMatch(/shell commands are unavailable/i);
    expect(prompt).toMatch(/file-reading/);
    // The could-not-run guidance names "sandbox" as a reason; only the
    // sandboxed-command guidance must be absent.
    expect(prompt).not.toContain("terminal sandbox");
    expect(prompt).not.toContain("sandbox bypass");
    expect(prompt).not.toContain("GIT_CONFIG_GLOBAL");
  });

  // Rule: the start seeds `auto` before the session replies, so the reviewer
  // is told it has the sandbox only when every mode field present says so.
  it("reports sandboxed commands only when every applied mode field is Auto", () => {
    const modeArbitrary = fc.option(fc.constantFrom("auto", "default", "plan", "accept-edits"), { nil: undefined });
    fc.assert(fc.property(modeArbitrary, modeArbitrary, (currentModeId, configured) => {
      const present = [currentModeId, configured].filter((mode) => mode !== undefined);
      expect(antigravityReviewCommands({
        ...(currentModeId ? { currentModeId } : {}),
        ...(configured ? { configValues: { mode: configured } } : {}),
        updatedAt: 1,
      })).toBe(present.length > 0 && present.every((mode) => mode === "auto") ? "sandboxed" : "unavailable");
    }));
    expect(antigravityReviewCommands({
      currentModeId: "auto", configValues: { mode: "default" }, updatedAt: 1,
    })).toBe("unavailable");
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
      antigravityCommands: "sandboxed",
      pinnedPatchFile: "review.patch",
    });
    expect(prompt).toContain("do not run git");
    expect(prompt).not.toContain("GIT_CONFIG_GLOBAL");
  });
});
