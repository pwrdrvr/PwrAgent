import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ReadProjectForgeLinksResponse } from "@pwragent/shared/contracts/project-forge-links";
import type { NavigationDirectoryView } from "../../../lib/navigation-loaded-rows";
import { ProjectHeaderCard, type ProjectHeaderCardOptions } from "../ProjectHeaderCard";

/**
 * A local project's card links its forge pages: the repository the operator
 * pushes to and, for a fork, the upstream its pull requests go to. The card
 * names the project by key; main answers from the checkout it listed.
 */

const directory = {
  key: "directory:/repo",
  label: "app",
  path: "/repo",
  kind: "directory",
} as unknown as NavigationDirectoryView;

const response: ReadProjectForgeLinksResponse = {
  status: "ready",
  links: [
    {
      provider: "github", host: "github.com", nameWithOwner: "alice/app",
      url: "https://github.com/alice/app", role: "fork", canPush: true,
    },
    {
      provider: "github", host: "github.com", nameWithOwner: "acme/app",
      url: "https://github.com/acme/app", role: "upstream",
    },
  ],
};

function options(patch: Partial<ProjectHeaderCardOptions> = {}): ProjectHeaderCardOptions {
  return { localLabel: "This Mac", onStartLocal: vi.fn(), peers: [], threads: [], ...patch };
}

afterEach(() => {
  delete (window as Window & { pwragent?: unknown }).pwragent;
});

it("links a fork and its upstream, and opens the one clicked", async () => {
  const read = vi.fn(async () => response);
  (window as Window & { pwragent?: unknown }).pwragent = { readProjectForgeLinks: read };
  const onOpenForgeLink = vi.fn();
  const onDone = vi.fn();
  render(<ProjectHeaderCard directory={directory} options={options({ onOpenForgeLink })} onDone={onDone} />);
  await act(async () => undefined);

  expect(read).toHaveBeenCalledWith({ directoryKey: "directory:/repo" });
  expect(screen.getByText("On GitHub")).toBeInTheDocument();
  expect(screen.getByText("Your fork")).toBeInTheDocument();
  expect(screen.getByText("Upstream")).toBeInTheDocument();
  fireEvent.click(screen.getByText("acme/app"));
  expect(onOpenForgeLink).toHaveBeenCalledWith("https://github.com/acme/app");
  expect(onDone).toHaveBeenCalled();
});

it("reads nothing in a window that fronts another machine", async () => {
  const read = vi.fn(async () => response);
  (window as Window & { pwragent?: unknown }).pwragent = { readProjectForgeLinks: read };
  render(
    <ProjectHeaderCard
      directory={{ ...directory, key: "directory:/other" } as NavigationDirectoryView}
      options={options({ remoteMachineLabel: "Build Box" })}
      onDone={vi.fn()}
    />,
  );
  await act(async () => undefined);
  expect(read).not.toHaveBeenCalled();
  expect(screen.queryByText("On GitHub")).not.toBeInTheDocument();
});

it("reports its new height once when links arrive after it is shown", async () => {
  let answer: (value: ReadProjectForgeLinksResponse) => void = () => undefined;
  (window as Window & { pwragent?: unknown }).pwragent = {
    readProjectForgeLinks: () => new Promise<ReadProjectForgeLinksResponse>((resolve) => { answer = resolve; }),
  };
  const onContentResize = vi.fn();
  const view = render(
    <ProjectHeaderCard
      directory={{ ...directory, key: "directory:/resized" } as NavigationDirectoryView}
      options={options({ onOpenForgeLink: vi.fn() })}
      onDone={vi.fn()}
      onContentResize={onContentResize}
    />,
  );
  expect(onContentResize).not.toHaveBeenCalled();
  await act(async () => answer(response));
  expect(screen.getByText("On GitHub")).toBeInTheDocument();
  expect(onContentResize).toHaveBeenCalledTimes(1);
  view.rerender(
    <ProjectHeaderCard
      directory={{ ...directory, key: "directory:/resized" } as NavigationDirectoryView}
      options={options({ onOpenForgeLink: vi.fn() })}
      onDone={vi.fn()}
      onContentResize={onContentResize}
    />,
  );
  expect(onContentResize).toHaveBeenCalledTimes(1);
});
