import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { NavigationDirectorySummary } from "@pwragent/shared/contracts/navigation";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectPicker } from "../ProjectPicker";

afterEach(() => {
  cleanup();
  delete (window as unknown as { __pwragentHomeDir?: unknown }).__pwragentHomeDir;
});

const dirA: NavigationDirectorySummary = {
  key: "directory:/Users/me/code/PwrAgent",
  kind: "directory",
  label: "PwrAgent",
  path: "/Users/me/code/PwrAgent",
  threadKeys: [],
  needsAttentionCount: 0,
  latestUpdatedAt: 1_000,
};

const dirB: NavigationDirectorySummary = {
  key: "directory:/Users/me/code/PwrSnap",
  kind: "directory",
  label: "PwrSnap",
  path: "/Users/me/code/PwrSnap",
  threadKeys: [],
  needsAttentionCount: 0,
  latestUpdatedAt: 2_000,
};

const workspace: NavigationDirectorySummary = {
  key: "workspace:scratch",
  kind: "workspace",
  label: "Workspaces",
  path: "/Users/me/.pwragent/projects",
  threadKeys: [],
  needsAttentionCount: 0,
  latestUpdatedAt: 500,
};

const unlinked: NavigationDirectorySummary = {
  key: "unlinked",
  kind: "unlinked",
  label: "No linked directory",
  threadKeys: [],
  needsAttentionCount: 0,
};

