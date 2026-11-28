import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, expect, it } from "vitest";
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
