import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef, useState } from "react";
import { Editor, type JSONContent } from "@tiptap/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComposerTiptapInput,
  getDraftIndexAtDocumentPosition,
  getPositionAtDocumentDraftIndex,
} from "../ComposerTiptapInput";
import type { ComposerInputHandle, ComposerSkillToken } from "../ComposerInputTypes";
import { copyTextAsCodeBlock } from "../../../lib/copy-text";
import { RendererUpdateEvent, snapshotRendererUpdates } from "../../../lib/renderer-update-diagnostics";

afterEach(() => {
  cleanup();
});

it("marks exact hidden skill names without changing the draft text", async () => {
  const value = "Run $deploy. Then $deploy-more, $Deploy and $ce:preview.";
  const onChange = vi.fn();
  const hidden = ["deploy", "ce:preview"];
  const view = render(
    <ComposerTiptapInput
      id="reply"
      label="Reply"
      onChange={onChange}
      placeholder="Ask anything"
      skillTokens={[]}
      hiddenSkillNames={hidden}
      value={value}
    />,
  );
  const editor = await screen.findByRole("textbox", { name: "Reply" });
  expect([...editor.querySelectorAll("[data-skill-hidden]")].map((chip) => chip.textContent)).toEqual(["$deploy", "$ce:preview"]);
  expect(editor.textContent).toBe(value);
  expect(onChange).not.toHaveBeenCalled();
  view.rerender(
    <ComposerTiptapInput
      id="reply"
      label="Reply"
      onChange={onChange}
      placeholder="Ask anything"
      skillTokens={[]}
      value={value}
    />,
  );
  expect(editor.querySelector("[data-skill-hidden]")).toBeNull();
});

it.each(["", "**Keep this**"])("appends transcript text to draft %j without interpreting it as markup", async (draft) => {
  const input = createRef<ComposerInputHandle>();
  const onChange = vi.fn();
  render(
    <ComposerTiptapInput
      ref={input}
      id="reply"
      label="Reply"
      markdownConversion
      onChange={onChange}
      placeholder="Ask anything"
      skillTokens={[]}
      value={draft}
    />,
  );
  const editor = await screen.findByRole("textbox", { name: "Reply" });
  act(() => {
    input.current?.setSelectionRange(0, 0);
    expect(input.current?.appendPlainText("<em>Spoken</em>\n**words**")).toBe(true);
  });
  const paragraphs = editor.querySelectorAll("p");
  expect(paragraphs).toHaveLength(draft ? 2 : 1);
  if (draft) expect(paragraphs[0].querySelector("strong")).toHaveTextContent("Keep this");
  expect(paragraphs[paragraphs.length - 1]).toHaveTextContent("<em>Spoken</em>**words**");
  expect(editor.querySelector("em")).toBeNull();
  if (draft) expect(input.current?.selectionStart).toBe(0);
  expect(onChange).toHaveBeenCalledTimes(1);
});

function renderTiptapInput(props?: {
  editorDocument?: JSONContent;
  markdownConversion?: boolean;
  skills?: { name: string; path: string }[];
  hiddenSkillNames?: string[];
  value?: string;
}) {
  const onChange = vi.fn();

  function Wrapper() {
    const [value, setValue] = useState(props?.value ?? "");
    const [skillTokens, setSkillTokens] = useState<ComposerSkillToken[]>([]);

    return (
      <ComposerTiptapInput
        id="reply"
        label="Reply"
        editorDocument={props?.editorDocument}
        skills={props?.skills}
        hiddenSkillNames={props?.hiddenSkillNames}
        markdownConversion={props?.markdownConversion ?? true}
        onChange={(nextValue, nextSkillTokens = []) => {
          onChange(nextValue, nextSkillTokens);
          setValue(nextValue);
          setSkillTokens(nextSkillTokens);
        }}
        placeholder="Ask anything"
        skillTokens={skillTokens}
        value={value}
      />
    );
  }

  const result = render(<Wrapper />);
  return { ...result, onChange };
}

it("pastes repeated skill labels in one edit, including a final label without trailing space", () => {
  const skills = [{ name: "test-1", path: "/test-1/SKILL.md" }];
  const { onChange } = renderTiptapInput({ skills, value: "$test-1 stays plain." });
  const textbox = screen.getByRole("textbox", { name: "Reply" });
  const editor = (textbox as HTMLElement & { editor: Editor }).editor;
  act(() => { editor.commands.setTextSelection(editor.state.doc.content.size - 1); });
  const steps: number[] = [];
  editor.on("transaction", ({ appendedTransactions }) => {
    for (const transaction of appendedTransactions) {
      if (transaction.docChanged) steps.push(transaction.steps.length);
    }
  });
  const text = " $test-1 $test-1 $test-1";
  fireEvent.paste(textbox, { clipboardData: {
    files: [], items: [], types: ["text/plain"],
    getData: (type: string) => type === "text/plain" ? text : "",
  } });
  expect(steps).toEqual([1]);
  expect(textbox.querySelectorAll("[data-skill-path]")).toHaveLength(3);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(editor.state.selection.from).toBe(editor.state.doc.content.size - 1);
  act(() => { editor.commands.undo(); });
  expect(textbox.textContent).toBe("$test-1 stays plain.");
  expect(textbox.querySelector("[data-skill-path]")).toBeNull();
});

it("matches whole skill names across formatting boundaries without turning prefixes into chips", () => {
  renderTiptapInput({ skills: [{ name: "test-1", path: "/test-1/SKILL.md" }] });
  const textbox = screen.getByRole("textbox", { name: "Reply" });
  const html = "<p><strong>$test-1</strong>0 <em>x</em>$test-1 <strong>$te</strong>st-1.</p>";
  fireEvent.paste(textbox, { clipboardData: {
    files: [], items: [], types: ["text/html", "text/plain"],
    getData: (type: string) => type === "text/html" ? html : type === "text/plain" ? "$test-10 x$test-1 $test-1." : "",
  } });
  expect(textbox.querySelectorAll("[data-skill-path]")).toHaveLength(1);
  const { doc } = (textbox as HTMLElement & { editor: Editor }).editor.state;
  expect(doc.textBetween(0, doc.content.size, "\n", "<chip>")).toBe("$test-10 x$test-1 <chip>.");
  expect(textbox.querySelector("strong")?.textContent).toBe("$test-1");
});

it("replaces skill names across pasted paragraphs in one step and preserves the intervening content", () => {
  renderTiptapInput({ skills: [{ name: "check", path: "/check/SKILL.md" }] });
  const textbox = screen.getByRole("textbox", { name: "Reply" });
  const editor = (textbox as HTMLElement & { editor: Editor }).editor;
  let steps = 0;
  editor.on("transaction", ({ appendedTransactions }) => {
    for (const transaction of appendedTransactions) steps += transaction.steps.length;
  });
  const html = "<p>Try $check</p><blockquote><p><em>then</em> $check</p></blockquote><p>$check.</p>";
  fireEvent.paste(textbox, { clipboardData: {
    files: [], items: [], types: ["text/html", "text/plain"],
    getData: (type: string) => type === "text/html" ? html : type === "text/plain" ? "Try $check\nthen $check\n$check." : "",
  } });
  expect(textbox.querySelectorAll("[data-skill-path]")).toHaveLength(3);
  expect(textbox.querySelector("blockquote em")).toHaveTextContent("then");
  expect(steps).toBe(1);
  act(() => { editor.commands.undo(); });
  expect(textbox.textContent).toBe("");
});

it("leaves code, hidden, ambiguous and inexact pasted labels literal", () => {
  const skills = ["check", "ce", "ce:preview", "hidden", "release", "release"].map((name, i) => ({
    name, path: `/${i}/SKILL.md`,
  }));
  renderTiptapInput({ skills, hiddenSkillNames: ["hidden"] });
  const textbox = screen.getByRole("textbox", { name: "Reply" });
  const text = "x$check $Check $check-more $unknown $hidden $release $ce:preview, $check.";
  const html = `<p>${text} <code>$check</code></p><pre><code>$check</code></pre>`;
  fireEvent.paste(textbox, { clipboardData: {
    files: [], items: [], types: ["text/html", "text/plain"],
    getData: (type: string) => type === "text/html" ? html : type === "text/plain" ? text : "",
  } });
  expect([...textbox.querySelectorAll("[data-skill-path]")].map((chip) => chip.textContent))
    .toEqual(["$ce:preview", "$check"]);
  expect(textbox.querySelector("p code")?.textContent).toBe("$check");
  expect(textbox.querySelector("pre")?.textContent).toBe("$check");
});

it.each(["\u00a0", "\u2003", "\v", "\f"])("keeps non-heading whitespace %j literal when loading and pasting Markdown", async (separator) => {
  const markdown = `#${separator}Title`;
  const { container, onChange } = renderTiptapInput({ value: markdown });
  const textbox = screen.getByRole("textbox", { name: "Reply" });
  expect(container.querySelector("h1")).toBeNull();
  expect(textbox.textContent).toBe(markdown);
  act(() => {
    const editor = (textbox as HTMLElement & { editor: Editor }).editor;
    editor.commands.clearContent();
  });
  fireEvent.paste(textbox, { clipboardData: {
    files: [], items: [], types: ["text/plain"],
    getData: (type: string) => type === "text/plain" ? markdown : "",
  } });
  await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(markdown, []));
  expect(container.querySelector("h1")).toBeNull();
});

