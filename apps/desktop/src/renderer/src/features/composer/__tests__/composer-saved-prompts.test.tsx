import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { SavedPrompt, SavedPromptsListRequest } from "@pwragent/shared/saved-prompts";
import { Composer } from "../Composer";

const THREAD: NavigationThreadSummary = {
  id: "thread-1",
  title: "Saved prompts",
  titleSource: "explicit",
  source: "codex",
  executionMode: "default",
  linkedDirectories: [{ id: "repo", label: "repo", path: "/repo", kind: "worktree", worktreePath: "/worktrees/a/repo" }],
  inbox: { inInbox: false },
};

function prompt(name: string, body: string, fields: Partial<SavedPrompt> = {}): SavedPrompt {
  return { id: `personal:/prompts/${name}.md`, name, body, source: "personal", filePath: `/prompts/${name}.md`, ...fields };
}

function renderComposer(prompts: SavedPrompt[], options: { compactCommand?: boolean } = {}) {
  const listSavedPrompts = vi.fn(async (_request: SavedPromptsListRequest) => ({ prompts }));
  const startTurn = vi.fn(async () => ({ backend: "codex" as const, threadId: "thread-1", turnId: "turn-1" }));
  const compactThread = vi.fn(async () => ({ backend: "codex" as const, threadId: "thread-1", turnId: "compact-1" }));
  render(
    <Composer
      desktopApi={{ onAgentEvent: () => () => undefined, startTurn, listSavedPrompts, compactThread }}
      disabled={false}
      providerCommands={options.compactCommand
        ? [{ name: "compact", description: "Compact this thread's context.", backend: "codex", scope: "backend", source: "provider" }]
        : undefined}
      skills={[]}
      thread={THREAD}
    />,
  );
  return { compactThread, listSavedPrompts, startTurn, reply: screen.getByLabelText("Reply") };
}

async function type(reply: HTMLElement, value: string) {
  await act(async () => {
    fireEvent.change(reply, { target: { value } });
  });
}

async function press(reply: HTMLElement, key: string) {
  await act(async () => {
    fireEvent.keyDown(reply, { key });
  });
}

function selectedTab(): string | null {
  return screen.getByRole("tablist", { name: "Command picker" })
    .querySelector("[aria-selected='true']")?.textContent ?? null;
}

describe("saved prompts on the / picker", () => {
  afterEach(() => {
    cleanup();
  });

  it("reads the thread's repository prompts and moves between tabs with the arrows while nothing is typed", async () => {
    const { listSavedPrompts, reply } = renderComposer([prompt("scaling-hunt", "Run the scaling audit.")]);
    await type(reply, "/");
    await waitFor(() => expect(listSavedPrompts).toHaveBeenCalledWith({ projectPath: "/repo", includeRepository: true }));
    expect(selectedTab()).toMatch(/^Commands/);
    expect(screen.getByRole("listbox", { name: "Commands" })).toBeInTheDocument();

    await press(reply, "ArrowRight");
    expect(selectedTab()).toBe("Prompts1");
    const prompts = screen.getByRole("listbox", { name: "Saved prompts" });
    expect(within(prompts).getByRole("option", { name: /\/scaling-hunt/ })).toBeInTheDocument();
    // The right end of the strip: the key is claimed, the caret stays.
    await press(reply, "ArrowRight");
    expect(selectedTab()).toBe("Prompts1");
    expect(reply).toHaveValue("/");

    await press(reply, "ArrowLeft");
    expect(selectedTab()).toMatch(/^Commands/);
  });

  it("puts a picked prompt's text in the draft without sending it", async () => {
    const { reply, startTurn } = renderComposer([prompt("scaling-hunt", "Run the scaling audit.\nThen fix it.")]);
    await type(reply, "/");
    await press(reply, "ArrowRight");
    await waitFor(() => expect(screen.getByRole("option", { name: /\/scaling-hunt/ })).toBeInTheDocument());
    await press(reply, "Enter");
    expect(reply).toHaveValue("Run the scaling audit.\nThen fix it.");
    expect(startTurn).not.toHaveBeenCalled();
    expect(screen.queryByRole("tablist", { name: "Command picker" })).not.toBeInTheDocument();
  });

  it("fills the draft for a prompt named like a command instead of running the command", async () => {
    // Compact is recognized by name, so a prompt called compact would run it.
    const { compactThread, reply } = renderComposer([prompt("compact", "Summarize where we are first.")], { compactCommand: true });
    await type(reply, "/compact");
    await waitFor(() => expect(screen.getByRole("tab", { name: /Prompts/ })).toHaveTextContent("Prompts1"));
    fireEvent.click(screen.getByRole("tab", { name: /Prompts/ }));
    await press(reply, "Enter");
    expect(compactThread).not.toHaveBeenCalled();
    expect(reply).toHaveValue("Summarize where we are first.");
  });

  it("shows the Prompts tab when only a prompt matches what was typed", async () => {
    const { reply } = renderComposer([prompt("scaling-hunt", "Run the scaling audit.")]);
    await type(reply, "/");
    await waitFor(() => expect(screen.getByRole("tab", { name: /Prompts/ })).toHaveTextContent("Prompts1"));
    await type(reply, "/scaling");
    expect(selectedTab()).toBe("Prompts1");
    expect(screen.getByRole("option", { name: /\/scaling-hunt/ })).toBeInTheDocument();
  });

  it("keeps Enter from sending the bare / on an empty Prompts tab", async () => {
    const { listSavedPrompts, reply, startTurn } = renderComposer([]);
    await type(reply, "/");
    await waitFor(() => expect(listSavedPrompts).toHaveBeenCalled());
    await press(reply, "ArrowRight");
    expect(selectedTab()).toBe("Prompts0");
    expect(screen.getByText(/^No saved prompts yet\./)).toBeInTheDocument();
    await press(reply, "Enter");
    expect(startTurn).not.toHaveBeenCalled();
    expect(reply).toHaveValue("/");
  });
});
