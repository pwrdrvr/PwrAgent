import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildThreadIdentityKey, type NavigationSnapshot, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { App } from "../App";
import type { DesktopApi } from "../lib/desktop-api";
import { navigationOwnerApiFixture } from "../test/navigation-owner-api-fixture";

await import("../features/thread-detail/ThreadView");

afterEach(() => {
  cleanup();
  delete (window as Window & { pwragent?: DesktopApi }).pwragent;
});

type Command = "Archive Thread" | "Settle" | "Unsettle" | "Snooze";

async function replay(command: Command) {
  const backend = "codex" as const;
  const directory = { id: "audit", label: "Undo project", kind: "local" as const, path: "/fixture/undo" };
  const target: NavigationThreadSummary = {
    id: "thread-undo-target", title: "Undo audit target", titleSource: "explicit",
    source: backend, updatedAt: 30, linkedDirectories: [directory],
    inbox: { inInbox: false },
    ...(command === "Unsettle" ? { settledAt: 50 } : {}),
  };
  const ids = { backend, threadId: target.id };
  const token = "00000000-0000-4000-8000-000000000001";
  let menuUndo: (() => void) | undefined;
  let thread = target;
  const undoThreadPlacement = vi.fn<NonNullable<DesktopApi["undoThreadPlacement"]>>(async ({ tokens }) => {
    expect(tokens).toEqual([token]);
    thread = target;
    publish({ backend, notification: { method: "thread/settled/updated", params: {
      threadId: thread.id, settledAt: thread.settledAt,
    } } });
    return { restored: [ids], skipped: 0 };
  });
  let isArchived = false;
  const listeners = new Set<(event: AgentEvent) => void>();
  const publish = (event: AgentEvent) => {
    for (const listener of listeners) listener(event);
  };
  const setThreadSettled = vi.fn<NonNullable<DesktopApi["setThreadSettled"]>>(
    async ({ settled }) => {
      thread = { ...thread, settledAt: settled ? 100 : undefined };
      publish({ backend, notification: { method: "thread/settled/updated", params: {
        threadId: thread.id, ...(settled ? { settledAt: 100 } : {}),
      } } });
      return { ...ids, settledAt: thread.settledAt, undoToken: token };
    },
  );
  const archiveThread = vi.fn<NonNullable<DesktopApi["archiveThread"]>>(async () => {
    isArchived = true;
    return { ...ids, archivedAt: 101, cleanup: [] };
  });
  const restoreThread = vi.fn<NonNullable<DesktopApi["restoreThread"]>>(async () => {
    isArchived = false;
    return { ...ids, restoredAt: 102 };
  });
  const setThreadSnooze = vi.fn<NonNullable<DesktopApi["setThreadSnooze"]>>(async ({ snoozedUntil }) => {
    thread = { ...thread, snoozedUntil: snoozedUntil ?? undefined };
    return { ...ids, snoozedUntil: thread.snoozedUntil, undoToken: token };
  });
  Object.defineProperty(window, "pwragent", {
    configurable: true,
    value: navigationOwnerApiFixture({
      platform: "darwin",
      readPopulation: async (): Promise<NavigationSnapshot> => ({
        backend: "all", fetchedAt: 100, unchanged: false,
        inboxThreadKeys: [],
        directories: [{ key: "directory:/fixture/undo", kind: "directory", label: directory.label, path: directory.path,
          threadKeys: isArchived ? [] : [buildThreadIdentityKey(backend, thread.id)], needsAttentionCount: 0, settledCollapsed: false }],
        launchpadDefaults: { backend, executionMode: "default" },
        threads: isArchived ? [] : [thread],
      }),
      listBackends: async () => ({
        fetchedAt: 100,
        backends: [{
          kind: backend, label: "Codex", available: true, methods: ["thread/list", "thread/read", "thread/archive"],
          capabilities: {
            listThreads: true, readThread: true, archiveThread: true, restoreThread: true, createThread: true,
            resumeThread: true, renameThread: true, startTurn: true, interruptTurn: true, steerTurn: true,
            transcriptPagination: false, toolUse: false, approvalRequests: false, multiDirectoryThreads: true,
          },
          executionModes: [],
        }],
      }),
      onAgentEvent: (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      setThreadSettled, setThreadSnooze, archiveThread, restoreThread, undoThreadPlacement,
      onUndoThreadActionRequested: (listener) => {
        menuUndo = listener;
        return () => { menuUndo = undefined; };
      },
    }),
  });
  await act(async () => { render(<App />); });
  const sidebar = screen.getByRole("complementary", { name: "Threads" });
  if (command === "Unsettle") {
    fireEvent.click(await within(sidebar).findByRole("tab", { name: /^Directories/ }));
    const project = await within(sidebar).findByRole("button", { name: /^Undo project/ });
    if (project.getAttribute("aria-expanded") === "false") fireEvent.click(project);
  }
  const row = await within(sidebar).findByRole("button", { name: target.title });
  fireEvent.contextMenu(row);
  const menu = screen.getByRole("menu");
  await act(async () => {
    fireEvent.click(within(menu).getByRole("menuitem", { name: command }));
  });
  if (command === "Snooze") {
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitem", { name: /^In 1 hour,/ }));
    });
  }
  if (command === "Archive Thread") {
    expect(archiveThread).toHaveBeenCalledOnce();
    expect(isArchived).toBe(true);
  } else if (command === "Snooze") {
    expect(setThreadSnooze).toHaveBeenCalledOnce();
    expect(thread.snoozedUntil).toBeGreaterThan(Date.now());
  } else {
    expect(setThreadSettled).toHaveBeenCalledWith(expect.objectContaining({ settled: command === "Settle" }));
    expect(Boolean(thread.settledAt)).toBe(command === "Settle");
  }
  return {
    readSettled: () => Boolean(thread.settledAt), readSnoozed: () => Boolean(thread.snoozedUntil),
    restoreThread, undoThreadPlacement, runMenuUndo: () => menuUndo?.(),
  };
}

