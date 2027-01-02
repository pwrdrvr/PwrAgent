import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, expect, it } from "vitest";
import { ComposerTiptapInput } from "../ComposerTiptapInput";
import type { ComposerInputHandle } from "../ComposerInputTypes";
import { useComposerFocusRetention } from "../useComposerFocusRetention";

afterEach(cleanup);

function Fixture(props: { showInput?: boolean }) {
  const [root, setRoot] = useState<HTMLFormElement | null>(null);
  const [showButton, setShowButton] = useState(true);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useComposerFocusRetention(root, () => inputRef.current?.focus());
  return (
    <>
      <form ref={setRoot}>
        {props.showInput === false ? null : <textarea aria-label="Reply" ref={inputRef} />}
        {showButton ? (
          <button type="button" onClick={() => setShowButton(false)}>Remove</button>
        ) : null}
        <button type="button" disabled={busy} onClick={() => setBusy(true)}>Send</button>
        <button type="button" data-composer-focus-home="">Home</button>
      </form>
      <button type="button">Sidebar</button>
      <p>Transcript</p>
    </>
  );
}

async function flushFrames(): Promise<void> {
  for (let frame = 0; frame < 2; frame++) {
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
  }
}

it("returns focus to the input when the focused control removes itself", async () => {
  render(<Fixture />);
  const remove = screen.getByRole("button", { name: "Remove" });
  act(() => remove.focus());
  await act(async () => fireEvent.click(remove));
  await flushFrames();
  expect(screen.getByLabelText("Reply")).toHaveFocus();
});

it("returns focus to the input when the focused control disables itself", async () => {
  render(<Fixture />);
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
  act(() => send.focus());
  await act(async () => fireEvent.click(send));
  // Chromium drops focus from a disabled control on its next rendering
  // update; jsdom keeps it, so drop it the way Chromium does.
  act(() => {
    send.disabled = false;
    send.blur();
    send.disabled = true;
  });
  await flushFrames();
  expect(screen.getByLabelText("Reply")).toHaveFocus();
});

it("falls back to the marked control when the input is not shown", async () => {
  render(<Fixture showInput={false} />);
  const remove = screen.getByRole("button", { name: "Remove" });
  act(() => remove.focus());
  await act(async () => fireEvent.click(remove));
  await flushFrames();
  expect(screen.getByRole("button", { name: "Home" })).toHaveFocus();
});

it("leaves focus the user moved away from the composer", async () => {
  render(<Fixture />);
  const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
  act(() => send.focus());
  await act(async () => fireEvent.click(send));
  // The user clicks transcript text while Send is disabling. When Chromium
  // then drops focus from the disabled button, that is the user's doing,
  // not a stranding to repair.
  fireEvent.pointerDown(screen.getByText("Transcript"));
  act(() => {
    send.disabled = false;
    send.blur();
    send.disabled = true;
  });
  await flushFrames();
  expect(document.activeElement).toBe(document.body);

  const sidebar = screen.getByRole("button", { name: "Sidebar" });
  act(() => sidebar.focus());
  await flushFrames();
  expect(sidebar).toHaveFocus();
});

it("recovers stranded focus synchronously before the next animation frame so a subsequent control keeps focus", async () => {
  render(<Fixture />);
  const remove = screen.getByRole("button", { name: "Remove" });
  const home = screen.getByRole("button", { name: "Home" });
  act(() => remove.focus());
  await act(async () => fireEvent.click(remove));
  // MutationObserver delivers the removal microtask before any animation frame.
  expect(screen.getByLabelText("Reply")).toHaveFocus();

  act(() => home.focus());
  expect(home).toHaveFocus();
  await flushFrames();
  expect(home).toHaveFocus();
});

it("retries once a read-only input becomes editable again unless focus moved elsewhere", async () => {
  function DelayedEditableFixture(props: { moveFocusBeforeReady?: boolean }) {
    const [root, setRoot] = useState<HTMLFormElement | null>(null);
    const [showButton, setShowButton] = useState(true);
    const [editable, setEditable] = useState(false);
    const editorRef = useRef<HTMLDivElement>(null);
    useComposerFocusRetention(root, () => {
      if (editorRef.current?.getAttribute("contenteditable") === "true") {
        editorRef.current.focus();
      }
    });
    return (
      <form ref={setRoot}>
        <div
          aria-label="Reply"
          contentEditable={editable ? "true" : "false"}
          ref={editorRef}
          role="textbox"
          suppressContentEditableWarning
          tabIndex={editable ? 0 : -1}
        />
        {showButton ? (
          <button type="button" onClick={() => setShowButton(false)}>Remove</button>
        ) : null}
        <button type="button" onClick={() => setEditable(true)}>Unlock</button>
        <button type="button">Reorder</button>
        {props.moveFocusBeforeReady ? <span /> : null}
      </form>
    );
  }

  const first = render(<DelayedEditableFixture />);
  const remove = screen.getByRole("button", { name: "Remove" });
  act(() => remove.focus());
  await act(async () => fireEvent.click(remove));
  expect(document.activeElement).toBe(document.body);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Unlock" })));
  expect(screen.getByLabelText("Reply")).toHaveFocus();
  first.unmount();

  render(<DelayedEditableFixture moveFocusBeforeReady />);
  const removeAgain = screen.getByRole("button", { name: "Remove" });
  const reorder = screen.getByRole("button", { name: "Reorder" });
  act(() => removeAgain.focus());
  await act(async () => fireEvent.click(removeAgain));
  act(() => reorder.focus());
  expect(reorder).toHaveFocus();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Unlock" })));
  await flushFrames();
  expect(reorder).toHaveFocus();
});

it.each(["disabled", "readOnly"] as const)(
  "defers synchronous Tiptap focus recovery while %s and restores it once editable",
  async (mode) => {
    function TiptapFixture() {
      const [root, setRoot] = useState<HTMLFormElement | null>(null);
      const [showButton, setShowButton] = useState(true);
      const [blocked, setBlocked] = useState(true);
      const inputRef = useRef<ComposerInputHandle>(null);
      useComposerFocusRetention(root, () => inputRef.current?.focus({ synchronous: true }));
      return (
        <form ref={setRoot}>
          <ComposerTiptapInput
            ref={inputRef}
            id="retention-tiptap"
            label="Reply"
            placeholder="Reply"
            value=""
            skillTokens={[]}
            disabled={mode === "disabled" ? blocked : false}
            readOnly={mode === "readOnly" ? blocked : false}
            onChange={() => undefined}
            onKeyDown={() => undefined}
            onPaste={() => undefined}
            onDrop={() => undefined}
          />
          {showButton ? (
            <button type="button" onClick={() => setShowButton(false)}>Remove</button>
          ) : null}
          <button type="button" onClick={() => setBlocked(false)}>Unblock</button>
        </form>
      );
    }

    render(<TiptapFixture />);
    const remove = screen.getByRole("button", { name: "Remove" });
    act(() => remove.focus());
    await act(async () => fireEvent.click(remove));
    expect(screen.getByRole("textbox", { name: "Reply" })).not.toHaveFocus();
    expect(document.activeElement).toBe(document.body);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Unblock" })));
    expect(screen.getByRole("textbox", { name: "Reply" })).toHaveFocus();
  },
);
