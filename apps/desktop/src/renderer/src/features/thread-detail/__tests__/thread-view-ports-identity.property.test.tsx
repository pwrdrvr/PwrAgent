import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ServiceUiRequest, ServiceUiResponse } from "@pwragent/shared/contracts/federation-services";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useIntegratedTerminals } from "../../../lib/useIntegratedTerminals";
import type { ThreadPortsDock } from "../context-panels/context-tab";
import { ThreadView, type ThreadViewProps } from "../ThreadView";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PORTS: Record<string, number[]> = { bench: [57667], web: [5173, 5174], quiet: [] };

function thread(id: string): NavigationThreadSummary {
  return { id, source: "codex", title: id, titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false } };
}

function View({ desktopApi, dock, selected }: { desktopApi: DesktopApi; dock: ThreadPortsDock; selected?: string }) {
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
    threadPortsDock: dock,
    onLoadOlder: async () => undefined,
    removeOptimisticMessage: () => undefined,
    ...(selected ? { selectedThread: thread(selected) } : {}),
  };
  return <ThreadView {...props} />;
}

// Whatever the operator viewed before, the window shows the ports of the
// selected thread only, in the one place chosen for them, and watches that
// thread only. A key shared with a sibling broke this: React kept each earlier
// thread's Ports mounted.
it.each<ThreadPortsDock>(["header", "sidebar"])("shows and watches only the selected thread's ports through every kind of switch (%s)", async (dock) => {
  const watched = new Map<string, string>();
  const threadServices = async (request: ServiceUiRequest): Promise<ServiceUiResponse> => {
    if (request.action === "leave") watched.delete(request.viewId);
    else watched.set(request.viewId, request.threadId);
    const servers = PORTS[request.threadId]!.map((port) => ({ serverId: `1:${port}`, port, command: "stock-service" }));
    return { services: [], forwards: [], servers };
  };
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const desktopApi: DesktopApi = { threadServices };
  const show = (selected?: string) => <View desktopApi={desktopApi} dock={dock} selected={selected} />;

  // Covers each ordered pair of: one port, several ports, no ports, no thread.
  const walk = ["bench", "web", "bench", "quiet", "bench", undefined, "web", "quiet", "web", undefined, "quiet", undefined, "bench"];
  const view = render(show());
  for (const selected of walk) {
    await act(async () => { view.rerender(show(selected)); });
    const count = selected ? PORTS[selected]!.length : 0;
    const servers = `${count} server${count === 1 ? "" : "s"}`;
    const names = (role: "button" | "tab") => screen.queryAllByRole(role, { name: /Ports/u }).map((control) => control.getAttribute("aria-label"));
    const after = `after selecting ${selected ?? "no thread"}`;
    expect(names("button"), after).toEqual(count && dock === "header" ? [`${servers}, Ports`] : []);
    expect(names("tab"), after).toEqual(count && dock === "sidebar" ? [`Ports · ${servers}`] : []);
    expect([...watched.values()]).toEqual(selected ? [selected] : []);
  }
  expect(errors.mock.calls.filter(([message]) => /same key/u.test(String(message)))).toEqual([]);
});
