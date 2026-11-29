import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

const editedChangesSpecDir = path.dirname(fileURLToPath(import.meta.url));

test("expanded edited changes stay in transcript order", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      editedChangesSpecDir,
      "fixtures/edited-changes-order/replay.fixture.json"
    )
  });

  try {
    await app.window
      .getByRole("button", { name: /Edited changes ordering/i })
      .first()
      .click();

    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Edited changes ordering"
      })
    ).toBeVisible();

    // Scope to the transcript region: the accumulated edited files also
    // render in the LiveWorkRail above the composer (rehydrated from the
    // replay), so a page-wide "Edited 1 file" / file-row locator resolves
    // to two elements and trips Playwright strict mode.
    const transcript = app.window.getByRole("region", { name: "Transcript" });
    const activityToggle = transcript.getByRole("button", { name: /Edited 1 file/i });
    await activityToggle.click();
    await transcript
      .getByRole("button", {
        name: /Update \/repo\/apps\/desktop\/src\/renderer\/src\/features\/thread-detail\/TranscriptList\.tsx/i
      })
      .click();
    await expect(app.window.getByText("const b = 2;")).toBeVisible();
    await expect(app.window.getByText("const c = 3;")).toBeVisible();
    await expect(app.window.getByText("2 unmodified lines skipped")).toHaveCount(0);
    await expect(app.window.getByRole("button", { name: "Zoom in" })).toHaveCount(0);

    const transcriptText = await app.window
      .getByRole("region", { name: "Transcript" })
      .innerText();
    expect(transcriptText.indexOf("Please expand the edited changes.")).toBeGreaterThan(-1);
    expect(transcriptText.indexOf("Edited 1 file")).toBeGreaterThan(
      transcriptText.indexOf("Please expand the edited changes.")
    );
    expect(transcriptText.indexOf("const b = 2;")).toBeGreaterThan(
      transcriptText.indexOf("Edited 1 file")
    );
    expect(transcriptText.indexOf("Done reviewing the changes.")).toBeGreaterThan(
      transcriptText.indexOf("const b = 2;")
    );
  } finally {
    await app.close();
  }
});
