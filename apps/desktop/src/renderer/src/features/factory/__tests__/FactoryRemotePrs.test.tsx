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
});
