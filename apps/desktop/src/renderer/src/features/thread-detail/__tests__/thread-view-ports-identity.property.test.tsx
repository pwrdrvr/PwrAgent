import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ServiceUiRequest, ServiceUiResponse } from "@pwragent/shared/contracts/federation-services";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import { ThreadView, type ThreadViewProps } from "../ThreadView";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PORTS: Record<string, number[]> = { bench: [57667], web: [5173, 5174], quiet: [] };

function thread(id: string): NavigationThreadSummary {
  return { id, source: "codex", title: id, titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false } };
}

function View({ desktopApi, selected }: { desktopApi: DesktopApi; selected?: string }) {
  const terminals = useIntegratedTerminals(desktopApi);
  const props: ThreadViewProps = {
    terminals,
    desktopApi,
    addOptimisticUserMessage: () => "optimistic-1",
    backends: [],
    clearPendingRequest: () => undefined,
    composerDisabled: true,
    loading: false,
    loadingMore: false,
    messageCount: 0,
    skills: [],
    transcriptEntries: [],
    onLoadOlder: async () => undefined,
    removeOptimisticMessage: () => undefined,
    ...(selected ? { selectedThread: thread(selected) } : {}),
  };
  return <ThreadView {...props} />;
}

// Whatever the operator viewed before, the window shows the ports of the
// selected thread only, and watches that thread only. A key shared with a
// sibling broke this: React kept each earlier thread's Ports mounted.
it("shows and watches only the selected thread's ports through every kind of switch", async () => {
  const watched = new Map<string, string>();
  const threadServices = async (request: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (request.action === "leave") watched.delete(request.viewId);
    else watched.set(request.viewId, request.threadId);
    const servers = PORTS[request.threadId]!.map((port) => ({ serverId: `1:${port}`, port, command: "stock-service" }));
    return { services: [], forwards: [], servers };
  };
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const desktopApi: DesktopApi = { threadServices };
  const show = (selected?: string) => <View desktopApi={desktopApi} selected={selected} />;

  // Covers each ordered pair of: one port, several ports, no ports, no thread.
  const walk = ["bench", "web", "bench", "quiet", "bench", undefined, "web", "quiet", "web", undefined, "quiet", undefined, "bench"];
  const view = render(show());
  for (const selected of walk) {
    await act(async () => { view.rerender(show(selected)); });
    const count = selected ? PORTS[selected]!.length : 0;
    const names = screen.queryAllByRole("button", { name: /^Ports \(/u }).map((button) => button.getAttribute("aria-label"));
    expect(names, `after selecting ${selected ?? "no thread"}`).toEqual(count ? [`Ports (${count})`] : []);
    expect([...watched.values()]).toEqual(selected ? [selected] : []);
  }
  expect(errors.mock.calls.filter(([message]) => /same key/u.test(String(message)))).toEqual([]);
});
