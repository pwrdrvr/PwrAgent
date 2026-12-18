import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

const specDir = path.dirname(fileURLToPath(import.meta.url));

async function expectAtTranscriptBottom(list: Locator) {
  await expect
    .poll(async () =>
      await list.evaluate((element) =>
        Math.round(
          Math.max(element.scrollHeight - element.clientHeight - element.scrollTop, 0)
        )
      )
    )
    .toBeLessThanOrEqual(4);
}

test("preserves live assistant commentary messages, exploration activity, and final answer", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/live-agent-messages/replay.fixture.json"
    )
  });

  try {
    await app.window
      .getByRole("button", { name: /Telegram brainstorm replay/i })
      .first()
      .click();

    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Telegram brainstorm replay"
      })
    ).toBeVisible();

    const transcript = app.window.getByRole("region", { name: "Transcript" });
    const list = app.window.locator(".transcript-list__items");
    await expect(transcript).toContainText("Ready to brainstorm Telegram support.");
    await expectAtTranscriptBottom(list);
    const hydratedWorkToggle = transcript.getByRole("button", {
      name: /Worked for 1m 10s/
    });
    await expect(hydratedWorkToggle).toBeVisible();
    await expect(hydratedWorkToggle).toHaveAttribute("aria-expanded", "false");
    await expect(transcript.getByText("I checked the existing Telegram notes")).toBeHidden();
    await expect(transcript).toContainText("Hydrated final answer stays visible.");
    await hydratedWorkToggle.click();
    await expect(hydratedWorkToggle).toHaveAttribute("aria-expanded", "true");
    await expect(transcript.getByText("I checked the existing Telegram notes")).toBeVisible();
    await expect(transcript.getByText("Edited 1 file")).toBeVisible();
    await hydratedWorkToggle.click();
    await expect(hydratedWorkToggle).toHaveAttribute("aria-expanded", "false");

    await app.window
      .getByRole("textbox", { name: "Reply", exact: true })
      .fill("What would it take to add Telegram support?");
    await app.window.getByRole("button", { name: "Send" }).click();

    await expect(app.window.getByTestId("composer-stop-turn")).toBeVisible();
    await expect(app.window.getByRole("status")).toContainText("Thinking");
    await expectAtTranscriptBottom(list);

    await app.advance({ stepId: "turn-started-1" });
    await app.advance({ stepId: "tool-search-started-1" });
    await expect(transcript).toContainText("Explored 1 search");
    await expectAtTranscriptBottom(list);

    await app.advance({ stepId: "assistant-message-1a" });
    await app.advance({ stepId: "assistant-message-1b" });
    await expect(transcript).toContainText("Using ce:brainstorm for this.");
    await expect(transcript).toContainText("What would it take to add Telegram support?");
    await expectAtTranscriptBottom(list);

    await app.advance({ stepId: "tool-search-completed-1" });
    await app.advance({ stepId: "tool-command-started-1" });
    await app.advance({ stepId: "assistant-message-2" });
    await expect(transcript).toContainText("Using ce:brainstorm for this.");
    await expect(transcript).toContainText("The broad search was too noisy");
    let transcriptText = await transcript.innerText();
    expect(transcriptText.indexOf("What would it take to add Telegram support?")).toBeGreaterThan(
      transcriptText.indexOf("Ready to brainstorm Telegram support.")
    );
    expect(transcriptText.indexOf("Using ce:brainstorm for this.")).toBeGreaterThan(
      transcriptText.indexOf("What would it take to add Telegram support?")
    );
    expect(transcriptText.indexOf("The broad search was too noisy")).toBeGreaterThan(
      transcriptText.indexOf("Using ce:brainstorm for this.")
    );
    await expectAtTranscriptBottom(list);

    await app.advance({ stepId: "tool-command-completed-1" });
    await app.advance({ stepId: "assistant-message-3" });
    await expect(transcript).toContainText("Using ce:brainstorm for this.");
    await expect(transcript).toContainText("The broad search was too noisy");
    await expect(transcript).toContainText("The existing product direction is thread-first");
    await expectAtTranscriptBottom(list);

    await app.advance({ stepId: "assistant-message-4" });
    await app.advance({ stepId: "assistant-message-5" });
    await app.advance({ stepId: "assistant-message-6" });
    await expect(transcript.getByRole("button", { name: /previous messages?/ })).toHaveCount(0);
    await expect(transcript.getByText("Using ce:brainstorm for this.")).toBeVisible();
    await expect(transcript.getByText("The broad search was too noisy")).toBeVisible();
    await expect(transcript.getByText("The existing product direction is thread-first")).toBeVisible();
    await expect(transcript.getByText("From the repo scan, Telegram should probably")).toBeVisible();
    await expect(transcript.getByText("The v1 shape should probably focus")).toBeVisible();
    await expect(transcript.getByText("I’m ready to turn that into requirements")).toBeVisible();
    await expectAtTranscriptBottom(list);

    const commandSummary = transcript.getByRole("button", {
      name: /rg -n "Telegram\|telegram\|webhook" docs apps packages/i
    }).first();
    await expect(commandSummary).toBeVisible();
    await commandSummary.click();
    await expect(
      transcript.getByText('$ rg -n "Telegram|telegram|webhook" docs apps packages')
    ).toBeVisible();
    await expect(transcript.getByText("Success · ran for 1.1s")).toBeVisible();
    await commandSummary.click();

    // Clicking an earlier command can scroll it into view. Resume following
    // the turn before checking that completion keeps the reader at the end.
    await list.press("End");
    await expectAtTranscriptBottom(list);
    await app.advance({ stepId: "turn-completed-1" });

    await expect(app.window.getByTestId("composer-stop-turn")).toHaveCount(0);
    await expect(app.window.getByText("Thinking")).toHaveCount(0);
    await expectAtTranscriptBottom(list);
    const workedForToggle = transcript.getByRole("button", {
      name: /Worked for 8m/
    }).first();
    await expect(workedForToggle).toBeVisible();
    await expect(workedForToggle).toHaveAttribute("aria-expanded", "false");
    await expect(transcript.getByText("Using ce:brainstorm for this.")).toBeHidden();
    await expect(transcript.getByText("The broad search was too noisy")).toBeHidden();
    await expect(transcript.getByText("The existing product direction is thread-first")).toBeHidden();

    await workedForToggle.click();
    await expect(workedForToggle).toHaveAttribute("aria-expanded", "true");
    await expect(transcript.getByText("Using ce:brainstorm for this.")).toBeVisible();
    await expect(transcript.getByText("The broad search was too noisy")).toBeVisible();
    await expect(transcript.getByText("The existing product direction is thread-first")).toBeVisible();
    // The search returned a source row too, so it keeps its own header.
    await expect(transcript.getByRole("button", { name: /Explored 1 search/i })).toBeVisible();
    await expect(
      transcript.getByRole("button", {
        name: /rg -n "Telegram\|telegram\|webhook" docs apps packages/i
      }).first()
    ).toBeVisible();
    await expect(transcript).toContainText(
      "From the repo scan: Telegram support is probably not another model provider."
    );
    await expect(transcript).toContainText(
      "Remote control: Telegram lets you start, steer, approve, and monitor agent threads from mobile."
    );
    transcriptText = await transcript.innerText();
    expect(transcriptText.indexOf("What would it take to add Telegram support?")).toBeGreaterThan(
      transcriptText.indexOf("Ready to brainstorm Telegram support.")
    );

    await workedForToggle.click();
    await expect(workedForToggle).toHaveAttribute("aria-expanded", "false");
    await expect(transcript.getByText("Using ce:brainstorm for this.")).toBeHidden();
    await expect(transcript.getByText("The broad search was too noisy")).toBeHidden();
    await expect(transcript.getByText("The existing product direction is thread-first")).toBeHidden();
    await expect(transcript.getByRole("button", { name: /Explored 1 search/i })).toBeHidden();
  } finally {
    await app.close();
  }
});

