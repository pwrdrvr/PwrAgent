import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { combinedDeliveryInput } from "@pwragent/shared/combined-delivery";
import type {
  AppServerThreadMessageEntry,
  AppServerThreadMessageOrigin,
  AppServerThreadMessagePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import { expect, test, type Locator } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

const specDir = path.dirname(fileURLToPath(import.meta.url));

async function expectMessageDocked(params: {
  message: Locator;
  side: "left" | "right";
}) {
  await expect(params.message).toBeVisible();

  await expect
    .poll(async () =>
      await params.message.evaluate((messageElement, side) => {
        const contentElement = messageElement.closest(".transcript-list__content");
        if (!contentElement) {
          throw new Error("Expected transcript message inside transcript content column");
        }

        const contentRect = contentElement.getBoundingClientRect();
        const messageRect = messageElement.getBoundingClientRect();

        const leftGap = Math.round(messageRect.left - contentRect.left);
        const rightGap = Math.round(contentRect.right - messageRect.right);

        if (side === "left") {
          // Assistant replies span 100% of the centered transcript column,
          // starting flush at the column's left edge.
          return Math.abs(leftGap) <= 2 && Math.abs(rightGap) <= 2;
        }
        return rightGap < leftGap;
      }, params.side)
    )
    .toBe(true);
}

test("visually docks user messages right and assistant messages left", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/live-agent-messages/replay.fixture.json"
    ),
    windowSize: {
      width: 1440,
      height: 900,
    },
  });

  try {
    await app.window
      .getByRole("button", { name: /Telegram brainstorm replay/i })
      .first()
      .click();

    const transcript = app.window.getByRole("region", { name: "Transcript" });
    const assistantMessage = transcript
      .locator(".transcript-message--assistant")
      .filter({ hasText: "Ready to brainstorm Telegram support." })
      .first();

    await expectMessageDocked({
      message: assistantMessage,
      side: "left",
    });

    await app.window
      .getByRole("textbox", { name: "Reply", exact: true })
      .fill("What would it take to add Telegram support?");
    await app.window.getByRole("button", { name: "Send" }).click();

    const userMessage = transcript
      .locator(".transcript-message--user")
      .filter({ hasText: "What would it take to add Telegram support?" })
      .first();

    await expectMessageDocked({
      message: userMessage,
      side: "right",
    });

    const alignment = {
      assistantLeft: await assistantMessage.evaluate((message) =>
        Math.round(message.getBoundingClientRect().left)
      ),
      userLeft: await userMessage.evaluate((message) =>
        Math.round(message.getBoundingClientRect().left)
      ),
    };

    expect(alignment.userLeft).toBeGreaterThan(alignment.assistantLeft);
  } finally {
    await app.close();
  }
});