it("records native typing and external synchronization without recording draft contents", () => {
  let replaceValue: (value: string) => void = () => { throw new Error("Editor not mounted"); };
  function Wrapper() {
    const [value, setValue] = useState("");
    replaceValue = setValue;
    return <ComposerTiptapInput id="diagnostic-editor" label="Diagnostic editor" value={value}
      skillTokens={[]} placeholder="Ask anything" onChange={setValue} />;
  }
  render(<Wrapper />);
  const editor = (screen.getByRole("textbox", { name: "Diagnostic editor" }) as HTMLElement & { editor: Editor }).editor;
  const before = snapshotRendererUpdates();
  const draft = "Private contrived draft that must stay private";
  for (const character of draft) {
    act(() => editor.view.dispatch(editor.state.tr.insertText(character)));
  }
  const typed = snapshotRendererUpdates();
  expect(typed.counts[RendererUpdateEvent.editorPublish] - before.counts[RendererUpdateEvent.editorPublish]).toBe(draft.length);
  expect(typed.counts[RendererUpdateEvent.editorControlledSync]).toBe(before.counts[RendererUpdateEvent.editorControlledSync]);
  act(() => replaceValue("External replacement"));
  const synced = snapshotRendererUpdates();
  expect(synced.counts[RendererUpdateEvent.editorControlledSync] - typed.counts[RendererUpdateEvent.editorControlledSync]).toBe(1);
  expect(editor.getText()).toBe("External replacement");
  expect(JSON.stringify(synced)).not.toContain(draft);
  expect(JSON.stringify(synced)).not.toContain("External replacement");
});

it("never exposes an editable DOM while mounting a disabled composer", () => {
  const editableValues: string[] = [];
  const setAttribute = HTMLElement.prototype.setAttribute;
  const spy = vi.spyOn(HTMLElement.prototype, "setAttribute").mockImplementation(function (this: HTMLElement, name, value) {
    if (name === "contenteditable") editableValues.push(value);
    return setAttribute.call(this, name, value);
  });
  try {
    const { rerender } = render(<ComposerTiptapInput id="disabled-reply" label="Disabled reply"
      disabled value="" skillTokens={[]} placeholder="Ask anything" onChange={() => undefined} />);
    expect(screen.getByRole("textbox", { name: "Disabled reply" })).toHaveAttribute("contenteditable", "false");
    expect(editableValues).not.toContain("true");
    rerender(<ComposerTiptapInput id="disabled-reply" label="Disabled reply"
      disabled={false} value="" skillTokens={[]} placeholder="Ask anything" onChange={() => undefined} />);
    expect(screen.getByRole("textbox", { name: "Disabled reply" })).toHaveAttribute("contenteditable", "true");
  } finally {
    spy.mockRestore();
  }
});

function setComposerSelection(textbox: HTMLElement, index: number): void {
  act(() => {
    (
      textbox as HTMLElement & {
        setSelectionRange: (start: number, end?: number) => void;
      }
    ).setSelectionRange(index);
  });
}

const copiedHandoffText = [
  "We reproduced and fixed the \"Pour cereal does nothing after switching between several cereal boxes\" bug.",
  "",
  "Root cause:",
  "",
  "After selecting multiple cereal boxes, the visible editor bottom-bar `POUR CEREAL` button still had a delegate and received mouseUp, but `BreakfastEditorViewController.pourCerealButtonClicked(_:)` only handled the click when `button === pourButton`. In the cereal-switch path, the clicked button could be a different styled `CerealActionButton` instance than the controller's stored `pourButton`, so the delegate method silently fell through and did nothing.",
  "",
  "Fix:",
  "",
  "In `BreakfastEditorViewController.pourCerealButtonClicked(_:)`, handle cereal pouring by command/title as well as object identity:",
  "",
  "```swift",
  "} else if button === pourButton || button.titleText == \"POUR CEREAL\" {",
  "    pourCerealIntoBowl()",
  "}",
  "```",
  "",
  "Regression test:",
  "",
  "Add a test that:",
  "1. Creates several cereal boxes.",
  "2. Adds them to `BreakfastPantry`.",
  "3. Opens `CerealShelfWindowController`.",
  "4. Selects multiple cereal boxes in sequence, reusing the existing editor.",
  "5. Finds the visible editor `POUR CEREAL` button.",
  "6. Sends mouseDown/mouseUp to that button.",
  "7. Asserts `editor.window?.attachedSheet?.windowController` is `ServingSizeWindowController`.",
  "8. Asserts `selectedCereal` is the currently selected cereal box.",
  "",
  "Important observation:",
  "",
  "The editor Pour button should only open the serving-size sheet. It should not dispense or remove cereal from inventory. The actual cereal serving happens later from `ServingSizeWindowController.serve()` when clicking Pour inside that sheet.",
  "",
  "Related hardening from this investigation:",
  "- Add diagnostic logs for pour button mouseUp, delegate dispatch, pour path entry, blocked early returns, and serving-size sheet opening.",
  "- Make `ServingSizeWindowController.close()`/window close/Cancel/Done end the attached sheet consistently.",
  "- Clear the retained serving-size window controller when the sheet ends.",
  "",
].join("\n");

const canonicalCopiedHandoffText = copiedHandoffText
  .replace("Add a test that:\n1. Creates", "Add a test that:\n\n1. Creates")
  .replace(
    "Related hardening from this investigation:\n- Add",
    "Related hardening from this investigation:\n\n- Add",
  )
  .trimEnd();

const handoffPrefixWithoutCodeBlock = [
  "We reproduced and fixed the \"Pour cereal does nothing after switching between several cereal boxes\" bug.",
  "",
  "Root cause:",
  "After selecting multiple cereal boxes, the visible editor bottom-bar `POUR CEREAL` button still had a delegate and received mouseUp, but `BreakfastEditorViewController.pourCerealButtonClicked(_:)` only handled the click when `button === pourButton`. In the cereal-switch path, the clicked button could be a different styled `CerealActionButton` instance than the controller's stored `pourButton`, so the delegate method silently fell through and did nothing.",
  "",
  "Fix:",
  "In `BreakfastEditorViewController.pourCerealButtonClicked(_:)`, handle cereal pouring by command/title as well as object identity:",
].join("\n");

const handoffPrefixWithCodeBlock = [
  handoffPrefixWithoutCodeBlock,
  "",
  "```swift",
  "} else if button === pourButton || button.titleText == \"POUR CEREAL\" {",
  "    pourCerealIntoBowl()",
  "}",
  "```",
].join("\n");

const canonicalHandoffPrefix = [
  "We reproduced and fixed the \"Pour cereal does nothing after switching between several cereal boxes\" bug.",
  "",
  "Root cause:",
  "",
  "After selecting multiple cereal boxes, the visible editor bottom-bar `POUR CEREAL` button still had a delegate and received mouseUp, but `BreakfastEditorViewController.pourCerealButtonClicked(_:)` only handled the click when `button === pourButton`. In the cereal-switch path, the clicked button could be a different styled `CerealActionButton` instance than the controller's stored `pourButton`, so the delegate method silently fell through and did nothing.",
  "",
  "Fix:",
  "",
  "In `BreakfastEditorViewController.pourCerealButtonClicked(_:)`, handle cereal pouring by command/title as well as object identity:",
].join("\n");

const canonicalHandoffPrefixWithCodeBlock = [
  canonicalHandoffPrefix,
  "",
  "```swift",
  "} else if button === pourButton || button.titleText == \"POUR CEREAL\" {",
  "    pourCerealIntoBowl()",
  "}",
  "```",
].join("\n");

const nestedOrderedMarkdown = [
  "1. Discord-specific fixes",
  "   1. Timestamp inbound immediately",
  "   2. Move breadcrumb lookups off the critical path",
  "   3. Add stage timings through startTurn",
  "2. Busted thread info cache",
  "   1. Resolve occupancy from cached thread state",
  "      1. Change the admission path as described",
  "   2. Keep Git enrichment out of reply admission",
  "      1. Do not wait on a 3 second full cache refresh",
].join("\n");

const pastedCatalogSql = [
  "SELECT s.item_code, m.category, aisle, SUM(units) AS _units",
  "",
  "FROM \"orcharddb\".\"catalog_sales_by_aisle\" s",
  "",
  "  LEFT JOIN catalog_item_metadata m",
  "",
  "    ON s.item_code = m.item_code",
  "",
  "WHERE aisle LIKE '%seasonal%'",
  "",
  "  AND date(day) = date '2024-08-05'",
  "",
  "GROUP BY s.item_code, aisle, m.category",
  "",
  "ORDER BY 4 DESC",
].join("\n");

