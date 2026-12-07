import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  SavedPrompt,
  SavedPromptDeleteRequest,
  SavedPromptSaveRequest,
  SavedPromptsListRequest,
} from "@pwragent/shared/saved-prompts";
import { SavedPromptsSettings } from "../SavedPromptsSettings";

function prompt(name: string, fields: Partial<SavedPrompt> = {}): SavedPrompt {
  const source = fields.source ?? "personal";
  return {
    id: `${source}:/prompts/${name}.md`,
    name,
    body: `Body of ${name}.`,
    source,
    filePath: `/prompts/${name}.md`,
    ...fields,
  };
}

function renderSettings(initial: SavedPrompt[]) {
  let prompts = initial;
  const listSavedPrompts = vi.fn(async (_request: SavedPromptsListRequest) => ({ prompts }));
  const saveSavedPrompt = vi.fn(async (request: SavedPromptSaveRequest): Promise<SavedPrompt> => {
    const saved = prompt(request.name, { body: request.body, projectPath: request.projectPath, description: request.description });
    prompts = [...prompts.filter((each) => each.id !== request.id), saved];
    return saved;
  });
  const deleteSavedPrompt = vi.fn(async (request: SavedPromptDeleteRequest) => {
    prompts = prompts.filter((each) => each.id !== request.id);
  });
  render(<SavedPromptsSettings desktopApi={{ listSavedPrompts, saveSavedPrompt, deleteSavedPrompt }} />);
  return { deleteSavedPrompt, listSavedPrompts, saveSavedPrompt };
}

describe("Settings › Saved Prompts", () => {
  afterEach(() => {
    cleanup();
  });

  it("groups prompts by where they are offered and leaves repository prompts read-only", async () => {
    const { listSavedPrompts } = renderSettings([
      prompt("review"),
      prompt("audit", { projectPath: "/src/app" }),
      prompt("release", { source: "repository", projectPath: "/src/app" }),
    ]);
    await waitFor(() => expect(screen.getByText("/review")).toBeInTheDocument());
    expect(listSavedPrompts).toHaveBeenCalledWith({ allProjects: true, repositoryProjectPaths: [] });
    expect(screen.getByRole("button", { name: "Edit /review" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete /audit" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit /release" })).not.toBeInTheDocument();
    expect(screen.getByText("Edit in the repository")).toBeInTheDocument();
  });

  it("renames and re-scopes a prompt in place", async () => {
    const { saveSavedPrompt } = renderSettings([prompt("audit", { projectPath: "/src/app" })]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit /audit" })).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Edit /audit" }));
    });
    const dialog = screen.getByRole("dialog", { name: "Edit /audit" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "Deep Audit" } });
    fireEvent.click(within(dialog).getByRole("combobox", { name: "Offer in" }));
    fireEvent.click(screen.getByRole("option", { name: "All projects" }));
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    });
    expect(saveSavedPrompt).toHaveBeenCalledWith({
      id: "personal:/prompts/audit.md",
      name: "deep-audit",
      body: "Body of audit.",
    });
    await waitFor(() => expect(screen.getByText("/deep-audit")).toBeInTheDocument());
    expect(screen.queryByText("/audit")).not.toBeInTheDocument();
  });

  it("deletes a prompt after confirming", async () => {
    const { deleteSavedPrompt } = renderSettings([prompt("review"), prompt("ship")]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete /ship" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Delete /ship" }));
    const dialog = screen.getByRole("dialog", { name: "Delete /ship?" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete Prompt" }));
    });
    expect(deleteSavedPrompt).toHaveBeenCalledWith({ id: "personal:/prompts/ship.md" });
    await waitFor(() => expect(screen.queryByText("/ship")).not.toBeInTheDocument());
    expect(screen.getByText("/review")).toBeInTheDocument();
  });

  async function deleteByKeyboardPath(name: string) {
    const button = screen.getByRole("button", { name: `Delete /${name}` });
    button.focus();
    fireEvent.click(button);
    const dialog = screen.getByRole("dialog", { name: `Delete /${name}?` });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete Prompt" }));
    });
    await waitFor(() => expect(screen.queryByText(`/${name}`)).not.toBeInTheDocument());
  }

  it("moves focus to the next prompt's row after a delete, or the one before for the last", async () => {
    renderSettings([prompt("audit"), prompt("review"), prompt("ship")]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete /review" })).toBeInTheDocument());
    await deleteByKeyboardPath("review");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit /ship" }));
    await deleteByKeyboardPath("ship");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit /audit" }));
  });

  it("keeps focus in the pane after deleting the only prompt", async () => {
    renderSettings([prompt("audit")]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete /audit" })).toBeInTheDocument());
    await deleteByKeyboardPath("audit");
    expect(await screen.findByText("No saved prompts")).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Saved prompts" }));
  });

  it("moves focus to the renamed prompt's row", async () => {
    renderSettings([prompt("audit"), prompt("ship")]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit /audit" })).toBeInTheDocument());
    const edit = screen.getByRole("button", { name: "Edit /audit" });
    edit.focus();
    await act(async () => {
      fireEvent.click(edit);
    });
    const dialog = screen.getByRole("dialog", { name: "Edit /audit" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), { target: { value: "deep-audit" } });
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeEnabled());
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit /deep-audit" })));
  });

  it("says where prompts come from when there are none", async () => {
    renderSettings([]);
    expect(await screen.findByText("No saved prompts")).toBeInTheDocument();
  });
});
