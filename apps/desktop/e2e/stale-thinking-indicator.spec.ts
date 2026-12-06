import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ReplayFixture } from "../src/main/testing/replay-fixture";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp, threadRowCard } from "./fixtures/electron-app";

const staleThinkingSpecDir = path.dirname(fileURLToPath(import.meta.url));
const staleThinkingFixturePath = path.resolve(
  staleThinkingSpecDir,
  "fixtures/stale-thinking-indicator/replay.fixture.json",
);

test("clears the thread-list thinking indicator after completed retained activity", async () => {
  const app = await launchElectronApp({
    fixturePath: staleThinkingFixturePath,
  });

  try {
    await expect(app.window.getByText("Baseline idle thread is ready.")).toBeVisible();

    const threadButton = app.window
      .getByRole("button", { name: /Stale thinking replay/i })
      .first();
    // The status indicator is a sibling of the open-thread overlay
    // button — query it on the row card.
    const thinkingIndicator = threadRowCard(
      app.window,
      /Stale thinking replay/i,
    ).locator('[data-thread-status="thinking"]');

    await expect(threadButton).toBeVisible();
    await expect(thinkingIndicator).toHaveCount(0);

    await app.advance({ stepId: "status-active-1" });
    await app.advance({ stepId: "turn-started-1" });
    await app.advance({ stepId: "item-started-1" });
    await expect(thinkingIndicator).toBeVisible();

    await app.advance({ stepId: "status-idle-before-completion" });
    await expect(thinkingIndicator).toBeVisible();

    await app.advance({ stepId: "item-completed-1" });
    await app.advance({ stepId: "turn-completed-captured" });
    await expect(thinkingIndicator).toHaveCount(0);

    await threadButton.click();
    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Stale thinking replay",
      })
    ).toBeVisible();
    await expect(
      app.window.getByText("The captured turn is complete and idle."),
    ).toBeVisible();
    await expect(app.window.getByTestId("composer-stop-turn")).toHaveCount(0);
    await expect(app.window.getByRole("status")).toHaveCount(0);
    await expect(app.window.getByText(/Replay fixture expected/i)).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("retains thinking and Stop when opening a thread mid-turn before premature idle", async () => {
  const baseFixture = JSON.parse(
    await readFile(staleThinkingFixturePath, "utf8"),
  ) as ReplayFixture;
  const insertAt = baseFixture.steps.findIndex(
    (step) => step.id === "status-idle-before-completion",
  );
  expect(insertAt).toBeGreaterThan(0);

  const midTurnFixture: ReplayFixture = {
    ...baseFixture,
    steps: [
      ...baseFixture.steps.slice(0, insertAt),
      {
        id: "thread-read-active-mid-turn",
        kind: "response",
        method: "thread/read",
        threadId: "019dde61-c9d6-70d2-9023-28669e27a63b",
        result: {
          entries: [
            {
              type: "message",
              id: "message-1",
              role: "user",
              text: "Reproduce stale thinking state.",
              turn: {
                id: "019ddf89-d1ec-76f1-930f-7730c5b014ac",
                status: "in_progress",
                startedAt: 1777571844,
              },
            },
          ],
          messages: [
            {
              id: "message-1",
              role: "user",
              text: "Reproduce stale thinking state.",
            },
          ],
          lastUserMessage: "Reproduce stale thinking state.",
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
          threadStatus: "active",
        },
      },
      ...baseFixture.steps.slice(insertAt),
    ],
  };

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-stale-thinking-mid-turn-"));
  const tempFixturePath = path.join(tempDir, "replay.fixture.json");
  await writeFile(tempFixturePath, JSON.stringify(midTurnFixture, null, 2));

  const app = await launchElectronApp({
    fixturePath: tempFixturePath,
  });

  try {
    await expect(app.window.getByText("Baseline idle thread is ready.")).toBeVisible();

    const threadButton = app.window
      .getByRole("button", { name: /Stale thinking replay/i })
      .first();
    const thinkingIndicator = threadRowCard(
      app.window,
      /Stale thinking replay/i,
    ).locator('[data-thread-status="thinking"]');

    await app.advance({ stepId: "status-active-1" });
    await app.advance({ stepId: "turn-started-1" });
    await app.advance({ stepId: "item-started-1" });
    await expect(thinkingIndicator).toBeVisible();

    // Open the running thread after turn/started so Composer mounts mid-turn.
    await threadButton.click();
    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Stale thinking replay",
      }),
    ).toBeVisible();
    await expect(app.window.getByText("Reproduce stale thinking state.")).toBeVisible();
    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();
    const transcript = app.window.getByRole("region", { name: "Transcript" });
    await expect(transcript.getByText(/pnpm test -- useThreadSessionState/)).toHaveCount(0);

    await app.advance({ stepId: "status-idle-before-completion" });
    await app.advance({ stepId: "item-completed-1" });
    // Wait for item-completed-1 (ordered after status-idle-before-completion on
    // the same IPC stream) to commit in the transcript so these assertions run
    // against post-idle renderer state rather than racing pre-idle DOM.
    await expect(transcript.getByText(/pnpm test -- useThreadSessionState/)).toBeVisible();
    await expect(thinkingIndicator).toBeVisible();
    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();

    await app.advance({ stepId: "turn-completed-captured" });
    await expect(thinkingIndicator).toHaveCount(0);
    await expect(app.window.getByTestId("composer-stop-turn")).toHaveCount(0);
    await expect(
      app.window.getByText("The captured turn is complete and idle."),
    ).toBeVisible();
    await expect(app.window.getByText(/Replay fixture expected/i)).toHaveCount(0);
  } finally {
    await app.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
