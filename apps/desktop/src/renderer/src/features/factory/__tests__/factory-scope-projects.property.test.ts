import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import {
  factoryCheckoutPathHint,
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
): FactoryProjectOption {
  const [owner, name] = repository.split("/") as [string, string];
  return {
    key: `directory:${checkoutPath}`,
    label: checkoutPath.split("/").pop()!,
    path: checkoutPath,
    tracked,
    ...(tracked ? {} : { requiresRegistration: true as const }),
    origin: { owner, repository: name },
    repositoryKey: `github.com/${owner}/${name}`.toLowerCase(),
  };
}

// The sidebar's directories: each is a distinct path, a checkout of one of a
// few repositories, tracked or not.
const sidebarArb = fc.uniqueArray(
  fc.record({
    repository: fc.constantFrom(...REPOSITORIES),
    folder: fc.stringMatching(/^[a-z0-9]{1,12}$/),
    depth: fc.integer({ min: 0, max: 3 }),
    tracked: fc.boolean(),
  }),
  { minLength: 1, maxLength: 12, selector: (row) => `${row.depth}/${row.folder}` },
).map((rows) => rows.map((row) => checkout(
  row.repository,
  `/Users/dev/${"w/".repeat(row.depth)}${row.folder}/${row.repository.split("/")[1]}`,
  row.tracked,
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

  it("collapses a clone and its worktrees into one row that tracks the clone", () => {
    const projects = [
      checkout("pwrdrvr/PwrAgent", "/Users/dev/.pwragent/worktrees/mxb90rsa/PwrAgnt", false),
      checkout("pwrdrvr/PwrAgent", "/Users/dev/pwrdrvr/PwrAgnt", false),
      checkout("pwrdrvr/PwrAgent", "/Users/dev/.pwragent/worktrees/k2j4h5g6/PwrAgnt", false),
    ];
    const { untrackedRepositories } = partitionFactoryScopeProjects(projects);
    expect(untrackedRepositories).toHaveLength(1);
    expect(untrackedRepositories[0]!.checkoutCount).toBe(3);
    expect(untrackedRepositories[0]!.project.path).toBe("/Users/dev/pwrdrvr/PwrAgnt");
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

describe("factoryCheckoutPathHint", () => {
  it.each([
    ["/Users/dev/.pwragent/worktrees/mxb90rsa/PwrAgnt", "mxb90rsa/PwrAgnt"],
    ["C:\\src\\pwrdrvr\\PwrAgnt", "pwrdrvr/PwrAgnt"],
    ["/PwrAgnt", "PwrAgnt"],
  ])("names %s by its last two folders", (input, expected) => {
    expect(factoryCheckoutPathHint(input)).toBe(expected);
  });
});
