import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

const threadMarkdownEdgeCasesSpecDir = path.dirname(fileURLToPath(import.meta.url));

async function expectVisibleBlockGap(
  before: Locator,
  after: Locator,
): Promise<void> {
  const beforeBox = await before.boundingBox();
  const afterBox = await after.boundingBox();
  expect(beforeBox).not.toBeNull();
  expect(afterBox).not.toBeNull();
  expect(
    (afterBox?.y ?? 0) - ((beforeBox?.y ?? 0) + (beforeBox?.height ?? 0))
  ).toBeGreaterThan(6);
}

async function pasteText(target: Locator, text: string): Promise<void> {
  await target.evaluate((element, value) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.setData("text/plain", value);
    element.dispatchEvent(new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dataTransfer,
    }));
  }, text);
}

test("renders markdown edge cases without breaking transcript boundaries", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      threadMarkdownEdgeCasesSpecDir,
      "fixtures/thread-markdown-edge-cases/replay.fixture.json"
    )
  });

  try {
    await app.window
      .getByRole("button", { name: /Markdown edge cases/i })
      .first()
      .click();

    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Markdown edge cases"
      })
    ).toBeVisible();

    const transcript = app.window.getByRole("region", { name: "Transcript" });
    await expect(transcript.getByText("Emoji check 😎")).toBeVisible();
    await expect(transcript.getByText("Single newline survives.")).toBeVisible();
    await expect(transcript.locator("br")).toHaveCount(1);
    await expect(transcript.locator("em", { hasText: "Italic text" })).toBeVisible();
    await expect(transcript.locator("del", { hasText: "struck text" })).toBeVisible();
    const inlineCode = transcript.locator(".transcript-message__inline-code", {
      hasText: "inline code",
    });
    await expect(inlineCode.locator("code.transcript-message__code"))
      .toBeVisible();

    // Navigate as a user so initial layout cannot keep following the bottom
    // after hover's implicit scroll brings the earlier inline code into view.
    await transcript.getByRole("list").press("Home");
    await expect(inlineCode).toBeInViewport();

    const inlineCopyButton = inlineCode;
    await expect(inlineCopyButton).toHaveAccessibleName("inline code, copy inline code");
    await expect
      .poll(async () =>
        await inlineCopyButton.evaluate((element) =>
          getComputedStyle(element, "::before").opacity
        )
      )
      .toBe("0");
    await inlineCode.hover();
    await expect
      .poll(async () =>
        await inlineCopyButton.evaluate((element) =>
          getComputedStyle(element, "::before").opacity
        )
      )
      .toBe("1");

    await inlineCopyButton.click();
    await expect
      .poll(async () => await app.getClipboardSnapshot())
      .toMatchObject({ text: "inline code" });
    await expect(inlineCopyButton).toHaveAccessibleName("inline code, copied to clipboard");

    const markdownLiteralBlock = transcript.locator("pre code").filter({
      hasText: "**not bold**",
    });
    await expect(markdownLiteralBlock).toHaveCount(1);
    await expect(markdownLiteralBlock).toContainText("[$frontend-design]");
    await expect(markdownLiteralBlock).toContainText(
      "![Preview](https://example.com/inside-code.png)"
    );
    await expect(transcript.locator("pre strong")).toHaveCount(0);
    await expect(transcript.locator("pre .skill-chip")).toHaveCount(0);
    await expect(transcript.locator("pre img")).toHaveCount(0);
    await expect(transcript.getByText("Back outside the block.")).toBeVisible();

    const codeBlocks = transcript.locator("pre code");
    await expect(codeBlocks).toHaveCount(2);
    const handoffBlock = codeBlocks.filter({ hasText: "Root cause:" });
    await expect(handoffBlock).toHaveCount(1);
    await expect(handoffBlock).toContainText("```swift");
    await expect(handoffBlock).toContainText("Regression test:");
    await expect(handoffBlock).toContainText("Related hardening from this investigation:");
    await expect(
      transcript.locator(".transcript-message__paragraph", { hasText: "Regression test:" })
    ).toHaveCount(0);

    await transcript
      .locator(".transcript-message__pre-wrap")
      .filter({ hasText: "Root cause:" })
      .getByRole("button", { name: "Copy code" })
      .click();
    await expect
      .poll(async () => (await app.getClipboardSnapshot())?.text)
      .toContain("8. Asserts `selectedCereal` is the currently selected cereal box.");

    const reply = app.window.getByRole("textbox", { name: "Reply" });
    await reply.focus();
    const copiedCode = await app.getClipboardSnapshot();
    await pasteText(reply, copiedCode?.text ?? "");

    const composerInput = app.window.getByTestId("composer-tiptap-input");
    const composerEditor = app.window.locator(".composer-tiptap-input__editor");
    await expect(composerInput).toHaveAttribute(
      "data-value",
      /```swift\n\} else if button === pourButton/,
    );
    await expect(composerInput).not.toHaveAttribute(
      "data-value",
      /```swift\n\n\} else if button === pourButton/,
    );
    await expect(composerInput).not.toHaveAttribute(
      "data-value",
      /pourCerealIntoBowl\(\)\n\n\}/,
    );
    await expect(composerInput).toHaveAttribute(
      "data-value",
      /boxes" bug\.\n\nRoot cause:\n\nAfter selecting multiple cereal boxes/,
    );
    await expect(composerInput).toHaveAttribute(
      "data-value",
      /silently fell through and did nothing\.\n\nFix:\n\nIn `BreakfastEditorViewController\.pourCerealButtonClicked\(_:\)`/,
    );
    await expect(composerInput).not.toHaveAttribute(
      "data-value",
      /boxes" bug\.\n\nRoot cause:\nAfter selecting multiple cereal boxes/,
    );
    await expect(composerInput).not.toHaveAttribute(
      "data-value",
      /silently fell through and did nothing\.\n\nFix:\nIn `BreakfastEditorViewController\.pourCerealButtonClicked\(_:\)`/,
    );
    await expectVisibleBlockGap(
      composerEditor.locator("> p", { hasText: /^Root cause:$/ }),
      composerEditor.locator("> p", { hasText: /^After selecting multiple cereal boxes/ }),
    );
    await expectVisibleBlockGap(
      composerEditor.locator("> p", { hasText: /^Fix:$/ }),
      composerEditor.locator("> p", {
        hasText: /^In BreakfastEditorViewController\.pourCerealButtonClicked/,
      }),
    );
    await expect(composerEditor.locator("ol > li")).toHaveCount(8);
    await expect(composerEditor.locator("ul > li")).toHaveCount(3);
    await expect(composerInput).toHaveAttribute(
      "data-value",
      /Add a test that:\n\n1\. Creates several cereal boxes\.\n2\. Adds them to `BreakfastPantry`\./,
    );
    await expect(composerInput).not.toHaveAttribute(
      "data-value",
      /1\. Creates several cereal boxes\.\n\n2\. Adds them to `BreakfastPantry`\./,
    );
    await expect(composerInput).toHaveAttribute(
      "data-value",
      /Related hardening from this investigation:\n\n- Add diagnostic logs[\s\S]*\n- Make `ServingSizeWindowController\.close\(\)`/,
    );
    await expect(composerInput).not.toHaveAttribute(
      "data-value",
      /- Add diagnostic logs[\s\S]*\n\n- Make `ServingSizeWindowController\.close\(\)`/,
    );
  } finally {
    await app.close();
  }
});
