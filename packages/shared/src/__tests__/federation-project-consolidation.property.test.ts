import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NavigationDirectoryRow } from "../contracts/navigation";
import {
  consolidateFederationProjects,
  type ConsolidatedProjectOwnerInput,
} from "../federation-project-consolidation";

function makeDir(overrides: Partial<NavigationDirectoryRow> & { key: string; label: string }): NavigationDirectoryRow {
  return {
    kind: "directory",
    counts: { total: 1, active: 0, unread: 0, review: 0 },
    pinnedRootCount: 0,
    unpinnedRootCount: 1,
    launchpadPresent: false,
    ...overrides,
  };
}

describe("consolidateFederationProjects", () => {
  it("merges equal origins, merges fork+upstream remotes, keeps distinct repos separate, and disambiguates colliding labels", () => {
    const owners: ConsolidatedProjectOwnerInput[] = [
      {
        instanceId: "m5",
        isLocal: true,
        directories: [
          makeDir({
            key: "directory:/Users/me/pwrdrvr/PwrAgnt",
            label: "PwrAgnt",
            path: "/Users/me/pwrdrvr/PwrAgnt",
            repositoryKey: "github.com/pwrdrvr/pwragent",
            counts: { total: 4, active: 1, unread: 2, review: 1 },
          }),
          makeDir({
            key: "directory:/Users/me/scripts",
            label: "scripts",
            path: "/Users/me/scripts",
            repositoryKey: "github.com/pwrdrvr/scripts",
          }),
          makeDir({
            key: "directory:/Users/me/unsloth",
            label: "unsloth",
            path: "/Users/me/unsloth",
            repositoryKey: "github.com/me/unsloth",
            repositoryKeys: ["github.com/me/unsloth", "github.com/unslothai/unsloth"],
          }),
          makeDir({
            key: "directory:/Users/me/Scratch",
            label: "Scratch",
            path: "/Users/me/Scratch",
          }),
        ],
      },
      {
        instanceId: "m2",
        directories: [
          makeDir({
            key: "directory:/src/PwrAgent",
            label: "PwrAgent",
            path: "/src/PwrAgent",
            repositoryKey: "github.com/pwrdrvr/pwragent",
            counts: { total: 3, active: 0, unread: 1, review: 1 },
          }),
          makeDir({
            key: "directory:/src/scripts",
            label: "scripts",
            path: "/src/scripts",
            repositoryKey: "github.com/huntharo/scripts",
          }),
          makeDir({
            key: "directory:/src/unsloth",
            label: "unsloth",
            path: "/src/unsloth",
            repositoryKey: "github.com/unslothai/unsloth",
          }),
          makeDir({
            key: "directory:/src/Scratch",
            label: "Scratch",
            path: "/src/Scratch",
          }),
        ],
      },
    ];

    const groups = consolidateFederationProjects(owners);

    // PwrAgnt merged across M5 + M2 using local label
    const pwrAgnt = groups.find((g) => g.repositoryKey === "github.com/pwrdrvr/pwragent");
    expect(pwrAgnt?.label).toBe("PwrAgnt");
    expect(pwrAgnt?.instanceIds).toEqual(["m5", "m2"]);
    expect(pwrAgnt?.counts.total).toBe(7);

    // Fork + upstream unsloth merged by shared fetch remote
    const unsloth = groups.find((g) => g.label === "unsloth");
    expect(unsloth?.instanceIds).toEqual(["m5", "m2"]);
    expect(unsloth?.members[1]?.matchReason).toBe("remote");

    // Two distinct scripts repos stay separate AND get disambiguators
    const scripts = groups.filter((g) => g.label === "scripts");
    expect(scripts).toHaveLength(2);
    expect(scripts.map((g) => g.disambiguator).sort()).toEqual(["huntharo/", "pwrdrvr/"]);

    // Name-only Scratch merges
    const scratch = groups.find((g) => g.label === "Scratch");
    expect(scratch?.instanceIds).toEqual(["m5", "m2"]);
    expect(scratch?.members[1]?.matchReason).toBe("name");
  });

  it("never merges two incompatible repositories even transitively through a name-only checkout", () => {
    const owners: ConsolidatedProjectOwnerInput[] = [
      {
        instanceId: "m1",
        isLocal: true,
        directories: [
          makeDir({ key: "dir:/a/tools", label: "tools", path: "/a/tools" }),
        ],
      },
      {
        instanceId: "m2",
        directories: [
          makeDir({ key: "dir:/b/tools", label: "tools", path: "/b/tools", repositoryKey: "github.com/org-a/tools" }),
        ],
      },
      {
        instanceId: "m3",
        directories: [
          makeDir({ key: "dir:/c/tools", label: "tools", path: "/c/tools", repositoryKey: "github.com/org-b/tools" }),
        ],
      },
    ];

    const groups = consolidateFederationProjects(owners);
    const repoGroups = groups.filter((g) => g.repositoryKeys.length > 0);
    // org-a/tools and org-b/tools MUST remain in distinct groups.
    for (const group of repoGroups) {
      expect(
        group.repositoryKeys.includes("github.com/org-a/tools")
        && group.repositoryKeys.includes("github.com/org-b/tools"),
      ).toBe(false);
    }
  });

  it("preserves invariants across random multi-owner federations", () => {
    const repoPool = [
      undefined,
      "github.com/pwrdrvr/pwragent",
      "github.com/pwrdrvr/scripts",
      "github.com/huntharo/scripts",
      "github.com/unslothai/unsloth",
    ];
    const labelPool = ["PwrAgnt", "PwrAgent", "scripts", "unsloth", "Scratch"];

    const rowArb = (ownerIdx: number, rowIdx: number) =>
      fc.record({
        label: fc.constantFrom(...labelPool),
        repo: fc.constantFrom(...repoPool),
        total: fc.integer({ min: 0, max: 10 }),
        active: fc.integer({ min: 0, max: 5 }),
        review: fc.integer({ min: 0, max: 5 }),
      }).map(({ label, repo, total, active, review }) => {
        const clampedActive = Math.min(total, active);
        const clampedReview = Math.min(total - clampedActive, review);
        return makeDir({
          key: `directory:/owner${ownerIdx}/r${rowIdx}/${label}`,
          label,
          path: `/owner${ownerIdx}/r${rowIdx}/${label}`,
          ...(repo ? { repositoryKey: repo } : {}),
          counts: { total, active: clampedActive, unread: clampedReview, review: clampedReview },
        });
      });

    const ownersArb = fc.integer({ min: 1, max: 4 }).chain((ownerCount) =>
      fc.tuple(
        ...Array.from({ length: ownerCount }, (_, oi) =>
          fc.integer({ min: 1, max: 4 }).chain((rowCount) =>
            fc.tuple(...Array.from({ length: rowCount }, (_, ri) => rowArb(oi, ri))).map((rows) => ({
              instanceId: `inst-${oi}`,
              isLocal: oi === 0,
              directories: rows,
            })),
          ),
        ),
      ),
    );

    fc.assert(
      fc.property(ownersArb, (owners) => {
        const groups = consolidateFederationProjects(owners);

        // Unique group keys
        const keys = new Set(groups.map((g) => g.groupKey));
        expect(keys.size).toBe(groups.length);

        // Total and active/activeRemote thread counts conserved across consolidation,
        // and activeRemote never exceeds active (so activeLocal = active - activeRemote >= 0).
        const inputTotal = owners.reduce(
          (sum, owner) => sum + owner.directories.reduce((s, d) => s + d.counts.total, 0),
          0,
        );
        const inputActive = owners.reduce(
          (sum, owner) => sum + owner.directories.reduce((s, d) => s + d.counts.active, 0),
          0,
        );
        const inputActiveRemote = owners.reduce(
          (sum, owner) =>
            sum + owner.directories.reduce(
              (s, d) => s + (owner.isLocal ? (d.counts.activeRemote ?? 0) : d.counts.active),
              0,
            ),
          0,
        );
        const outputTotal = groups.reduce((sum, g) => sum + g.counts.total, 0);
        const outputActive = groups.reduce((sum, g) => sum + g.counts.active, 0);
        const outputActiveRemote = groups.reduce((sum, g) => sum + (g.counts.activeRemote ?? 0), 0);
        expect(outputTotal).toBe(inputTotal);
        expect(outputActive).toBe(inputActive);
        expect(outputActiveRemote).toBe(inputActiveRemote);
        for (const group of groups) {
          expect(group.counts.activeRemote ?? 0).toBeLessThanOrEqual(group.counts.active);
        }

        // No group ever contains two distinct single-remote origins without a shared remote
        for (const group of groups) {
          const singleOrigins = new Set(
            group.members
              .filter((m) => m.repositoryKey && (!m.repositoryKeys || m.repositoryKeys.length <= 1))
              .map((m) => m.repositoryKey!),
          );
          expect(singleOrigins.size).toBeLessThanOrEqual(1);
        }

        // Equal origins always land in the same group
        const groupByOrigin = new Map<string, string>();
        for (const group of groups) {
          for (const member of group.members) {
            if (!member.repositoryKey) continue;
            const prev = groupByOrigin.get(member.repositoryKey);
            if (prev !== undefined) {
              expect(prev).toBe(group.groupKey);
            } else {
              groupByOrigin.set(member.repositoryKey, group.groupKey);
            }
          }
        }
      }),
      { numRuns: 100 },
    );
  });
});
