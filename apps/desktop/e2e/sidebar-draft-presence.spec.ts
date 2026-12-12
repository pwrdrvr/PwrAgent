import path from "node:path";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

test("draft presence keeps lens membership, metadata and tooltip behavior", async () => {
  const app = await launchElectronApp({
    fixturePath: path.join(import.meta.dirname, "fixtures/readme-recents-hero/replay.fixture.json"),
  });
  try {
    const page = app.window;
    const title = "Migrate auth from JWT to session cookies";
    const rows = page.locator(".sidebar .thread-row-shell[data-thread-key]");
    await expect(rows).toHaveCount(6);
    await page.getByRole("button", { name: title, exact: true }).click();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    const reply = page.getByRole("textbox", { name: "Reply", exact: true });
    const otherMetadata = () => rows.filter({ hasNot: page.getByRole("button", { name: title, exact: true }) })
      .locator(".thread-row__chips").allTextContents();
    const before = await otherMetadata();

    await reply.fill("Contrived unsent reply");
    const draft = page.locator('.sidebar [data-thread-draft="unsent"]');
    await expect(draft).toHaveCount(1);
    await expect(draft).toHaveAttribute("aria-label", "Unsent draft");
    // The row's card says it: pointing at the chip marks the card's draft row,
    // and the chip opens no tooltip of its own beside the card. The pointer is
    // still on the row from the click that opened it, and moving within a row
    // is not a new arrival, so come to the chip from outside the row.
    await page.mouse.move(1100, 850);
    await draft.hover();
    const draftFact = page.locator(".sidebar-thread-card [data-fact='draft']");
    await expect(draftFact).toHaveText("Unsent text in the composer");
    await expect(draftFact).toHaveClass(/thread-info-card__fact--pointed/);
    await expect(page.getByRole("tooltip").filter({ hasText: "This thread has composer text you have not sent." }))
      .toHaveCount(0);
    await page.mouse.move(1100, 850);
    await expect.poll(otherMetadata).toEqual(before);

    await page.getByRole("tab", { name: "Created", exact: true }).click();
    await expect(rows).toHaveCount(6);
    await expect(draft).toHaveCount(1);
    await page.getByRole("tab", { name: /^Drafts,/ }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.getByRole("button", { name: title, exact: true })).toBeVisible();
    const editedDraft = "Contrived unsent reply edited";
    await reply.fill(editedDraft);
    // The existing chip only proves the first draft was saved. Wait for the
    // composer to publish the edit before clearing through Tiptap's key path.
    await expect(page.getByTestId("composer-tiptap-input")).toHaveAttribute("data-value", editedDraft);
    await expect(draft).toHaveCount(1);
    await reply.press("ControlOrMeta+A");
    await reply.press("Backspace");
    await expect(draft).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Drafts, No threads with unsent drafts", exact: true })).toBeVisible();
    await expect(page.getByText("No unsent replies.", { exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Updated", exact: true }).click();
    await expect(rows).toHaveCount(6);
    await expect(reply).toBeEmpty();
    await expect.poll(otherMetadata).toEqual(before);
  } finally {
    await app.close();
  }
});