describe("ProjectPicker", () => {
  it("reads 'Scratch' with a dashed trigger when no value is set", () => {
    render(
      <ProjectPicker
        directories={[dirA]}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );

    const trigger = screen.getByRole("button", { name: /choose a project/i });
    expect(trigger).toHaveTextContent("Scratch");
    expect(trigger.className).toContain("is-empty");
  });

  it("shows the current directory's label when a value is set", () => {
    render(
      <ProjectPicker
        value={dirA}
        directories={[dirA]}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );

    expect(
      screen.getByRole("button", { name: /project: pwragent/i }),
    ).toHaveTextContent("PwrAgent");
  });

  it("opens a popover with tracked directories sorted by latestUpdatedAt desc", () => {
    render(
      <ProjectPicker
        directories={[dirA, dirB, workspace]}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));

    const list = screen.getByRole("listbox", { name: /tracked directories/i });
    const rows = within(list).getAllByRole("option");
    // Workspace + dirB (most recent) + dirA. Workspace IS pickable
    // (kind "workspace") so it surfaces in the picker — only "unlinked"
    // is filtered out.
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("PwrSnap");
    expect(rows[1]).toHaveTextContent("PwrAgent");
    expect(rows[2]).toHaveTextContent("Scratch");
  });

  it("canonicalizes legacy Workspaces summaries to Scratch in trigger, list, and search", () => {
    render(
      <ProjectPicker
        directories={[dirA, workspace]}
        value={workspace}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Project: Scratch" });
    expect(trigger).toHaveTextContent("Scratch");
    fireEvent.click(trigger);

    const search = screen.getByPlaceholderText("Find a directory");
    fireEvent.change(search, { target: { value: "Scratch" } });

    const list = screen.getByRole("listbox", { name: /tracked directories/i });
    const rows = within(list).getAllByRole("option");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Scratch");
    expect(rows[0]).not.toHaveTextContent("Workspaces");
  });

  it("collapses the home directory to ~ in row paths", () => {
    (window as unknown as { __pwragentHomeDir?: unknown }).__pwragentHomeDir =
      "/Users/me";
    render(
      <ProjectPicker
        directories={[dirA]}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));
    const row = screen.getByRole("option", { name: /pwragent/i });
    expect(row).toHaveTextContent("~/code/PwrAgent");
    expect(row).not.toHaveTextContent("/Users/me/code/PwrAgent");
  });

  it("filters out the 'unlinked' pseudo-directory", () => {
    render(
      <ProjectPicker
        directories={[dirA, unlinked]}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));
    const list = screen.getByRole("listbox", { name: /tracked directories/i });
    const rows = within(list).getAllByRole("option");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("PwrAgent");
  });

  it.each([
    ["listing directories", [dirA, dirB], ""],
    ["showing no matches", [dirA, dirB], "zzz"],
  ])("gives the listbox only options and presentational wrappers while %s", (_case, directories, query) => {
    render(
      <ProjectPicker
        directories={directories}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));
    if (query) fireEvent.change(screen.getByPlaceholderText("Find a directory"), { target: { value: query } });
    const list = screen.getByRole("listbox", { name: /tracked directories/i });
    // axe's aria-required-children / -parent and listitem rules: a listbox
    // owns options, and an <li> between them must not claim to be a list item.
    for (const child of Array.from(list.children)) {
      expect(["presentation", "none", "option"]).toContain(child.getAttribute("role"));
    }
    for (const option of within(list).queryAllByRole("option")) {
      for (let node = option.parentElement; node && node !== list; node = node.parentElement) {
        expect(["presentation", "none"]).toContain(node.getAttribute("role"));
      }
    }
  });

  it("filters by query against label or path", () => {
    render(
      <ProjectPicker
        directories={[dirA, dirB]}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));
    const search = screen.getByPlaceholderText("Find a directory");
    fireEvent.change(search, { target: { value: "snap" } });

    const list = screen.getByRole("listbox", { name: /tracked directories/i });
    const rows = within(list).getAllByRole("option");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("PwrSnap");
  });

  it("invokes onSelect when an existing directory is clicked", () => {
    const onSelect = vi.fn();
    render(
      <ProjectPicker
        directories={[dirA]}
        onSelect={onSelect}
        onPickFromDisk={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));
    fireEvent.click(screen.getByRole("option", { name: /pwragent/i }));

    expect(onSelect).toHaveBeenCalledExactlyOnceWith(dirA);
  });

  it("invokes onPickFromDisk when 'Add directory…' is clicked", () => {
    const onPickFromDisk = vi.fn();
    render(
      <ProjectPicker
        directories={[]}
        onSelect={() => undefined}
        onPickFromDisk={onPickFromDisk}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));
    fireEvent.click(screen.getByRole("button", { name: /add directory/i }));

    expect(onPickFromDisk).toHaveBeenCalledOnce();
  });

  it("hides the local disk action when no picker callback is available", () => {
    render(
      <ProjectPicker
        directories={[dirA]}
        onSelect={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));

    expect(screen.getByRole("option", { name: /pwragent/i })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /add directory/i }),
    ).not.toBeInTheDocument();
  });

  it("disables the Add directory… row while picking is in flight", () => {
    render(
      <ProjectPicker
        directories={[]}
        picking
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));
    expect(screen.getByRole("button", { name: /picking/i })).toBeDisabled();
  });

  it("renders the inline pickError as an alert", () => {
    render(
      <ProjectPicker
        directories={[]}
        pickError="That folder isn't a git repository."
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      /isn't a git repository/i,
    );
  });

  it("shows an empty-state message when no directories match", () => {
    render(
      <ProjectPicker
        directories={[]}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));
    expect(screen.getByText(/no tracked directories yet/i)).toBeInTheDocument();
  });

  it("renders 'Scratch thread' only when onSelectNoDirectory is provided", () => {
    const { rerender } = render(
      <ProjectPicker
        directories={[dirA]}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));
    expect(
      screen.queryByRole("button", { name: /scratch thread/i }),
    ).not.toBeInTheDocument();

    rerender(
      <ProjectPicker
        directories={[dirA]}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
        onSelectNoDirectory={() => undefined}
      />,
    );
    expect(
      screen.getByRole("button", { name: /scratch thread/i }),
    ).toBeInTheDocument();
  });

  it("marks 'Scratch thread' active and invokes onSelectNoDirectory", () => {
    const onSelectNoDirectory = vi.fn();
    render(
      <ProjectPicker
        directories={[dirA]}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
        onSelectNoDirectory={onSelectNoDirectory}
      />,
    );

    // No value set → the launchpad is directory-less, so the row is active.
    fireEvent.click(screen.getByRole("button", { name: /choose a project/i }));
    const row = screen.getByRole("button", { name: /scratch thread/i });
    expect(row).toHaveAttribute("aria-pressed", "true");
    expect(row.className).toContain("is-active");

    fireEvent.click(row);
    expect(onSelectNoDirectory).toHaveBeenCalledOnce();
  });

  it("does not mark 'Scratch thread' active when a directory is selected", () => {
    render(
      <ProjectPicker
        value={dirA}
        directories={[dirA]}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
        onSelectNoDirectory={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /project: pwragent/i }));
    expect(
      screen.getByRole("button", { name: /scratch thread/i }),
    ).toHaveAttribute("aria-pressed", "false");
  });

  it("closes the popover when Escape is pressed, and returns focus to its button", () => {
    render(
      <ProjectPicker
        directories={[dirA]}
        onSelect={() => undefined}
        onPickFromDisk={() => undefined}
      />,
    );

    const trigger = screen.getByRole("button", { name: /choose a project/i });
    fireEvent.click(trigger);
    expect(
      screen.getByRole("listbox", { name: /tracked directories/i }),
    ).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Find a directory")).toHaveFocus();

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(
      screen.queryByRole("listbox", { name: /tracked directories/i }),
    ).not.toBeInTheDocument();
    // The search field that held focus is gone; focus was left on <body>.
    expect(trigger).toHaveFocus();
  });
});

describe("ProjectPicker onOpenChange", () => {
  // The rail holds itself open on one flag that every portaled menu sets.
  // A picker that reported false before it ever opened cleared another
  // menu's hold, and one unmounted while open never released its own.
  it("reports open and close in pairs, including an unmount while open", () => {
    const onOpenChange = vi.fn();
    const view = render(
      <ProjectPicker directories={[dirA, dirB]} onSelect={() => undefined} onOpenChange={onOpenChange} />,
    );
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Choose a project" }));
    expect(onOpenChange.mock.calls).toEqual([[true]]);
    view.unmount();
    expect(onOpenChange.mock.calls).toEqual([[true], [false]]);
  });
});
