import path from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp, threadRowCard } from "./fixtures/electron-app";
import { closeComposerWherePanel, openComposerWherePanel } from "./fixtures/composer-row";
import { stateDbPathForHomeRoot } from "./fixtures/readme-state-seeding";
import type { ReplayFixture } from "../src/main/testing/replay-fixture";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";

/** Expects the thread's handoffs, in its Where panel, to be enabled or not. */
async function expectWorkspaceHandoff(page: Page, state: "enabled" | "disabled"): Promise<void> {
  const where = await openComposerWherePanel(page);
  const handoff = where.getByRole("button", { name: /^Handoff to / }).first();
  if (state === "enabled") await expect(handoff).toBeEnabled();
  else await expect(handoff).toBeDisabled();
  await closeComposerWherePanel(page);
}

const turnLifecycleSpecDir = path.dirname(fileURLToPath(import.meta.url));

async function createActiveTurnThinkingFixture(): Promise<{
  cleanup: () => Promise<void>;
  fixturePath: string;
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-active-turn-thinking-"));
  const fixturePath = path.join(rootDir, "active-turn-thinking.fixture.json");

  await writeFile(
    fixturePath,
    JSON.stringify(
      {
        metadata: {
          backend: "codex",
          scenario: "active-turn-thinking",
          threadId: "thread-active-turn-thinking",
        },
        steps: [
          {
            id: "initialize-1",
            kind: "response",
            method: "initialize",
            result: {
              serverInfo: {
                name: "Replay Codex",
                version: "1.0.0",
              },
              methods: ["thread/list", "thread/read"],
            },
          },
          {
            id: "thread-list-1",
            kind: "response",
            method: "thread/list",
            result: [
              {
                id: "thread-active-turn-thinking",
                title: "Active turn thinking replay",
                titleSource: "explicit",
                summary: "Replay seeded active turn thinking state",
                source: "codex",
                executionMode: "default",
                linkedDirectories: [],
                updatedAt: 1_000,
              },
            ],
          },
          {
            id: "thread-read-1",
            kind: "response",
            method: "thread/read",
            result: {
              entries: [
                {
                  type: "message",
                  id: "message-1",
                  role: "user",
                  text: "Keep working while I watch the transcript footer.",
                },
                {
                  type: "message",
                  id: "message-2",
                  role: "assistant",
                  text: "Baseline transcript is ready.",
                },
              ],
              messages: [
                {
                  id: "message-1",
                  role: "user",
                  text: "Keep working while I watch the transcript footer.",
                },
                {
                  id: "message-2",
                  role: "assistant",
                  text: "Baseline transcript is ready.",
                },
              ],
              lastUserMessage: "Keep working while I watch the transcript footer.",
              lastAssistantMessage: "Baseline transcript is ready.",
              pagination: {
                supportsPagination: false,
                hasPreviousPage: false,
              },
            },
          },
          {
            id: "turn-started-1",
            kind: "notification",
            notification: {
              method: "turn/started",
              params: {
                threadId: "thread-active-turn-thinking",
                turnId: "turn-active-turn-thinking-1",
                turn: {
                  id: "turn-active-turn-thinking-1",
                  status: "inProgress",
                },
              },
            },
          },
        ],
      },
      null,
      2
    )
  );

  return {
    cleanup: async () => {
      await rm(rootDir, { force: true, recursive: true });
    },
    fixturePath,
  };
}

