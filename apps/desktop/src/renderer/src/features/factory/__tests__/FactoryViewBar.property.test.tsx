import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it } from "vitest";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { FactoryViewBar } from "../FactoryViewBar";

/*
 * The promises the Factory project picker makes, replayed through the real
 * FactoryViewBar:
 *
 *   - Each untracked repository is offered once, with its checkout count, and
 *     a repository a tracked project reads is not offered again.
 *   - Ticking an offered repository tracks its clone over a linked worktree,
 *     then its shortest path.
 *   - A tracked row shows a count only once its project was read; otherwise it
 *     says why there is none (failed, loading, or not loaded).
 *   - Tracked rows can be told apart: no two show the same text.
 *   - With the menu closed, the picker does no per-project sorting.
 */

const REPOSITORIES = [
  { owner: "northwind", name: "web" },
  { owner: "acme", name: "web" },
  { owner: "pwrdrvr", name: "PwrAgnt" },
] as const;

interface Checkout {
  key: string;
  repository: number;
  path: string;
  linkedWorktree: boolean;
  tracked: boolean;
}

type Read = { kind: "count"; count: number } | { kind: "failed" } | { kind: "failedWithStaleCount"; count: number };

interface Model {
  checkouts: Checkout[];
  reads: Map<string, Read>;
  busy: boolean;
  selected: Set<string> | "all";
}

type Command =
  | { kind: "add"; repository: number; parent: string; folder: string; linkedWorktree: boolean; tracked: boolean }
  | { kind: "remove"; index: number }
  | { kind: "trackOffered"; repository: number }
  | { kind: "read"; index: number; read: Read | undefined }
  | { kind: "busy"; busy: boolean }
  | { kind: "selectOnly"; index: number }
  | { kind: "selectAll" }
  | { kind: "reorder" };

const readArb: fc.Arbitrary<Read | undefined> = fc.oneof(
  fc.constant(undefined),
  fc.record({ kind: fc.constant("count" as const), count: fc.integer({ min: 0, max: 30 }) }),
  fc.constant({ kind: "failed" as const }),
  fc.record({ kind: fc.constant("failedWithStaleCount" as const), count: fc.integer({ min: 0, max: 30 }) }),
);

// Folder names come from a tiny alphabet so checkouts collide on their last
// folders, the way `~/src/x/PwrAgnt` and `~/wt/x/PwrAgnt` do.
const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant("add" as const),
    repository: fc.integer({ min: 0, max: REPOSITORIES.length - 1 }),
    parent: fc.constantFrom("src", "wt", "Documents/code"),
    folder: fc.constantFrom("a", "b", "x"),
    linkedWorktree: fc.boolean(),
    tracked: fc.boolean(),
  }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("remove" as const), index: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("trackOffered" as const),
    repository: fc.integer({ min: 0, max: REPOSITORIES.length - 1 }),
  }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("read" as const), index: fc.nat(), read: readArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("busy" as const), busy: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("selectOnly" as const), index: fc.nat() }) },
  { weight: 1, arbitrary: fc.constant({ kind: "selectAll" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "reorder" as const }) },
);

function toOption(checkout: Checkout): FactoryProjectOption {
  const repository = REPOSITORIES[checkout.repository]!;
  return {
    key: checkout.key,
    label: repository.name,
    path: checkout.path,
    tracked: checkout.tracked,
    ...(checkout.tracked ? {} : { requiresRegistration: true as const }),
    origin: { owner: repository.owner, repository: repository.name },
    repositoryKey: `github.com/${repository.owner}/${repository.name}`.toLowerCase(),
    ...(checkout.linkedWorktree ? { linkedWorktree: true as const } : {}),
  };
}

// Independent oracle: the checkout tracking should register for a repository.
function expectedTrackTarget(model: Model, repository: number): Checkout | undefined {
  const candidates = model.checkouts.filter((checkout) => checkout.repository === repository && !checkout.tracked);
  const clones = candidates.filter((checkout) => !checkout.linkedWorktree);
  const pool = clones.length > 0 ? clones : candidates;
  return [...pool].sort((a, b) => a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))[0];
}

function expectedMeta(model: Model, checkout: Checkout): string {
  const read = model.reads.get(checkout.key);
  if (read?.kind === "count" || read?.kind === "failedWithStaleCount") {
    return `${read.count} ${read.count === 1 ? "PR" : "PRs"}`;
  }
  if (read?.kind === "failed") return "Couldn't load";
  const selected = model.selected === "all" || model.selected.has(checkout.key);
  return model.busy && selected ? "Loading…" : "Not loaded";
}

function rowText(row: Element): string {
  return (row.textContent ?? "").replace(/\s+/g, " ").trim();
}

