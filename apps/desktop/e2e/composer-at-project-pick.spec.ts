import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

/**
 * Picking a project other than the thread's own from the `@` picker closes
 * the picker, puts the chip in the draft and shows the Referenced folders
 * row, all in one commit. While that row was rendered inside the
 * `composer__pending-controls` fieldset, Chromium gave the input wrap's
 * children no layout box: the composer showed the folder row and its
 * controls, and the draft being typed vanished. The generated search over
 * these frames is `renderer-layout/composer-input-box.spec.ts`; this spec
 * checks the real composer.
 */
const specDir = path.dirname(fileURLToPath(import.meta.url));
const sharedFixturePath = path.resolve(
  specDir,
  "fixtures/skill-autocomplete-interactions/replay.fixture.json",
);

/**
 * The shared fixture's only project is the thread's own linked directory,
 * which shows no Referenced folders row. Add a thread on a second project so
 * the picker offers one. The shared fixture stays untouched because
 * `docs-site-screenshots.inspect.spec.ts` captures its sidebar.
 */
async function writeTwoProjectFixture(): Promise<{
  cleanup: () => Promise<void>;
  fixturePath: string;
}> {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");

  const fixture = JSON.parse(await readFile(sharedFixturePath, "utf8"));
  const threadList = fixture.steps.find(
    (step: { method?: string }) => step.method === "thread/list",
  );
  if (!threadList || !Array.isArray(threadList.result)) {
    throw new Error("shared fixture no longer has a thread/list step");
  }
  threadList.result.push({
    ...threadList.result[0],
    id: "thread-other-project",
    title: "Other project thread",
    linkedDirectories: [
      {
        id: "other-project",
        label: "codex-app-server-protocol",
        path: "/Users/fixture-user/github/codex-app-server-protocol",
        kind: "local",
      },
    ],
    updatedAt: 1759000000000,
  });

  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-at-project-pick-"));
  const fixturePath = path.join(rootDir, "replay.fixture.json");
  await writeFile(fixturePath, JSON.stringify(fixture));
  return {
    fixturePath,
    cleanup: () => rm(rootDir, { recursive: true, force: true }),
  };
}

test("picking another project from @ keeps the draft in view", async () => {
  const seeded = await writeTwoProjectFixture();
  const app = await launchElectronApp({ fixturePath: seeded.fixturePath });
  try {
    await app.window
      .getByRole("button", { name: /Skill autocomplete replay/i })
      .first()
      .click();
    // Names match as substrings, so scope every lookup to the thread composer.
    const composer = app.window.locator("form.composer");
    const textbox = composer.getByRole("textbox", { name: "Reply", exact: true });
    await expect(textbox).toBeVisible();
    await textbox.click();
    await app.window.keyboard.type("first line of the message");
    await app.window.keyboard.press("Shift+Enter");
    await app.window.keyboard.type("second line @");

    const projects = composer.getByRole("listbox", { name: "Projects and instances", exact: true });
    await projects.getByRole("option", { name: /codex-app-server-protocol/ }).click();
    await expect(projects).toBeHidden();
    await expect(
      composer.getByRole("group", { name: "Referenced folders", exact: true }),
    ).toContainText("codex-app-server-protocol");

    // A box with no layout object measures 0×0 and has no client rects, so
    // check the boxes before Playwright's text and visibility, whose failure
    // would not say why.
    const layout = await app.window.evaluate(() => {
      const input = document.querySelector(".composer-tiptap-input");
      const lines = [...document.querySelectorAll(".composer-tiptap-input__editor > p")];
      const inputRect = input?.getBoundingClientRect();
      return {
        inputRects: input?.getClientRects().length ?? 0,
        inputHeight: inputRect?.height ?? 0,
        lines: lines.map((line) => {
          const rect = line.getBoundingClientRect();
          return {
            rects: line.getClientRects().length,
            inside: inputRect !== undefined
              && rect.height > 0
              && rect.top >= inputRect.top - 0.5
              && rect.bottom <= inputRect.bottom + 0.5,
          };
        }),
      };
    });
    expect(layout.inputRects).toBe(1);
    // The input's one-line floor is 48px; this draft has two lines.
    expect(layout.inputHeight).toBeGreaterThan(48);
    expect(layout.lines).toEqual([
      { rects: 1, inside: true },
      { rects: 1, inside: true },
    ]);
    await expect(textbox).toContainText("first line of the message");
    await expect(textbox).toBeVisible();
  } finally {
    await app.close();
    await seeded.cleanup();
  }
});