async function createActiveTurnWorkspaceFixture(): Promise<{
  cleanup: () => Promise<void>;
  fixturePath: string;
}> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-active-turn-workspace-"));
  const fixturePath = path.join(rootDir, "active-turn-workspace.fixture.json");

  await writeFile(
    fixturePath,
    JSON.stringify(
      {
        metadata: {
          backend: "codex",
          scenario: "active-turn-workspace",
          threadId: "thread-active-workspace",
        },
        steps: [
          {
            id: "initialize-1",
            kind: "response",
            method: "initialize",
            result: {
              serverInfo: {
                name: "Replay Codex",
                version: "1.0.0",
              },
              methods: ["thread/list", "thread/read"],
            },
          },
          {
            id: "thread-list-1",
            kind: "response",
            method: "thread/list",
            result: [
              {
                id: "thread-active-workspace",
                title: "Active workspace handoff replay",
                titleSource: "explicit",
                source: "codex",
                executionMode: "default",
                gitBranch: "feature/active",
                linkedDirectories: [
                  {
                    id: "directory:/repo/pwragent",
                    kind: "local",
                    label: "PwrAgent",
                    path: "/repo/pwragent",
                  },
                ],
                updatedAt: 2_000,
              },
              {
                id: "thread-idle-workspace",
                title: "Idle workspace handoff replay",
                titleSource: "explicit",
                source: "codex",
                executionMode: "default",
                gitBranch: "feature/idle",
                linkedDirectories: [
                  {
                    id: "directory:/repo/pwragent",
                    kind: "local",
                    label: "PwrAgent",
                    path: "/repo/pwragent",
                  },
                ],
                updatedAt: 1_000,
              },
            ],
          },
          {
            id: "thread-read-active",
            kind: "response",
            method: "thread/read",
            result: {
              entries: [
                {
                  type: "message",
                  id: "active-message-1",
                  role: "assistant",
                  text: "Active workspace baseline.",
                },
              ],
              messages: [
                {
                  id: "active-message-1",
                  role: "assistant",
                  text: "Active workspace baseline.",
                },
              ],
              lastAssistantMessage: "Active workspace baseline.",
              pagination: {
                supportsPagination: false,
                hasPreviousPage: false,
              },
            },
          },
          {
            id: "turn-started-active",
            kind: "notification",
            notification: {
              method: "turn/started",
              params: {
                threadId: "thread-active-workspace",
                turnId: "turn-active-workspace-1",
                turn: {
                  id: "turn-active-workspace-1",
                  status: "inProgress",
                },
              },
            },
          },
          {
            id: "thread-read-idle",
            kind: "response",
            method: "thread/read",
            result: {
              entries: [
                {
                  type: "message",
                  id: "idle-message-1",
                  role: "assistant",
                  text: "Idle workspace baseline.",
                },
              ],
              messages: [
                {
                  id: "idle-message-1",
                  role: "assistant",
                  text: "Idle workspace baseline.",
                },
              ],
              lastAssistantMessage: "Idle workspace baseline.",
              pagination: {
                supportsPagination: false,
                hasPreviousPage: false,
              },
            },
          },
        ],
      },
      null,
      2
    )
  );

  return {
    cleanup: async () => {
      await rm(rootDir, { force: true, recursive: true });
    },
    fixturePath,
  };
}