test("vertically centers the role label and timestamp in single-row message headers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-header-alignment-"));
  const fixturePath = path.join(root, "replay.fixture.json");
  const threadId = "thread-header-alignment";
  const baseTime = Date.UTC(2026, 11, 5, 14, 0, 0);

  try {
    const deliveryMembers: Array<{
      text: string;
      origin: AppServerThreadMessageOrigin;
      createdAt: number;
    }> = [
      {
        text: "Migration 0018 is applied and ready for rollout.",
        origin: {
          kind: "agent",
          sourceThread: { backend: "codex", threadId: "lane-d", title: "Lane D" },
        },
        createdAt: baseTime + 2 * 60_000,
      },
      {
        text: "Address the two tracked findings on the alignment review.",
        origin: {
          kind: "pwragent",
          reviewAutoFix: {
            reviewId: "review-alignment-1",
            findingCount: 2,
            title: "Alignment review",
          },
        },
        createdAt: baseTime + 3 * 60_000,
      },
    ];
    const deliveryTexts = combinedDeliveryInput(
      deliveryMembers.map((member) => ({
        input: [{ type: "text", text: member.text }],
        messageOrigin: member.origin,
        createdAt: member.createdAt,
      })),
    ).flatMap((item) => (item.type === "text" ? [item.text] : []));
    const deliveryParts: AppServerThreadMessagePart[] = deliveryTexts.map((text) => ({
      type: "text",
      text,
    }));

    // Combined-delivery sections keep the 26px copy button inside
    // `.transcript-message__header-actions` alongside `.transcript-message__time`.
    // With `align-items: baseline` on `.transcript-message__header`, that
    // textless icon button shifts the time ~3-5px above the role label.
    const entries: AppServerThreadMessageEntry[] = [
      {
        type: "message",
        id: "injected-messaging-1",
        role: "user",
        text: "Check the rollout dashboard before cutting the build.",
        createdAt: baseTime + 60_000,
        origin: {
          kind: "messaging",
          messaging: {
            platform: "telegram",
            surface: { id: "dm-1", kind: "dm" },
            actor: { platformUserId: "42", displayName: "Riley" },
          },
        },
      },
      {
        type: "message",
        id: "combined-delivery-1",
        role: "user",
        text: deliveryTexts.join("\n"),
        parts: deliveryParts,
        createdAt: baseTime + 5 * 60_000,
        origin: {
          kind: "agent",
          deliveredMessages: deliveryMembers.map((member) => ({
            origin: member.origin,
            receivedAt: member.createdAt,
            inputItemCount: 1,
          })),
        },
      },
      {
        type: "message",
        id: "assistant-reply-1",
        role: "assistant",
        text: "All header alignment checks are in place.",
        createdAt: baseTime + 6 * 60_000,
      },
    ];

    await writeFile(
      fixturePath,
      JSON.stringify({
        metadata: {
          backend: "codex",
          scenario: "transcript-header-alignment",
          threadId,
        },
        steps: [
          {
            id: "initialize",
            kind: "response",
            method: "initialize",
            result: {
              serverInfo: { name: "Replay Codex", version: "1.0.0" },
              methods: ["thread/list", "thread/read", "skills/list"],
            },
          },
          {
            id: "threads",
            kind: "response",
            method: "thread/list",
            result: [
              {
                id: threadId,
                title: "Header alignment replay",
                summary: "Verify single-row transcript header vertical alignment",
                source: "codex",
                executionMode: "default",
                linkedDirectories: [],
                inbox: { inInbox: true, reason: "new-thread" },
                updatedAt: baseTime + 6 * 60_000,
              },
            ],
          },
          {
            id: "read",
            kind: "response",
            method: "thread/read",
            result: {
              entries,
              messages: [],
              lastAssistantMessage: "All header alignment checks are in place.",
              pagination: { supportsPagination: false, hasPreviousPage: false },
            },
          },
        ],
      }),
    );

    const app = await launchElectronApp({
      fixturePath,
      windowSize: {
        width: 1440,
        height: 900,
      },
    });

    try {
      await app.window
        .getByRole("button", { name: /Header alignment replay/i })
        .first()
        .click();

      const transcript = app.window.getByRole("region", { name: "Transcript" });
      await expect(
        transcript.locator(".transcript-message--monitor-result").first(),
      ).toBeVisible();

      const headers = await transcript.evaluate(async (region) => {
        await document.fonts.ready;
        return [...region.querySelectorAll<HTMLElement>(".transcript-message__header")]
          .filter((header) => {
            if (header.querySelector(".transcript-message__attribution--stacked")) {
              return false;
            }
            const role = header.querySelector<HTMLElement>(
              ".transcript-message__role:not(.transcript-message__role--hidden)",
            );
            const time = header.querySelector<HTMLElement>(".transcript-message__time");
            return Boolean(role && time);
          })
          .map((header) => {
            const role = header.querySelector<HTMLElement>(
              ".transcript-message__role:not(.transcript-message__role--hidden)",
            )!;
            const time = header.querySelector<HTMLElement>(".transcript-message__time")!;
            const roleBox = role.getBoundingClientRect();
            const timeBox = time.getBoundingClientRect();
            const roleCenterY = roleBox.top + roleBox.height / 2;
            const timeCenterY = timeBox.top + timeBox.height / 2;
            return {
              roleText: role.textContent?.trim() ?? "",
              hasActionButton: Boolean(
                header.querySelector(".transcript-message__header-actions > button"),
              ),
              isMonitorResult: Boolean(
                header.closest(".transcript-message--monitor-result"),
              ),
              centerDeltaPx: Number(Math.abs(roleCenterY - timeCenterY).toFixed(2)),
            };
          });
      });

      expect(headers.some((header) => header.hasActionButton)).toBe(true);
      expect(headers.some((header) => header.isMonitorResult && header.hasActionButton)).toBe(true);
      for (const header of headers) {
        expect(
          header.centerDeltaPx,
          `Header "${header.roleText}" (hasActionButton=${header.hasActionButton}) misaligned by ${header.centerDeltaPx}px`,
        ).toBeLessThanOrEqual(1);
      }
    } finally {
      await app.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