function readMenu(container: HTMLElement) {
  const list = container.querySelector("[data-testid=factory-scope-list]")!;
  const sections = new Map<string, Element[]>();
  let section = "";
  for (const child of Array.from(list.children)) {
    if (child.classList.contains("factory-scope-menu__grp")) {
      section = rowText(child.firstElementChild!).split(" · ")[0]!.toLowerCase();
      sections.set(section, []);
    } else if (child.classList.contains("factory-scope-row")) {
      sections.get(section)!.push(child);
    }
  }
  return {
    tracked: sections.get("tracked") ?? [],
    untracked: sections.get("in sidebar") ?? [],
  };
}

afterEach(cleanup);

async function replay(commands: readonly Command[]) {
  const model: Model = { checkouts: [], reads: new Map(), busy: false, selected: "all" };
  let trackedKey: string | undefined;

  const props = () => {
    const counts = new Map<string, number>();
    const errors = new Map<string, string>();
    for (const [key, read] of model.reads) {
      if (read.kind !== "failed") counts.set(key, read.count);
      if (read.kind !== "count") errors.set(key, "GitHub API rate limit exceeded");
    }
    const tracked = model.checkouts.filter((checkout) => checkout.tracked);
    return {
      scope: model.selected === "all" ? "all" : [...model.selected][0] ?? "all",
      selectedProjectKeys: model.selected === "all" ? undefined : model.selected,
      projects: model.checkouts.map(toOption),
      projectItemCounts: counts,
      projectReadErrors: errors,
      totalItemCount: [...counts.values()].reduce((sum, count) => sum + count, 0),
      scopeOpen: true,
      onToggleScopeMenu: () => {},
      onSelectScope: () => {},
      onTrackProject: (project: FactoryProjectOption) => {
        trackedKey = project.key;
      },
      homeView: "queue" as const,
      onSelectHomeView: () => {},
      queueCount: tracked.length,
      backlogCount: 0,
      boardViewMode: "kanban" as const,
      onSelectBoardViewMode: () => {},
      busy: model.busy,
      online: true,
      onRefresh: () => {},
      onOpenShortcuts: () => {},
    };
  };

  const view = render(<FactoryViewBar {...props()} />);
  const check = (label: string) => {
    const menu = readMenu(view.container);
    const tracked = model.checkouts.filter((checkout) => checkout.tracked);
    const trackedRepositories = new Set(tracked.map((checkout) => checkout.repository));
    const offered = REPOSITORIES.flatMap((_, repository) => {
      if (trackedRepositories.has(repository)) return [];
      const count = model.checkouts.filter((checkout) => checkout.repository === repository && !checkout.tracked).length;
      return count > 0 ? [{ repository, count }] : [];
    });

    // Every tracked project has a row, named for it, whose count text
    // matches the oracle. (Compared as name and meta, as a multiset.)
    const metas = ["Couldn't load", "Loading…", "Not loaded"];
    const nameAndMeta = (text: string) => {
      const meta = metas.find((candidate) => text.endsWith(candidate)) ?? text.match(/\d+ PRs?$/)?.[0] ?? "?";
      return `${text.split(" ")[0]} | ${meta}`;
    };
    expect({ label, tracked: menu.tracked.map((row) => nameAndMeta(rowText(row))).sort() }).toEqual({
      label,
      tracked: tracked
        .map((checkout) => `${REPOSITORIES[checkout.repository]!.name} | ${expectedMeta(model, checkout)}`)
        .sort(),
    });
    // Tracked rows can be told apart.
    const texts = menu.tracked.map(rowText);
    expect({ label, duplicates: texts.filter((text, index) => texts.indexOf(text) !== index) })
      .toEqual({ label, duplicates: [] });
    // Each untracked repository is offered once, with its checkout count.
    expect({ label, untracked: menu.untracked.map(rowText).sort() }).toEqual({
      label,
      untracked: offered.map(({ repository, count }) => {
        const { owner, name } = REPOSITORIES[repository]!;
        return `${name} ${owner}/${name}${count > 1 ? ` ${count} checkouts` : ""}`;
      }).sort(),
    });
    const trigger = view.container.querySelector("[data-testid=factory-scope]")!;
    expect({ label, hint: rowText(trigger).match(/\+(\d+) untracked/)?.[1] })
      .toEqual({ label, hint: offered.length > 0 ? String(offered.length) : undefined });
  };

  for (const [step, command] of commands.entries()) {
    const label = `${step}: ${JSON.stringify(command)}`;
    const at = (index: number) => model.checkouts[index % Math.max(1, model.checkouts.length)];
    if (command.kind === "add") {
      const { name } = REPOSITORIES[command.repository]!;
      const checkoutPath = `/Users/dev/${command.parent}/${command.folder}/${name}`;
      // The sidebar lists a folder once.
      if (model.checkouts.some((checkout) => checkout.path === checkoutPath)) continue;
      model.checkouts.push({
        key: `directory:${checkoutPath}`,
        repository: command.repository,
        path: checkoutPath,
        linkedWorktree: command.linkedWorktree,
        tracked: command.tracked,
      });
    } else if (command.kind === "remove") {
      const checkout = at(command.index);
      if (!checkout) continue;
      model.checkouts = model.checkouts.filter((row) => row !== checkout);
      model.reads.delete(checkout.key);
    } else if (command.kind === "trackOffered") {
      const expected = expectedTrackTarget(model, command.repository);
      const offeredRow = readMenu(view.container).untracked.find((row) => rowText(row)
        .includes(`${REPOSITORIES[command.repository]!.owner}/${REPOSITORIES[command.repository]!.name}`));
      if (!offeredRow) continue;
      trackedKey = undefined;
      fireEvent.click(offeredRow.querySelector("input")!);
      expect({ label, trackedKey }).toEqual({ label, trackedKey: expected?.key });
      // The owner marks the chosen checkout tracked.
      const chosen = model.checkouts.find((checkout) => checkout.key === trackedKey);
      if (chosen) chosen.tracked = true;
    } else if (command.kind === "read") {
      const checkout = at(command.index);
      if (!checkout?.tracked) continue;
      if (command.read) model.reads.set(checkout.key, command.read);
      else model.reads.delete(checkout.key);
    } else if (command.kind === "busy") {
      model.busy = command.busy;
    } else if (command.kind === "selectOnly") {
      const checkout = at(command.index);
      if (!checkout?.tracked) continue;
      model.selected = new Set([checkout.key]);
    } else if (command.kind === "selectAll") {
      model.selected = "all";
    } else {
      model.checkouts = [...model.checkouts].reverse();
    }
    act(() => {
      view.rerender(<FactoryViewBar {...props()} />);
    });
    check(label);
  }
  view.unmount();
}

