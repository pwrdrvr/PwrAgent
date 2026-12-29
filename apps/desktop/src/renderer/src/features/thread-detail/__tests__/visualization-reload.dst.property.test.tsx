import { act, fireEvent, render } from "@testing-library/react";
import fc from "fast-check";
import { expect, it } from "vitest";
import type { ReadMarkdownFileRequest } from "@pwragent/shared/contracts/settings";
import { InlineVisualization } from "../InlineVisualization";

// A reload is a request, not a new page. Hold the current live document
// (including its controls) until the newest request succeeds, exactly once.
async function replay(scheduler: fc.Scheduler, failures: boolean[]) {
  const path = "/work/chart.html";
  let requested = 0;
  let completed = 0;
  const reader = async (request: ReadMarkdownFileRequest) => {
    const id = requested++;
    if (id === 0) return { path, content: "<p>initial</p>" };
    await scheduler.schedule(Promise.resolve(), `read ${id}`);
    completed = id;
    return failures[id - 1] ? { path, error: "Offline" } : { path: request.path, content: `<p>revision ${id}</p>` };
  };
  const view = render(<InlineVisualization
    reference={{ kind: "file", title: "Chart", path, wide: false }}
    reader={reader}
    context={{ key: "chart", title: "Chart", thread: { backend: "codex", threadId: "chart" } }}
  />);
  try {
    await act(async () => {});
    const frame = () => view.container.querySelector("iframe")!;
    let visible = frame();
    expect(visible.getAttribute("srcdoc")).toContain("<p>initial</p>");
    const button = view.container.querySelector<HTMLButtonElement>('[aria-label^="Reload"]')!;
    for (const _failure of failures) {
      fireEvent.click(button);
      expect(frame() === visible, "pending reads keep the running frame").toBe(true);
    }
    expect(scheduler.count()).toBe(failures.length);
    while (scheduler.count()) {
      await act(async () => { await scheduler.waitOne(); });
      if (completed === failures.length && !failures[completed - 1]) {
        expect(frame().getAttribute("srcdoc")).toContain(`<p>revision ${completed}</p>`);
        expect(frame() === visible).toBe(false);
        visible = frame();
      } else {
        expect(frame() === visible, "a failed or superseded read preserves the frame").toBe(true);
      }
    }
  } finally {
    view.unmount();
  }
}

it("replaces a chart only once its new file arrives", () => replay(fc.schedulerFor([1]), [false]));
it("preserves a chart's controls when its reload fails", () => replay(fc.schedulerFor([1]), [true]));
it("keeps the latest chart after a slower previous read completes", () => replay(fc.schedulerFor([2, 1]), [false, false]));
it("admits only the newest successful visualization reload", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }), replay),
    { numRuns: 3 });
});
