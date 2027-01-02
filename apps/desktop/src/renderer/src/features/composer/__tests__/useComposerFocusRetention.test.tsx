import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, expect, it } from "vitest";
import { useComposerFocusRetention } from "../useComposerFocusRetention";

afterEach(cleanup);

function Fixture(props: { showInput?: boolean; deferFocus?: boolean; showHome?: boolean }) {
  const [root, setRoot] = useState<HTMLFormElement | null>(null);
  const [showButton, setShowButton] = useState(true);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useComposerFocusRetention(root, (canRestore?: () => boolean) => {
    if (props.deferFocus) {
      requestAnimationFrame(() => {
        if (canRestore ? canRestore() : true) {
          inputRef.current?.focus();
        }
      });
      return;
    }
    inputRef.current?.focus();
  });
  return (
    <>
      <form ref={setRoot}>
        {props.showInput === false ? null : <textarea aria-label="Reply" ref={inputRef} />}
        {showButton ? (
          <button type="button" onClick={() => setShowButton(false)}>Remove</button>
        ) : null}
        <button type="button">Reorder</button>
        <button type="button" disabled={busy} onClick={() => setBusy(true)}>Send</button>
        {props.showHome === false ? null : (
          <button type="button" data-composer-focus-home="">Home</button>
        )}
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

it("does not let a deferred focusInput steal focus moved to another composer control after unmount", async () => {
  render(<Fixture deferFocus showHome={false} />);
  const remove = screen.getByRole("button", { name: "Remove" });
  const reorder = screen.getByRole("button", { name: "Reorder" });
  act(() => remove.focus());
  await act(async () => fireEvent.click(remove));
  act(() => reorder.focus());
  await flushFrames();
  expect(reorder).toHaveFocus();
});

it("does not let a deferred focusInput steal focus moved outside the composer after unmount", async () => {
  render(<Fixture deferFocus showHome={false} />);
  const remove = screen.getByRole("button", { name: "Remove" });
  const sidebar = screen.getByRole("button", { name: "Sidebar" });
  act(() => remove.focus());
  await act(async () => fireEvent.click(remove));
  act(() => sidebar.focus());
  await flushFrames();
  expect(sidebar).toHaveFocus();
});

it("still restores deferred focus when focus stays stranded on body", async () => {
  render(<Fixture deferFocus showHome={false} />);
  const remove = screen.getByRole("button", { name: "Remove" });
  act(() => remove.focus());
  await act(async () => fireEvent.click(remove));
  await flushFrames();
  expect(screen.getByLabelText("Reply")).toHaveFocus();
});

it("does not reclaim focus after focus moved outside the composer while a control unmounted", async () => {
  render(<Fixture showHome={false} />);
  const remove = screen.getByRole("button", { name: "Remove" });
  const sidebar = screen.getByRole("button", { name: "Sidebar" });
  act(() => remove.focus());
  await act(async () => {
    fireEvent.click(remove);
    sidebar.focus();
  });
  expect(sidebar).toHaveFocus();
  act(() => sidebar.blur());
  expect(document.activeElement).toBe(document.body);
  act(() => {
    document.querySelector("form")?.setAttribute("aria-disabled", "false");
  });
  await flushFrames();
  expect(document.activeElement).toBe(document.body);
});

it("restores focus synchronously in O(1) calls across subsequent composer mutations", async () => {
  let focusCalls = 0;
  function CountingFixture() {
    const [root, setRoot] = useState<HTMLFormElement | null>(null);
    const [showButton, setShowButton] = useState(true);
    const inputRef = useRef<HTMLTextAreaElement>(null);
    useComposerFocusRetention(root, () => {
      focusCalls += 1;
      inputRef.current?.focus();
    });
    return (
      <form ref={setRoot}>
        <textarea aria-label="Reply" ref={inputRef} />
        {showButton ? (
          <button type="button" onClick={() => setShowButton(false)}>Remove</button>
        ) : null}
      </form>
    );
  }
  const view = render(<CountingFixture />);
  const form = view.container.querySelector("form")!;
  const remove = screen.getByRole("button", { name: "Remove" });
  act(() => remove.focus());
  await act(async () => fireEvent.click(remove));
  for (let i = 0; i < 25; i++) {
    await act(async () => {
      form.setAttribute("aria-disabled", String(i % 2 === 0));
    });
  }
  expect(screen.getByLabelText("Reply")).toHaveFocus();
  expect(focusCalls).toBe(1);
});