test("retires a refused optimistic start and admits the next turn", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-refused-start-"));
  const fixture = JSON.parse(await readFile(path.join(turnLifecycleSpecDir, "fixtures/turn-lifecycle/replay.fixture.json"), "utf8")) as ReplayFixture;
  fixture.metadata.scenario = "refused-turn-start";
  const startIndex = fixture.steps.findIndex((step) => step.kind === "response" && step.method === "turn/start");
  if (startIndex < 0) throw new Error("Missing turn start fixture");
  fixture.steps.splice(startIndex, 0, { id: "start-refused", kind: "response", method: "turn/start",
    error: { message: "Fixture provider refused the start" } });
  const fixturePath = path.join(root, "replay.fixture.json");
  await writeFile(fixturePath, JSON.stringify(fixture));
  const app = await launchElectronApp({ fixturePath });
  try {
    await app.window.getByRole("button", { name: /Turn lifecycle replay/i }).first().click();
    await expect(app.window.getByText("lifecycle baseline ready", { exact: true })).toBeVisible();
    const refused = await app.window.evaluate(async () => {
      const api = (window as unknown as { pwragent: DesktopApi }).pwragent;
      return await api.startTurn!({ backend: "codex", threadId: "thread-turn-lifecycle",
        input: [{ type: "text", text: "Refuse this fixture start" }] })
        .then(() => "accepted", (error: unknown) => error instanceof Error ? error.message : String(error));
    });
    expect(refused).toContain("Fixture provider refused the start");
    await expect(app.window.getByTestId("composer-stop-turn")).toHaveCount(0);
    await app.window.getByRole("textbox", { name: "Reply", exact: true }).fill("Start after the refusal");
    await app.window.getByRole("button", { name: "Send", exact: true }).click();
    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();
    for (const step of fixture.steps) {
      if (step.kind === "notification") await app.advance({ stepId: step.id });
    }
    await expect(app.window.getByTestId("composer-stop-turn")).toHaveCount(0);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("completes an accepted turn after settings persistence rejects", async () => {
  const fixturePath = path.join(turnLifecycleSpecDir, "fixtures/turn-lifecycle/replay.fixture.json");
  const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as ReplayFixture;
  const app = await launchElectronApp({ fixturePath });
  const output: string[] = [];
  const collect = (chunk: Buffer) => { output.push(chunk.toString()); };
  app.electronApp.process().stderr?.on("data", collect);
  app.electronApp.process().stdout?.on("data", collect);
  const db = new Database(stateDbPathForHomeRoot(app.homeRoot));
  try {
    await app.window.getByRole("button", { name: /Turn lifecycle replay/i }).first().click();
    await expect(app.window.getByText("lifecycle baseline ready", { exact: true })).toBeVisible();
    // This isolated profile's triggers reject exactly the post-acceptance
    // fast-mode write. No production fault flag or process hook is needed.
    // The thread's overlay row may not exist yet (opening a thread writes
    // nothing), and the store upserts, so the first fast-mode write can be an
    // INSERT or an UPDATE: reject both.
    for (const [name, event] of [["update", "UPDATE OF payload"], ["insert", "INSERT"]]) {
      db.exec(`CREATE TRIGGER reject_accepted_settings_${name} BEFORE ${event} ON threads
        WHEN json_extract(NEW.payload, '$.threadId') = 'thread-turn-lifecycle'
          AND json_extract(NEW.payload, '$.fastMode') = 1
        BEGIN SELECT RAISE(ABORT, 'Fixture accepted settings rejected'); END`);
    }
    const accepted = await app.window.evaluate(async () => {
      const api = (window as unknown as { pwragent: DesktopApi }).pwragent;
      return await api.startTurn!({ backend: "codex", threadId: "thread-turn-lifecycle",
        input: [{ type: "text", text: "Continue after accepted settings fail" }], fastMode: true, executionMode: "auto" });
    });
    expect(accepted).toMatchObject({ backend: "codex", threadId: "thread-turn-lifecycle", turnId: "turn-turn-lifecycle-2" });
    expect(await app.getLastStartTurn()).toMatchObject({ fastMode: true });
    await expect.poll(() => output.join("")).toContain("Fixture accepted settings rejected");
    expect(output.join("")).toContain("accepted_turn_finalization_failed");
    expect(output.join("")).toContain("stage=model");
    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();
    for (const step of fixture.steps) {
      if (step.kind === "notification") await app.advance({ stepId: step.id });
    }
    await expect(app.window.getByTestId("composer-stop-turn")).toHaveCount(0);
    await expect(app.window.getByRole("region", { name: "Transcript" }).getByText(
      "Created /tmp/pwragent-turn-lifecycle.txt with exactly the text lifecycle second turn.",
    )).toBeVisible();
  } finally {
    db.close();
    await app.close();
  }
});

test("keeps transient turn UI through metadata and premature idle notifications", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      turnLifecycleSpecDir,
      "fixtures/turn-lifecycle/replay.fixture.json"
    )
  });

  try {
    await app.window
      .getByRole("button", { name: /Turn lifecycle replay/i })
      .first()
      .click();

    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Turn lifecycle replay"
      })
    ).toBeVisible();
    await expect(
      app.window.getByText("lifecycle baseline ready", { exact: true })
    ).toBeVisible();

    await app.window
      .getByRole("textbox", { name: "Reply", exact: true })
      .fill(
        "Create /tmp/pwragent-turn-lifecycle.txt with exactly the text lifecycle second turn."
      );
    await app.window.getByRole("button", { name: "Send" }).click();

    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();
    await expect(app.window.getByRole("status")).toContainText("Thinking");

    await app.advance({ stepId: "status-active-1" });
    await app.advance({ stepId: "turn-started-1" });
    await app.advance({ stepId: "token-usage-1" });
    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();
    await expect(app.window.getByRole("status")).toContainText("Thinking");

    await app.advance({ stepId: "rate-limits-1" });
    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();
    await expect(app.window.getByRole("status")).toContainText("Thinking");

    await app.advance({ stepId: "command-output-1" });
    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();
    await expect(app.window.getByRole("status")).toContainText("Thinking");

    await app.advance({ stepId: "status-idle-midturn" });
    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();
    await expect(app.window.getByRole("status")).toContainText("Thinking");

    await app.advance({ stepId: "assistant-delta-1" });
    await app.advance({ stepId: "assistant-delta-2" });

    await expect(
      app.window.getByText(/I'll create the file now\.\s*Verifying the exact bytes next\./)
    ).toBeVisible();

    await app.advance({ stepId: "status-idle-1" });

    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();
    await expect(app.window.getByRole("status")).toContainText("Thinking");

    await app.advance({ stepId: "turn-completed-1" });

    await expect(
      app.window.getByTestId("composer-stop-turn")
    ).toHaveCount(0);
    await expect(
      app.window.getByText("Thinking")
    ).toHaveCount(0);
    const transcript = app.window.getByRole("region", { name: "Transcript" });
    const previousMessagesToggle = transcript.getByRole("button", {
      name: "1 previous message",
    });
    await expect(previousMessagesToggle).toBeVisible();
    await expect(previousMessagesToggle).toHaveAttribute("aria-expanded", "false");
    await expect(
      transcript.getByText(/I'll create the file now\.\s*Verifying the exact bytes next\./)
    ).toBeHidden();
    await expect(
      transcript.getByText(
        "Created /tmp/pwragent-turn-lifecycle.txt with exactly the text lifecycle second turn."
      )
    ).toBeVisible();
    await previousMessagesToggle.click();
    await expect(previousMessagesToggle).toHaveAttribute("aria-expanded", "true");
    await expect(
      transcript.getByText(/I'll create the file now\.\s*Verifying the exact bytes next\./)
    ).toBeVisible();
  } finally {
    await app.close();
  }
});