describe("ComposerTiptapInput", () => {
  it("reports the parsed draft once for programmatic input", () => {
    const { onChange } = renderTiptapInput();
    const textbox = screen.getByRole("textbox", { name: "Reply" });
    onChange.mockClear();
    fireEvent.change(textbox, {
      target: { value: "First paragraph\n\n\n\nSecond paragraph" },
    });
    expect(textbox).toHaveValue("First paragraph\n\nSecond paragraph");
    expect(onChange).toHaveBeenCalledExactlyOnceWith("First paragraph\n\nSecond paragraph", []);
  });

  it("normalizes the initial Markdown draft without editability updates", () => {
    const { onChange } = renderTiptapInput({ value: "First paragraph\n\n\n\nSecond paragraph" });
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("First paragraph\n\nSecond paragraph");
    expect(onChange).toHaveBeenCalledExactlyOnceWith("First paragraph\n\nSecond paragraph", []);
  });

  it("does not report draft edits when synchronizing editability or autocomplete attributes", () => {
    const onChange = vi.fn();
    const props = {
      id: "reply",
      label: "Reply",
      value: "/help",
      skillTokens: [],
      placeholder: "Reply",
      onChange,
    };
    const { rerender } = render(<ComposerTiptapInput {...props} />);
    expect(onChange).not.toHaveBeenCalled();

    rerender(<ComposerTiptapInput {...props} ariaExpanded ariaControls="commands" ariaActiveDescendant="help" />);
    const textbox = screen.getByRole("textbox", { name: "Reply" });
    expect(textbox).toHaveAttribute("aria-controls", "commands");
    expect(textbox).toHaveAttribute("aria-activedescendant", "help");
    rerender(<ComposerTiptapInput {...props} disabled />);
    expect(textbox).toHaveAttribute("contenteditable", "false");
    expect(textbox).not.toHaveAttribute("aria-controls");
    expect(textbox).not.toHaveAttribute("aria-activedescendant");
    rerender(<ComposerTiptapInput {...props} />);
    expect(textbox).toHaveAttribute("contenteditable", "true");
    expect(textbox).toHaveTextContent("/help");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("restores a draft that opens autocomplete without replaying the old editor value", () => {
    const onChange = vi.fn();
    function Wrapper() {
      const [value, setValue] = useState("");
      const [skillTokens, setSkillTokens] = useState<ComposerSkillToken[]>([]);
      const showAutocomplete = value.startsWith("/");
      return (
        <>
          <button onClick={() => setValue("/help")}>Restore draft</button>
          <ComposerTiptapInput
            id="reply"
            label="Reply"
            markdownConversion
            value={value}
            skillTokens={skillTokens}
            placeholder="Reply"
            ariaExpanded={showAutocomplete}
            ariaControls={showAutocomplete ? "commands" : undefined}
            ariaActiveDescendant={showAutocomplete ? "help" : undefined}
            onChange={(nextValue, nextSkillTokens = []) => {
              onChange(nextValue);
              setValue(nextValue);
              setSkillTokens(nextSkillTokens);
            }}
          />
        </>
      );
    }

    render(<Wrapper />);
    onChange.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Restore draft" }));
    const textbox = screen.getByRole("textbox", { name: "Reply" });
    expect(textbox).toHaveTextContent("/help");
    expect(textbox).toHaveAttribute("aria-controls", "commands");
    expect(textbox).toHaveAttribute("aria-activedescendant", "help");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps read-only text selectable without running edit, paste, drop, or submit handlers", () => {
    const onChange = vi.fn();
    const onKeyDown = vi.fn();
    const onPaste = vi.fn();
    const onDrop = vi.fn();
    const props = { id: "pending-reply", label: "Pending reply", value: "Keep this message",
      skillTokens: [], placeholder: "Reply", onChange, onKeyDown, onPaste, onDrop };
    const { rerender } = render(<ComposerTiptapInput {...props} readOnly />);
    const textbox = screen.getByRole("textbox", { name: "Pending reply" });
    textbox.focus();
    expect(textbox).toHaveFocus();
    expect(textbox).toHaveTextContent("Keep this message");
    expect(textbox).toHaveAttribute("contenteditable", "false");
    const range = document.createRange();
    range.selectNodeContents(textbox);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    expect(window.getSelection()?.toString()).toBe("Keep this message");
    fireEvent.keyDown(textbox, { key: "c", ctrlKey: true });
    fireEvent.keyDown(textbox, { key: "Enter" });
    fireEvent.keyDown(textbox, { key: "ArrowUp" });
    fireEvent.keyDown(textbox, { key: "z", ctrlKey: true });
    fireEvent.paste(textbox, { clipboardData: { getData: () => "Replacement" } });
    fireEvent.drop(textbox, { dataTransfer: { files: [] } });
    expect(textbox).toHaveTextContent("Keep this message");
    expect(onChange).not.toHaveBeenCalled();
    expect(onKeyDown).not.toHaveBeenCalled();
    expect(onPaste).not.toHaveBeenCalled();
    expect(onDrop).not.toHaveBeenCalled();
    rerender(<ComposerTiptapInput {...props} readOnly={false} />);
    expect(textbox).toHaveAttribute("contenteditable", "true");
    expect(textbox).not.toHaveAttribute("aria-readonly");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("never mounts a writable editor while the composer is disabled", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const writableTransitions: MutationRecord[] = [];
    const observer = new MutationObserver((records) => {
      // A true -> false mutation means the mounted DOM exposed editability
      // before the parent authorized input, even if render() now sees false.
      writableTransitions.push(...records.filter((record) => record.oldValue === "true"));
    });
    observer.observe(container, {
      subtree: true, attributes: true, attributeOldValue: true,
      attributeFilter: ["contenteditable"],
    });
    try {
      render(<ComposerTiptapInput
        id="disabled-reply" label="Disabled reply" disabled
        onChange={vi.fn()} placeholder="Reply" skillTokens={[]} value=""
      />, { container });
      await waitFor(() => expect(screen.getByRole("textbox", { name: "Disabled reply" }))
        .toHaveAttribute("contenteditable", "false"));
      expect(writableTransitions).toHaveLength(0);
    } finally {
      observer.disconnect();
    }
  });

  it("recovers a persisted mention mismatch from the visible editor document", async () => {
    const editorValue = [
      "> 1. Notarize the custom Codex release.",
      "",
      "We have both @grok",
    ].join("\n");
    const tokenIndex = editorValue.indexOf("@grok");
    const value = `${editorValue.slice(0, tokenIndex)} ${editorValue.slice(tokenIndex + 3)}`;
    const token: ComposerSkillToken = {
      id: "grok-build:fixture",
      index: tokenIndex,
      kind: "directory",
      name: "grok-build",
      path: "/Users/example/pwrdrvr/grok-build",
    };
    const editorDocument: JSONContent = {
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [
            {
              type: "orderedList",
              attrs: { start: 1, type: null },
              content: [
                {
                  type: "listItem",
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "Notarize the custom Codex release.",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "We have both @grok" }],
        },
      ],
    };
    const onChange = vi.fn();

    const result = render(
      <ComposerTiptapInput
        id="reply"
        label="Reply"
        editorDocument={{
          type: "doc",
          content: [{ type: "paragraph" }],
        }}
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[]}
        value=""
      />,
    );
    onChange.mockClear();
    result.rerender(
      <ComposerTiptapInput
        id="reply"
        label="Reply"
        editorDocument={editorDocument}
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[token]}
        value={value}
      />,
    );

    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveTextContent(
      "We have both @grok",
    );
    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        editorValue,
        [],
        { editorDocument },
      );
    });
  });

  it("counts blockquote prefixes when mapping the native caret to Markdown", async () => {
    const value = [
      "> 1. Notarize the custom Codex release.",
      "",
      "We have both @grok",
    ].join("\n");
    const editorDocument: JSONContent = {
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [
            {
              type: "orderedList",
              attrs: { start: 1, type: null },
              content: [
                {
                  type: "listItem",
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "Notarize the custom Codex release.",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "We have both @grok" }],
        },
      ],
    };
    renderTiptapInput({ editorDocument, value });

    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    const doc = (
      textbox as HTMLElement & {
        pmViewDesc?: { node?: Parameters<typeof getDraftIndexAtDocumentPosition>[0] };
      }
    ).pmViewDesc?.node;
    expect(doc).toBeDefined();
    expect(
      getDraftIndexAtDocumentPosition(doc!, doc!.content.size, "markdown"),
    ).toBe(value.length);
  });

  it("maps a mention token on the second quoted line past every quote prefix", async () => {
    const value = "> First line\n> ";
    const token: ComposerSkillToken = {
      id: "grok-build:fixture",
      index: value.length,
      kind: "directory",
      name: "grok-build",
      path: "/Users/example/pwrdrvr/grok-build",
    };
    const editorDocument: JSONContent = {
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [
            {
              type: "paragraph",
              content: [
                { type: "text", text: "First line" },
                { type: "hardBreak" },
                {
                  type: "mention",
                  attrs: {
                    description: null,
                    id: token.id,
                    kind: token.kind,
                    name: token.name,
                    path: token.path,
                    prChipModifiers: null,
                    shortDescription: null,
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    const onChange = vi.fn();

    render(
      <ComposerTiptapInput
        id="reply"
        label="Reply"
        editorDocument={editorDocument}
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[]}
        value=""
      />,
    );

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        value,
        [token],
        { editorDocument: expect.any(Object) },
      );
    });
  });

  it("maps the quoted Markdown line end to the end of blockquote text", async () => {
    const value = "> Context:";
    const editorDocument: JSONContent = {
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "Context:" }],
            },
          ],
        },
      ],
    };
    renderTiptapInput({ editorDocument, value });

    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    const doc = (
      textbox as HTMLElement & {
        pmViewDesc?: { node?: Parameters<typeof getDraftIndexAtDocumentPosition>[0] };
      }
    ).pmViewDesc?.node;
    expect(doc).toBeDefined();
    const position = getPositionAtDocumentDraftIndex(
      doc!,
      value.length,
      "markdown",
    );
    expect(position).toBe(doc!.child(0).nodeSize - 2);
    expect(getDraftIndexAtDocumentPosition(doc!, position, "markdown"))
      .toBe(value.length);
  });

  it("promotes a restored editor document instead of suppressing later edits", async () => {
    const onChange = vi.fn();
    const result = render(
      <ComposerTiptapInput
        id="reply"
        label="Reply"
        editorDocument={{
          type: "doc",
          content: [{ type: "paragraph" }],
        }}
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[]}
        value=""
      />,
    );
    onChange.mockClear();
    const restoredEditorDocument: JSONContent = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "The sentences visible in the editor are newer.",
            },
          ],
        },
      ],
    };

    result.rerender(
      <ComposerTiptapInput
        id="reply"
        label="Reply"
        editorDocument={restoredEditorDocument}
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[]}
        value="Stale controlled draft"
      />,
    );

    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveTextContent(
      "The sentences visible in the editor are newer.",
    );
    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        "The sentences visible in the editor are newer.",
        [],
        { editorDocument: restoredEditorDocument },
      );
    });
  });

  it("keeps Alt+Enter inside the editor instead of routing it to the composer", async () => {
    const onKeyDown = vi.fn();
    render(
      <ComposerTiptapInput
        id="reply"
        label="Reply"
        markdownConversion
        onChange={() => undefined}
        onKeyDown={onKeyDown}
        placeholder="Ask anything"
        skillTokens={[]}
        value="- Some item\n- Second item"
      />
    );

    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    fireEvent.keyDown(textbox, { key: "Enter", altKey: true });

    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it("does not render initial URLs or path-like markdown filenames as links", async () => {
    const { container } = renderTiptapInput({
      value:
        "Use docs/plans/2026-05-02-001-feat-messaging-tool-update-verbosity-plan.md and https://example.com.",
    });

    await screen.findByRole("textbox", { name: "Reply" });

    expect(container.querySelector("a")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        /docs\/plans\/2026-05-02-001-feat-messaging-tool-update-verbosity-plan\.md/
      )
    ).toBeInTheDocument();
    expect(screen.getByText(/https:\/\/example\.com/)).toBeInTheDocument();
  });

  it.each(["both formats", "HTML only"])("pastes copied diagnostics as one literal code block (%s)", async (format) => {
    const text = [
      "Collected at (UTC): 2026-10-03T23:47:21.871Z",
      "Thread ID: fixture-thread",
      "Thread title: Check <widget> & `markup`",
      "Project directory/worktree path: /Users/fixture/worktrees/demo",
      "PwrAgent profile: fixture",
      "Main process PID: 4100",
      "PwrAgent log path: /logs/fixture.main.log",
    ].join("\n");
    const copyRichText = vi.fn(async (_payload: { text: string; html: string }) => undefined);
    await copyTextAsCodeBlock(text, { copyRichText });
    const clipboard = copyRichText.mock.calls[0][0];
    const { container, onChange } = renderTiptapInput();
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        items: [],
        types: format === "both formats" ? ["text/plain", "text/html"] : ["text/html"],
        getData: (type: string) => type === "text/html"
          ? clipboard.html
          : type === "text/plain" && format === "both formats" ? clipboard.text : "",
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(`\`\`\`\n${text}\n\`\`\``, []);
    });
    const editor = container.querySelector(".composer-tiptap-input__editor");
    expect(editor?.querySelectorAll("pre")).toHaveLength(1);
    expect(editor?.querySelector("pre code")?.textContent).toBe(text);
    expect(editor?.querySelector("widget")).toBeNull();
    expect(editor?.querySelectorAll("p").length).toBeLessThanOrEqual(1);
  });

  it("pastes HTML anchors into the markdown composer as text instead of link marks", async () => {
    const { container, onChange } = renderTiptapInput();
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return [
              "<p>",
              '<a href="https://example.com/docs">',
              "docs/plans/2026-05-02-001-feat-messaging-tool-update-verbosity-plan.md",
              "</a>",
              "</p>",
            ].join("");
          }
          if (type === "text/plain") {
            return "docs/plans/2026-05-02-001-feat-messaging-tool-update-verbosity-plan.md";
          }
          return "";
        },
        items: [],
        types: ["text/html", "text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        "docs/plans/2026-05-02-001-feat-messaging-tool-update-verbosity-plan.md",
        []
      );
    });
    expect(container.querySelector("a")).not.toBeInTheDocument();
  });

  it("pastes copied transcript text that nests code inside bold text", async () => {
    const onChange = vi.fn();
    const { container } = render(
      <ComposerTiptapInput
        editorDocument={{
          type: "doc",
          content: [
            {
              type: "blockquote",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Context:" }],
                },
              ],
            },
          ],
        }}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[]}
        value="> Context:"
      />,
    );
    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    setComposerSelection(textbox, "> Context:".length);

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return "<p><strong>10 <code>Promise.all</code> cells</strong></p>";
          }
          return type === "text/plain" ? "10 Promise.all cells" : "";
        },
        items: [],
        types: ["text/html", "text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(
        [
          "> Context:",
          "> ",
          "> **10** `Promise.all` **cells**",
        ].join("\n"),
        [],
        expect.any(Object),
      );
    });
    expect(container.querySelector("code")).toHaveTextContent("Promise.all");
  });

  it("pastes plain-text Markdown blocks that nest inline code inside emphasis", async () => {
    const markdown = [
      "### Context",
      "- **Alpha (`one`, `two`)** summary:",
      "  1. **P2 – Check (`src/spec.ts`):** details",
      "- *Italic `three` text*",
      "- ~~Struck `four` text~~",
    ].join("\n");
    const { container, onChange } = renderTiptapInput();
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => type === "text/plain" ? markdown : "",
        items: [],
        types: ["text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenCalled();
    });
    expect(container.querySelector("h3")).toHaveTextContent("Context");
    expect(Array.from(container.querySelectorAll("code"), (node) => node.textContent)).toEqual([
      "one",
      "two",
      "src/spec.ts",
      "three",
      "four",
    ]);
    expect(textbox).toHaveTextContent("Alpha (one, two) summary:");
    expect(textbox).toHaveTextContent("P2 – Check (src/spec.ts): details");
  });

  it("restores a Markdown draft that nests inline code inside bold text", async () => {
    const { container } = renderTiptapInput({
      value: "**Review `src/index.ts` now**",
    });
    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    expect(container.querySelector("code")).toHaveTextContent("src/index.ts");
    expect(Array.from(container.querySelectorAll("strong"), (node) => node.textContent)).toEqual([
      "Review ",
      " now",
    ]);
    expect(textbox).toHaveValue("**Review** `src/index.ts` **now**");
  });

  it("starts a code block when typing four backticks and pressing space", async () => {
    const { container } = renderTiptapInput();
    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    const editor = (textbox as HTMLElement & { editor: Editor }).editor;

    act(() => {
      for (const char of "```` ") {
        const { from, to } = editor.state.selection;
        let handled = false;
        editor.view.someProp("handleTextInput", (handler) => {
          if (handler(editor.view, from, to, char, () => editor.state.tr.insertText(char, from, to))) {
            handled = true;
            return true;
          }
          return false;
        });
        if (!handled) {
          editor.view.dispatch(editor.state.tr.insertText(char, from, to));
        }
      }
    });

    expect(container.querySelector("pre code")).toBeInTheDocument();
  });

  it("pastes copied handoff markdown as fences and lists without extra blank lines", async () => {
    const { container, onChange } = renderTiptapInput();
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => type === "text/plain" ? copiedHandoffText : "",
        items: [],
        types: ["text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(canonicalCopiedHandoffText, []);
    });

    const codeBlock = container.querySelector("pre code");
    expect(codeBlock?.textContent).toBe(
      [
        "} else if button === pourButton || button.titleText == \"POUR CEREAL\" {",
        "    pourCerealIntoBowl()",
        "}",
      ].join("\n")
    );
    expect(codeBlock?.textContent).not.toContain("\n\n");

    const orderedItems = [...container.querySelectorAll("ol > li")];
    expect(orderedItems).toHaveLength(8);
    expect(orderedItems[0]).toHaveTextContent("Creates several cereal boxes.");
    expect(orderedItems[7]).toHaveTextContent(
      "Asserts selectedCereal is the currently selected cereal box.",
    );

    const bulletItems = [...container.querySelectorAll("ul > li")];
    expect(bulletItems).toHaveLength(3);
    expect(bulletItems[0]).toHaveTextContent(
      "Add diagnostic logs for pour button mouseUp",
    );
    const paragraphs = [...container.querySelectorAll(".composer-tiptap-input__editor > p")];
    expect(
      paragraphs.some((paragraph) =>
        paragraph.textContent?.startsWith("1. Creates several cereal boxes.")
      ),
    ).toBe(false);
  });

  it("keeps a copied rendered table as Markdown source", async () => {
    const markdown = [
      "## Quick matrix",
      "",
      "| Harness | Exe | Auth |",
      "|-|--|---|",
      "| Alpha | `alpha` | Browser sign-in |",
      "| Beta | `beta` | API key |",
    ].join("\n");
    const html = [
      "<h2>Quick matrix</h2>",
      "<table>",
      "<thead><tr><th>Harness</th><th>Exe</th><th>Auth</th></tr></thead>",
      "<tbody>",
      "<tr><td>Alpha</td><td><code>alpha</code></td><td>Browser sign-in</td></tr>",
      "<tr><td>Beta</td><td><code>beta</code></td><td>API key</td></tr>",
      "</tbody>",
      "</table>",
    ].join("");
    const { container, onChange } = renderTiptapInput();
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return html;
          }
          return type === "text/plain" ? markdown : "";
        },
        items: [],
        types: ["text/html", "text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(markdown, []);
    });
    expect(container.querySelector("table")).not.toBeInTheDocument();
    expect(container.querySelector(".composer-tiptap-input__editor"))
      .toHaveTextContent("|-|--|---|");
  });

  it("keeps a one-column rendered table as Markdown source", async () => {
    const markdown = [
      "| Harness |",
      "| - |",
      "| Alpha |",
    ].join("\n");
    const { container, onChange } = renderTiptapInput();
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return [
              "<table>",
              "<thead><tr><th>Harness</th></tr></thead>",
              "<tbody><tr><td>Alpha</td></tr></tbody>",
              "</table>",
            ].join("");
          }
          return type === "text/plain" ? markdown : "";
        },
        items: [],
        types: ["text/html", "text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(markdown, []);
    });
    expect(container.querySelector("table")).not.toBeInTheDocument();
  });

  it("does not treat a setext heading as a one-column table", async () => {
    const { container } = renderTiptapInput();
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return "<h2>Quick matrix</h2>";
          }
          return type === "text/plain" ? "Quick matrix\n-" : "";
        },
        items: [],
        types: ["text/html", "text/plain"],
      },
    });

    await waitFor(() => {
      expect(container.querySelector("h2")).toHaveTextContent("Quick matrix");
    });
  });

  it("keeps HTML-only double-blank-line SQL paste inside an active code block", async () => {
    const { container, onChange } = renderTiptapInput({ value: "```\n```" });
    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    setComposerSelection(textbox, "```\n".length);

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return pastedCatalogSql
              .split("\n")
              .map((line) => line ? `<div>${line}</div>` : "<div><br></div>")
              .join("");
          }
          return "";
        },
        items: [],
        types: ["text/html"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(
        `\`\`\`\n${pastedCatalogSql}\n\`\`\``,
        [],
      );
    });
    expect(container.querySelectorAll(".composer-tiptap-input__editor > pre"))
      .toHaveLength(1);
    expect(
      [...container.querySelectorAll(".composer-tiptap-input__editor > p")]
        .filter((paragraph) => /SELECT|FROM|WHERE|ORDER BY/.test(
          paragraph.textContent ?? "",
        )),
    )
      .toHaveLength(0);
  });

  it.each(["blockquote", "codeBlock", "markdown", "rich blockquote"])(
    "keeps a %s paste separate from nearby typing in undo and redo",
    async (destination) => {
      renderTiptapInput({ value: "Type a bunch. Pause." });
      const textbox = await screen.findByRole("textbox", { name: "Reply" });
      const editor = (textbox as HTMLElement & { editor: Editor }).editor;
      // Keep every edit inside the grouping window without relying on machine speed.
      const now = vi.spyOn(Date, "now").mockReturnValue(10000);
      try {
        act(() => {
          editor.commands.setTextSelection(editor.state.doc.content.size - 1);
          editor.view.dispatch(editor.state.tr.insertText(" Type a little more."));
          editor.commands.splitBlock();
          if (destination.includes("blockquote")) {
            editor.commands.toggleBlockquote();
          } else if (destination === "codeBlock") {
            editor.commands.toggleCodeBlock();
          }
          editor.view.dispatch(editor.state.tr.insertText("Prefix: "));
        });
        const beforePaste = editor.getJSON();
        const beforeSelection = editor.state.selection.toJSON();
        const pastedText = destination === "markdown" ? "- Wrong thing" : "Wrong thing";
        fireEvent.paste(textbox, {
          clipboardData: {
            files: [],
            items: [],
            types: ["text/plain", "text/html"],
            getData: (type: string) => type === "text/plain"
              ? pastedText
              : destination === "rich blockquote" ? "<p><strong>Wrong thing</strong></p>" : "",
          },
        });
        expect(editor.getText()).toContain("Wrong thing");
        const afterPaste = editor.getJSON();
        act(() => {
          editor.view.dispatch(editor.state.tr.insertText(" After paste"));
        });
        fireEvent.keyDown(textbox, { key: "z", metaKey: true });
        expect(editor.getJSON()).toEqual(afterPaste);

        fireEvent.keyDown(textbox, { key: "z", metaKey: true });
        expect(editor.getJSON()).toEqual(beforePaste);
        expect(editor.state.selection.toJSON()).toEqual(beforeSelection);
        fireEvent.keyDown(textbox, { key: "z", metaKey: true, shiftKey: true });
        expect(editor.getJSON()).toEqual(afterPaste);

        act(() => {
          editor.view.dispatch(editor.state.tr.insertText(" After paste"));
        });
        fireEvent.keyDown(textbox, { key: "z", metaKey: true });
        expect(editor.getJSON()).toEqual(afterPaste);
        fireEvent.keyDown(textbox, { key: "z", metaKey: true });
        expect(editor.getJSON()).toEqual(beforePaste);
      } finally {
        now.mockRestore();
      }
    },
  );

  it("keeps HTML-only double-blank-line SQL paste inside an active blockquote", async () => {
    const onChange = vi.fn();
    render(
      <ComposerTiptapInput
        editorDocument={{
          type: "doc",
          content: [
            {
              type: "blockquote",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Query:" }],
                },
              ],
            },
          ],
        }}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[]}
        value="> Query:"
      />,
    );
    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    setComposerSelection(textbox, "> Query:".length);

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return pastedCatalogSql
              .split("\n")
              .map((line) => line ? `<div>${line}</div>` : "<div><br></div>")
              .join("");
          }
          return "";
        },
        items: [],
        types: ["text/html"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(
        [
          "> Query:",
          "> ",
          ...pastedCatalogSql.split("\n").map((line) => `> ${line}`),
        ].join("\n"),
        [],
        expect.any(Object),
      );
    });
  });

  it("preserves paragraph-only rich HTML pasted inside a blockquote", async () => {
    const onChange = vi.fn();
    const { container } = render(
      <ComposerTiptapInput
        editorDocument={{
          type: "doc",
          content: [
            {
              type: "blockquote",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Source:" }],
                },
              ],
            },
          ],
        }}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[]}
        value="> Source:"
      />,
    );
    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    setComposerSelection(textbox, "> Source:".length);

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return [
              "<p><strong>Note</strong></p>",
              "<p>Follow-up paragraph</p>",
            ].join("");
          }
          return type === "text/plain" ? "Note\n\nFollow-up paragraph" : "";
        },
        items: [],
        types: ["text/html", "text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(
        [
          "> Source:",
          "> ",
          "> **Note**",
          "> ",
          "> Follow-up paragraph",
        ].join("\n"),
        [],
        expect.any(Object),
      );
    });
    expect(container.querySelector("blockquote strong")).toHaveTextContent("Note");
    expect(container.querySelectorAll("blockquote > p")).toHaveLength(3);
  });

  it("preserves rich web-page lists when pasting inside a blockquote", async () => {
    const onChange = vi.fn();
    const { container } = render(
      <ComposerTiptapInput
        editorDocument={{
          type: "doc",
          content: [
            {
              type: "blockquote",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Release notes:" }],
                },
              ],
            },
          ],
        }}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[]}
        value="> Release notes:"
      />,
    );
    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    setComposerSelection(textbox, "> Release notes:".length);

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return [
              "<ul>",
              "<li>Improved composer paste handling.</li>",
              "<li>Added Escape-key handling.</li>",
              "</ul>",
            ].join("");
          }
          if (type === "text/plain") {
            return [
              "Improved composer paste handling.",
              "Added Escape-key handling.",
            ].join("\n");
          }
          return "";
        },
        items: [],
        types: ["text/html", "text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(
        [
          "> Release notes:",
          "> ",
          "> - Improved composer paste handling.",
          "> - Added Escape-key handling.",
        ].join("\n"),
        [],
        expect.any(Object),
      );
    });

    const quoteListItems = [
      ...container.querySelectorAll("blockquote ul > li"),
    ];
    expect(quoteListItems).toHaveLength(2);
    expect(quoteListItems[0]).toHaveTextContent(
      "Improved composer paste handling.",
    );
    expect(quoteListItems[1]).toHaveTextContent("Added Escape-key handling.");
  });

  it("preserves text around inline marks in rich lists pasted inside a blockquote", async () => {
    const onChange = vi.fn();
    const { container } = render(
      <ComposerTiptapInput
        editorDocument={{
          type: "doc",
          content: [
            {
              type: "blockquote",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Checklist:" }],
                },
              ],
            },
          ],
        }}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[]}
        value="> Checklist:"
      />,
    );
    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    setComposerSelection(textbox, "> Checklist:".length);

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return "<ul><li>Use <strong>bold</strong> text</li></ul>";
          }
          if (type === "text/plain") {
            return "Use bold text";
          }
          return "";
        },
        items: [],
        types: ["text/html", "text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(
        [
          "> Checklist:",
          "> ",
          "> - Use **bold** text",
        ].join("\n"),
        [],
        expect.any(Object),
      );
    });

    const quoteListItem = container.querySelector("blockquote ul > li");
    expect(quoteListItem).toHaveTextContent("Use bold text");
    expect(quoteListItem?.querySelector("strong")).toHaveTextContent("bold");
  });

  it("preserves nested rich list items pasted inside a blockquote", async () => {
    const onChange = vi.fn();
    const { container } = render(
      <ComposerTiptapInput
        editorDocument={{
          type: "doc",
          content: [
            {
              type: "blockquote",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Tasks:" }],
                },
              ],
            },
          ],
        }}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[]}
        value="> Tasks:"
      />,
    );
    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    setComposerSelection(textbox, "> Tasks:".length);

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return [
              "<ul>",
              "<li>",
              "Parent task",
              "<ul><li>Nested task</li></ul>",
              "</li>",
              "</ul>",
            ].join("");
          }
          if (type === "text/plain") {
            return "Parent task\nNested task";
          }
          return "";
        },
        items: [],
        types: ["text/html", "text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(
        [
          "> Tasks:",
          "> ",
          "> - Parent task",
          ">   - Nested task",
        ].join("\n"),
        [],
        expect.any(Object),
      );
    });

    const parentItem = container.querySelector("blockquote > ul > li");
    const nestedItem = container.querySelector("blockquote ul ul > li");
    expect(parentItem).toHaveTextContent("Parent task");
    expect(nestedItem).toHaveTextContent("Nested task");
  });

  it("preserves prose and rich lists pasted together inside a blockquote", async () => {
    const onChange = vi.fn();
    const { container } = render(
      <ComposerTiptapInput
        editorDocument={{
          type: "doc",
          content: [
            {
              type: "blockquote",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Source:" }],
                },
              ],
            },
          ],
        }}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[]}
        value="> Source:"
      />,
    );
    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    setComposerSelection(textbox, "> Source:".length);

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return [
              "<p>I’ll retry discovery now that the thread setup changed, then call the PwrAgent management tool if it’s exposed.</p>",
              "<p><strong>AssistantJun 18, 8:27 AM</strong></p>",
              "<p>No separate lazy-loaded PwrAgent app tool appeared.</p>",
              "<p><strong>AssistantJun 18, 8:28 AM</strong></p>",
              "<p>Current PwrAgent status:</p>",
              "<ul>",
              "<li>No active goal is set for this thread.</li>",
              "<li>No token budget is active.</li>",
              "<li>No completion budget report is available.</li>",
              "</ul>",
              "<p>I also retried app-tool discovery.</p>",
            ].join("");
          }
          if (type === "text/plain") {
            return [
              "I’ll retry discovery now that the thread setup changed, then call the PwrAgent management tool if it’s exposed.",
              "",
              "AssistantJun 18, 8:27 AM",
              "",
              "No separate lazy-loaded PwrAgent app tool appeared.",
              "",
              "AssistantJun 18, 8:28 AM",
              "",
              "Current PwrAgent status:",
              "",
              "No active goal is set for this thread.",
              "No token budget is active.",
              "No completion budget report is available.",
              "",
              "I also retried app-tool discovery.",
            ].join("\n");
          }
          return "";
        },
        items: [],
        types: ["text/html", "text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(
        [
          "> Source:",
          "> ",
          "> I’ll retry discovery now that the thread setup changed, then call the PwrAgent management tool if it’s exposed.",
          "> ",
          "> **AssistantJun 18, 8:27 AM**",
          "> ",
          "> No separate lazy-loaded PwrAgent app tool appeared.",
          "> ",
          "> **AssistantJun 18, 8:28 AM**",
          "> ",
          "> Current PwrAgent status:",
          "> ",
          "> - No active goal is set for this thread.",
          "> - No token budget is active.",
          "> - No completion budget report is available.",
          "> ",
          "> I also retried app-tool discovery.",
        ].join("\n"),
        [],
        expect.any(Object),
      );
    });

    expect(container.querySelectorAll("blockquote > p")).toHaveLength(7);
    expect(container.querySelectorAll("blockquote ul > li")).toHaveLength(3);
    expect(container.querySelector("blockquote strong")).toHaveTextContent(
      "AssistantJun 18, 8:27 AM",
    );
  });

  it("falls back to plain text for unsupported rich blocks pasted inside a blockquote", async () => {
    const onChange = vi.fn();
    render(
      <ComposerTiptapInput
        editorDocument={{
          type: "doc",
          content: [
            {
              type: "blockquote",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "Table:" }],
                },
              ],
            },
          ],
        }}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={onChange}
        placeholder="Ask anything"
        skillTokens={[]}
        value="> Table:"
      />,
    );
    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    setComposerSelection(textbox, "> Table:".length);

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) => {
          if (type === "text/html") {
            return "<table><tr><td>A</td><td>B</td></tr></table>";
          }
          if (type === "text/plain") {
            return "A\tB";
          }
          return "";
        },
        items: [],
        types: ["text/html", "text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(
        "> Table:A\tB",
        [],
        expect.any(Object),
      );
    });
  });

  it("preserves paragraph separators when pasting a handoff prefix without a code block", async () => {
    const { onChange } = renderTiptapInput();
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) =>
          type === "text/plain" ? handoffPrefixWithoutCodeBlock : "",
        items: [],
        types: ["text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(canonicalHandoffPrefix, []);
    });
  });

  it("preserves paragraph separators when pasting a handoff prefix with a code block", async () => {
    const { onChange } = renderTiptapInput();
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        getData: (type: string) =>
          type === "text/plain" ? handoffPrefixWithCodeBlock : "",
        items: [],
        types: ["text/plain"],
      },
    });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(canonicalHandoffPrefixWithCodeBlock, []);
    });
  });

  // These inputs are synthetic ClipboardEvents. The desktop Paste Without
  // Formatting and transcript-copy tests cover the native clipboard path.
  it.each([
    { name: "prose", htmlCode: "", textCode: "", codeBlocks: 0 },
    {
      name: "prose and an HTML code block",
      htmlCode: '<pre><code class="language-ts">return 1;</code></pre>',
      textCode: "\n```ts\nreturn 1;\n```",
      codeBlocks: 1,
    },
    { name: "prose and a plain-text-only fence", htmlCode: "", textCode: "\n\n```ts\nreturn 1;\n```", codeBlocks: 1 },
  ])("preserves paragraph separators when pasting $name", async ({
    htmlCode, textCode, codeBlocks,
  }) => {
    const { onChange } = renderTiptapInput();
    const textbox = await screen.findByRole("textbox", { name: "Reply" });
    const paragraphs = ["Intro paragraph.", "Body paragraph.", "Final paragraph."];
    // Flattened text/plain paragraphs are common in rich clipboard sources.
    // When the fence exists in text/plain only, it also supplies the breaks.
    const text = paragraphs.join(htmlCode || !textCode ? "\n" : "\n\n") + textCode;
    fireEvent.paste(textbox, {
      clipboardData: {
        files: [],
        items: [],
        types: ["text/plain", "text/html"],
        getData: (type: string) => {
          if (type === "text/plain") return text;
          if (type === "text/html") return paragraphs.map((line) => `<p>${line}</p>`).join("") + htmlCode;
          return "";
        },
      },
    });

    await waitFor(() => {
      const expected = paragraphs.join("\n\n") + (textCode ? `\n\n${textCode.trim()}` : "");
      expect(onChange.mock.lastCall?.[0]).toBe(expected);
      expect([...textbox.querySelectorAll(":scope > p")].filter((p) => p.textContent)
        .map((p) => p.textContent)).toEqual(paragraphs);
      expect(textbox.querySelectorAll(":scope > pre")).toHaveLength(codeBlocks);
    });
  });

  it("renders multi-paragraph markdown without phantom empty paragraphs", async () => {
    const original =
      "Hi Mom! New Thread Launchpad\n\n`abc123` is probably the best ID I can come up with";
    const { container } = renderTiptapInput({ value: original });

    await screen.findByRole("textbox", { name: "Reply" });

    // The blank line between the two text blocks is a markdown
    // paragraph SEPARATOR, not its own empty <p>. If we created an empty
    // paragraph node for it, every round trip would double-space the doc
    // (1 → 3 → 7 blank lines after each reopen).
    const paragraphs = container.querySelectorAll(".composer-tiptap-input__editor > p");
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]?.textContent).toContain("Hi Mom!");
    expect(paragraphs[1]?.textContent).toContain("abc123");
  });

  it("preserves inline marks on markdown round trip", async () => {
    const original =
      "Look at **this bold word** and *this italic* and `inline code`.";
    const { container } = renderTiptapInput({ value: original });

    await screen.findByRole("textbox", { name: "Reply" });

    expect(container.querySelector("strong")).toHaveTextContent("this bold word");
    expect(container.querySelector("em")).toHaveTextContent("this italic");
    expect(container.querySelector("code")).toHaveTextContent("inline code");
  });

  describe("underline", () => {
    // Markdown has no underline, so the composer must not show one: the
    // reply would arrive without it. jsdom has no platform, so Mod is Ctrl.
    const draft = "Make this stand out";
    // The textbox's setSelectionRange places a caret only, so select "this"
    // through the editor. Document positions start one past the paragraph.
    const selectThis = (textbox: HTMLElement) => {
      const editor = (textbox as HTMLElement & { editor: Editor }).editor;
      act(() => {
        editor.commands.setTextSelection({ from: 6, to: 10 });
      });
      expect(editor.state.doc.textBetween(6, 10)).toBe("this");
      expect(editor.state.selection.empty).toBe(false);
    };

    it("ignores Mod-U instead of showing a mark the reply cannot send", async () => {
      const { container, onChange } = renderTiptapInput({ value: draft });
      const textbox = await screen.findByRole("textbox", { name: "Reply" });
      const editor = (textbox as HTMLElement & { editor: Editor }).editor;
      expect(editor.schema.marks.underline).toBeUndefined();
      selectThis(textbox);
      onChange.mockClear();

      for (const key of ["u", "U"]) {
        const event = new KeyboardEvent("keydown", {
          bubbles: true, cancelable: true, ctrlKey: true, key, keyCode: 85,
        });
        act(() => { textbox.dispatchEvent(event); });
        // Claimed, so Chromium's native ⌘U cannot wrap the text in <u>.
        expect(event.defaultPrevented).toBe(true);
      }

      expect(container.querySelector("u")).toBeNull();
      expect(onChange).not.toHaveBeenCalled();
    });

    it.each([
      ["bold", { key: "b", keyCode: 66 }, "Make **this** stand out"],
      ["italic", { key: "i", keyCode: 73 }, "Make *this* stand out"],
      ["strike", { key: "S", keyCode: 83, shiftKey: true }, "Make ~~this~~ stand out"],
      ["code", { key: "e", keyCode: 69 }, "Make `this` stand out"],
    ])("still applies and sends %s from its shortcut", async (_mark, chord, expected) => {
      const { onChange } = renderTiptapInput({ value: draft });
      const textbox = await screen.findByRole("textbox", { name: "Reply" });
      selectThis(textbox);

      fireEvent.keyDown(textbox, { ctrlKey: true, ...chord });

      await waitFor(() => {
        expect(onChange).toHaveBeenLastCalledWith(expected, []);
      });
    });

    it("loads a saved draft that carries underline as plain text", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const inputRef = createRef<ComposerInputHandle>();
      try {
        const { container } = render(
          <ComposerTiptapInput
            ref={inputRef}
            id="reply"
            label="Reply"
            markdownConversion
            editorDocument={{
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "text", text: "Make " },
                    { type: "text", text: "this", marks: [{ type: "underline" }] },
                    { type: "text", text: " stand " },
                    {
                      type: "text",
                      text: "out",
                      marks: [{ type: "bold" }, { type: "underline" }],
                    },
                  ],
                },
              ],
            }}
            onChange={() => undefined}
            placeholder="Ask anything"
            skillTokens={[]}
            value="Make this stand **out**"
          />,
        );

        const textbox = await screen.findByRole("textbox", { name: "Reply" });
        // Tiptap swaps a document with an unknown mark for an empty one.
        expect(textbox).toHaveTextContent("Make this stand out");
        expect(inputRef.current?.value).toBe("Make this stand **out**");
        expect(container.querySelector("u")).toBeNull();
        expect(container.querySelector("strong")).toHaveTextContent("out");
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it("restores a saved draft with underline into an open composer", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const onChange = vi.fn();
      const props = {
        id: "reply",
        label: "Reply",
        markdownConversion: true,
        onChange,
        placeholder: "Ask anything",
        skillTokens: [],
      };
      try {
        const result = render(<ComposerTiptapInput {...props} value="" />);
        await screen.findByRole("textbox", { name: "Reply" });
        onChange.mockClear();

        result.rerender(
          <ComposerTiptapInput
            {...props}
            editorDocument={{
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "text", text: "Make " },
                    { type: "text", text: "this", marks: [{ type: "underline" }] },
                    { type: "text", text: " stand out" },
                  ],
                },
              ],
            }}
            value="Stale controlled draft"
          />,
        );

        await waitFor(() => {
          expect(onChange).toHaveBeenCalledWith(draft, [], {
            editorDocument: {
              type: "doc",
              content: [
                { type: "paragraph", content: [{ type: "text", text: draft }] },
              ],
            },
          });
        });
        expect(result.container.querySelector("u")).toBeNull();
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it("pastes <u> as plain text", async () => {
      const { container, onChange } = renderTiptapInput();
      const textbox = await screen.findByRole("textbox", { name: "Reply" });

      fireEvent.paste(textbox, {
        clipboardData: {
          files: [],
          getData: (type: string) => {
            if (type === "text/html") {
              return "<p>Make <u>this</u> stand <b><u>out</u></b></p>";
            }
            return type === "text/plain" ? draft : "";
          },
          items: [],
          types: ["text/html", "text/plain"],
        },
      });

      await waitFor(() => {
        expect(onChange).toHaveBeenLastCalledWith("Make this stand **out**", []);
      });
      expect(container.querySelector("u")).toBeNull();
    });
  });

  it("round-trips thematic breaks as markdown horizontal rules", async () => {
    const original = [
      "- One",
      "- Two",
      "---",
      "- Second List - One",
      "- Second List - Two",
    ].join("\n");
    const inputRef = createRef<ComposerInputHandle>();
    const { container } = render(
      <ComposerTiptapInput
        ref={inputRef}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={() => undefined}
        placeholder="Ask anything"
        skillTokens={[]}
        value={original}
      />,
    );

    await screen.findByRole("textbox", { name: "Reply" });

    expect(container.querySelector("hr")).toBeInTheDocument();
    expect(inputRef.current?.value).toBe(
      [
        "- One",
        "- Two",
        "",
        "---",
        "",
        "- Second List - One",
        "- Second List - Two",
      ].join("\n"),
    );
  });

  it("serializes restored horizontalRule editor nodes instead of dropping them", async () => {
    const inputRef = createRef<ComposerInputHandle>();

    render(
      <ComposerTiptapInput
        ref={inputRef}
        id="reply"
        label="Reply"
        markdownConversion
        editorDocument={{
          type: "doc",
          content: [
            {
              type: "bulletList",
              content: [
                {
                  type: "listItem",
                  content: [{ type: "paragraph", content: [{ type: "text", text: "One" }] }],
                },
              ],
            },
            { type: "horizontalRule" },
            {
              type: "bulletList",
              content: [
                {
                  type: "listItem",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Second List - One" }],
                    },
                  ],
                },
              ],
            },
          ],
        }}
        onChange={() => undefined}
        placeholder="Ask anything"
        skillTokens={[]}
        value={"- One\n\n---\n\n- Second List - One"}
      />,
    );

    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    expect(inputRef.current?.value).toBe("- One\n\n---\n\n- Second List - One");
    // app.css keys the block-gap exclusion for the block after a rule to this class.
    expect(textbox.querySelector("hr")).toHaveClass("composer-tiptap-input__hr");
  });

  it("keeps hyphen-only bullet items as list text", async () => {
    const original = ["- One", "- Two", "- --", "- Three"].join("\n");
    const inputRef = createRef<ComposerInputHandle>();
    const { container } = render(
      <ComposerTiptapInput
        ref={inputRef}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={() => undefined}
        placeholder="Ask anything"
        skillTokens={[]}
        value={original}
      />,
    );

    await screen.findByRole("textbox", { name: "Reply" });

    expect(container.querySelector("hr")).toBeNull();
    expect(container.querySelectorAll("li")).toHaveLength(4);
    expect(inputRef.current?.value).toBe(original);
  });

  it("serializes every nested ordered-list sibling with indent", async () => {
    const inputRef = createRef<ComposerInputHandle>();

    render(
      <ComposerTiptapInput
        ref={inputRef}
        editorDocument={{
          type: "doc",
          content: [
            {
              type: "orderedList",
              attrs: { start: 1 },
              content: [
                {
                  type: "listItem",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Discord-specific fixes" }],
                    },
                    {
                      type: "orderedList",
                      attrs: { start: 1 },
                      content: [
                        {
                          type: "listItem",
                          content: [{
                            type: "paragraph",
                            content: [{ type: "text", text: "Timestamp inbound immediately" }],
                          }],
                        },
                        {
                          type: "listItem",
                          content: [{
                            type: "paragraph",
                            content: [{
                              type: "text",
                              text: "Move breadcrumb lookups off the critical path",
                            }],
                          }],
                        },
                        {
                          type: "listItem",
                          content: [{
                            type: "paragraph",
                            content: [{
                              type: "text",
                              text: "Add stage timings through startTurn",
                            }],
                          }],
                        },
                      ],
                    },
                  ],
                },
                {
                  type: "listItem",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Busted thread info cache" }],
                    },
                    {
                      type: "orderedList",
                      attrs: { start: 1 },
                      content: [
                        {
                          type: "listItem",
                          content: [
                            {
                              type: "paragraph",
                              content: [{
                                type: "text",
                                text: "Resolve occupancy from cached thread state",
                              }],
                            },
                            {
                              type: "orderedList",
                              attrs: { start: 1 },
                              content: [{
                                type: "listItem",
                                content: [{
                                  type: "paragraph",
                                  content: [{
                                    type: "text",
                                    text: "Change the admission path as described",
                                  }],
                                }],
                              }],
                            },
                          ],
                        },
                        {
                          type: "listItem",
                          content: [
                            {
                              type: "paragraph",
                              content: [{
                                type: "text",
                                text: "Keep Git enrichment out of reply admission",
                              }],
                            },
                            {
                              type: "orderedList",
                              attrs: { start: 1 },
                              content: [{
                                type: "listItem",
                                content: [{
                                  type: "paragraph",
                                  content: [{
                                    type: "text",
                                    text: "Do not wait on a 3 second full cache refresh",
                                  }],
                                }],
                              }],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={() => undefined}
        placeholder="Ask anything"
        skillTokens={[]}
        value={nestedOrderedMarkdown}
      />,
    );

    await screen.findByRole("textbox", { name: "Reply" });

    await waitFor(() => {
      expect(inputRef.current?.value).toBe(nestedOrderedMarkdown);
    });
  });

  it("parses an indented three-level numbered list instead of flattening it", async () => {
    const inputRef = createRef<ComposerInputHandle>();
    const { container } = render(
      <ComposerTiptapInput
        ref={inputRef}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={() => undefined}
        placeholder="Ask anything"
        skillTokens={[]}
        value={nestedOrderedMarkdown}
      />,
    );

    await screen.findByRole("textbox", { name: "Reply" });

    const editor = container.querySelector(".composer-tiptap-input__editor");
    expect(editor).not.toBeNull();
    await waitFor(() => {
      expect(editor?.querySelectorAll(":scope > ol")).toHaveLength(1);
      expect(editor?.querySelectorAll(":scope > ol > li")).toHaveLength(2);
      expect(editor?.querySelectorAll(":scope > ol > li:first-child > ol > li")).toHaveLength(3);
      expect(editor?.querySelectorAll(":scope > ol > li:last-child > ol > li")).toHaveLength(2);
      expect(
        editor?.querySelectorAll(":scope > ol > li:last-child > ol > li:first-child > ol > li"),
      ).toHaveLength(1);
      expect(
        editor?.querySelectorAll(":scope > ol > li:last-child > ol > li:last-child > ol > li"),
      ).toHaveLength(1);
      expect(inputRef.current?.value).toBe(nestedOrderedMarkdown);
    });
  });

  it("serializes every nested bullet sibling with indent", async () => {
    const inputRef = createRef<ComposerInputHandle>();
    const nestedBulletMarkdown = [
      "- Parent task",
      "  - Nested one",
      "  - Nested two",
      "    - Grandchild",
    ].join("\n");

    render(
      <ComposerTiptapInput
        ref={inputRef}
        editorDocument={{
          type: "doc",
          content: [
            {
              type: "bulletList",
              content: [
                {
                  type: "listItem",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Parent task" }],
                    },
                    {
                      type: "bulletList",
                      content: [
                        {
                          type: "listItem",
                          content: [{
                            type: "paragraph",
                            content: [{ type: "text", text: "Nested one" }],
                          }],
                        },
                        {
                          type: "listItem",
                          content: [
                            {
                              type: "paragraph",
                              content: [{ type: "text", text: "Nested two" }],
                            },
                            {
                              type: "bulletList",
                              content: [{
                                type: "listItem",
                                content: [{
                                  type: "paragraph",
                                  content: [{ type: "text", text: "Grandchild" }],
                                }],
                              }],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }}
        id="reply"
        label="Reply"
        markdownConversion
        onChange={() => undefined}
        placeholder="Ask anything"
        skillTokens={[]}
        value={nestedBulletMarkdown}
      />,
    );

    await screen.findByRole("textbox", { name: "Reply" });

    await waitFor(() => {
      expect(inputRef.current?.value).toBe(nestedBulletMarkdown);
    });
  });

  it("serializes marked trailing spaces outside delimiters before plain text", async () => {
    const boldText = "Allow detaching the only attached project - ";
    const plainText =
      "Wait... No.. we don't want to allow detaching the only directory.";
    const inputRef = createRef<ComposerInputHandle>();

    render(
      <ComposerTiptapInput
        ref={inputRef}
        id="reply"
        label="Reply"
        markdownConversion
        editorDocument={{
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: boldText,
                  marks: [{ type: "bold" }],
                },
                {
                  type: "text",
                  text: plainText,
                },
              ],
            },
          ],
        }}
        onChange={() => undefined}
        placeholder="Ask anything"
        skillTokens={[]}
        value={`${boldText}${plainText}`}
      />,
    );

    await screen.findByRole("textbox", { name: "Reply" });

    expect(inputRef.current?.value).toBe(
      `**Allow detaching the only attached project -** ${plainText}`,
    );
  });

  it("pressing ArrowRight at the end of a bold run exits the mark with a plain space", async () => {
    const original = "**GitHub PR title**";
    const { container, onChange } = renderTiptapInput({ value: original });
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    setComposerSelection(textbox, original.length);
    fireEvent.keyDown(textbox, { key: "ArrowRight" });

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(`${original} `, []);
    });
    expect(container.querySelector("strong")).toHaveTextContent("GitHub PR title");
    expect(container.querySelector("strong")).not.toHaveTextContent(
      "GitHub PR title ",
    );
  });

  it("pressing ArrowRight after a pasted path-like token inserts an escape space", async () => {
    const path =
      "docs/brainstorms/2026-05-22-messaging-full-access-approval-requirements.md";
    const { onChange } = renderTiptapInput({ value: path });
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    setComposerSelection(textbox, path.length);
    fireEvent.keyDown(textbox, { key: "ArrowRight" });

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(`${path} `, []);
    });
  });

  it("does not turn ArrowRight at the end of normal prose into a space", async () => {
    const value = "plain prose";
    const { onChange } = renderTiptapInput({ value });
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    setComposerSelection(textbox, value.length);
    fireEvent.keyDown(textbox, { key: "ArrowRight" });

    expect(onChange).not.toHaveBeenCalledWith(`${value} `, []);
  });

  it("does not insert an escape space inside code blocks ending in paths", async () => {
    const codeContent = "docs/brainstorms/example.md";
    const value = `\`\`\`md\n${codeContent}\n\`\`\``;
    const { container, onChange } = renderTiptapInput({ value });
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    setComposerSelection(textbox, "```md\n".length + codeContent.length);
    fireEvent.keyDown(textbox, { key: "ArrowRight" });

    expect(onChange).not.toHaveBeenCalledWith(`\`\`\`md\n${codeContent} \n\`\`\``, []);
    expect(container.querySelector("pre code")).toHaveTextContent(codeContent);
    expect(container.querySelector("pre code")).not.toHaveTextContent(
      `${codeContent} `,
    );
  });

  it("pressing ArrowUp at the start of an initial code block creates a paragraph above it", async () => {
    const value = "```ts\nconst answer = 42;\n```";
    const { container, onChange } = renderTiptapInput({ value });
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    setComposerSelection(textbox, 0);
    fireEvent.keyDown(textbox, { key: "ArrowUp" });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(`\n\n${value}`, []);
    });
    const editorChildren = [
      ...(container.querySelector(".composer-tiptap-input__editor")?.children ?? []),
    ];
    expect(editorChildren[0]?.tagName).toBe("P");
    expect(editorChildren[1]?.tagName).toBe("PRE");
  });

  it("pressing ArrowLeft at the start of an initial code block creates a paragraph above it", async () => {
    const value = "```ts\nconst answer = 42;\n```";
    const { container, onChange } = renderTiptapInput({ value });
    const textbox = await screen.findByRole("textbox", { name: "Reply" });

    setComposerSelection(textbox, 0);
    fireEvent.keyDown(textbox, { key: "ArrowLeft" });

    await waitFor(() => {
      expect(onChange).toHaveBeenLastCalledWith(`\n\n${value}`, []);
    });
    const editorChildren = [
      ...(container.querySelector(".composer-tiptap-input__editor")?.children ?? []),
    ];
    expect(editorChildren[0]?.tagName).toBe("P");
    expect(editorChildren[1]?.tagName).toBe("PRE");
  });

  // The `is-empty` class on `.composer-tiptap-input` is the contract
  // hook for empty-state styling — currently used for the placeholder
  // appearance, but reserved for any future CSS that distinguishes
  // "no content yet" from "user is typing". The class flips off as
  // soon as either text content OR a skill chip lands in the
  // composer; both code paths are tested here so a future refactor
  // of the conditional in `ComposerTiptapInput.tsx` doesn't silently
  // break the contract.
  describe("is-empty class contract", () => {
    it("applies is-empty when value is empty and no skill tokens are present", async () => {
      const { container } = renderTiptapInput({ value: "" });
      await screen.findByRole("textbox", { name: "Reply" });

      const wrapper = container.querySelector(".composer-tiptap-input");
      expect(wrapper).toHaveClass("is-empty");
    });

    it("removes is-empty as soon as the user types content", async () => {
      const { container } = renderTiptapInput({ value: "hello" });
      await screen.findByRole("textbox", { name: "Reply" });

      const wrapper = container.querySelector(".composer-tiptap-input");
      expect(wrapper).not.toHaveClass("is-empty");
    });

    it("removes is-empty when only skill tokens are present (no text)", () => {
      // Render the underlying component directly so we can supply
      // skillTokens without the wrapping default state. Mirrors the
      // wrapper used by the other tests but holds skill tokens
      // immutable rather than tracking onChange.
      const skillTokens = [
        {
          id: "skill-1",
          index: 0,
          name: "ce:plan",
          description: "Plan a thread",
          source: "user" as const,
          path: "/skills/ce-plan.md",
        },
      ];
      const { container } = render(
        <ComposerTiptapInput
          id="reply"
          label="Reply"
          markdownConversion
          onChange={() => undefined}
          placeholder="Ask anything"
          skillTokens={skillTokens}
          value=""
        />,
      );

      const wrapper = container.querySelector(".composer-tiptap-input");
      expect(wrapper).not.toHaveClass("is-empty");
    });
  });
});

describe("leading command chip", () => {
  const chipProps = {
    id: "reply",
    label: "Reply",
    markdownConversion: true,
    onChange: () => {},
    placeholder: "Ask anything",
    skillTokens: [] as ComposerSkillToken[],
  };

  it("draws the leading command as a chip without changing the draft", () => {
    const { container, rerender } = render(
      <ComposerTiptapInput {...chipProps} value="/code-review high" />,
    );
    expect(container.querySelector("[data-command-chip]")).toBeNull();

    rerender(
      <ComposerTiptapInput
        {...chipProps}
        commandChip={{ text: "/code-review", tooltip: "/code-review [level]" }}
        value="/code-review high"
      />,
    );
    const chip = container.querySelector<HTMLElement>("[data-command-chip]");
    expect(chip).toHaveTextContent(/^\/code-review$/);
    expect(chip).toHaveClass("tooltip-target");
    expect(chip).toHaveAttribute("data-tooltip", "/code-review [level]");
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveValue("/code-review high");
  });

  it("draws nothing when the draft no longer starts with the command", () => {
    const { container } = render(
      <ComposerTiptapInput
        {...chipProps}
        commandChip={{ text: "/code-review" }}
        value="please /code-review"
      />,
    );
    expect(container.querySelector("[data-command-chip]")).toBeNull();
  });
});

// The Composer rebuilds its token array whenever it re-renders with a new
// skill catalog or profile, which a navigation update from any other thread
// can bring. The controlled sync compares content signatures, so an equal
// draft must not re-read and serialize the editor document on each one.
it("does not re-serialize an unchanged draft when the token array is rebuilt", async () => {
  const props = {
    id: "reply",
    label: "Reply",
    onChange: vi.fn(),
    placeholder: "Ask anything",
    value: "Check the CWD handling",
  };
  const view = render(<ComposerTiptapInput {...props} skillTokens={[]} />);
  await screen.findByRole("textbox", { name: "Reply" });
  const getJSON = vi.spyOn(Editor.prototype, "getJSON");
  try {
    for (let update = 0; update < 10; update++) {
      view.rerender(<ComposerTiptapInput {...props} skillTokens={[]} />);
    }
    expect(getJSON).not.toHaveBeenCalled();
  } finally {
    getJSON.mockRestore();
  }
  expect(props.onChange).not.toHaveBeenCalled();
});

it("applies dir=\"auto\" to prose paragraphs and headings while keeping code LTR in both composer modes", async () => {
  const markdownView = render(
    <ComposerTiptapInput
      id="reply-md"
      label="Reply"
      markdownConversion={true}
      onChange={vi.fn()}
      placeholder="Ask anything"
      skillTokens={[]}
      value={"# عنوان\n\nاستخدم `pnpm test` للتحقق.\n\n```ts\nconst x = 1;\n```"}
    />,
  );
  const mdEditor = await screen.findByRole("textbox", { name: "Reply" });
  expect(mdEditor.querySelector("h1")).toHaveAttribute("dir", "auto");
  expect(mdEditor.querySelector("p")).toHaveAttribute("dir", "auto");
  expect(mdEditor.querySelector("p code")).toHaveAttribute("dir", "ltr");
  expect(mdEditor.querySelector("pre")).toHaveAttribute("dir", "ltr");
  markdownView.unmount();

  render(
    <ComposerTiptapInput
      id="reply-plain"
      label="Reply"
      markdownConversion={false}
      onChange={vi.fn()}
      placeholder="Ask anything"
      skillTokens={[]}
      value={"שלום עולם"}
    />,
  );
  const plainEditor = await screen.findByRole("textbox", { name: "Reply" });
  expect(plainEditor.querySelector("p")).toHaveAttribute("dir", "auto");
});

it("emits HTML dir=\"ltr\" on every composer mention chip kind so leading mentions do not hijack RTL paragraphs", async () => {
  const lines = [
    "$release نفّذ الإطلاق",
    "@PwrAgnt راجع المجلد",
    "@app.css حدّث الأنماط",
    "@dev-box شغّل الاختبار",
    "#rtl-thread تابع المحادثة",
    "#4780 راجع طلب الدمج",
  ];
  const value = lines.join("\n\n");
  const tokenStart = (needle: string) => value.indexOf(needle);
  const skillTokens: ComposerSkillToken[] = [
    {
      id: "tok-skill",
      index: tokenStart("$release"),
      name: "release",
      path: "/Users/example/.agents/skills/release/SKILL.md",
      description: "Release skill",
    },
    {
      id: "tok-dir",
      index: tokenStart("@PwrAgnt"),
      kind: "directory",
      name: "PwrAgnt",
      path: "/Users/example/pwrdrvr/PwrAgnt",
    },
    {
      id: "tok-file",
      index: tokenStart("@app.css"),
      kind: "file",
      name: "app.css",
      path: "/Users/example/pwrdrvr/PwrAgnt/apps/desktop/src/renderer/src/styles/app.css",
    },
    {
      id: "tok-instance",
      index: tokenStart("@dev-box"),
      kind: "instance",
      name: "dev-box",
      path: "instance:dev-box",
    },
    {
      id: "tok-thread",
      index: tokenStart("#rtl-thread"),
      kind: "thread",
      name: "rtl-thread",
      path: "pwragent:thread/rtl-thread",
    },
    {
      id: "tok-pr",
      index: tokenStart("#4780"),
      kind: "pull-request",
      name: "#4780",
      path: "https://github.com/pwrdrvr/PwrAgent/pull/4780",
    },
  ];

  render(
    <ComposerTiptapInput
      id="reply-mentions-rtl"
      label="Reply"
      markdownConversion={true}
      onChange={vi.fn()}
      placeholder="Ask anything"
      skillTokens={skillTokens}
      value={value}
    />,
  );
  const editor = await screen.findByRole("textbox", { name: "Reply" });
  const mentions = Array.from(
    editor.querySelectorAll<HTMLElement>(".composer-tiptap-input__mention"),
  );
  expect(mentions).toHaveLength(6);
  for (const mention of mentions) {
    expect(mention).toHaveAttribute("dir", "ltr");
  }
});
