import { describe, expect, it } from "vitest";
import type {
  AppServerReviewContext,
  AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import {
  createOverlayStoreMock,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";

const PR_REVIEW_PROMPT =
  "Review the complete pull request diff at the following immutable commits.\n"
  + "Pull request: https://github.com/pwrdrvr/PwrAgent/pull/5081; base branch: main; head branch: perf/stack-inventory-environment.\n"
  + "Report findings against the pinned head's file paths and line numbers.";

const PR_REVIEW_CONTEXT: AppServerReviewContext = {
  workspacePath: "/repo/app",
  gitBranch: "perf/stack-inventory-environment",
  pullRequest: {
    provider: "github.com",
    org: "pwrdrvr",
    repo: "PwrAgent",
    number: 5081,
    url: "https://github.com/pwrdrvr/PwrAgent/pull/5081",
    title: "Bound environment discovery in stack inventory",
    baseRefName: "main",
    headRefName: "perf/stack-inventory-environment",
  },
};

describe("DesktopBackendRegistry mid-review inline native Codex replay", () => {
  it("synthesizes the missing review start card and suppresses the split inner review prompt", async () => {
    const outerTurnId = "turn-review-outer";
    const innerTurnId = "turn-review-inner";
    const midReviewReplay: AppServerThreadReplay = {
      threadStatus: "active",
      pagination: { supportsPagination: false, hasPreviousPage: false },
      entries: [
        {
          type: "message",
          id: "prev-user",
          role: "user",
          text: "Open PR #5081.",
          createdAt: 900,
          turn: { id: "turn-prev", status: "completed", startedAt: 900, completedAt: 1_000 },
        },
        {
          type: "message",
          id: "prev-assistant",
          role: "assistant",
          text: "Opened PR #5081.",
          createdAt: 1_000,
          turn: { id: "turn-prev", status: "completed", startedAt: 900, completedAt: 1_000 },
        },
        {
          type: "message",
          id: "inner-prompt",
          role: "user",
          text: PR_REVIEW_PROMPT,
          createdAt: 2_000,
          turn: { id: innerTurnId, rootTurnId: outerTurnId, status: "in_progress" },
        },
        {
          type: "activity",
          id: "inner-activity",
          summary: "Explored 5 searches · Ran 39 commands",
          details: [],
          turn: { id: innerTurnId, rootTurnId: outerTurnId, status: "in_progress" },
        },
      ],
      messages: [
        {
          id: "prev-user",
          role: "user",
          text: "Open PR #5081.",
          createdAt: 900,
        },
        {
          id: "prev-assistant",
          role: "assistant",
          text: "Opened PR #5081.",
          createdAt: 1_000,
        },
        {
          id: "inner-prompt",
          role: "user",
          text: PR_REVIEW_PROMPT,
          createdAt: 2_000,
        },
      ],
      lastUserMessage: PR_REVIEW_PROMPT,
    };

    const codexClient = new MockBackendClient({
      initializeResult: {
        serverInfo: { name: "Codex App Server", version: "1.0.0" },
        methods: ["thread/read", "review/start"],
      },
      replay: midReviewReplay,
    });
    const overlayStore = createOverlayStoreMock();
    await overlayStore.upsertThreadSubAgent({
      backend: "codex",
      threadId: "thread-1",
      subAgent: {
        monitorId: `review:${outerTurnId}`,
        task: "Review https://github.com/pwrdrvr/PwrAgent/pull/5081 at b058aa1680",
        status: "running",
        createdAt: 1_900,
        updatedAt: 1_900,
        backend: "codex",
        preferredModel: "gpt-5.4",
        preferredReasoningEffort: "xhigh",
        monitorThreadId: "thread-1",
        monitorTurnId: outerTurnId,
        reviewContext: PR_REVIEW_CONTEXT,
      },
    });

    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
    });

    try {
      const response = await registry.readThread({
        backend: "codex",
        threadId: "thread-1",
      });

      const entryIds = response.replay.entries.map((entry) => entry.id);
      expect(entryIds).not.toContain("inner-prompt");
      expect(response.replay.messages.map((message) => message.id)).not.toContain("inner-prompt");
      expect(response.replay.lastUserMessage).toBe("Open PR #5081.");

      const reviewIndex = response.replay.entries.findIndex(
        (entry) => entry.type === "review" && entry.turn?.id === outerTurnId,
      );
      const activityIndex = response.replay.entries.findIndex(
        (entry) => entry.id === "inner-activity",
      );
      expect(reviewIndex).toBeGreaterThan(0);
      expect(activityIndex).toBeGreaterThan(reviewIndex);

      const reviewEntry = response.replay.entries[reviewIndex];
      expect(reviewEntry).toMatchObject({
        type: "review",
        id: `native-review:${outerTurnId}:started`,
        displayText: "Review https://github.com/pwrdrvr/PwrAgent/pull/5081 at b058aa1680",
        reviewer: {
          backend: "codex",
          model: "gpt-5.4",
          reasoningEffort: "xhigh",
        },
        context: PR_REVIEW_CONTEXT,
        turn: {
          id: outerTurnId,
          status: "in_progress",
          startedAt: 1_900,
        },
      });
    } finally {
      await registry.close();
    }
  });
});
