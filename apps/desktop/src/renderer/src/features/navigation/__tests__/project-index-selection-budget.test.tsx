import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { Sidebar } from "../Sidebar";

it("marks every selected project without rescanning the selection for each index entry or header", () => {
  const directories = Array.from({ length: 64 }, (_, i) => ({
    key: `directory:/repo-${i}`, label: `Repo ${i}`, path: `/repo-${i}`, kind: "directory" as const,
    pinnedRank: String(i + 1),
  }));
  const selected = directories.slice(-16).map(({ key }) => key);
  let reads = 0;
  const keys = new Proxy(selected, {
    get(target, property, receiver) {
      if (typeof property === "string" && /^\d+$/.test(property)) reads++;
      return Reflect.get(target, property, receiver);
    },
  });
  const view = render(<Sidebar
    backends={[]}
    browseMode="directories"
    directories={directories}
    loading={false}
    selectedThreadDirectoryKeys={keys}
    threads={[]}
    onBrowseModeChange={() => undefined}
    onCreateThread={async () => undefined}
    onOpenLaunchpad={async () => undefined}
    onSelectThread={() => undefined}
    onSetSubthreadsCollapsed={async () => undefined}
    onSetDirectoryThreadsCollapsed={async () => undefined}
    onProjectIndexHiddenChange={() => undefined}
    onProjectIndexWidthChange={() => undefined}
  />);
  try {
    const marked = view.container.querySelectorAll<HTMLElement>(".project-index__item.is-selected");
    expect(Array.from(marked, (item) => item.dataset.projectKey)).toEqual(selected);
    // Allow two passes per surface, independent of the number of projects.
    expect(reads).toBeLessThanOrEqual(4 * selected.length);
  } finally {
    view.unmount();
  }
});
