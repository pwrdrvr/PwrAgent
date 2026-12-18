import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { TranscriptList } from "../TranscriptList";

afterEach(cleanup);

it.each([50, 500, 2000])("bounds mounted history at a fixed viewport with %i messages", (length) => {
  const entries = Array.from({ length }, (_, index) => ({
    type: "message" as const,
    role: "user" as const,
    id: String(index),
    text: "Recorded message",
  }));
  const view = render(<TranscriptList entries={entries} loading={false} loadingMore={false} onLoadOlder={vi.fn()} />);
  const mounted = view.container.querySelectorAll("[data-entry-id]").length;
  expect(mounted).toBeGreaterThan(0);
  expect(mounted).toBeLessThan(40);
});

it("virtualizes immediately when switching from a short thread to a long thread", () => {
  const shortEntries = Array.from({ length: 10 }, (_, index) => ({
    type: "message" as const,
    role: "user" as const,
    id: `short-${index}`,
    text: `Short ${index}`,
  }));
  const longEntries = Array.from({ length: 500 }, (_, index) => ({
    type: "message" as const,
    role: "user" as const,
    id: `long-${index}`,
    text: `Long ${index}`,
  }));
  const view = render(
    <TranscriptList threadId="thread-short" entries={shortEntries} loading={false} loadingMore={false} onLoadOlder={vi.fn()} />,
  );
  expect(view.container.querySelectorAll("[data-entry-id]").length).toBe(10);

  view.rerender(
    <TranscriptList threadId="thread-long" entries={longEntries} loading={false} loadingMore={false} onLoadOlder={vi.fn()} />,
  );
  const mounted = view.container.querySelectorAll("[data-entry-id]").length;
  expect(mounted).toBeGreaterThan(0);
  expect(mounted).toBeLessThan(40);
});

it("mounts the loaded linked message before centering without paging for it", () => {
  const entries = Array.from({ length: 200 }, (_, index) => ({
    type: "message" as const, role: "user" as const, id: String(index), text: String(index),
  }));
  const original = Element.prototype.scrollIntoView;
  const scroll = vi.fn();
  Element.prototype.scrollIntoView = scroll;
  onTestFinished(() => { Element.prototype.scrollIntoView = original; });
  const onLoadOlder = vi.fn();
  const handled = vi.fn();
  const card = (id: string, request: number) => <TranscriptList
    entries={entries} loading={false} loadingMore={false}
    pagination={{ supportsPagination: true, hasPreviousPage: true }} linkedMessageId={id}
    linkedMessageRequestKey={request} onLinkedMessageHandled={handled} onLoadOlder={onLoadOlder}
  />;
  const targets = ["31", "198", "0", "31"];
  const view = render(card(targets[0]!, 0));
  for (const [request, id] of targets.entries()) {
    if (request) view.rerender(card(id, request));
    const row = view.container.querySelector(`[data-entry-id="${id}"]`);
    expect(scroll.mock.contexts.at(-1)).toBe(row?.firstElementChild);
    expect(row?.getAttribute("data-linked-message")).toBe("true");
    expect(handled).toHaveBeenCalledTimes(request + 1);
    expect(onLoadOlder).not.toHaveBeenCalled();
  }
});