// A thread placement action can be reversed from its success toast after the owner acknowledges it.
it.each(["Archive Thread", "Settle", "Unsettle", "Snooze"] as const)("%s offers Undo after the owner accepts it", async (command) => {
  const model = await replay(command);
  const undo = screen.queryByRole("button", { name: "Undo" });
  expect(undo).toBeInTheDocument();
  await act(async () => { fireEvent.click(undo!); });
  if (command === "Archive Thread") expect(model.restoreThread).toHaveBeenCalledOnce();
  else if (command === "Snooze") expect(model.readSnoozed()).toBe(false);
  else expect(model.readSettled()).toBe(command === "Unsettle");
});

it("a window-level Cmd+Z after Settle returns the thread to its prior state", async () => {
  const model = await replay("Settle");
  await act(async () => {
    fireEvent.keyDown(document.body, { key: "z", code: "KeyZ", metaKey: true });
  });
  expect(model.readSettled()).toBe(false);
});

it("uses the same thread action once whether invoked by the menu or toast", async () => {
  const model = await replay("Settle");
  const undo = screen.getByRole("button", { name: "Undo" });
  await act(async () => {
    model.runMenuUndo();
    fireEvent.click(undo);
  });
  expect(model.undoThreadPlacement).toHaveBeenCalledOnce();
  expect(model.readSettled()).toBe(false);
});

it("leaves Cmd+Z in a text input with the editor", async () => {
  const model = await replay("Settle");
  const input = document.createElement("input");
  document.body.append(input);
  try {
    fireEvent.keyDown(input, { key: "z", code: "KeyZ", metaKey: true });
    expect(model.undoThreadPlacement).not.toHaveBeenCalled();
    expect(model.readSettled()).toBe(true);
  } finally {
    input.remove();
  }
});

it("keeps the menu action available after its toast is dismissed", async () => {
  const model = await replay("Settle");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
  expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  await act(async () => { model.runMenuUndo(); });
  expect(model.readSettled()).toBe(false);
});
