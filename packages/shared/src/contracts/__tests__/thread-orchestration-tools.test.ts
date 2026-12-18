import { describe, expect, it } from "vitest";

import {
  ATTACH_THREAD_DIRECTORY_WORKSPACE_MODES,
  DEFAULT_MOVE_THREAD_WORKSPACE_STRATEGY,
  PWRAGENT_THREAD_ORCHESTRATION_ERROR_CODES,
  PWRAGENT_THREAD_ORCHESTRATION_OPERATION_NAMES,
  START_REVIEW_AFTER_ACTIONS,
  START_REVIEW_REQUEST_AGENT_TOOL_POLICY,
  START_REVIEW_RUN_MODES,
  START_REVIEW_TARGET_AGENT_TOOL_POLICY,
  START_REVIEW_TARGET_TYPES,
  START_REVIEW_TOOL_ARG_KEYS,
  type AttachThreadDirectoryResult,
  type AttachThreadDirectoryToolArgs,
  type DetachThreadDirectoryResult,
  type DetachThreadDirectoryToolArgs,
  type HandoffTaskResult,
  type HandoffTaskToolArgs,
  type MoveThreadWorkspaceResult,
  type MoveThreadWorkspaceToolArgs,
  type StartReviewRequestAgentToolFieldPolicy,
  type StartReviewToolArgs,
  type StartReviewToolResult,
  type ThreadHandoffOrigin,
} from "../thread-orchestration-tools";
import type { StartReviewRequest } from "../agent";
import type { AppServerReviewTarget } from "../normalized-app-server";

