import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import {
  factoryCheckoutPathHints,
  factoryProjectRepositoryIdentity,
  partitionFactoryScopeProjects,
} from "../factory-scope-projects";

/*
 * The rule the Factory project picker promises:
 *
 *   The "not tracked" section offers each repository once, however many
 *   checkouts of it the sidebar lists, and never offers a repository that a
 *   tracked project already reads. Tracking it registers the same checkout
 *   whatever order the sidebar listed them in.
 *
 * The sidebar lists one directory per checkout, so a primary clone and its
 * worktrees reach the picker as separate projects with the same label.
 */

const REPOSITORIES = ["pwrdrvr/PwrAgent", "pwrdrvr/finicky", "huntharo/git"] as const;

function checkout(
  repository: string,
  checkoutPath: string,
  tracked: boolean,
  options: { linkedWorktree?: boolean; cachedRepositoryKey?: boolean } = {},
): FactoryProjectOption {
  const [owner, name] = repository.split("/") as [string, string];
  return {
    key: `directory:${checkoutPath}`,
    label: checkoutPath.split("/").pop()!,
    path: checkoutPath,
    tracked,
    ...(tracked ? {} : { requiresRegistration: true as const }),
    origin: { owner, repository: name },
    // Main omits repositoryKey when neither origin nor the cached identity resolved one.
    ...(options.cachedRepositoryKey === false ? {} : { repositoryKey: `github.com/${owner}/${name}`.toLowerCase() }),
    ...(options.linkedWorktree ? { linkedWorktree: true as const } : {}),
  };
}

// The sidebar's directories: each is a distinct path, a checkout of one of a
// few repositories, tracked or not, a clone or a linked worktree. GitHub
// owners are case-insensitive, so origins may differ in case.
const sidebarArb = fc.uniqueArray(
  fc.record({
    repository: fc.constantFrom(...REPOSITORIES),
    upperOwner: fc.boolean(),
    folder: fc.stringMatching(/^[a-z0-9]{1,12}$/),
    depth: fc.integer({ min: 0, max: 3 }),
    tracked: fc.boolean(),
    linkedWorktree: fc.boolean(),
    cachedRepositoryKey: fc.boolean(),
  }),
  { minLength: 1, maxLength: 12, selector: (row) => `${row.depth}/${row.folder}` },
).map((rows) => rows.map((row) => checkout(
  row.upperOwner ? row.repository.replace(/^[^/]+/, (owner) => owner.toUpperCase()) : row.repository,
  `/Users/dev/${"w/".repeat(row.depth)}${row.folder}/${row.repository.split("/")[1]}`,
  row.tracked,
  { linkedWorktree: row.linkedWorktree, cachedRepositoryKey: row.cachedRepositoryKey },
)));

