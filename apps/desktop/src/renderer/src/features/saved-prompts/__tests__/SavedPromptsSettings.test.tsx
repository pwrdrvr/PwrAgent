import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  SavedPrompt,
  SavedPromptDeleteRequest,
  SavedPromptSaveRequest,
  SavedPromptsListRequest,
} from "@pwragent/shared/saved-prompts";
import { factoryPrompts } from "@pwragent/shared/factory-prompts";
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
    const saved = prompt(request.name, {
      body: request.body,
      projectPath: request.projectPath,
      description: request.description,
      variables: request.variables,
    });
    prompts = [...prompts.filter((each) => each.id !== request.id && each.id !== request.replace?.id), saved];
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

  it("submits both revisions in one save when renaming over another prompt", async () => {
    const a = prompt("audit", { version: "a".repeat(64) });
    const b = prompt("ship", { version: "b".repeat(64) });
    const { saveSavedPrompt, deleteSavedPrompt } = renderSettings([a, b]);
    const edit = await screen.findByRole("button", { name: "Edit /audit" });
    await act(async () => { fireEvent.click(edit); });
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "ship" } });
    await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Save changes" })); });
    expect(saveSavedPrompt).toHaveBeenCalledWith({
      id: a.id, expectedVersion: a.version, name: "ship", body: a.body, replace: { id: b.id, expectedVersion: b.version },
    });
    expect(deleteSavedPrompt).not.toHaveBeenCalled();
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

  it("shows stock prompts before personal prompts load, offering Customize only once they have", async () => {
    let finish: (value: { prompts: SavedPrompt[] }) => void = () => undefined;
    const listSavedPrompts = vi.fn(() => new Promise<{ prompts: SavedPrompt[] }>((resolve) => {
      finish = resolve;
    }));
    const saveSavedPrompt = vi.fn();
    render(<SavedPromptsSettings desktopApi={{ listSavedPrompts, saveSavedPrompt }} />);
    const stock = screen.getByRole("region", { name: "Stock prompts" });
    for (const each of factoryPrompts) {
      expect(within(stock).getByRole("button", { name: `Preview stock /${each.name}` })).toBeInTheDocument();
    }
    expect(within(stock).queryByRole("button", { name: /^Customize / })).not.toBeInTheDocument();

    await act(async () => {
      finish({ prompts: [prompt("merge-judge")] });
    });
    expect(within(stock).getByRole("button", { name: "Customize /merge-resolve" })).toBeInTheDocument();
    expect(within(stock).getByRole("button", { name: "Edit your /merge-judge" })).toBeInTheDocument();
  });

  it("lists every stock prompt and lets only a global personal prompt replace one", async () => {
    renderSettings([
      prompt("merge-resolve", { source: "repository", projectPath: "/src/app" }),
      prompt("merge-judge", { projectPath: "/src/app" }),
      prompt("merge-verify"),
    ]);
    const stock = screen.getByRole("region", { name: "Stock prompts" });
    // Stock previews render before the personal list determines overrides.
    expect(await within(stock).findByRole("button", { name: "Edit your /merge-verify" })).toBeInTheDocument();
    for (const each of factoryPrompts) {
      expect(within(stock).getByRole("button", { name: `Preview stock /${each.name}` })).toBeInTheDocument();
    }
    // A repository's file and a one-project prompt keep their own rows.
    expect(within(stock).getByRole("button", { name: "Customize /merge-resolve" })).toBeInTheDocument();
    expect(within(stock).getByRole("button", { name: "Customize /merge-judge" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit /merge-judge" })).toBeInTheDocument();
    // A global personal prompt is the stock row's override, listed once.
    expect(within(stock).getByRole("button", { name: "Restore stock /merge-verify" })).toBeInTheDocument();
    expect(within(stock).getAllByText("Customized")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Edit /merge-verify" })).not.toBeInTheDocument();
  });

  it("customizes a stock prompt as a personal prompt offered everywhere", async () => {
    const { saveSavedPrompt } = renderSettings([prompt("merge-classify", { projectPath: "/src/app" })]);
    const stockPrompt = factoryPrompts.find((each) => each.name === "merge-resolve")!;
    const customize = await screen.findByRole("button", { name: "Customize /merge-resolve" });
    await act(async () => {
      fireEvent.click(customize);
    });
    const dialog = screen.getByRole("dialog", { name: "Customize /merge-resolve" });
    expect(within(dialog).getByRole("textbox", { name: "Name" })).toHaveAttribute("readonly");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save override" })).toBeEnabled());
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save override" }));
    });
    expect(saveSavedPrompt).toHaveBeenCalledWith({
      name: "merge-resolve",
      body: stockPrompt.body,
      expectedVersion: "new",
      ...(stockPrompt.variables.length ? { variables: stockPrompt.variables } : {}),
      ...(stockPrompt.description ? { description: stockPrompt.description } : {}),
    });
    const stock = screen.getByRole("region", { name: "Stock prompts" });
    await waitFor(() => expect(within(stock).getByRole("button", { name: "Restore stock /merge-resolve" })).toBeInTheDocument());
    // Focus stays on the button that opened the dialog, now offering your version.
    expect(document.activeElement).toBe(within(stock).getByRole("button", { name: "Edit your /merge-resolve" }));
  });

  it("does not overwrite an override created between opening settings and customizing stock", async () => {
    const { listSavedPrompts, saveSavedPrompt } = renderSettings([]);
    const customize = await screen.findByRole("button", { name: "Customize /merge-judge" });
    listSavedPrompts.mockResolvedValueOnce({ prompts: [prompt("merge-judge", { version: "a".repeat(64) })] });
    await act(async () => { fireEvent.click(customize); });
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole("alert")).toHaveTextContent("already customized");
    expect(dialog.getByRole("button", { name: "Save override" })).toBeDisabled();
    expect(saveSavedPrompt).not.toHaveBeenCalled();
  });

  it("restores the stock prompt by deleting your version", async () => {
    const { deleteSavedPrompt } = renderSettings([prompt("merge-judge")]);
    const restore = await screen.findByRole("button", { name: "Restore stock /merge-judge" });
    fireEvent.click(restore);
    const dialog = screen.getByRole("dialog", { name: "Restore stock /merge-judge?" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Restore Stock" }));
    });
    expect(deleteSavedPrompt).toHaveBeenCalledWith({ id: "personal:/prompts/merge-judge.md" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Customize /merge-judge" })).toBeInTheDocument());
    expect(screen.queryByText("Customized")).not.toBeInTheDocument();
  });

  it("previews a stock prompt with test values", async () => {
    renderSettings([]);
    const stockPrompt = factoryPrompts.find((each) => each.variables.length > 0)!;
    const preview = await screen.findByRole("button", { name: `Preview stock /${stockPrompt.name}` });
    await act(async () => {
      fireEvent.click(preview);
    });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByLabelText("Rendered prompt")).toBeInTheDocument();
    for (const variable of stockPrompt.variables) {
      expect(within(dialog).getByLabelText(`Test value for ${variable.name}`)).toBeInTheDocument();
    }
  });

  it("says where prompts come from when there are none", async () => {
    renderSettings([]);
    expect(await screen.findByText("No saved prompts")).toBeInTheDocument();
  });
});
