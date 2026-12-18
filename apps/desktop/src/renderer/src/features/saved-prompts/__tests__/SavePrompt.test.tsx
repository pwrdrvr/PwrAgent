import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SavedPrompt, SavedPromptSaveRequest } from "@pwragent/shared/saved-prompts";
import { pressEscape, tabEscapes } from "../../../test/tab-walk";
import { SavePromptButton, SavePromptHost, suggestSavedPromptName } from "../SavePrompt";

const APP_CSS = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../styles/app.css"),
  "utf8",
);

const TEXT = "Use [$pwragent-scaling-audit](/skills/a/SKILL.md) and [$model-based-bug-hunt](/skills/b/SKILL.md) to fix it.";

function renderHost(existing: SavedPrompt[] = [], withProject = true) {
  const project = withProject ? { label: "repo", path: "/repo" } : undefined;
  const listSavedPrompts = vi.fn(async () => ({ prompts: existing }));
  const saveSavedPrompt = vi.fn(async (request: SavedPromptSaveRequest): Promise<SavedPrompt> => ({
    id: "personal:/prompts/x.md",
    name: request.name,
    body: request.body,
    source: "personal",
    filePath: "/prompts/x.md",
  }));
  render(
    <SavePromptHost desktopApi={{ listSavedPrompts, saveSavedPrompt }} project={project}>
      <SavePromptButton text={TEXT} />
    </SavePromptHost>,
  );
  return { listSavedPrompts, saveSavedPrompt };
}

async function openDialog() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save as prompt" }));
  });
  return screen.getByRole("dialog", { name: "Save as prompt" });
}

