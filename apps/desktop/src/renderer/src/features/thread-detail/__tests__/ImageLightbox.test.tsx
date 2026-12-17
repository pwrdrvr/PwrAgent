import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageLightbox } from "../ImageLightbox";
import {
  InteractiveSvgPreferencesProvider,
  type InteractiveSvgPreferences,
} from "../../../lib/interactive-svg-preferences";
import { addTabSentinels, pressTab, walkTab } from "../../../test/tab-walk";

// Compare both transforms through the same CSS serializer. A zero y-axis can
// be serialized as either translate(x) or translate(x, 0px).
function serializedTransform(value: string): string {
  const element = document.createElement("div");
  element.style.transform = value;
  return element.style.transform;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ImageLightbox", () => {
  it("renders the image into a labeled dialog portaled to the body", () => {
    render(
      <ImageLightbox
        src="https://example.test/cat.png"
        alt="A cat"
        onClose={() => {}}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Expanded image" });
    expect(dialog).toBeInTheDocument();
    // Portaled out of the React root straight to <body> so it escapes any
    // clipping/stacking ancestor.
    expect(dialog.parentElement).toBe(document.body);

    const image = screen.getByRole("img", { name: "A cat" });
    expect(image).toHaveAttribute("src", "https://example.test/cat.png");
  });

  it("opens SVG interaction in a sandboxed frame while keeping the image preview", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40" onload="init()"><script>function init() {}</script></svg>';
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob([svg], { type: "image/svg+xml" }),
    }));
    render(<ImageLightbox src="pwragent-image://file/graph.svg"
      alt="Flamegraph" interactiveSvg onClose={() => {}} />);

    expect(screen.getByRole("img", { name: "Flamegraph" })).toBeInTheDocument();
    expect(await screen.findByText("This SVG has interactive controls")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Interact with SVG" }));
    fireEvent.click(screen.getByRole("button", { name: "Run Once" }));
    const frame = await screen.findByTitle("Interactive SVG: Flamegraph");
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(frame).toHaveAttribute("srcdoc", expect.stringContaining("default-src 'none'"));
    expect(screen.queryByRole("img", { name: "Flamegraph" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show image preview" }));
    await waitFor(() => expect(screen.getByRole("img", { name: "Flamegraph" })).toBeInTheDocument());
  });

  it("does not offer interaction for an inert SVG", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"/>';
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob([svg], { type: "image/svg+xml" }),
    }));
    render(<ImageLightbox src="data:image/svg+xml,static"
      alt="Static SVG" interactiveSvg onClose={() => {}} />);

    await act(async () => {});
    expect(screen.getByRole("img", { name: "Static SVG" })).toBeInTheDocument();
    expect(screen.queryByText("This SVG has interactive controls")).toBeNull();
    expect(screen.queryByRole("button", { name: "Interact with SVG" })).toBeNull();
  });

  it("closes via the accent cookie button", () => {
    const onClose = vi.fn();
    render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" onClose={onClose} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes when the backdrop scrim is clicked", () => {
    const onClose = vi.fn();
    render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" onClose={onClose} />,
    );

    pressAndClick(screen.getByRole("dialog", { name: "Expanded image" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes when the empty letterbox beside the image is clicked", () => {
    // The viewport spans the window minus the chrome bands, so most of what
    // reads as scrim is inside it. It used to take that press as the start of
    // a pan and dismiss nothing at all.
    const onClose = vi.fn();
    render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" onClose={onClose} />,
    );

    pressAndClick(screen.getByLabelText("Image pan and zoom"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close when the image content is clicked", () => {
    const onClose = vi.fn();
    render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" onClose={onClose} />,
    );

    pressAndClick(stubPointerCapture(screen.getByRole("img", { name: "A cat" })));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not close when a press on the scrim travels before release", () => {
    const onClose = vi.fn();
    render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" onClose={onClose} />,
    );

    const dialog = screen.getByRole("dialog", { name: "Expanded image" });
    pointer(dialog, "pointerdown", { clientX: 40, clientY: 40 });
    fireEvent.click(dialog, { clientX: 220, clientY: 40, detail: 1 });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not let a keyboard-activated control dismiss through a stale press", () => {
    // A press aborted outside the window leaves its record behind, and a
    // keypress on a control synthesises a click that reports (0, 0) — close
    // enough to a press near the window origin to pass the slop test.
    const onClose = vi.fn();
    render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" onClose={onClose} />,
    );

    const dialog = screen.getByRole("dialog", { name: "Expanded image" });
    pointer(dialog, "pointerdown", { clientX: 2, clientY: 2 });
    fireEvent(dialog, new Event("pointercancel", { bubbles: true }));
    // `detail: 0` is what a keypress produces; Testing Library's default.
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }), { clientX: 0, clientY: 0 });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not let a stale scrim press dismiss a later click on the image", () => {
    const onClose = vi.fn();
    render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" onClose={onClose} />,
    );

    const dialog = screen.getByRole("dialog", { name: "Expanded image" });
    const image = stubPointerCapture(screen.getByRole("img", { name: "A cat" }));
    // A cancelled press leaves its record behind: no click ever cleared it.
    pointer(dialog, "pointerdown", { clientX: 200, clientY: 200 });
    fireEvent(dialog, new Event("pointercancel", { bubbles: true }));
    // The image stops the next press from reaching the dialog's bubble
    // handler — the gesture needs that — so only a capture-phase record can
    // overwrite the stale one before the click arrives.
    pressAndClick(image, { clientX: 200, clientY: 200 });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not close when a toolbar control is used", async () => {
    const onClose = vi.fn();
    render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" onClose={onClose} />,
    );

    pressAndClick(screen.getByRole("button", { name: "Zoom in" }));
    await act(async () => {
      pressAndClick(screen.getByRole("button", { name: "Copy image" }));
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("explains every glyph-only control on hover, including a greyed-out one", () => {
    render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" position={1} total={2}
        onClose={() => {}} onNext={() => {}} />,
    );

    // A native `title` is not enough here: `.image-lightbox` is
    // `overflow: hidden`, which clips a CSS pseudo-element tooltip, and every
    // control in the pill is an unlabelled glyph.
    //
    // This render has TWO greyed-out controls, and both are in the list:
    // "Fit to window" (nothing to fit yet) and "Previous image" (no
    // `onPrevious` at the first image). Leaving the natively-disabled one out
    // is how this guard passed while the edge control explained nothing.
    for (const [name, hint] of [
      ["Zoom out", "Zoom out"],
      ["Zoom in", "Zoom in"],
      ["Fit to window", "Fit the whole image in the window"],
      ["Copy image", "Copy image"],
      ["Close", "Close (Esc)"],
      ["Next image", "Next image (Right Arrow)"],
      ["Previous image", "Previous image (Left Arrow)"],
    ] as const) {
      const control = screen.getByRole("button", { name });
      fireEvent.mouseEnter(control);
      expect(document.body.querySelector(".viewport-tooltip"), name).toHaveTextContent(hint);
      fireEvent.mouseLeave(control);
      expect(document.body.querySelector(".viewport-tooltip")).toBeNull();
    }

    // Nothing greyed out is `disabled`, because a disabled button fires no
    // pointer events and so could never raise the tooltip an operator hovers a
    // greyed-out glyph to read.
    for (const name of ["Fit to window", "Previous image"] as const) {
      const control = screen.getByRole("button", { name });
      expect(control, name).toHaveAttribute("aria-disabled", "true");
      expect(control, name).toBeEnabled();
    }
  });

  it("raises one tooltip at a time across the controls that own separate hooks", () => {
    // Every control shares the dialog's tooltip. With a hook per control, a
    // focused control kept its tooltip up (no blur) while a hover raised a
    // second one beside it.
    render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" onClose={() => {}} />,
    );

    fireEvent.focus(screen.getByRole("button", { name: "Zoom out" }));
    expect(document.body.querySelectorAll(".viewport-tooltip")).toHaveLength(1);
    fireEvent.mouseEnter(screen.getByRole("button", { name: "Copy image" }));
    expect(document.body.querySelectorAll(".viewport-tooltip")).toHaveLength(1);
    expect(document.body.querySelector(".viewport-tooltip")).toHaveTextContent("Copy image");
  });

  it("announces a gallery step from a region that outlives the image", () => {
    // The visible plate is rebuilt with the image on every step, so a live
    // region inside it would never announce; screen readers report mutations
    // to an already-mounted region, not the content of a fresh one.
    const { rerender } = render(
      <ImageLightbox src="https://example.test/first.png" alt="First" position={1} total={14}
        onClose={() => {}} onNext={() => {}} />,
    );
    const live = document.body.querySelector("[role='status'][aria-live='polite']");
    expect(live).toHaveTextContent("Image 1 of 14");

    rerender(
      <ImageLightbox src="https://example.test/second.png" alt="Second" position={2} total={14}
        onClose={() => {}} onNext={() => {}} />,
    );
    // The same node, with new text — which is what gets announced.
    expect(document.body.querySelector("[role='status'][aria-live='polite']")).toBe(live);
    expect(live).toHaveTextContent("Image 2 of 14");
  });

  it("closes on Escape", () => {
    const onClose = vi.fn();
    render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" onClose={onClose} />,
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("navigates galleries with edge controls and the Left/Right Arrow keys", () => {
    const onNext = vi.fn();
    const onPrevious = vi.fn();
    render(
      <ImageLightbox
        src="https://example.test/cat.png"
        alt="A cat"
        position={2}
        total={3}
        onClose={() => {}}
        onNext={onNext}
        onPrevious={onPrevious}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Expanded image" });
    expect(dialog).toHaveTextContent("2 / 3");
    // Widens the side band in `app.css` so an edge control has somewhere to
    // stand that the fitted image does not already occupy.
    expect(dialog).toHaveAttribute("data-gallery", "true");

    fireEvent.click(screen.getByRole("button", { name: "Previous image" }));
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    fireEvent.keyDown(window, { key: "ArrowRight" });

    expect(onPrevious).toHaveBeenCalledTimes(2);
    expect(onNext).toHaveBeenCalledTimes(2);
  });

  it("leaves the Left/Right Arrow keys to a focused text field", () => {
    const onNext = vi.fn();
    const onPrevious = vi.fn();
    render(
      <ImageLightbox
        src="https://example.test/cat.png"
        alt="A cat"
        position={2}
        total={3}
        actions={<input aria-label="Search SVG frames" />}
        onClose={() => {}}
        onNext={onNext}
        onPrevious={onPrevious}
      />,
    );

    const field = screen.getByRole("textbox", { name: "Search SVG frames" });
    expect(fireEvent.keyDown(field, { key: "ArrowLeft" })).toBe(true);
    expect(fireEvent.keyDown(field, { key: "ArrowRight" })).toBe(true);

    expect(onPrevious).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
  });

  it("shows disabled gallery controls at the first and last image", () => {
    const { rerender } = render(
      <ImageLightbox
        src="https://example.test/first.png"
        alt="First"
        position={1}
        total={2}
        onClose={() => {}}
        onNext={() => {}}
      />,
    );

    expect(screen.getByRole("button", { name: "Previous image" }))
      .toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Next image" }))
      .toHaveAttribute("aria-disabled", "false");

    rerender(
      <ImageLightbox
        src="https://example.test/last.png"
        alt="Last"
        position={2}
        total={2}
        onClose={() => {}}
        onPrevious={() => {}}
      />,
    );

    expect(screen.getByRole("button", { name: "Previous image" }))
      .toHaveAttribute("aria-disabled", "false");
    expect(screen.getByRole("button", { name: "Next image" }))
      .toHaveAttribute("aria-disabled", "true");
  });

  it("stops listening for Escape after unmount", () => {
    const onClose = vi.fn();
    const { unmount } = render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" onClose={onClose} />,
    );

    unmount();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });
});

