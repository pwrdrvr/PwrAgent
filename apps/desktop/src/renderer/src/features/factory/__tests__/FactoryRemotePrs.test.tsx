import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryRemotePullRequest } from "@pwragent/shared/factory-projection";
import { FactoryRemotePrsSheet, type FactoryRemotePrProject } from "../FactoryRemotePrs";

afterEach(() => {
  cleanup();
});

function remote(number: number, category: FactoryRemotePullRequest["category"], author: string): FactoryRemotePullRequest {
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/pwrdrvr/PwrAgnt/pull/${number}`,
    draft: number % 2 === 0,
    author,
    category,
    updatedAt: Date.now() - 3 * 60 * 60_000,
  };
}

const project: FactoryRemotePrProject = {
  key: "directory:/work/PwrAgnt",
  label: "PwrAgnt",
  repository: "pwrdrvr/PwrAgnt",
  repositoryId: "R_pwragnt",
  prImport: "linked",
  remote: [
    remote(11, "viewer_authored", "huntharo"),
    remote(12, "viewer_authored", "huntharo"),
    remote(13, "bot", "dependabot[bot]"),
    remote(14, "other_author", "teammate"),
  ],
};

describe("FactoryRemotePrsSheet", () => {
  it("opens on the operator's own PRs, counts each author group, and imports all of mine in one step", async () => {
    const onImport = vi.fn(async () => undefined);
    render(<FactoryRemotePrsSheet projects={[project]} onImport={onImport} onClose={() => {}} />);
    const sheet = screen.getByTestId("factory-remote-prs");
    const author = within(sheet).getByRole("group", { name: "Author" });
    expect(within(author).getAllByRole("button").map((button) => button.textContent)).toEqual(["Mine 2", "Others 1", "Bots 1", "All 4"]);
    expect(within(sheet).getAllByTestId("factory-remote-pr").map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^#11PR 11You · updated 3h ago/),
      expect.stringMatching(/^#12PR 12You · Draft · updated 3h ago/),
    ]);
    await act(async () => { fireEvent.click(within(sheet).getByTestId("factory-remote-prs-import-mine")); });
    expect(onImport).toHaveBeenCalledWith(project.key, [project.remote[0], project.remote[1]], "R_pwragnt");
    expect(within(sheet).getAllByText("In Factory")).toHaveLength(2);
    expect(within(sheet).queryByTestId("factory-remote-prs-import-mine")).toBeNull();
  });

  it("keeps the row importable and says why when the owner refuses an import", async () => {
    const onImport = vi.fn(async () => { throw new Error("Factory Autopilot requires the active owner lease."); });
    render(<FactoryRemotePrsSheet projects={[project]} onImport={onImport} onClose={() => {}} />);
    const sheet = screen.getByTestId("factory-remote-prs");
    fireEvent.click(within(sheet).getByRole("button", { name: "Bots 1" }));
    await act(async () => { fireEvent.click(within(sheet).getByRole("button", { name: "Import #13 PR 13" })); });
    expect(within(sheet).getByRole("alert")).toHaveTextContent("Factory Autopilot requires the active owner lease.");
    expect(within(sheet).getByRole("button", { name: "Import #13 PR 13" })).not.toHaveAttribute("aria-disabled");
  });

  it("browses without import controls when no Factory owner is available", () => {
    render(<FactoryRemotePrsSheet projects={[project]} onClose={() => {}} />);
    const sheet = screen.getByTestId("factory-remote-prs");
    expect(within(sheet).queryByTestId("factory-remote-pr-import")).toBeNull();
    expect(within(sheet).queryByRole("radiogroup")).toBeNull();
    expect(within(sheet).getAllByTestId("factory-remote-pr")).toHaveLength(2);
  });

  it("switches to All when a text search finds PRs outside Mine and never contradicts the found count on an empty tab", async () => {
    const search = vi.fn(async () => ({
      projectKey: project.key,
      repository: { id: "R_pwragnt", owner: "pwrdrvr", name: "PwrAgnt", repositoryKey: "github.com/pwrdrvr/pwragnt" },
      pullRequests: [remote(44, "other_author", "teammate")],
      truncated: false,
    }));
    render(<FactoryRemotePrsSheet projects={[project]} search={search} onClose={() => {}} />);
    const sheet = screen.getByTestId("factory-remote-prs");
    fireEvent.change(within(sheet).getByTestId("factory-remote-prs-query"), { target: { value: "teammate fix" } });
    await act(async () => { fireEvent.click(within(sheet).getByRole("button", { name: "Find" })); });
    expect(within(sheet).getByText("1 found in pwrdrvr/PwrAgnt")).toBeVisible();
    expect(within(sheet).getAllByTestId("factory-remote-pr")).toHaveLength(1);
    expect(within(sheet).getByRole("button", { name: "All 1" })).toHaveAttribute("aria-pressed", "true");

    // Switching back to an empty filter tab qualifies the empty state by tab instead of contradicting "1 found".
    fireEvent.click(within(sheet).getByRole("button", { name: "Mine 0" }));
    expect(within(sheet).getByText("No mine pull requests match “teammate fix”.")).toBeVisible();
  });

  it("resets stale search results and repositoryId when the selected project leaves scope", async () => {
    const secondProject: FactoryRemotePrProject = {
      key: "directory:/work/Docs",
      label: "Docs",
      repository: "pwrdrvr/docs",
      repositoryId: "R_docs",
      prImport: "linked",
      remote: [remote(99, "viewer_authored", "huntharo")],
    };
    const search = vi.fn(async () => ({
      projectKey: project.key,
      repository: { id: "R_pwragnt_search", owner: "pwrdrvr", name: "PwrAgnt", repositoryKey: "github.com/pwrdrvr/pwragnt" },
      pullRequests: [remote(55, "viewer_authored", "huntharo")],
      truncated: false,
    }));
    const onImport = vi.fn(async () => undefined);
    const { rerender } = render(
      <FactoryRemotePrsSheet projects={[project, secondProject]} initialProjectKey={project.key} search={search} onImport={onImport} onClose={() => {}} />,
    );
    const sheet = screen.getByTestId("factory-remote-prs");
    fireEvent.change(within(sheet).getByTestId("factory-remote-prs-query"), { target: { value: "55" } });
    await act(async () => { fireEvent.click(within(sheet).getByRole("button", { name: "Find" })); });
    expect(within(sheet).getByText("PR 55")).toBeVisible();

    // Remove the selected project from scope while the sheet stays open.
    rerender(
      <FactoryRemotePrsSheet projects={[secondProject]} initialProjectKey={project.key} search={search} onImport={onImport} onClose={() => {}} />,
    );
    expect(within(sheet).queryByText("PR 55")).toBeNull();
    expect(within(sheet).getByText("PR 99")).toBeVisible();
    expect(within(sheet).getByTestId("factory-remote-prs-query")).toHaveValue("");
    await act(async () => { fireEvent.click(within(sheet).getByRole("button", { name: "Import #99 PR 99" })); });
    expect(onImport).toHaveBeenCalledWith(secondProject.key, [secondProject.remote[0]], "R_docs");
  });

  it("marks succeeded PRs as In Factory and shows the error when bulk import fails partially", async () => {
    const onImport = vi.fn(async () => ({
      importedNumbers: [11],
      error: "Imported 1 of 2: GitHub rate limited.",
    }));
    render(<FactoryRemotePrsSheet projects={[project]} onImport={onImport} onClose={() => {}} />);
    const sheet = screen.getByTestId("factory-remote-prs");
    await act(async () => { fireEvent.click(within(sheet).getByTestId("factory-remote-prs-import-mine")); });
    expect(within(sheet).getAllByText("In Factory")).toHaveLength(1);
    expect(within(sheet).getByRole("button", { name: "Import #12 PR 12" })).toBeVisible();
    expect(within(sheet).getByRole("alert")).toHaveTextContent("Imported 1 of 2: GitHub rate limited.");
  });
});
