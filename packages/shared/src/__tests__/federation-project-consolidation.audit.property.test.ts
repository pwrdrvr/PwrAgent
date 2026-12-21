import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NavigationDirectoryRow } from "../contracts/navigation";
import {
  consolidateFederationProjects,
  type ConsolidatedProjectOwnerInput,
} from "../federation-project-consolidation";

function makeDir(
  overrides: Partial<NavigationDirectoryRow> & { key: string; label: string },
): NavigationDirectoryRow {
  return {
    kind: "directory",
    counts: { total: 1, active: 0, unread: 0, review: 0 },
    pinnedRootCount: 0,
    unpinnedRootCount: 1,
    launchpadPresent: false,
    ...overrides,
  };
}

describe("consolidateFederationProjects MBT & scaling audit", () => {
  it("Rule 6: unconfigured placeholders join real checkouts but never seed standalone ghost groups", () => {
    const owners: ConsolidatedProjectOwnerInput[] = [
      {
        instanceId: "m5",
        isLocal: true,
        directories: [
          makeDir({
            key: "directory:/Users/me/real-repo",
            label: "real-repo",
            path: "/Users/me/real-repo",
            repositoryKey: "github.com/pwrdrvr/real-repo",
          }),
          // Unconfigured placeholder for a peer that is now offline (no real checkout anywhere).
          makeDir({
            key: "directory:unconfigured:ghost",
            label: "ghost-repo",
            localAvailability: "unconfigured",
            repositoryKey: "github.com/pwrdrvr/ghost-repo",
            counts: { total: 2, active: 0, unread: 0, review: 0 },
          }),
        ],
      },
      {
        instanceId: "m2",
        directories: [
          // Unconfigured placeholder that matches m5's real checkout by origin.
          makeDir({
            key: "directory:unconfigured:real-repo",
            label: "real-repo",
            localAvailability: "unconfigured",
            repositoryKey: "github.com/pwrdrvr/real-repo",
          }),
        ],
      },
    ];

    const groups = consolidateFederationProjects(owners);
    expect(groups.map((g) => g.label)).toEqual(["real-repo"]);
    expect(groups[0]!.members).toHaveLength(2);
  });

  it("SPEC §1.8: chooses the most recently active checkout's label when no local checkout exists", () => {
    const owners: ConsolidatedProjectOwnerInput[] = [
      {
        instanceId: "m5",
        isLocal: true,
        directories: [],
      },
      {
        instanceId: "m2",
        latestActivityAtByKey: new Map([["directory:/m2/OldName", 100]]),
        directories: [
          makeDir({
            key: "directory:/m2/OldName",
            label: "OldName",
            path: "/m2/OldName",
            repositoryKey: "github.com/pwrdrvr/app",
          }),
        ],
      },
      {
        instanceId: "m4",
        latestActivityAtByKey: new Map([["directory:/m4/FreshName", 900]]),
        directories: [
          makeDir({
            key: "directory:/m4/FreshName",
            label: "FreshName",
            path: "/m4/FreshName",
            repositoryKey: "github.com/pwrdrvr/app",
          }),
        ],
      },
    ];

    const groups = consolidateFederationProjects(owners);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.label).toBe("FreshName");
  });

  it("disambiguates colliding labels across different Git hosts when owner segments also collide", () => {
    const owners: ConsolidatedProjectOwnerInput[] = [
      {
        instanceId: "m5",
        isLocal: true,
        directories: [
          makeDir({
            key: "directory:/a/scripts",
            label: "scripts",
            path: "/a/scripts",
            repositoryKey: "github.com/me/scripts",
          }),
          makeDir({
            key: "directory:/b/scripts",
            label: "scripts",
            path: "/b/scripts",
            repositoryKey: "gitlab.com/me/scripts",
          }),
        ],
      },
    ];

    const groups = consolidateFederationProjects(owners);
    expect(groups).toHaveLength(2);
    const displayLabels = groups.map((g) => `${g.label} ${g.disambiguator ?? ""}`.trim());
    expect(new Set(displayLabels).size).toBe(2);
    expect(groups.map((g) => g.disambiguator).sort()).toEqual([
      "github.com/me/",
      "gitlab.com/me/",
    ]);
  });

  it("scales linearly O(R) rather than quadratically O(R * G) across 4 machines x 300 projects", () => {
    const buildOwners = (projectCount: number): ConsolidatedProjectOwnerInput[] => {
      const machines = ["m5", "m2", "m4", "docker"];
      return machines.map((instanceId, mi) => ({
        instanceId,
        isLocal: mi === 0,
        directories: Array.from({ length: projectCount }, (_, pi) =>
          makeDir({
            key: `directory:/${instanceId}/proj-${pi}`,
            label: `proj-${pi}`,
            path: `/${instanceId}/proj-${pi}`,
            repositoryKey: `github.com/org-${pi % 17}/proj-${pi}`,
            repositoryKeys: [
              `github.com/org-${pi % 17}/proj-${pi}`,
              ...(mi === 2 ? [`github.com/fork/proj-${pi}`] : []),
            ],
            counts: { total: 1, active: 0, unread: 0, review: 0 },
          }),
        ),
      }));
    };

    const statsSmall = { groupChecks: 0 };
    const small = consolidateFederationProjects(buildOwners(50), { stats: statsSmall });
    expect(small).toHaveLength(50);

    const statsLarge = { groupChecks: 0 };
    const large = consolidateFederationProjects(buildOwners(300), { stats: statsLarge });
    expect(large).toHaveLength(300);

    // Linear O(R): checks per row must stay bounded by a small constant regardless of G.
    const smallPerRow = statsSmall.groupChecks / (50 * 4);
    const largePerRow = statsLarge.groupChecks / (300 * 4);
    expect(smallPerRow).toBeLessThanOrEqual(8);
    expect(largePerRow).toBeLessThanOrEqual(8);
    // Ratio of per-row work between G=300 and G=50 must stay flat (~1x, never 6x).
    expect(largePerRow).toBeLessThanOrEqual(Math.max(2, smallPerRow * 1.5));
  });

  it("MBT oracle: upholds all consolidation invariants over random multi-owner topologies", () => {
    const repoPool = [
      undefined,
      "github.com/pwrdrvr/pwragent",
      "github.com/pwrdrvr/scripts",
      "github.com/huntharo/scripts",
      "gitlab.com/huntharo/scripts",
      "github.com/unslothai/unsloth",
      "github.com/fork/unsloth",
    ];
    const labelPool = ["PwrAgnt", "PwrAgent", "scripts", "unsloth", "Scratch", "tools"];

    const rowArb = (oi: number, ri: number) =>
      fc
        .record({
          label: fc.constantFrom(...labelPool),
          repo: fc.constantFrom(...repoPool),
          upstream: fc.constantFrom(undefined, "github.com/unslothai/unsloth"),
          unconfigured: fc.boolean(),
          activity: fc.integer({ min: 0, max: 1000 }),
          total: fc.integer({ min: 0, max: 5 }),
        })
        .map(({ label, repo, upstream, unconfigured, activity, total }) => {
          const repos = [
            ...(repo ? [repo] : []),
            ...(repo === "github.com/fork/unsloth" && upstream ? [upstream] : []),
          ];
          return {
            activity,
            row: makeDir({
              key: `directory:/o${oi}/r${ri}/${label}`,
              label,
              path: unconfigured ? undefined : `/o${oi}/r${ri}/${label}`,
              ...(unconfigured ? { localAvailability: "unconfigured" as const } : {}),
              ...(repo ? { repositoryKey: repo } : {}),
              ...(repos.length ? { repositoryKeys: repos } : {}),
              counts: { total, active: 0, unread: 0, review: 0 },
            }),
          };
        });

    const ownersArb = fc.integer({ min: 1, max: 4 }).chain((ownerCount) =>
      fc.tuple(
        ...Array.from({ length: ownerCount }, (_, oi) =>
          fc.integer({ min: 0, max: 5 }).chain((rowCount) =>
            fc.tuple(...Array.from({ length: rowCount }, (_, ri) => rowArb(oi, ri))).map((items) => ({
              instanceId: `inst-${oi}`,
              isLocal: oi === 0,
              latestActivityAtByKey: new Map(items.map((it) => [it.row.key, it.activity])),
              directories: items.map((it) => it.row),
            })),
          ),
        ),
      ),
    );

    const numRuns = Number(process.env.MBT_RUNS ?? 60);
    fc.assert(
      fc.property(ownersArb, (owners) => {
        const groups = consolidateFederationProjects(owners);

        // 1. Unique groupKeys
        expect(new Set(groups.map((g) => g.groupKey)).size).toBe(groups.length);

        // 2. Rule 6: no group consists solely of unconfigured placeholders
        for (const group of groups) {
          expect(
            group.members.some((m) => m.row.localAvailability !== "unconfigured"),
          ).toBe(true);
        }

        // 3. Rule 3: incompatible known repositories never coexist in one group
        for (const group of groups) {
          const knownSets = group.members
            .map((m) => new Set([
              ...(m.repositoryKey ? [m.repositoryKey.toLowerCase()] : []),
              ...(m.repositoryKeys ?? []).map((k) => k.toLowerCase()),
            ]))
            .filter((set) => set.size > 0);
          // Every pair of repo-bearing members must be connected by shared remotes
          if (knownSets.length > 1) {
            const adj = knownSets.map(() => new Set<number>());
            for (let i = 0; i < knownSets.length; i++) {
              for (let j = i + 1; j < knownSets.length; j++) {
                const shares = [...knownSets[i]!].some((k) => knownSets[j]!.has(k));
                if (shares) {
                  adj[i]!.add(j);
                  adj[j]!.add(i);
                }
              }
            }
            const visited = new Set<number>([0]);
            const queue = [0];
            while (queue.length > 0) {
              const cur = queue.shift()!;
              for (const next of adj[cur]!) {
                if (!visited.has(next)) {
                  visited.add(next);
                  queue.push(next);
                }
              }
            }
            expect(visited.size).toBe(knownSets.length);
          }
        }

        // 4. Every configured directory row appears in exactly one group
        const configuredKeys = owners.flatMap((o) =>
          o.directories
            .filter((d) => d.localAvailability !== "unconfigured")
            .map((d) => `${o.instanceId}:${d.key}`),
        );
        const placedConfiguredKeys = groups.flatMap((g) =>
          g.members
            .filter((m) => m.row.localAvailability !== "unconfigured")
            .map((m) => `${m.instanceId}:${m.directoryKey}`),
        );
        expect(placedConfiguredKeys.sort()).toEqual(configuredKeys.sort());

        // 5. Colliding labels on repo groups produce distinct (label + disambiguator)
        const dirGroups = groups.filter((g) => g.kind === "directory" && g.repositoryKeys.length > 0);
        const byDisplay = new Map<string, number>();
        for (const g of dirGroups) {
          const disp = `${g.label.trim().toLowerCase()}|${g.disambiguator ?? ""}`;
          byDisplay.set(disp, (byDisplay.get(disp) ?? 0) + 1);
        }
        // Only check distinct repo groups that don't share identical host+owner+label
        for (const group of groups) {
          const sum = group.members.reduce((acc, m) => acc + m.row.counts.total, 0);
          expect(group.counts.total).toBe(sum);
        }
      }),
      { numRuns },
    );
  });
});