test("does not pull the reader back to the bottom while assistant output streams", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/live-agent-messages/replay.fixture.json"
    ),
    windowSize: {
      width: 900,
      height: 520,
    },
  });

  try {
    await app.window
      .getByRole("button", { name: /Telegram brainstorm replay/i })
      .first()
      .click();

    const transcript = app.window.getByRole("region", { name: "Transcript" });
    const list = app.window.locator(".transcript-list__items");

    await app.window
      .getByRole("textbox", { name: "Reply", exact: true })
      .fill("What would it take to add Telegram support?");
    await app.window.getByRole("button", { name: "Send" }).click();

    await app.advance({ stepId: "turn-started-1" });
    await app.advance({ stepId: "tool-search-started-1" });
    await app.advance({ stepId: "assistant-message-1a" });
    await app.advance({ stepId: "assistant-message-1b" });
    await app.advance({ stepId: "tool-search-completed-1" });
    await app.advance({ stepId: "tool-command-started-1" });
    await app.advance({ stepId: "assistant-message-2" });
    await app.advance({ stepId: "tool-command-completed-1" });
    await app.advance({ stepId: "assistant-message-3" });

    await expect(transcript).toContainText("The existing product direction is thread-first");

    const beforeScroll = await list.evaluate((element) => {
      const maxScrollTop = Math.max(element.scrollHeight - element.clientHeight, 0);
      if (maxScrollTop <= 80) {
        throw new Error("Expected streamed transcript to overflow before scroll-away");
      }

      return Math.round(element.scrollTop);
    });
    await list.hover();
    await app.window.mouse.wheel(0, -320);

    await expect
      .poll(async () => await list.evaluate((element) => Math.round(element.scrollTop)))
      .toBeLessThan(beforeScroll);
    const savedScrollTop = await list.evaluate((element) => Math.round(element.scrollTop));

    await app.advance({ stepId: "assistant-message-4" });
    await app.advance({ stepId: "assistant-message-5" });
    await app.advance({ stepId: "assistant-message-6" });

    await expect(transcript).toContainText("I’m ready to turn that into requirements");
    await expect
      .poll(async () => await list.evaluate((element) => Math.round(element.scrollTop)))
      .toBe(savedScrollTop);
  } finally {
    await app.close();
  }
});