// Shrunk counterexample: two tracked checkouts whose last two folders match
// (`src/a/PwrAgnt`, `wt/a/PwrAgnt`) rendered identical rows when the hint was
// always the last two folders.
it("tells tracked checkouts apart when their last two folders match", () => replay([
  { kind: "add", repository: 2, parent: "src", folder: "a", linkedWorktree: false, tracked: true },
  { kind: "add", repository: 2, parent: "wt", folder: "a", linkedWorktree: false, tracked: true },
]));

// Tracking a repository whose clone sits deeper than a worktree registers the clone.
it("tracks the clone of a repository offered with a shorter worktree", () => replay([
  { kind: "add", repository: 0, parent: "Documents/code", folder: "a", linkedWorktree: false, tracked: false },
  { kind: "add", repository: 0, parent: "wt", folder: "x", linkedWorktree: true, tracked: false },
  { kind: "trackOffered", repository: 0 },
]));

// Factory re-renders once per pull request detail it reads. With the menu
// closed, the picker must not sort its projects on each of those renders.
it("does no per-project sorting while the menu is closed", () => {
  class CountingMap<K, V> extends Map<K, V> {
    static gets = 0;
    override get(key: K) {
      CountingMap.gets += 1;
      return super.get(key);
    }
  }
  const projects = Array.from({ length: 40 }, (_, index): FactoryProjectOption => ({
    key: `directory:/w/${index}/repo-${index % 20}`,
    label: `repo-${index % 20}`,
    path: `/w/${index}/repo-${index % 20}`,
    tracked: index % 2 === 0,
    ...(index % 2 === 0 ? {} : { requiresRegistration: true as const }),
    origin: { owner: "northwind", repository: `repo-${index % 20}` },
  }));
  const barProps = () => ({
    scope: "all" as const,
    projects,
    projectItemCounts: new CountingMap<string, number>(),
    totalItemCount: 0,
    scopeOpen: false,
    onToggleScopeMenu: () => {},
    onSelectScope: () => {},
    homeView: "queue" as const,
    onSelectHomeView: () => {},
    queueCount: 0,
    backlogCount: 0,
    boardViewMode: "kanban" as const,
    onSelectBoardViewMode: () => {},
    busy: true,
    online: true,
    onRefresh: () => {},
    onOpenShortcuts: () => {},
  });
  const view = render(<FactoryViewBar {...barProps()} />);
  CountingMap.gets = 0;
  for (let update = 0; update < 10; update += 1) view.rerender(<FactoryViewBar {...barProps()} />);
  expect(CountingMap.gets).toBe(0);
  view.unmount();
});

it("keeps the picker's rows, counts, and tracking target true to the sidebar", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(commandArb, { minLength: 1, maxLength: 24, size: "max" }), replay),
    { numRuns: 5 },
  );
});
