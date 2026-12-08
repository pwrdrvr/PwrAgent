import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComposerDraftSnapshotRecord } from "@pwragent/shared/contracts/composer-drafts";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerSkillSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { SavedPrompt, SavedPromptSaveRequest, SavedPromptsListRequest } from "@pwragent/shared/saved-prompts";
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

function sent(text: string, updatedAt: number, scope: Partial<ComposerDraftSnapshotRecord>): ComposerDraftSnapshotRecord {
  return {
    scopeKey: "thread:codex:thread-1",
    scopeKind: "thread",
    text,
    skillTokens: [],
    imageAttachments: [],
    status: "sent",
    createdAt: updatedAt,
    updatedAt,
    contentHash: `h${updatedAt}`,
    charCount: text.length,
    ...scope,
  };
}

function renderComposer(
  prompts: SavedPrompt[],
  options: { compactCommand?: boolean; sentDrafts?: ComposerDraftSnapshotRecord[]; skills?: AppServerSkillSummary[] } = {},
) {
  const listSavedPrompts = vi.fn(async (_request: SavedPromptsListRequest) => ({ prompts }));
  const listSentComposerDrafts = vi.fn(async () => ({ drafts: options.sentDrafts ?? [] }));
  const saveSavedPrompt = vi.fn(async (request: SavedPromptSaveRequest) => prompt(request.name, request.body));
  const startTurn = vi.fn(async () => ({ backend: "codex" as const, threadId: "thread-1", turnId: "turn-1" }));
  const compactThread = vi.fn(async () => ({ backend: "codex" as const, threadId: "thread-1", turnId: "compact-1" }));
  render(
    <Composer
      desktopApi={{ onAgentEvent: () => () => undefined, startTurn, listSavedPrompts, listSentComposerDrafts, saveSavedPrompt, compactThread }}
      disabled={false}
      providerCommands={options.compactCommand
        ? [{ name: "compact", description: "Compact this thread's context.", backend: "codex", scope: "backend", source: "provider" }]
        : undefined}
      skills={options.skills ?? []}
      thread={THREAD}
    />,
  );
  return { compactThread, listSavedPrompts, saveSavedPrompt, startTurn, reply: screen.getByLabelText("Reply") };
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
    await press(reply, "ArrowRight");
    expect(selectedTab()).toBe("Recent0");
    // The right end of the strip: the key is claimed, the caret stays.
    await press(reply, "ArrowRight");
    expect(selectedTab()).toBe("Recent0");
    expect(reply).toHaveValue("/");

    await press(reply, "ArrowLeft");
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

  it("lists messages sent in this project on the Recent tab, newest first, and fills the draft from one", async () => {
    const now = Date.now();
    const { reply, startTurn } = renderComposer([], {
      sentDrafts: [
        sent("Fix the flaky test.", now - 60_000, { backend: "codex", threadId: "thread-1" }),
        sent("Start with the failing spec.", now - 120_000, {
          scopeKey: "launchpad:directory:/repo", scopeKind: "launchpad", directoryKey: "directory:/repo",
        }),
        // Another project's launchpad, and a thread this window has not loaded.
        sent("Elsewhere entirely.", now - 30_000, {
          scopeKey: "launchpad:directory:/other", scopeKind: "launchpad", directoryKey: "directory:/other",
        }),
        sent("From an unknown thread.", now - 10_000, { backend: "codex", threadId: "thread-9", scopeKey: "thread:codex:thread-9" }),
        // The same text sent earlier is one row.
        sent("Fix the flaky test.", now - 600_000, { backend: "codex", threadId: "thread-1" }),
      ],
    });
    await type(reply, "/");
    await waitFor(() => expect(screen.getByRole("tab", { name: /Recent/ })).toHaveTextContent("Recent2"));
    fireEvent.click(screen.getByRole("tab", { name: /Recent/ }));
    const recent = screen.getByRole("listbox", { name: "Recent messages" });
    expect(within(recent).getAllByRole("option").map((option) => option.textContent)).toEqual([
      expect.stringContaining("Fix the flaky test."),
      expect.stringContaining("Start with the failing spec."),
    ]);
    await press(reply, "Enter");
    expect(reply).toHaveValue("Fix the flaky test.");
    expect(startTurn).not.toHaveBeenCalled();
  });

  it("saves the draft as a prompt from Thread options, for this project, without sending it", async () => {
    const { reply, saveSavedPrompt, startTurn } = renderComposer([]);
    fireEvent.click(screen.getByRole("button", { name: "Thread options" }));
    // Nothing to save yet.
    expect(screen.queryByRole("menuitem", { name: "Save draft as prompt…" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Thread options" }));

    await type(reply, "Audit this PR for scaling bugs.");
    fireEvent.click(screen.getByRole("button", { name: /^Thread options/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Save draft as prompt…" }));
    });
    const dialog = screen.getByRole("dialog", { name: "Save as prompt" });
    expect(within(dialog).getByRole("textbox", { name: "Prompt" })).toHaveValue("Audit this PR for scaling bugs.");
    expect(within(dialog).getByRole("combobox", { name: "Offer in" })).toHaveTextContent("This project (repo)");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save prompt" }));
    });
    expect(saveSavedPrompt).toHaveBeenCalledWith({
      name: "audit-this-pr-for",
      body: "Audit this PR for scaling bugs.",
      projectPath: "/repo",
    });
    expect(reply).toHaveValue("Audit this PR for scaling bugs.");
    expect(startTurn).not.toHaveBeenCalled();
  });

  it("keeps a skill chip in the draft it saves as a prompt", async () => {
    const body = "Use [$scaling-audit](/skills/scaling/SKILL.md) on this PR.";
    const { reply, saveSavedPrompt } = renderComposer([prompt("scaling", body)], {
      skills: [{ name: "scaling-audit", path: "/skills/scaling/SKILL.md", description: "Find quadratic work." }],
    });
    await type(reply, "/scaling");
    await waitFor(() => expect(screen.getByRole("option", { name: /\/scaling/ })).toBeInTheDocument());
    await press(reply, "Enter");
    // The chip shows as its name in the draft, not as Markdown.
    expect((reply as HTMLTextAreaElement).value).not.toContain("](");
    fireEvent.click(screen.getByRole("button", { name: /^Thread options/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Save draft as prompt…" }));
    });
    const dialog = screen.getByRole("dialog", { name: "Save as prompt" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "again" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save prompt" }));
    });
    expect(saveSavedPrompt).toHaveBeenCalledWith(expect.objectContaining({ body }));
  });

  it("selects a picked prompt's first {{field}}, and Tab steps through the rest before leaving", async () => {
    const body = "Review {{branch}} against {{base}}.";
    const { reply } = renderComposer([prompt("compare", body)]);
    await type(reply, "/compare");
    await waitFor(() => expect(screen.getByRole("option", { name: /\/compare/ })).toBeInTheDocument());
    await press(reply, "Enter");
    const input = reply as HTMLTextAreaElement;
    const selected = () => input.value.slice(input.selectionStart, input.selectionEnd);
    await waitFor(() => expect(selected()).toBe("{{branch}}"));

    // Typing over the field fills it; Tab then selects the next one.
    await type(reply, "Review main against {{base}}.");
    input.setSelectionRange("Review main".length, "Review main".length);
    let claimed = !fireEvent.keyDown(reply, { key: "Tab" });
    expect(claimed).toBe(true);
    expect(selected()).toBe("{{base}}");

    // Shift+Tab finds no field before main, so it keeps its usual meaning.
    claimed = !fireEvent.keyDown(reply, { key: "Tab", shiftKey: true });
    expect(claimed).toBe(false);
    // So does Tab once the fields are finished, even with one left.
    input.setSelectionRange(0, 0);
    expect(!fireEvent.keyDown(reply, { key: "Tab" })).toBe(false);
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