const SCRIPTED_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40" onload="init()"><script>function init() {}</script></svg>';

async function renderScriptedSvg(preferences?: InteractiveSvgPreferences, onClose = () => {}) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    blob: async () => new Blob([SCRIPTED_SVG], { type: "image/svg+xml" }),
  }));
  const lightbox = <ImageLightbox src="pwragent-image://file/graph.svg"
    alt="Flamegraph" interactiveSvg onClose={onClose} />;
  render(preferences
    ? <InteractiveSvgPreferencesProvider value={preferences}>{lightbox}</InteractiveSvgPreferencesProvider>
    : lightbox);
  await screen.findByText("This SVG has interactive controls");
}

function scriptNotice() {
  return screen.queryByRole("dialog", { name: "Run this SVG\u2019s scripts?" });
}

describe("ImageLightbox, SVG script notice", () => {
  it("asks before running scripts when the image itself is clicked", async () => {
    await renderScriptedSvg();
    const image = stubPointerCapture(screen.getByRole("img", { name: "Flamegraph" }));

    // The Interact button sits at the far end of the bottom pill; the picture
    // is where an operator actually reaches, so it says what a click does.
    expect(image).toHaveAttribute("data-interact-on-click", "true");
    fireEvent.mouseEnter(image, { clientX: 300, clientY: 200 });
    const hint = document.body.querySelector<HTMLElement>(".viewport-tooltip");
    expect(hint).toHaveTextContent("Click to enable SVG interaction");
    // Beside the cursor, not above the image's edge.
    expect(hint?.style.left).toBe("312px");
    expect(hint?.style.top).toBe("220px");
    fireEvent.mouseLeave(image);
    expect(document.body.querySelector(".viewport-tooltip")).toBeNull();

    pressAndClick(image);
    expect(scriptNotice()).toBeInTheDocument();
    expect(document.body.querySelector(".viewport-tooltip")).toBeNull();
    // Focus starts on the safe choice, not on running the code.
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(screen.queryByTitle("Interactive SVG: Flamegraph")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Run Once" }));
    expect(await screen.findByTitle("Interactive SVG: Flamegraph")).toBeInTheDocument();
    expect(scriptNotice()).toBeNull();
  });

  it("raises the hint on movement when the pointer was already on the image", async () => {
    await renderScriptedSvg();
    const image = screen.getByRole("img", { name: "Flamegraph" });

    // No enter event: the pointer arrived before the SVG was read.
    fireEvent.mouseMove(image, { buttons: 1 });
    expect(document.body.querySelector(".viewport-tooltip")).toBeNull();
    fireEvent.mouseMove(image, { buttons: 0 });
    expect(document.body.querySelector(".viewport-tooltip")).toHaveTextContent("Click to enable SVG interaction");

    pressAndClick(stubPointerCapture(image));
    expect(scriptNotice()).toBeInTheDocument();
    fireEvent.mouseMove(image, { buttons: 0 });
    fireEvent.mouseEnter(image);
    expect(document.body.querySelector(".viewport-tooltip")).toBeNull();
  });

  it("reads a press that travelled as a pan, not a request to interact", async () => {
    await renderScriptedSvg();
    const image = stubPointerCapture(screen.getByRole("img", { name: "Flamegraph" }));

    pointer(image, "pointerdown", { clientX: 120, clientY: 120 });
    fireEvent.click(image, { clientX: 140, clientY: 120, detail: 1 });
    expect(scriptNotice()).toBeNull();
  });

  it("runs nothing on Cancel or Escape, and Escape leaves the lightbox open", async () => {
    const onClose = vi.fn();
    await renderScriptedSvg(undefined, onClose);
    const interact = screen.getByRole("button", { name: "Interact with SVG" });

    act(() => interact.focus());
    fireEvent.click(interact);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(scriptNotice()).toBeNull();
    expect(interact).toHaveFocus();

    fireEvent.click(interact);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(scriptNotice()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByTitle("Interactive SVG: Flamegraph")).toBeNull();
    expect(screen.getByRole("img", { name: "Flamegraph" })).toBeInTheDocument();
  });

  it("offers no lasting choice it could not save", async () => {
    await renderScriptedSvg();
    fireEvent.click(screen.getByRole("button", { name: "Interact with SVG" }));
    expect(screen.queryByRole("button", { name: "Always Run" })).toBeNull();
    expect(screen.getByRole("button", { name: "Run Once" })).toBeInTheDocument();
  });

  it("asks one question: no display preference rides on the notice", async () => {
    await renderScriptedSvg({ skipNotice: false, autoOpen: false, save: vi.fn() });
    fireEvent.click(screen.getByRole("button", { name: "Interact with SVG" }));
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(scriptNotice()).toHaveTextContent("Turn it off in Settings \u2192 General.");
  });

  it("runs once without saving anything", async () => {
    const save = vi.fn().mockResolvedValue(true);
    await renderScriptedSvg({ skipNotice: false, autoOpen: false, save });
    fireEvent.click(screen.getByRole("button", { name: "Interact with SVG" }));
    fireEvent.click(screen.getByRole("button", { name: "Run Once" }));

    expect(await screen.findByTitle("Interactive SVG: Flamegraph")).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
  });

  it("saves Always Run as trust only, then runs", async () => {
    const save = vi.fn().mockResolvedValue(true);
    await renderScriptedSvg({ skipNotice: false, autoOpen: false, save });
    fireEvent.click(screen.getByRole("button", { name: "Interact with SVG" }));
    fireEvent.click(screen.getByRole("button", { name: "Always Run" }));

    expect(await screen.findByTitle("Interactive SVG: Flamegraph")).toBeInTheDocument();
    // Opening SVGs interactive is Settings' to change, never the notice's.
    expect(save).toHaveBeenCalledWith({ interactiveSvgSkipNotice: true });
  });

  it("keeps the notice and runs nothing when Always Run could not be saved", async () => {
    const save = vi.fn().mockResolvedValue(false);
    await renderScriptedSvg({ skipNotice: false, autoOpen: false, save });
    fireEvent.click(screen.getByRole("button", { name: "Interact with SVG" }));
    fireEvent.click(screen.getByRole("button", { name: "Always Run" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn\u2019t save that choice");
    expect(scriptNotice()).toBeInTheDocument();
    expect(screen.queryByTitle("Interactive SVG: Flamegraph")).toBeNull();
  });

  it("runs nothing when the operator cancels while Always Run is still saving", async () => {
    let finishSave: (saved: boolean) => void = () => {};
    const save = vi.fn(() => new Promise<boolean>((resolve) => { finishSave = resolve; }));
    await renderScriptedSvg({ skipNotice: false, autoOpen: false, save });
    fireEvent.click(screen.getByRole("button", { name: "Interact with SVG" }));
    fireEvent.click(screen.getByRole("button", { name: "Always Run" }));
    // aria-disabled, so the focused Always Run keeps focus in Chromium.
    expect(screen.getByRole("button", { name: "Always Run" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("button", { name: "Run Once" }));
    expect(screen.queryByTitle("Interactive SVG: Flamegraph")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await act(async () => { finishSave(true); });
    expect(save).toHaveBeenCalledTimes(1);
    expect(scriptNotice()).toBeNull();
    expect(screen.queryByTitle("Interactive SVG: Flamegraph")).toBeNull();
  });

  it("keeps the original opener when asked again while asking", async () => {
    await renderScriptedSvg({ skipNotice: false, autoOpen: false, save: vi.fn() });
    const interact = screen.getByRole("button", { name: "Interact with SVG" });
    act(() => interact.focus());
    fireEvent.click(interact);

    pressAndClick(stubPointerCapture(screen.getByRole("img", { name: "Flamegraph" })));
    expect(scriptNotice()).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(interact).toHaveFocus();
  });

  it("returns focus to the opener once the scripts run", async () => {
    await renderScriptedSvg({ skipNotice: false, autoOpen: false, save: vi.fn() });
    const interact = screen.getByRole("button", { name: "Interact with SVG" });
    act(() => interact.focus());
    fireEvent.click(interact);
    fireEvent.click(screen.getByRole("button", { name: "Run Once" }));

    expect(await screen.findByTitle("Interactive SVG: Flamegraph")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show image preview" })).toHaveFocus();
  });

  it("does not let a later ready-to-use setting undo a Preview the operator chose", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob([SCRIPTED_SVG], { type: "image/svg+xml" }),
    }));
    const lightbox = (preferences: InteractiveSvgPreferences) => (
      <InteractiveSvgPreferencesProvider value={preferences}>
        <ImageLightbox src="pwragent-image://file/graph.svg"
          alt="Flamegraph" interactiveSvg onClose={() => {}} />
      </InteractiveSvgPreferencesProvider>
    );
    const view = render(lightbox({ skipNotice: true, autoOpen: false }));
    await screen.findByText("This SVG has interactive controls");
    fireEvent.click(screen.getByRole("button", { name: "Interact with SVG" }));
    fireEvent.click(await screen.findByRole("button", { name: "Show image preview" }));

    // A Settings change to open SVGs interactive lands while this one is open.
    view.rerender(lightbox({ skipNotice: true, autoOpen: true }));
    await act(async () => {});
    expect(screen.getByRole("img", { name: "Flamegraph" })).toBeInTheDocument();
    expect(screen.queryByTitle("Interactive SVG: Flamegraph")).toBeNull();
  });

  it("goes straight to the frame once the operator stopped being asked", async () => {
    await renderScriptedSvg({ skipNotice: true, autoOpen: false });
    expect(screen.getByRole("img", { name: "Flamegraph" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Interact with SVG" }));
    expect(scriptNotice()).toBeNull();
    expect(await screen.findByTitle("Interactive SVG: Flamegraph")).toBeInTheDocument();
  });

  it("opens interactive when set, and Preview then stays on the preview", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob([SCRIPTED_SVG], { type: "image/svg+xml" }),
    }));
    render(
      <InteractiveSvgPreferencesProvider value={{ skipNotice: true, autoOpen: true }}>
        <ImageLightbox src="pwragent-image://file/graph.svg"
          alt="Flamegraph" interactiveSvg onClose={() => {}} />
      </InteractiveSvgPreferencesProvider>,
    );

    expect(await screen.findByTitle("Interactive SVG: Flamegraph")).toBeInTheDocument();
    expect(scriptNotice()).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show image preview" }));
    await act(async () => {});
    expect(screen.getByRole("img", { name: "Flamegraph" })).toBeInTheDocument();
    expect(screen.queryByTitle("Interactive SVG: Flamegraph")).toBeNull();
  });
});

describe("ImageLightbox, keyboard containment", () => {
  it("keeps 60 Tabs inside the lightbox in both directions", () => {
    render(
      <ImageLightbox
        src="https://example.test/cat.png"
        alt="A cat"
        caption="cat.png"
        onClose={() => {}}
      />,
    );
    const sentinels = addTabSentinels();
    const dialog = screen.getByRole("dialog", { name: "Expanded image" });
    const forward = walkTab(60);
    // The zoom controls led on into the transcript behind the scrim.
    expect(forward.filter((el) => !dialog.contains(el))).toEqual([]);
    const backward = walkTab(60, { shift: true });
    expect(backward.filter((el) => !dialog.contains(el))).toEqual([]);
    sentinels.remove();
  });

  it("sends Shift+Tab straight after opening to the last control, not behind the scrim", () => {
    // The lightbox focuses its frame on open. The frame is inside the dialog
    // but on neither edge, so the first Shift+Tab walked backwards out of it.
    const sentinels = addTabSentinels();
    render(
      <ImageLightbox src="https://example.test/cat.png" alt="A cat" onClose={() => {}} />,
    );
    const dialog = screen.getByRole("dialog", { name: "Expanded image" });
    expect(document.activeElement).toBe(dialog);
    pressTab({ shift: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(dialog);
    sentinels.remove();
  });
});

function measureImage() {
  const viewport = screen.getByLabelText("Image pan and zoom");
  const image = screen.getByRole("img");
  Object.defineProperties(viewport, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue({ left: 100, top: 50, width: 800, height: 600 } as DOMRect);
  Object.defineProperties(image, { naturalWidth: { value: 1600 }, naturalHeight: { value: 1200 } });
  fireEvent.load(image);
  return { viewport, image };
}

// ResizeObserver delivers real layout sizes before interaction in the browser.
function installResizeObserver() {
  let resize = () => {};
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  return () => act(() => resize());
}

/** jsdom implements no pointer capture; Electron does. */
function stubPointerCapture(element: HTMLElement) {
  element.setPointerCapture = vi.fn();
  element.hasPointerCapture = vi.fn(() => true);
  element.releasePointerCapture = vi.fn();
  return element;
}

/**
 * A dismiss is a press followed by a click, and the dialog reads both — it has
 * to, or a pan released over the scrim would close the lightbox. A bare
 * `fireEvent.click` describes nothing an operator can actually do.
 */
function pressAndClick(target: HTMLElement, at = { clientX: 120, clientY: 120 }) {
  pointer(target, "pointerdown", at);
  // `detail` is what separates a pointer click from the one a keypress
  // synthesises; Testing Library defaults it to 0, i.e. the keyboard.
  fireEvent.click(target, { ...at, detail: 1 });
}

function pointer(target: HTMLElement, type: string, fields: Record<string, number>) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { pointerId: 1, button: 0, buttons: 1, clientX: 0, clientY: 0 }, fields);
  fireEvent(target, event);
}

describe("shared lightbox gestures", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("anchors pinch at the cursor, pans both axes, and resets on fit and gallery changes", () => {
    const resize = installResizeObserver();
    const view = render(<ImageLightbox src="first.png" alt="First" onClose={() => {}} />);
    const { viewport, image } = measureImage();
    resize();
    expect(image.style.width).toBe("800px");
    const pinch = new WheelEvent("wheel", { bubbles: true, cancelable: true, ctrlKey: true,
      deltaY: -Math.log(2) / Math.log(1.0025), clientX: 700, clientY: 450 });
    fireEvent(viewport, pinch);
    expect(pinch.defaultPrevented).toBe(true);
    expect(parseFloat(image.style.width)).toBeCloseTo(1600);
    expect(image.style.transform).toBe("translate(-200px, -100px)");
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 30, deltaY: -40 });
    fireEvent(viewport, wheel);
    expect(wheel.defaultPrevented).toBe(false);
    expect(image.style.transform).toBe("translate(-230px, -60px)");
    fireEvent.click(screen.getByRole("button", { name: "Fit to window" }));
    expect(image.style.width).toBe("800px");
    expect(image.style.transform).toBe(serializedTransform("translate(0px, 0px)"));
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    view.rerender(<ImageLightbox src="second.png" alt="Second" onClose={() => {}} />);
    measureImage();
    resize();
    expect(screen.getByRole("img").style.width).toBe("800px");
  });

  it("pans with focused viewport arrows while preserving gallery navigation and Escape", () => {
    const resize = installResizeObserver();
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    const onClose = vi.fn();
    render(<ImageLightbox src="first.png" alt="First" onClose={onClose}
      onPrevious={onPrevious} onNext={onNext} position={2} total={3} />);
    const { viewport, image } = measureImage();
    resize();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    act(() => viewport.focus());
    fireEvent.keyDown(viewport, { key: "ArrowRight" });
    fireEvent.keyDown(viewport, { key: "ArrowDown" });
    expect(image.style.transform).toBe("translate(-40px, -40px)");
    fireEvent.keyDown(viewport, { key: "ArrowLeft" });
    fireEvent.keyDown(viewport, { key: "ArrowUp" });
    expect(image.style.transform).toBe(serializedTransform("translate(0px, 0px)"));
    for (let index = 0; index < 50; index++) fireEvent.keyDown(viewport, { key: "ArrowRight" });
    expect(image.style.transform).toBe(serializedTransform("translate(-936px, 0px)"));
    expect(onNext).not.toHaveBeenCalled();
    expect(onPrevious).not.toHaveBeenCalled();
    fireEvent.keyDown(viewport, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    act(() => screen.getByRole("button", { name: "Fit to window" }).focus());
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(onNext).toHaveBeenCalledOnce();
  });

  it("uses cumulative native gesture scales once and bounds zoom and pan", () => {
    const resize = installResizeObserver();
    render(<ImageLightbox src="first.png" alt="First" onClose={() => {}} />);
    const { viewport, image } = measureImage();
    resize();
    const gesture = (type: string, scale: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { scale, clientX: 500, clientY: 350 });
      fireEvent(viewport, event);
      expect(event.defaultPrevented).toBe(true);
    };
    gesture("gesturestart", 1);
    gesture("gesturechange", 2);
    fireEvent.wheel(viewport, { ctrlKey: true, deltaY: -200 });
    expect(image.style.width).toBe("1600px");
    gesture("gesturechange", 3);
    expect(image.style.width).toBe("2400px");
    gesture("gestureend", 3);
    fireEvent.wheel(viewport, { metaKey: true, deltaY: -10000, clientX: 500, clientY: 350 });
    expect(image.style.width).toBe("6400px");
    fireEvent.wheel(viewport, { deltaX: 100000, deltaY: 100000 });
    expect(image.style.transform).toBe("translate(-3536px, -2636px)");
    fireEvent.wheel(viewport, { ctrlKey: true, deltaY: 10000, clientX: 500, clientY: 350 });
    expect(image.style.width).toBe("80px");
  });

  it("captures click-drag on the image, ignores other pointers, and releases cancelled or lost drags", () => {
    const resize = installResizeObserver();
    const onClose = vi.fn();
    render(<ImageLightbox src="first.png" alt="First" onClose={onClose} />);
    const { viewport, image } = measureImage();
    resize();
    stubPointerCapture(image);
    // A press on the box AROUND the image starts nothing: that surface is
    // scrim, and it dismisses.
    pointer(viewport, "pointerdown", { clientX: 300, clientY: 200 });
    expect(image.setPointerCapture).not.toHaveBeenCalled();
    pointer(image, "pointerdown", { clientX: 300, clientY: 200 });
    expect(image.setPointerCapture).toHaveBeenCalledWith(1);
    pointer(image, "pointermove", { pointerId: 2, clientX: 600 });
    expect(image.style.transform).toBe(serializedTransform("translate(0px, 0px)"));
    pointer(image, "pointermove", { clientX: 340, clientY: 250 });
    expect(image.style.transform).toBe("translate(40px, 50px)");
    pointer(image, "pointercancel", {});
    pointer(image, "pointermove", { clientX: 500 });
    expect(image.style.transform).toBe("translate(40px, 50px)");
    expect(image.releasePointerCapture).toHaveBeenCalledWith(1);
    pointer(image, "pointerdown", {});
    pointer(image, "pointermove", { buttons: 0, clientX: 100 });
    expect(image).toHaveAttribute("data-panning", "false");
    pointer(image, "pointerdown", {});
    pointer(image, "lostpointercapture", {});
    expect(image).toHaveAttribute("data-panning", "false");
    pointer(image, "pointerdown", {});
    fireEvent(window, new Event("blur"));
    expect(image).toHaveAttribute("data-panning", "false");
    pressAndClick(image);
    expect(onClose).not.toHaveBeenCalled();
    expect(image).toHaveAttribute("draggable", "false");
    const context = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    fireEvent(image, context);
    expect(context.defaultPrevented).toBe(false);
  });

  it("owns wheel propagation, restores focus and document scrolling on close", () => {
    const resize = installResizeObserver();
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();
    document.body.style.overflow = "auto";
    const outerWheel = vi.fn();
    const view = render(<div onWheel={outerWheel}><ImageLightbox src="first.png" alt="First" onClose={() => {}} /></div>);
    measureImage();
    resize();
    fireEvent.wheel(screen.getByLabelText("Image pan and zoom"), { deltaY: 20 });
    expect(outerWheel).not.toHaveBeenCalled();
    expect(document.body.style.overflow).toBe("hidden");
    view.unmount();
    expect(document.body.style.overflow).toBe("auto");
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