describe("partitionFactoryScopeProjects", () => {
  it("offers each untracked repository once and never a tracked one", () => {
    fc.assert(fc.property(sidebarArb, (projects) => {
      const { tracked, untrackedRepositories } = partitionFactoryScopeProjects(projects);
      const trackedIdentities = new Set(tracked.map(factoryProjectRepositoryIdentity));
      const offered = untrackedRepositories.map((group) => factoryProjectRepositoryIdentity(group.project));

      expect(new Set(offered).size).toBe(offered.length);
      for (const identity of offered) expect(trackedIdentities.has(identity)).toBe(false);

      const expected = new Map<string, number>();
      for (const project of projects) {
        const identity = factoryProjectRepositoryIdentity(project);
        if (project.tracked || trackedIdentities.has(identity)) continue;
        expected.set(identity, (expected.get(identity) ?? 0) + 1);
      }
      expect(new Map(untrackedRepositories.map((group) => [
        factoryProjectRepositoryIdentity(group.project),
        group.checkoutCount,
      ]))).toEqual(expected);
    }));
  });

  it("registers the same checkout whatever order the sidebar lists them in", () => {
    fc.assert(fc.property(
      sidebarArb.chain((projects) => fc.tuple(fc.constant(projects), fc.shuffledSubarray(projects, {
        minLength: projects.length,
        maxLength: projects.length,
      }))),
      ([projects, reordered]) => {
        const chosen = (list: FactoryProjectOption[]) => new Map(
          partitionFactoryScopeProjects(list).untrackedRepositories.map((group) => [
            factoryProjectRepositoryIdentity(group.project),
            group.project.key,
          ]),
        );
        expect(chosen(reordered)).toEqual(chosen(projects));
      },
    ));
  });

  it("tracks a clone, never a worktree, when the group has a clone", () => {
    fc.assert(fc.property(sidebarArb, (projects) => {
      const { untrackedRepositories } = partitionFactoryScopeProjects(projects);
      for (const group of untrackedRepositories) {
        const identity = factoryProjectRepositoryIdentity(group.project);
        const hasClone = projects.some((project) => !project.tracked
          && !project.linkedWorktree
          && factoryProjectRepositoryIdentity(project) === identity);
        if (hasClone) expect(group.project.linkedWorktree).toBeUndefined();
      }
    }));
  });

  it("collapses a clone and its worktrees into one row that tracks the clone", () => {
    const projects = [
      checkout("pwrdrvr/PwrAgent", "/Users/dev/.pwragent/worktrees/mxb90rsa/PwrAgnt", false, { linkedWorktree: true }),
      checkout("pwrdrvr/PwrAgent", "/Users/dev/Documents/Projects/pwrdrvr/PwrAgnt", false),
      checkout("pwrdrvr/PwrAgent", "/Users/dev/wt/k2/PwrAgnt", false, { linkedWorktree: true }),
    ];
    const { untrackedRepositories } = partitionFactoryScopeProjects(projects);
    expect(untrackedRepositories).toHaveLength(1);
    expect(untrackedRepositories[0]!.checkoutCount).toBe(3);
    // The clone wins even though a worktree has the shorter path.
    expect(untrackedRepositories[0]!.project.path).toBe("/Users/dev/Documents/Projects/pwrdrvr/PwrAgnt");
  });

  it("offers the primary checkout of a local Git repository once", () => {
    const gitlab = (checkoutPath: string, linkedWorktree: boolean): FactoryProjectOption => ({
      key: `directory:${checkoutPath}`,
      label: "infra",
      path: checkoutPath,
      tracked: false,
      requiresRegistration: true,
      repositoryKey: "gitlab.com/northwind/infra",
      ...(linkedWorktree ? { linkedWorktree: true as const } : {}),
    });
    const { untrackable, untrackedRepositories } = partitionFactoryScopeProjects([
      gitlab("/Users/dev/wt/x1/infra", true),
      gitlab("/Users/dev/src/northwind/infra", false),
    ]);
    expect(untrackable).toEqual([]);
    expect(untrackedRepositories.map(({ project }) => project.path)).toEqual(["/Users/dev/src/northwind/infra"]);
  });

  it("does not offer other checkouts of a tracked repository", () => {
    const projects = [
      checkout("pwrdrvr/PwrAgent", "/Users/dev/pwrdrvr/PwrAgnt", true),
      checkout("pwrdrvr/PwrAgent", "/Users/dev/.pwragent/worktrees/mxb90rsa/PwrAgnt", false),
      checkout("pwrdrvr/PwrAgent", "/Users/dev/.pwragent/worktrees/k2j4h5g6/PwrAgnt", false),
    ];
    expect(partitionFactoryScopeProjects(projects).untrackedRepositories).toEqual([]);
  });
});

describe("factoryCheckoutPathHints", () => {
  it.each([
    [["/Users/dev/.pwragent/worktrees/mxb90rsa/PwrAgnt", "/Users/dev/pwrdrvr/PwrAgnt"], ["mxb90rsa/PwrAgnt", "pwrdrvr/PwrAgnt"]],
    // Found by FactoryViewBar.property.test.tsx: the last two folders match.
    [["/Users/dev/src/a/PwrAgnt", "/Users/dev/wt/a/PwrAgnt"], ["src/a/PwrAgnt", "wt/a/PwrAgnt"]],
    [["C:\\src\\pwrdrvr\\PwrAgnt", "C:\\wt\\k2\\PwrAgnt"], ["pwrdrvr/PwrAgnt", "k2/PwrAgnt"]],
    // One path ends the other: the shorter shows all of itself.
    [["/a/x/PwrAgnt", "/b/a/x/PwrAgnt"], ["a/x/PwrAgnt", "b/a/x/PwrAgnt"]],
  ])("tells %j apart", (paths, expected) => {
    const hints = factoryCheckoutPathHints(paths);
    expect(paths.map((checkoutPath) => hints.get(checkoutPath))).toEqual(expected);
  });

  it("gives every distinct path a distinct hint", () => {
    fc.assert(fc.property(
      fc.uniqueArray(
        fc.array(fc.constantFrom("a", "b", "src", "wt"), { minLength: 1, maxLength: 5 }).map((parts) => `/${parts.join("/")}/PwrAgnt`),
        { minLength: 2, maxLength: 8 },
      ),
      (paths) => {
        const hints = factoryCheckoutPathHints(paths);
        expect(new Set(paths.map((checkoutPath) => hints.get(checkoutPath))).size).toBe(paths.length);
      },
    ));
  });
});