describe("thread orchestration tool contracts", () => {
  it("defines the handoff task operation", () => {
    expect(PWRAGENT_THREAD_ORCHESTRATION_OPERATION_NAMES).toEqual([
      "attach_thread_directory",
      "detach_thread_directory",
      "handoff_task",
      "move_thread_workspace",
      "register_thread_worktree",
      "stop_thread",
      "steer_thread",
      "send_message_to_thread",
      "start_review",
    ]);
  });

  it("defines structured handoff error codes", () => {
    expect(PWRAGENT_THREAD_ORCHESTRATION_ERROR_CODES).toEqual([
      "invalid_arguments",
      "not_found",
      "no_active_turn",
      "peer_unavailable",
      "forbidden",
      "stale_target",
      "ambiguous_owner",
      "unsupported_backend",
      "unsupported_capability",
      "unsupported_workspace",
      "branch_already_checked_out",
      "unsupported_operation",
      "ambiguous_workspace",
      "requires_confirmation",
      "turn_start_failed",
      "project_paused",
      "provider_automation_restricted",
      "internal_error",
    ]);
  });

  it("models clean, fork, grouping, workspace, and messaging modes", () => {
    const args = {
      task: "Implement the handoff service",
      seedMode: "fork",
      groupingMode: "subthread",
      workspaceMode: "new_worktree",
      cwd: "/Users/test/OtherRepo",
      messagingAttachment: "new_child",
      fastMode: true,
    } satisfies HandoffTaskToolArgs;

    expect(args).toMatchObject({
      seedMode: "fork",
      groupingMode: "subthread",
      workspaceMode: "new_worktree",
      cwd: "/Users/test/OtherRepo",
      messagingAttachment: "new_child",
    });
  });

  it("models attach and detach directory operations", () => {
    expect(ATTACH_THREAD_DIRECTORY_WORKSPACE_MODES).toEqual([
      "local",
      "new_worktree",
    ]);

    const attachArgs = {
      path: "/repo/agent-kit",
      workspaceMode: "new_worktree",
      branchName: "origin/main",
      worktreeBranchMode: "detached",
    } satisfies AttachThreadDirectoryToolArgs;
    const attachResult: AttachThreadDirectoryResult = {
      backend: "codex",
      threadId: "thread-1",
      workspaceMode: attachArgs.workspaceMode,
      directory: {
        id: "/repo/agent-kit",
        kind: "worktree",
        label: "agent-kit",
        path: attachArgs.path,
        worktreePath: "/worktrees/agent-kit",
      },
      message: "Attached a managed worktree directory to this thread.",
    };
    const detachArgs = {
      worktreePath: "/worktrees/agent-kit",
    } satisfies DetachThreadDirectoryToolArgs;
    const detachResult: DetachThreadDirectoryResult = {
      backend: "codex",
      threadId: "thread-1",
      detachedDirectory: attachResult.directory,
      directories: [],
      message: "Detached a secondary directory from this thread.",
    };

    expect(JSON.parse(JSON.stringify(attachResult))).toEqual(attachResult);
    expect(JSON.parse(JSON.stringify(detachArgs))).toEqual(detachArgs);
    expect(JSON.parse(JSON.stringify(detachResult))).toEqual(detachResult);
  });

  it("keeps handoff origin serializable and separate from parent grouping", () => {
    const origin = {
      sourceBackend: "codex",
      sourceThreadId: "thread-parent",
      sourceTurnId: "turn-1",
      sourceTitle: "Parent",
      taskTitle: "Handoff",
      seedMode: "clean",
      groupingMode: "none",
      createdAt: 1_773_000_000_000,
      workspace: {
        mode: "same",
        cwd: "/repo",
        branch: "main",
        git: {
          kind: "git_local",
          worktreeCreationAvailable: true,
        },
      },
    } satisfies ThreadHandoffOrigin;

    const result: HandoffTaskResult = {
      backend: "codex",
      threadId: "thread-child",
      turnId: "turn-child",
      threadUrl: "pwragent://thread/thread-child?backend=codex",
      threadLink: "[thread-child](pwragent://thread/thread-child?backend=codex)",
      seedMode: "clean",
      groupingMode: "none",
      inheritedSettings: {
        backend: "codex",
        executionMode: "default",
        model: "gpt-5",
        fastMode: false,
      },
      origin,
      workspace: origin.workspace,
      messagingAttachment: {
        requested: false,
        outcome: "not_requested",
      },
    };

    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(result.groupedUnderThreadId).toBeUndefined();
  });

  it("models empty unborn repositories as Git workspaces that cannot allocate worktrees", () => {
    const origin = {
      sourceBackend: "codex",
      sourceThreadId: "thread-parent",
      seedMode: "clean",
      groupingMode: "none",
      createdAt: 1_773_000_000_000,
      workspace: {
        mode: "project_local",
        cwd: "/repo",
        branch: "main",
        git: {
          kind: "git_local",
          repositoryState: "unborn",
          worktreeCreationAvailable: false,
          unavailableReason:
            "Worktrees are unavailable because this repository has no published base branch yet. Create the initial commit in the Local checkout and publish the default branch. Worktrees will be enabled once a remote base branch is available.",
        },
      },
    } satisfies ThreadHandoffOrigin;

    expect(JSON.parse(JSON.stringify(origin))).toEqual(origin);
    expect(origin.workspace.git.kind).toBe("git_local");
    expect(origin.workspace.git.worktreeCreationAvailable).toBe(false);
  });

  it("models unborn repositories with fetched refs as worktree-capable", () => {
    const origin = {
      sourceBackend: "codex",
      sourceThreadId: "thread-parent",
      seedMode: "clean",
      groupingMode: "none",
      createdAt: 1_773_000_000_000,
      workspace: {
        mode: "project_local",
        cwd: "/repo",
        branch: "main",
        git: {
          kind: "git_local",
          repositoryState: "unborn",
          worktreeCreationAvailable: true,
        },
      },
    } satisfies ThreadHandoffOrigin;

    expect(JSON.parse(JSON.stringify(origin))).toEqual(origin);
    expect(origin.workspace.git.repositoryState).toBe("unborn");
    expect(origin.workspace.git.worktreeCreationAvailable).toBe(true);
  });

  it("models Git inspection failures without misclassifying the workspace", () => {
    const origin = {
      sourceBackend: "codex",
      sourceThreadId: "thread-parent",
      seedMode: "clean",
      groupingMode: "none",
      createdAt: 1_773_000_000_000,
      workspace: {
        mode: "project_local",
        cwd: "/repo",
        git: {
          kind: "unavailable",
          worktreeCreationAvailable: false,
          unavailableReason:
            "Git workspace inspection failed: fatal: bad object refs/heads/main",
        },
      },
    } satisfies ThreadHandoffOrigin;

    expect(JSON.parse(JSON.stringify(origin))).toEqual(origin);
    expect(origin.workspace.git.kind).toBe("unavailable");
  });

  it("models pending same-thread workspace moves separately from task handoffs", () => {
    expect(DEFAULT_MOVE_THREAD_WORKSPACE_STRATEGY).toBe("detached-changes");

    const args = {
      direction: "local-to-worktree",
      repositoryPath: "/repo/app",
      sourcePath: "/repo/app",
      leaveLocalBranch: "main",
    } satisfies MoveThreadWorkspaceToolArgs;

    const result: MoveThreadWorkspaceResult = {
      backend: "codex",
      threadId: "thread-1",
      workspaceMoveId: "workspace-move:codex:thread-1:turn-1:call-1",
      status: "queued",
      phase: "waiting_for_turn_boundary",
      direction: args.direction,
      repositoryPath: args.repositoryPath,
      sourcePath: args.sourcePath,
      createdAt: 1_773_000_000_000,
      updatedAt: 1_773_000_000_000,
      message:
        "Workspace move queued. Stop this turn and wait for the continuation.",
    };

    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(result.status).toBe("queued");
  });

  it("classifies every StartReviewRequest field and AppServerReviewTarget variant exhaustively for start_review", () => {
    expect(START_REVIEW_RUN_MODES).toEqual([
      "codex-sub-agent",
      "pwragent-sub-agent",
      "claude-code-review",
    ]);
    expect(START_REVIEW_AFTER_ACTIONS).toEqual(["auto-fix", "wait"]);
    expect(START_REVIEW_TOOL_ARG_KEYS).toEqual([
      "target",
      "runMode",
      "afterReview",
      "cwd",
      "reviewBackend",
      "model",
      "reasoningEffort",
      "serviceTier",
      "fastMode",
      "continuation",
    ]);
    expect(START_REVIEW_TARGET_TYPES).toEqual([
      "uncommittedChanges",
      "baseBranch",
      "pullRequest",
      "pullRequests",
      "commit",
      "custom",
      "branch",
      "path",
    ]);

    const _policyCheck: Record<keyof StartReviewRequest, StartReviewRequestAgentToolFieldPolicy> =
      START_REVIEW_REQUEST_AGENT_TOOL_POLICY;
    const _targetPolicyCheck: Record<AppServerReviewTarget["type"], "supported"> =
      START_REVIEW_TARGET_AGENT_TOOL_POLICY;
    expect(Object.keys(_policyCheck).length).toBeGreaterThan(0);
    expect(Object.keys(_targetPolicyCheck).length).toBe(8);

    // Negative compile-time proof: adding an unclassified field to StartReviewRequest fails typecheck.
    // @ts-expect-error hypothetical extra field is missing from StartReviewRequest policy
    const _missingField: Record<keyof StartReviewRequest | "hypotheticalFutureField", StartReviewRequestAgentToolFieldPolicy> =
      START_REVIEW_REQUEST_AGENT_TOOL_POLICY;
    void _missingField;

    const args = {
      target: { type: "baseBranch", branch: "main" },
      runMode: "pwragent-sub-agent",
      afterReview: "auto-fix",
      cwd: "/repo/app",
      reviewBackend: "codex",
      model: "gpt-6.2-astra",
      reasoningEffort: "high",
      serviceTier: "fast",
      fastMode: true,
    } satisfies StartReviewToolArgs;

    const result: StartReviewToolResult = {
      backend: "codex",
      threadId: "thread-1",
      pendingReviewId: "pending-review:1",
      status: "scheduled",
      target: args.target,
      runMode: args.runMode,
      afterReview: args.afterReview,
      reviewBackend: args.reviewBackend,
      model: args.model,
      reasoningEffort: args.reasoningEffort,
      serviceTier: args.serviceTier,
      fastMode: args.fastMode,
      cwd: args.cwd,
      invokingTurnId: "turn-1",
      createdAt: 1_773_000_000_000,
      message: "Review scheduled.",
    };
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });
});