describe("Save as prompt", () => {
  afterEach(() => {
    cleanup();
  });

  it("names a prompt from its first words, skipping chip syntax", () => {
    expect(suggestSavedPromptName(TEXT)).toBe("use-pwragent-scaling-audit-and-model-based-bug-hunt");
    expect(suggestSavedPromptName("!!!")).toBe("prompt");
  });

  it("saves the message's text for this project by default", async () => {
    const { saveSavedPrompt } = renderHost();
    await openDialog();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Scaling Hunt" } });
    expect(screen.getByText("Type /scaling-hunt in the composer, or / then → to browse your prompts.")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save prompt" }));
    });
    expect(saveSavedPrompt).toHaveBeenCalledWith({ name: "scaling-hunt", body: TEXT, projectPath: "/repo" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("replaces the prompt this scope already has under that name", async () => {
    const existing: SavedPrompt = {
      id: "personal:/prompts/hunt.md",
      name: "hunt",
      body: "old",
      source: "personal",
      projectPath: "/repo",
      filePath: "/prompts/hunt.md",
    };
    const { saveSavedPrompt } = renderHost([existing]);
    await openDialog();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "hunt" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Replace prompt" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Replace prompt" }));
    });
    expect(saveSavedPrompt).toHaveBeenCalledWith(expect.objectContaining({ id: existing.id, name: "hunt" }));
  });

  it("keeps Save off until it knows which prompts the name could replace", async () => {
    let finishListing: (value: { prompts: SavedPrompt[] }) => void = () => undefined;
    const listSavedPrompts = vi.fn(() => new Promise<{ prompts: SavedPrompt[] }>((resolve) => { finishListing = resolve; }));
    const saveSavedPrompt = vi.fn(async (request: SavedPromptSaveRequest): Promise<SavedPrompt> => ({
      id: "personal:/prompts/x.md", name: request.name, body: request.body, source: "personal", filePath: "/prompts/x.md",
    }));
    render(
      <SavePromptHost desktopApi={{ listSavedPrompts, saveSavedPrompt }} project={{ label: "repo", path: "/repo" }}>
        <SavePromptButton text={TEXT} />
      </SavePromptHost>,
    );
    await openDialog();
    expect(screen.getByRole("button", { name: "Save prompt" })).toBeDisabled();
    await act(async () => {
      finishListing({ prompts: [] });
    });
    expect(screen.getByRole("button", { name: "Save prompt" })).toBeEnabled();
  });

  it("replaces a hand-edited prompt whose project path ends in a separator", async () => {
    const existing: SavedPrompt = {
      id: "personal:/prompts/hunt.md",
      name: "hunt",
      body: "old",
      source: "personal",
      projectPath: "/repo/",
      filePath: "/prompts/hunt.md",
    };
    renderHost([existing]);
    await openDialog();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "hunt" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Replace prompt" })).toBeInTheDocument());
  });

  it("offers only All projects for a thread without a project", async () => {
    const { saveSavedPrompt } = renderHost([], false);
    await openDialog();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save prompt" }));
    });
    expect(saveSavedPrompt).toHaveBeenCalledWith({ name: "use-pwragent-scaling-audit-and-model-based-bug-hunt", body: TEXT });
  });

  it("declares variables from the body's fields and saves them with the prompt", async () => {
    const { saveSavedPrompt } = renderHost();
    await openDialog();
    fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), {
      target: { value: "Resolve {{risk}} conflicts on {{ branch }} in {{repo.name}}." },
    });
    expect(screen.queryByRole("button", { name: "Declare {{repo.name}}" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Declare {{risk}}" }));
    fireEvent.click(screen.getByRole("button", { name: "Declare {{branch}}" }));
    fireEvent.change(screen.getByRole("textbox", { name: "risk description" }), { target: { value: "Conflict severity" } });
    fireEvent.change(screen.getByRole("textbox", { name: "risk choices" }), { target: { value: "low, high" } });
    fireEvent.click(screen.getByRole("combobox", { name: "risk default" }));
    fireEvent.click(screen.getByRole("option", { name: "high" }));
    fireEvent.click(screen.getByRole("switch", { name: "branch required" }));

    const rendered = screen.getByLabelText("Rendered prompt");
    expect(rendered).toHaveTextContent("Resolve high conflicts on");
    expect(screen.getByText("Missing required variables: repo.name")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Test value for repo.name" }), { target: { value: "demo" } });
    expect(screen.getByText("Renders. Unset and optional: branch.")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Test value for branch" }), { target: { value: "main" } });
    expect(rendered).toHaveTextContent("Resolve high conflicts on main in demo.");
    expect(screen.getByText("Renders with every variable set.")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save prompt" }));
    });
    expect(saveSavedPrompt).toHaveBeenCalledWith({
      name: "use-pwragent-scaling-audit-and-model-based-bug-hunt",
      body: "Resolve {{risk}} conflicts on {{ branch }} in {{repo.name}}.",
      projectPath: "/repo",
      variables: [
        { name: "risk", required: true, description: "Conflict severity", default: "high", enum: ["low", "high"] },
        { name: "branch", required: false },
      ],
    });
  });

  it("refuses variables saving would refuse", async () => {
    renderHost();
    await openDialog();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save prompt" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
    fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Variable 1 name" }), { target: { value: "tier" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Variable 2 name" }), { target: { value: "tier" } });
    expect(screen.getByRole("button", { name: "Save prompt" })).toBeDisabled();
    expect(screen.queryByLabelText("Rendered prompt")).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Remove tier" })[1]);
    expect(screen.getByRole("button", { name: "Save prompt" })).toBeEnabled();
  });

  it("traps Tab and closes on Escape", async () => {
    renderHost();
    const dialog = await openDialog();
    expect(tabEscapes(dialog)).toEqual({ forward: [], backward: [] });
    act(() => {
      pressEscape();
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows no button where saving is unavailable", () => {
    render(
      <SavePromptHost>
        <SavePromptButton text={TEXT} />
      </SavePromptHost>,
    );
    expect(screen.queryByRole("button", { name: "Save as prompt" })).not.toBeInTheDocument();
  });

  // The button borrows the copy control's chrome, and
  // `.transcript-copy-button::before` paints the copy glyph as a mask. A
  // button that draws its own icon must switch that mask off, or it shows
  // two glyphs: copy and bookmark side by side in one 26px box. Both rules are
  // one class plus a pseudo-element, so the opt-out wins only by coming later.
  it("draws only its bookmark, not the copy control's glyph", () => {
    renderHost();
    const button = screen.getByRole("button", { name: "Save as prompt" });
    expect(button.querySelectorAll("svg")).toHaveLength(1);
    expect(button).toHaveClass("transcript-copy-button");
    const copyMask = APP_CSS.search(/(?:^|\n)\.transcript-copy-button::before\s*\{/);
    expect(copyMask).toBeGreaterThanOrEqual(0);
    const suppressed = [...button.classList].some((name) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
      const optOut = APP_CSS.search(
        new RegExp(`(?:^|\\n)\\.${escaped}::before\\s*\\{\\s*content:\\s*none;`),
      );
      return optOut > copyMask;
    });
    expect(suppressed).toBe(true);
  });
});