test("disables workspace handoff on the focused thread while its turn is active", async () => {
  const fixture = await createActiveTurnWorkspaceFixture();
  const app = await launchElectronApp({ fixturePath: fixture.fixturePath });

  try {
    await app.window
      .getByRole("button", { name: /Active workspace handoff replay/i })
      .first()
      .click();

    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Active workspace handoff replay",
      })
    ).toBeVisible();

    await expectWorkspaceHandoff(app.window, "enabled");
    await app.advance({ stepId: "turn-started-active" });
    await expectWorkspaceHandoff(app.window, "disabled");

    await app.window
      .getByRole("button", { name: /Idle workspace handoff replay/i })
      .first()
      .click();

    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Idle workspace handoff replay",
      })
    ).toBeVisible();
    await expectWorkspaceHandoff(app.window, "enabled");
  } finally {
    await app.close();
    await fixture.cleanup();
  }
});

test("renders the context window moon from token usage notifications", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      turnLifecycleSpecDir,
      "fixtures/turn-lifecycle/replay.fixture.json"
    ),
  });

  try {
    await app.window
      .getByRole("button", { name: /Turn lifecycle replay/i })
      .first()
      .click();

    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Turn lifecycle replay",
      })
    ).toBeVisible();

    await app.window
      .getByRole("textbox", { name: "Reply", exact: true })
      .fill(
        "Create /tmp/pwragent-turn-lifecycle.txt with exactly the text lifecycle second turn."
      );
    await app.window.getByRole("button", { name: "Send" }).click();

    await app.advance({ stepId: "status-active-1" });
    await app.advance({ stepId: "turn-started-1" });
    await app.advance({ stepId: "token-usage-1" });

    // The moon opens Usage Activity, so in the app it is a button.
    const moon = app.window.getByRole("button", {
      name: /Context window 0% full, 1\.2k\/258\.4k tokens, new/,
    });
    await expect(moon).toBeVisible();

    await moon.hover();
    const card = app.window.getByRole("tooltip");
    await expect(card).toBeVisible();
    await expect(card).toContainText("Context window");
    await expect(card).toContainText("0% full");
    await expect(card).toContainText("257.2k left");
    await expect(card).toContainText("1.2k of 258.4k tokens");
    await expect(card).toContainText("Current request");
    await expect(card).toContainText("Input");
    await expect(card).toContainText("1.2k");
  } finally {
    await app.close();
  }
});

test("keeps the in-thread thinking indicator visible for active turns without pending text", async () => {
  const fixture = await createActiveTurnThinkingFixture();
  const app = await launchElectronApp({ fixturePath: fixture.fixturePath });

  try {
    await app.window
      .getByRole("button", { name: /Active turn thinking replay/i })
      .first()
      .click();

    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Active turn thinking replay",
      })
    ).toBeVisible();
    await expect(
      app.window.getByText("Baseline transcript is ready.", { exact: true })
    ).toBeVisible();

    const transcript = app.window.getByRole("region", { name: "Transcript" });
    await expect(transcript.getByRole("status")).toHaveCount(0);

    await app.advance({ stepId: "turn-started-1" });

    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();
    await expect(transcript.getByRole("status")).toContainText("Thinking");
    await expect(
      // Status indicator is a sibling of the overlay button — query it
      // on the row card.
      threadRowCard(app.window, /Active turn thinking replay/i).locator(
        '[data-thread-status="thinking"]',
      )
    ).toBeVisible();
  } finally {
    await app.close();
    await fixture.cleanup();
  }
});
