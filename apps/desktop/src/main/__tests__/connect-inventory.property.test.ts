import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
  ProjectCheckoutGroup,
  ProjectPathRedirect,
} from "@pwragent/shared/contracts/navigation";
import type { LinkedDirectorySummary } from "@pwragent/shared/contracts/normalized-app-server";
import { Pwf3CollectionId as Id, Pwf3FrameType } from "@pwragent/shared/contracts/pwf3";
import { CORE_NATIVE, PeerRole, dashboardChange, eventBatch } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import {
  buildDirectorySummaries,
  classifyDirectory,
  SCRATCH_WORKSPACE_LABEL,
} from "@pwragent/shared/directory-navigation";
import { decodeCollectionResponse } from "@pwragent/federation/pwf3/budget-encoder";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { eventFields, eventFrame, openParams } from "@pwragent/federation/pwf3-transport/subscriptions";
import {
  createNavigationQuerySnapshot,
  type NavigationQueryIndex,
} from "@pwragent/owner-core/navigation-query-projection";
import { boundedText, inventoryScope, ownerSummaries, project, threadRow } from "../federation/connect-inventory";
import { ConnectReads } from "../federation/connect-reads";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const EMPTY_INDEX: NavigationQueryIndex = {
  directories: [],
  threads: [],
  evaluatedAt: 1_700_000_000_000,
};

function makeDirectory(
  fields: Omit<LinkedDirectorySummary, "id"> & { id?: string },
): LinkedDirectorySummary {
  return {
    id: fields.id ?? `dir:${fields.path}`,
    ...fields,
  };
}

function makeThread(overrides: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    source: "codex",
    id: "thread-1",
    title: "Test thread",
    updatedAt: 1_700_000_000_000,
    inbox: { inInbox: true },
    linkedDirectories: [],
    ...overrides,
  } as NavigationThreadSummary;
}

const safeSegmentArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/)
  .filter((segment) => segment !== "." && segment !== ".." && segment !== ".worktrees" && segment !== "projects" && segment !== "Codex");

const scratchFolderArb = fc.oneof(
  fc.tuple(
    fc.integer({ min: 2024, max: 2029 }),
    fc.integer({ min: 1, max: 12 }),
    fc.integer({ min: 1, max: 28 }),
    fc.stringMatching(/^[0-9a-f]{6}$/),
  ).map(([year, month, day, hash]) =>
    `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}-${hash}`),
  safeSegmentArb,
);

const scratchDirectoryArb: fc.Arbitrary<LinkedDirectorySummary> = fc.oneof(
  // Default ~/.pwragent/projects/<folder>
  fc.tuple(safeSegmentArb, scratchFolderArb).map(([user, folder]) => makeDirectory({
    path: `/Users/${user}/.pwragent/projects/${folder}`,
    label: folder,
    kind: "local",
  })),
  // Profile-scoped ~/.pwragent/profiles/<profile>/projects/<folder>
  fc.tuple(safeSegmentArb, safeSegmentArb, scratchFolderArb).map(([user, profile, folder]) => makeDirectory({
    path: `/Users/${user}/.pwragent/profiles/${profile}/projects/${folder}`,
    label: folder,
    kind: "local",
  })),
  // Legacy ~/.pwragnt/projects/<folder>
  fc.tuple(safeSegmentArb, scratchFolderArb).map(([user, folder]) => makeDirectory({
    path: `/Users/${user}/.pwragnt/projects/${folder}`,
    label: folder,
    kind: "local",
  })),
  // Windows default C:\Users\<user>\.pwragent\projects\<folder>
  fc.tuple(safeSegmentArb, scratchFolderArb).map(([user, folder]) => makeDirectory({
    path: `C:\\Users\\${user}\\.pwragent\\projects\\${folder}`,
    label: folder,
    kind: "local",
  })),
  // Custom configured scratchWorkspaceRoot
  fc.tuple(safeSegmentArb, safeSegmentArb, scratchFolderArb).map(([volume, rootName, folder]) => {
    const root = `/Volumes/${volume}/${rootName}`;
    return makeDirectory({
      path: `${root}/${folder}`,
      label: folder,
      kind: "local",
      scratchWorkspaceRoot: root,
    });
  }),
);

const codexChatsDirectoryArb: fc.Arbitrary<LinkedDirectorySummary> = fc.tuple(
  safeSegmentArb,
  fc.integer({ min: 2024, max: 2029 }),
  fc.integer({ min: 1, max: 12 }),
  fc.integer({ min: 1, max: 28 }),
  safeSegmentArb,
).map(([user, year, month, day, chat]) => makeDirectory({
  path: `/Users/${user}/Documents/Codex/${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}/${chat}`,
  label: chat,
  kind: "local",
}));

const repoWorktreeDirectoryArb: fc.Arbitrary<LinkedDirectorySummary> = fc.tuple(
  safeSegmentArb,
  safeSegmentArb,
  safeSegmentArb,
).map(([user, repo, branchDir]) => makeDirectory({
  path: `/Users/${user}/code/${repo}/.worktrees/${branchDir}`,
  label: branchDir,
  kind: "worktree",
}));

const plainDotWorktreesDirectoryArb: fc.Arbitrary<LinkedDirectorySummary> = fc.tuple(
  safeSegmentArb,
  safeSegmentArb,
  safeSegmentArb,
).map(([user, repo, folder]) => makeDirectory({
  path: `/Users/${user}/code/${repo}/.worktrees/${folder}`,
  label: folder,
  kind: "local",
}));

const codexWorktreeDirectoryArb: fc.Arbitrary<LinkedDirectorySummary> = fc.tuple(
  safeSegmentArb,
  fc.stringMatching(/^[0-9a-f]{6}$/),
  safeSegmentArb,
).map(([user, hash, repo]) => makeDirectory({
  path: `/Users/${user}/.codex/worktrees/${hash}/${repo}`,
  label: hash,
  kind: "worktree",
}));

const ordinaryDirectoryArb: fc.Arbitrary<LinkedDirectorySummary> = fc.tuple(
  safeSegmentArb,
  safeSegmentArb,
  fc.oneof(
    fc.constant(undefined),
    safeSegmentArb,
    fc.constant(""),
  ),
).map(([user, repo, customLabel]) => {
  const path = `/Users/${user}/code/${repo}`;
  return makeDirectory({
    path,
    label: customLabel === undefined ? `directory:${path}` : customLabel,
    kind: "local",
  });
});

const anyLinkedDirectoryArb: fc.Arbitrary<LinkedDirectorySummary> = fc.oneof(
  scratchDirectoryArb,
  codexChatsDirectoryArb,
  repoWorktreeDirectoryArb,
  plainDotWorktreesDirectoryArb,
  codexWorktreeDirectoryArb,
  ordinaryDirectoryArb,
);

function readProjectedLabels(snapshot: ReturnType<typeof project>, count: number): Map<string, string | undefined> {
  const labels = new Map<string, string | undefined>();
  for (let i = 0; i < count; i++) {
    const entry = snapshot.row(i);
    expect(entry.oversized).toBeFalsy();
    if (!entry.oversized && entry.item instanceof Map) {
      const id = String(entry.item.get(1));
      const label = entry.item.get(20);
      labels.set(id, typeof label === "string" ? label : undefined);
    }
  }
  return labels;
}

describe("connect-inventory project labels", () => {
  it("emits Scratch for default scratch project directories instead of raw hash folder names", () => {
    const thread = makeThread({
      linkedDirectories: [makeDirectory({
        path: "/Users/alice/.pwragent/projects/2026-06-14-edb7d3",
        label: "2026-06-14-edb7d3",
        kind: "local",
      })],
    });

    expect(threadRow(thread, EMPTY_INDEX, 1_700_000_000_000, "list").get(20)).toBe(SCRATCH_WORKSPACE_LABEL);
    expect(threadRow(thread, EMPTY_INDEX, 1_700_000_000_000, "exact").get(20)).toBe(SCRATCH_WORKSPACE_LABEL);
    expect(threadRow(thread, EMPTY_INDEX, 1_700_000_000_000, "compact").has(20)).toBe(false);
  });

  it("emits Scratch for custom configured scratchWorkspaceRoot and profile-scoped/Windows scratch paths", () => {
    const directories: LinkedDirectorySummary[] = [
      makeDirectory({
        path: "/Volumes/Work/my-scratch/2026-08-02-434618",
        label: "2026-08-02-434618",
        kind: "local",
        scratchWorkspaceRoot: "/Volumes/Work/my-scratch",
      }),
      makeDirectory({
        path: "/Users/alice/.pwragent/profiles/dev/projects/2026-08-02-434618",
        label: "2026-08-02-434618",
        kind: "local",
      }),
      makeDirectory({
        path: "C:\\Users\\alice\\.pwragent\\projects\\2026-06-14-edb7d3",
        label: "2026-06-14-edb7d3",
        kind: "local",
      }),
    ];

    for (const directory of directories) {
      const row = threadRow(makeThread({ linkedDirectories: [directory] }), EMPTY_INDEX, 1_700_000_000_000, "list");
      expect(row.get(20)).toBe(SCRATCH_WORKSPACE_LABEL);
    }
  });

  it("collapses multiple distinct scratch threads into a single Scratch label across project() and ownerSummaries()", () => {
    const index: NavigationQueryIndex = {
      directories: [],
      evaluatedAt: 1_700_000_000_000,
      threads: [
        makeThread({
          id: "scratch-1",
          updatedAt: 20,
          linkedDirectories: [makeDirectory({
            path: "/Users/alice/.pwragent/projects/2026-06-14-edb7d3",
            label: "2026-06-14-edb7d3",
            kind: "local",
          })],
        }),
        makeThread({
          id: "scratch-2",
          updatedAt: 10,
          linkedDirectories: [makeDirectory({
            path: "/Volumes/Work/custom-scratch/2026-08-02-434618",
            label: "2026-08-02-434618",
            kind: "local",
            scratchWorkspaceRoot: "/Volumes/Work/custom-scratch",
          })],
        }),
      ],
    };

    const projected = project(index, 1n);
    const summaries = ownerSummaries(index);
    const labels = [0, 1].map((i) => {
      const entry = projected.row(i);
      expect(entry.oversized).toBeFalsy();
      return !entry.oversized && entry.item instanceof Map ? entry.item.get(20) : undefined;
    });
    const summaryLabels = [0, 1].map((i) => {
      const entry = summaries.row(i);
      expect(entry.oversized).toBeFalsy();
      return !entry.oversized && entry.item instanceof Map ? entry.item.get(20) : undefined;
    });

    expect(labels).toEqual([SCRATCH_WORKSPACE_LABEL, SCRATCH_WORKSPACE_LABEL]);
    expect(summaryLabels).toEqual([SCRATCH_WORKSPACE_LABEL, SCRATCH_WORKSPACE_LABEL]);
  });

  it("emits canonical labels for Codex Chats, .worktrees/ checkouts, Codex worktrees, and ordinary directories", () => {
    const cases: Array<{ name: string; directory: LinkedDirectorySummary; expected: string }> = [
      {
        name: "Codex Chats",
        directory: makeDirectory({
          path: "/Users/alice/Documents/Codex/2026-06-14/chat-1",
          label: "chat-1",
          kind: "local",
        }),
        expected: "Codex Chats",
      },
      {
        name: "repo .worktrees/ checkout",
        directory: makeDirectory({
          path: "/Users/alice/code/PwrAgnt/.worktrees/fix-scratch",
          label: "fix-scratch",
          kind: "worktree",
        }),
        expected: "PwrAgnt",
      },
      {
        name: "plain local .worktrees/ folder",
        directory: makeDirectory({
          path: "/Users/alice/code/PwrAgnt/.worktrees/notes",
          label: "notes",
          kind: "local",
        }),
        expected: "notes",
      },
      {
        name: "Codex worktree",
        directory: makeDirectory({
          path: "/Users/alice/.codex/worktrees/ab12cd/PwrAgnt",
          label: "ab12cd",
          kind: "worktree",
        }),
        expected: "PwrAgnt",
      },
      {
        name: "ordinary directory",
        directory: makeDirectory({
          path: "/Users/alice/code/PwrAgnt",
          label: "PwrAgnt",
          kind: "local",
        }),
        expected: "PwrAgnt",
      },
      {
        name: "ordinary directory with internal prefix label",
        directory: makeDirectory({
          path: "/Users/alice/code/PwrAgnt",
          label: "directory:/Users/alice/code/PwrAgnt",
          kind: "local",
        }),
        expected: "PwrAgnt",
      },
    ];

    for (const testCase of cases) {
      const row = threadRow(makeThread({ linkedDirectories: [testCase.directory] }), EMPTY_INDEX, 1_700_000_000_000, "list");
      expect(row.get(20), testCase.name).toBe(testCase.expected);
    }
  });

  it("prefers checkoutProject.label over linkedDirectories[0] and omits field 20 when neither exists", () => {
    const withCheckoutProject = makeThread({
      checkoutProject: { key: "directory:/Users/alice/code/Grouped", label: "Grouped Project" },
      linkedDirectories: [makeDirectory({
        path: "/Users/alice/.pwragent/projects/2026-06-14-edb7d3",
        label: "2026-06-14-edb7d3",
        kind: "local",
      })],
    });
    expect(threadRow(withCheckoutProject, EMPTY_INDEX, 1_700_000_000_000, "list").get(20)).toBe("Grouped Project");

    const withoutProject = makeThread({ linkedDirectories: [] });
    expect(threadRow(withoutProject, EMPTY_INDEX, 1_700_000_000_000, "list").has(20)).toBe(false);

    // Partial runtime/JS callers may omit `directories` on the inventory object.
    const partialIndex = { threads: [withoutProject] } as unknown as NavigationQueryIndex;
    expect(threadRow(withoutProject, partialIndex, 1_700_000_000_000, "list").has(20)).toBe(false);
    expect(project(partialIndex, 1n).row(0)).toMatchObject({ item: expect.any(Map) });
  });

  it("resolves owner-collapsed workspace rows, grouped checkouts, folded worktrees, case aliases, redirects, and home preference from index.directories", () => {
    const ownerScratch = makeThread({
      id: "owner-scratch",
      updatedAt: 70,
      linkedDirectories: [makeDirectory({
        path: "/Volumes/CustomRoot/2026-06-14-edb7d3",
        label: "2026-06-14-edb7d3",
        kind: "local",
      })],
    });
    const groupedMember = makeThread({
      id: "grouped-member",
      updatedAt: 60,
      linkedDirectories: [makeDirectory({
        path: "/Users/alice/code/PwrAgnt-secondary",
        label: "PwrAgnt-secondary",
        kind: "local",
      })],
    });
    const foldedWorktree = makeThread({
      id: "folded-worktree",
      updatedAt: 50,
      linkedDirectories: [makeDirectory({
        path: "/Users/alice/worktrees/feature-branch-xyz",
        label: "feature-branch-xyz",
        kind: "worktree",
      })],
    });
    const caseAliased = makeThread({
      id: "case-aliased",
      updatedAt: 40,
      linkedDirectories: [makeDirectory({
        path: "c:\\code\\pwragnt",
        label: "pwragnt",
        kind: "local",
      })],
    });
    const redirected = makeThread({
      id: "redirected",
      updatedAt: 30,
      linkedDirectories: [makeDirectory({
        path: "/Users/alice/old/LegacyRepo",
        label: "LegacyRepo",
        kind: "local",
      })],
    });
    const multiLinked = makeThread({
      id: "multi-linked",
      updatedAt: 20,
      linkedDirectories: [
        makeDirectory({
          path: "/Users/alice/.pwragent/worktrees/mxw4c6qy/temp-wt",
          label: "temp-wt",
          kind: "local",
        }),
        makeDirectory({
          path: "/Users/alice/code/PrimaryRepo",
          label: "PrimaryRepo",
          kind: "local",
        }),
      ],
    });
    const unlinked = makeThread({
      id: "unlinked",
      updatedAt: 10,
      linkedDirectories: [],
    });

    const checkoutGroups: ProjectCheckoutGroup[] = [{
      preferredPath: "/Users/alice/code/PwrAgnt",
      paths: ["/Users/alice/code/PwrAgnt", "/Users/alice/code/PwrAgnt-secondary"],
    }];
    const pathRedirects: ProjectPathRedirect[] = [{
      fromPath: "/Users/alice/old/LegacyRepo",
      toPath: "/Users/alice/code/ModernRepo",
      movedAt: 1_700_000_000_000,
    }];
    const builtDirectories = buildDirectorySummaries({
      threads: [ownerScratch, groupedMember, redirected, multiLinked, unlinked],
      workspaceRoots: ["/Volumes/CustomRoot"],
      checkoutGroups,
      pathRedirects,
    });
    const extraDirectories: NavigationDirectorySummary[] = [
      {
        key: "directory:/Users/alice/code/MainRepo",
        kind: "directory",
        label: "MainRepo",
        path: "/Users/alice/code/MainRepo",
        threadKeys: [],
        needsAttentionCount: 0,
      },
      {
        key: "directory:C:/Code/PwrAgnt",
        kind: "directory",
        label: "PwrAgnt",
        path: "C:/Code/PwrAgnt",
        threadKeys: [],
        needsAttentionCount: 0,
      },
    ];
    const index: NavigationQueryIndex = {
      directories: [...builtDirectories, ...extraDirectories],
      worktreeProjectAliases: {
        "directory:/Users/alice/code/MainRepo": ["directory:/Users/alice/worktrees/feature-branch-xyz"],
      },
      directoryCaseAliases: {
        "directory:C:/Code/PwrAgnt": ["directory:c:/code/pwragnt"],
      },
      threads: [ownerScratch, groupedMember, foldedWorktree, caseAliased, redirected, multiLinked, unlinked],
      evaluatedAt: 1_700_000_000_000,
    };

    const labels = readProjectedLabels(project(index, 1n), index.threads.length);
    expect(labels.get("owner-scratch")).toBe(SCRATCH_WORKSPACE_LABEL);
    expect(labels.get("grouped-member")).toBe("PwrAgnt");
    expect(labels.get("folded-worktree")).toBe("MainRepo");
    expect(labels.get("case-aliased")).toBe("PwrAgnt");
    expect(labels.get("redirected")).toBe("ModernRepo");
    expect(labels.get("multi-linked")).toBe("PrimaryRepo");
    expect(labels.get("unlinked")).toBeUndefined();
    expect(threadRow(unlinked, index, 1_700_000_000_000, "exact").has(20)).toBe(false);
  });

  it("keeps Scratch classification even if a stale kind=directory entry appears in index.directories", () => {
    const scratchThread = makeThread({
      id: "stale-scratch",
      linkedDirectories: [makeDirectory({
        path: "/Users/alice/.pwragent/projects/2026-06-14-edb7d3",
        label: "2026-06-14-edb7d3",
        kind: "local",
      })],
    });
    const index: NavigationQueryIndex = {
      directories: [{
        key: "directory:/Users/alice/.pwragent/projects/2026-06-14-edb7d3",
        kind: "directory",
        label: "2026-06-14-edb7d3",
        path: "/Users/alice/.pwragent/projects/2026-06-14-edb7d3",
        threadKeys: [buildThreadIdentityKey(scratchThread.source, scratchThread.id)],
        needsAttentionCount: 1,
      }],
      threads: [scratchThread],
      evaluatedAt: 1_700_000_000_000,
    };

    expect(threadRow(scratchThread, index, 1_700_000_000_000, "list").get(20)).toBe(SCRATCH_WORKSPACE_LABEL);
  });

  it("respects the owner directory summary for multi-linked sibling-profile scratch + repo threads", () => {
    const multiLinkedSiblingScratch = makeThread({
      id: "sibling-scratch-plus-repo",
      updatedAt: 20,
      linkedDirectories: [
        makeDirectory({
          path: "/Users/alice/.pwragent/projects/2026-06-14-edb7d3",
          label: "2026-06-14-edb7d3",
          kind: "local",
        }),
        makeDirectory({
          path: "/Users/alice/code/RealRepo",
          label: "RealRepo",
          kind: "local",
        }),
      ],
    });
    const standaloneSiblingScratch = makeThread({
      id: "sibling-scratch-only",
      updatedAt: 10,
      linkedDirectories: [
        makeDirectory({
          path: "/Users/alice/.pwragent/projects/2026-08-02-434618",
          label: "2026-08-02-434618",
          kind: "local",
        }),
      ],
    });
    const directories = buildDirectorySummaries({
      threads: [multiLinkedSiblingScratch, standaloneSiblingScratch],
      workspaceRoots: ["/Users/alice/.pwragent/profiles/dev/projects"],
    });
    const index = createNavigationQuerySnapshot({
      directories,
      threads: [multiLinkedSiblingScratch, standaloneSiblingScratch],
      evaluatedAt: 1_700_000_000_000,
    });

    expect(threadRow(multiLinkedSiblingScratch, index, 1_700_000_000_000, "list").get(20)).toBe("RealRepo");
    expect(threadRow(multiLinkedSiblingScratch, index, 1_700_000_000_000, "exact").get(20)).toBe("RealRepo");
    expect(threadRow(standaloneSiblingScratch, index, 1_700_000_000_000, "list").get(20)).toBe(SCRATCH_WORKSPACE_LABEL);
  });

  it("property: every scratch checkout collapses to SCRATCH_WORKSPACE_LABEL and never leaks raw hash labels", () => {
    fc.assert(
      fc.property(
        scratchDirectoryArb,
        fc.constantFrom("list" as const, "exact" as const),
        (directory, mode) => {
          const row = threadRow(makeThread({ linkedDirectories: [directory] }), EMPTY_INDEX, 1_700_000_000_000, mode);
          expect(row.get(20)).toBe(SCRATCH_WORKSPACE_LABEL);
        },
      ),
    );
  });

  it("property: wire field 20 matches checkoutProject precedence and classifyDirectory across all directory kinds", () => {
    fc.assert(
      fc.property(
        fc.option(
          fc.record({
            key: safeSegmentArb.map((segment) => `directory:/projects/${segment}`),
            label: fc.oneof(
              safeSegmentArb,
              fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 _.-]{99,128}[A-Za-z0-9]$/),
            ),
          }),
          { nil: undefined },
        ),
        fc.array(anyLinkedDirectoryArb, { maxLength: 3 }),
        (checkoutProject, linkedDirectories) => {
          const thread = makeThread({ checkoutProject, linkedDirectories });
          const listRow = threadRow(thread, EMPTY_INDEX, 1_700_000_000_000, "list");
          const exactRow = threadRow(thread, EMPTY_INDEX, 1_700_000_000_000, "exact");
          const compactRow = threadRow(thread, EMPTY_INDEX, 1_700_000_000_000, "compact");

          const primary = linkedDirectories[0];
          const expectedRaw = checkoutProject?.label ?? (primary ? classifyDirectory(primary).label : undefined);
          const expected = expectedRaw ? boundedText(expectedRaw, 100) : undefined;

          expect(compactRow.has(20)).toBe(false);
          if (expected === undefined) {
            expect(listRow.has(20)).toBe(false);
            expect(exactRow.has(20)).toBe(false);
          } else {
            expect(listRow.get(20)).toBe(expected);
            expect(exactRow.get(20)).toBe(expected);
            expect(expected.length).toBeLessThanOrEqual(100);
          }
        },
      ),
    );
  });

  it("property (MBT owner oracle): Connect inventory agrees with Desktop buildDirectorySummaries across scratch, grouped checkouts, redirects, worktrees, and unlinked threads", () => {
    const customScratchRoot = "/Volumes/Work/custom-scratch";
    const threadKindArb = fc.oneof(
      fc.record({ kind: fc.constant("default-scratch" as const), folder: scratchFolderArb }),
      fc.record({ kind: fc.constant("custom-scratch" as const), folder: scratchFolderArb }),
      fc.record({ kind: fc.constant("grouped-a" as const) }),
      fc.record({ kind: fc.constant("grouped-b" as const) }),
      fc.record({ kind: fc.constant("worktree" as const), repo: safeSegmentArb, branch: safeSegmentArb }),
      fc.record({ kind: fc.constant("codex-chat" as const), chat: safeSegmentArb }),
      fc.record({ kind: fc.constant("ordinary" as const), repo: safeSegmentArb }),
      fc.record({ kind: fc.constant("unlinked" as const) }),
    );

    fc.assert(
      fc.property(
        fc.array(threadKindArb, { minLength: 1, maxLength: 16, size: "max" }),
        fc.boolean(),
        (specs, groupCheckouts) => {
          const threads: NavigationThreadSummary[] = specs.map((spec, idx) => {
            const id = `t-${idx}`;
            const updatedAt = 1_700_000_000_000 + idx;
            switch (spec.kind) {
              case "default-scratch":
                return makeThread({
                  id,
                  updatedAt,
                  linkedDirectories: [makeDirectory({
                    path: `/Users/alice/.pwragent/projects/${spec.folder}`,
                    label: spec.folder,
                    kind: "local",
                  })],
                });
              case "custom-scratch":
                return makeThread({
                  id,
                  updatedAt,
                  linkedDirectories: [makeDirectory({
                    path: `${customScratchRoot}/${spec.folder}`,
                    label: spec.folder,
                    kind: "local",
                  })],
                });
              case "grouped-a":
                return makeThread({
                  id,
                  updatedAt,
                  linkedDirectories: [makeDirectory({
                    path: "/Users/alice/code/SuitePrimary",
                    label: "SuitePrimary",
                    kind: "local",
                  })],
                });
              case "grouped-b":
                return makeThread({
                  id,
                  updatedAt,
                  linkedDirectories: [makeDirectory({
                    path: "/Users/alice/code/SuiteSecondary",
                    label: "SuiteSecondary",
                    kind: "local",
                  })],
                });
              case "worktree":
                return makeThread({
                  id,
                  updatedAt,
                  linkedDirectories: [makeDirectory({
                    path: `/Users/alice/code/${spec.repo}/.worktrees/${spec.branch}`,
                    label: spec.branch,
                    kind: "worktree",
                  })],
                });
              case "codex-chat":
                return makeThread({
                  id,
                  updatedAt,
                  linkedDirectories: [makeDirectory({
                    path: `/Users/alice/Documents/Codex/2026-06-14/${spec.chat}`,
                    label: spec.chat,
                    kind: "local",
                  })],
                });
              case "ordinary":
                return makeThread({
                  id,
                  updatedAt,
                  linkedDirectories: [makeDirectory({
                    path: `/Users/alice/code/${spec.repo}`,
                    label: spec.repo,
                    kind: "local",
                  })],
                });
              case "unlinked":
                return makeThread({ id, updatedAt, linkedDirectories: [] });
            }
          });

          const checkoutGroups: ProjectCheckoutGroup[] = groupCheckouts
            ? [{
                preferredPath: "/Users/alice/code/SuitePrimary",
                paths: ["/Users/alice/code/SuitePrimary", "/Users/alice/code/SuiteSecondary"],
              }]
            : [];
          const directories = buildDirectorySummaries({
            threads,
            workspaceRoots: ["/Users/alice/.pwragent/projects", customScratchRoot],
            checkoutGroups,
          });
          const index = createNavigationQuerySnapshot({ directories, threads, evaluatedAt: 1_700_000_000_000 });

          // Oracle: Desktop Directories-lens home row per thread (excluding unlinked).
          const expectedByThreadKey = new Map<string, string>();
          for (const dir of directories) {
            if (dir.kind === "unlinked") continue;
            const label = dir.kind === "workspace" ? SCRATCH_WORKSPACE_LABEL : dir.label;
            for (const key of dir.threadKeys) expectedByThreadKey.set(key, label);
          }

          const projected = readProjectedLabels(project(index, 1n), threads.length);
          const summaries = readProjectedLabels(ownerSummaries(index), threads.length);

          for (const thread of threads) {
            const key = buildThreadIdentityKey(thread.source, thread.id);
            const expected = expectedByThreadKey.get(key);
            const exactLabel = threadRow(thread, index, 1_700_000_000_000, "exact").get(20);
            expect(projected.get(thread.id)).toBe(expected);
            expect(summaries.get(thread.id)).toBe(expected);
            expect(exactLabel).toBe(expected);
          }
        },
      ),
      { numRuns: dstRunCount(40) },
    );
  });

  it("scaling audit: scans index.directories at most once per immutable Inventory (linear O(D + N), never O(N * D)) and zero times in compact mode", () => {
    for (const [threadCount, directoryCount] of [[50, 10], [100, 20], [200, 40]] as const) {
      const threads: NavigationThreadSummary[] = Array.from({ length: threadCount }, (_, i) => {
        const dirIdx = i % directoryCount;
        const isScratch = dirIdx === 0;
        const path = isScratch
          ? `/Users/alice/.pwragent/projects/2026-06-14-${String(i).padStart(6, "0")}`
          : `/Users/alice/code/Repo-${dirIdx}`;
        return makeThread({
          id: `t-${i}`,
          updatedAt: 1_700_000_000_000 + i,
          linkedDirectories: [makeDirectory({
            path,
            label: isScratch ? `2026-06-14-${String(i).padStart(6, "0")}` : `Repo-${dirIdx}`,
            kind: "local",
          })],
        });
      });
      const rawDirectories = buildDirectorySummaries({
        threads,
        workspaceRoots: ["/Users/alice/.pwragent/projects"],
      });

      let directoryReads = 0;
      const countedDirectories = new Proxy(rawDirectories, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) directoryReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      const index: NavigationQueryIndex = {
        directories: countedDirectories,
        threads,
        evaluatedAt: 1_700_000_000_000,
      };

      // Compact mode must do zero directory indexing.
      for (let i = 0; i < 10; i++) {
        expect(threadRow(threads[i]!, index, 1_700_000_000_000, "compact").has(20)).toBe(false);
      }
      expect(directoryReads).toBe(0);

      // Full projection scans each directory at most once regardless of threadCount.
      project(index, 1n);
      expect(directoryReads).toBeLessThanOrEqual(rawDirectories.length);
      const afterFirstProject = directoryReads;

      // Repeated ownerSummaries and exact reads reuse the cached lookup with zero extra directory reads.
      ownerSummaries(index);
      for (const thread of threads) {
        threadRow(thread, index, 1_700_000_000_000, "exact");
      }
      expect(directoryReads).toBe(afterFirstProject);
    }
  });

  it("DST state-machine audit: ConnectReads, ownerSummaries, and ConnectDashboard stay consistent and publish updated project labels across async index transitions", async () => {
    type Action =
      | { kind: "toggle-grouping" }
      | { kind: "add-scratch"; folder: string }
      | { kind: "flush-live" }
      | { kind: "read-list" }
      | { kind: "read-exact"; index: number }
      | { kind: "read-gateway" };

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.constant({ kind: "toggle-grouping" as const }),
      fc.record({ kind: fc.constant("add-scratch" as const), folder: scratchFolderArb }),
      fc.constant({ kind: "flush-live" as const }),
      fc.constant({ kind: "read-list" as const }),
      fc.record({ kind: fc.constant("read-exact" as const), index: fc.integer({ min: 0, max: 3 }) }),
      fc.constant({ kind: "read-gateway" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(actionArb, { minLength: 3, maxLength: 10, size: "max" }),
        async (scheduler, actions) => {
          const customScratchRoot = "/Volumes/Work/custom-scratch";
          let grouped = false;
          let subscriberGrouped = false;
          let subscriberThreadCount = 2;
          let tick = 100;
          const localThreads: NavigationThreadSummary[] = [
            makeThread({
              id: "local-scratch",
              updatedAt: tick++,
              linkedDirectories: [makeDirectory({
                path: "/Users/alice/.pwragent/projects/2026-06-14-edb7d3",
                label: "2026-06-14-edb7d3",
                kind: "local",
              })],
            }),
            makeThread({
              id: "local-member",
              updatedAt: tick++,
              linkedDirectories: [makeDirectory({
                path: "/Users/alice/code/SuiteSecondary",
                label: "SuiteSecondary",
                kind: "local",
              })],
            }),
          ];
          const remoteThreads: NavigationThreadSummary[] = [
            makeThread({
              id: "remote-scratch",
              updatedAt: tick++,
              linkedDirectories: [makeDirectory({
                path: `${customScratchRoot}/2026-08-02-434618`,
                label: "2026-08-02-434618",
                kind: "local",
                scratchWorkspaceRoot: customScratchRoot,
              })],
            }),
          ];

          const buildSnapshot = (threads: NavigationThreadSummary[], isGrouped: boolean): NavigationQueryIndex => {
            const checkoutGroups: ProjectCheckoutGroup[] = isGrouped
              ? [{
                  preferredPath: "/Users/alice/code/SuitePrimary",
                  paths: ["/Users/alice/code/SuitePrimary", "/Users/alice/code/SuiteSecondary"],
                }]
              : [];
            const directories = buildDirectorySummaries({
              threads,
              workspaceRoots: ["/Users/alice/.pwragent/projects", customScratchRoot],
              checkoutGroups,
            });
            return createNavigationQuerySnapshot({ directories, threads: [...threads], evaluatedAt: 1_700_000_000_000 });
          };

          let localIndex = buildSnapshot(localThreads, grouped);
          const remoteIndex = buildSnapshot(remoteThreads, false);

          const loadLocalIndex = scheduler.scheduleFunction(async () => localIndex);
          const loadRemotePage = scheduler.scheduleFunction(async () => {
            const snapshot = ownerSummaries(remoteIndex);
            const items = Array.from({ length: remoteIndex.threads.length }, (_, i) => {
              const entry = snapshot.row(i);
              if (entry.oversized) throw new Error("Unexpected oversized row");
              return entry.item;
            });
            return {
              ok: true as const,
              value: {
                kind: "Page" as const,
                items,
                metadata: snapshot.metadata,
                collection_rev: snapshot.revision,
                range_rev: snapshot.revision,
                resume_epoch: snapshot.epoch,
                resume_seq: 0n,
                baseline_token: Buffer.alloc(16),
              },
            };
          });

          const remoteReader = async () => loadRemotePage();
          const remoteOwners = new Map([["remote-owner", remoteReader]]);
          const reads = new ConnectReads({
            index: async () => loadLocalIndex(),
            canonicalReview: async () => undefined,
            read: async () => ({}),
            gateway: {
              local: () => "local-owner",
              owners: () => new Map(remoteOwners),
            },
          });

          vi.useFakeTimers({
            toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
          });
          const life = new AbortController();
          let nextStreamId = 1;
          const makeSession = (peer: string) => {
            const frames: Pwf3Frame[] = [];
            const session = {
              peer,
              localId: "local-owner",
              signal: life.signal,
              send: (frame: Pwf3Frame) => { frames.push(frame); },
              sendStream: async (frame: Pwf3Frame) => { frames.push(frame); },
              refresh() {},
              role: PeerRole.owner,
              peerRole: PeerRole.client,
              authenticatedConnectIngress: true,
              features: CORE_NATIVE,
              profiles: new Map([[1, 3], [13, 2]]),
              receiveScopes: 3n,
            } as unknown as Session;
            return { session, frames };
          };
          const subscriber = makeSession("device-dst-sub");
          const reader = makeSession("device-dst-reader");

          const callCollection = async (target: typeof subscriber, scope: ReturnType<typeof tuple>) => {
            const streamId = nextStreamId++;
            let done = false;
            const pending = reads.handle({
              lane: 2,
              streamId,
              frameType: 1,
              flags: 0,
              payload: fields("collection.read", 10_000, tuple(Id.THREAD_LIST, scope, undefined, 50)),
            }, life.signal, target.session).finally(() => { done = true; });
            await drainSchedulerUntil(scheduler, () => done);
            await pending;
            const reply = target.frames.find((frame) => frame.lane === 2 && frame.streamId === streamId);
            if (!reply) throw new Error(`Missing reply for stream ${streamId}`);
            const decoded = decodeCollectionResponse(reply.payload.subarray(2));
            if (!decoded.ok || decoded.value.kind !== "Page") throw new Error("Expected Page response");
            return decoded.value;
          };

          const flushSubscriberUpdate = async () => {
            const before = subscriber.frames.filter(
              (frame) => frame.frameType === Pwf3FrameType.EventStream.EVENT_BATCH,
            ).length;
            vi.advanceTimersByTime(150);
            await drainSchedulerUntil(
              scheduler,
              () => subscriber.frames.filter(
                (frame) => frame.frameType === Pwf3FrameType.EventStream.EVENT_BATCH,
              ).length > before,
            );
            const batchFrame = subscriber.frames
              .filter((frame) => frame.frameType === Pwf3FrameType.EventStream.EVENT_BATCH)
              .at(-1)!;
            return decodeValue(eventBatch(dashboardChange), eventFields(batchFrame));
          };

          const expectedLabelFor = (id: string, isGrouped: boolean): string => {
            if (id === "local-member") return isGrouped ? "SuitePrimary" : "SuiteSecondary";
            return SCRATCH_WORKSPACE_LABEL;
          };

          try {
            // Open a live gateway dashboard subscription on a dedicated session so head reads never drop it.
            const initial = await callCollection(subscriber, tuple("gateway", "summary"));
            expect(initial.items).toHaveLength(3);
            const openFrame = eventFrame(
              Pwf3FrameType.EventStream.SUB_OPEN,
              openParams({
                subId: 1,
                topic: "dashboard",
                scope: { kind: "gateway", projection: "summary" },
                resume: { epoch: initial.resume_epoch!, seq: initial.resume_seq },
              }),
            );
            await reads.handle(openFrame, life.signal, subscriber.session);

            for (const action of actions) {
              if (action.kind === "toggle-grouping") {
                grouped = !grouped;
                localIndex = buildSnapshot(localThreads, grouped);
                reads.invalidate();
              } else if (action.kind === "add-scratch") {
                const id = `local-scratch-${localThreads.length}`;
                localThreads.push(makeThread({
                  id,
                  updatedAt: tick++,
                  linkedDirectories: [makeDirectory({
                    path: `/Users/alice/.pwragent/projects/${action.folder}`,
                    label: action.folder,
                    kind: "local",
                  })],
                }));
                localIndex = buildSnapshot(localThreads, grouped);
                reads.invalidate();
              } else if (action.kind === "flush-live") {
                if (grouped !== subscriberGrouped || localThreads.length !== subscriberThreadCount) {
                  const batch = await flushSubscriberUpdate();
                  const upserts = batch.events.flatMap((event) => event.upserts);
                  if (grouped !== subscriberGrouped) {
                    const memberUpsert = upserts.find((item) => item.summary.threadId === "local-member");
                    expect(memberUpsert?.summary.projectLabel).toBe(expectedLabelFor("local-member", grouped));
                  }
                  for (const upsert of upserts) {
                    expect(upsert.summary.projectLabel).toBe(expectedLabelFor(upsert.summary.threadId, grouped));
                  }
                  subscriberGrouped = grouped;
                  subscriberThreadCount = localThreads.length;
                }
              } else if (action.kind === "read-list") {
                const page = await callCollection(reader, inventoryScope);
                for (const raw of page.items) {
                  const row = record(raw);
                  const id = String(row.get(1));
                  expect(row.get(20)).toBe(expectedLabelFor(id, grouped));
                }
              } else if (action.kind === "read-exact") {
                const target = localThreads[action.index % localThreads.length]!;
                const page = await callCollection(reader, tuple("exact", "summary", tuple(target.id, target.source)));
                const row = record(page.items[0]);
                expect(row.get(20)).toBe(expectedLabelFor(target.id, grouped));
              } else {
                const page = await callCollection(reader, tuple("gateway", "summary"));
                for (const raw of page.items) {
                  const entry = record(raw);
                  const row = record(entry.get(2));
                  const id = String(row.get(1));
                  expect(row.get(20)).toBe(expectedLabelFor(id, grouped));
                }
              }
            }

            // Final consistency check: flip grouping relative to subscriber's last installed baseline and
            // add a scratch thread, then advance fake timers past the 100ms coalescer and assert the live
            // subscriber receives non-vacuous EVENT_BATCH upserts for both.
            grouped = !subscriberGrouped;
            const finalScratchId = `local-scratch-final-${localThreads.length}`;
            localThreads.push(makeThread({
              id: finalScratchId,
              updatedAt: tick++,
              linkedDirectories: [makeDirectory({
                path: "/Users/alice/.pwragent/projects/2026-09-10-abcdef",
                label: "2026-09-10-abcdef",
                kind: "local",
              })],
            }));
            localIndex = buildSnapshot(localThreads, grouped);
            reads.invalidate();

            const batch = await flushSubscriberUpdate();
            const eventBatches = subscriber.frames.filter(
              (frame) => frame.frameType === Pwf3FrameType.EventStream.EVENT_BATCH,
            );
            expect(eventBatches.length).toBeGreaterThan(0);

            const upserts = batch.events.flatMap((event) => event.upserts);
            const scratchUpsert = upserts.find((item) => item.summary.threadId === finalScratchId);
            expect(scratchUpsert?.summary.projectLabel).toBe(SCRATCH_WORKSPACE_LABEL);
            const memberUpsert = upserts.find((item) => item.summary.threadId === "local-member");
            expect(memberUpsert?.summary.projectLabel).toBe(expectedLabelFor("local-member", grouped));
            for (const upsert of upserts) {
              expect(upsert.summary.projectLabel).toBe(expectedLabelFor(upsert.summary.threadId, grouped));
            }

            const finalGateway = await callCollection(reader, tuple("gateway", "summary"));
            for (const raw of finalGateway.items) {
              const entry = record(raw);
              const row = record(entry.get(2));
              const id = String(row.get(1));
              expect(row.get(20)).toBe(expectedLabelFor(id, grouped));
            }
          } finally {
            life.abort();
            reads.closed(subscriber.session);
            reads.closed(reader.session);
            reads.dispose();
            vi.useRealTimers();
          }
        },
      ),
      { numRuns: dstRunCount(8) },
    );
  });

  it("never emits raw workstation paths, non-standard Unix paths, whitespace, pwr_ instance IDs, or internal project keys in wire field 20", () => {
    const opaqueLabels = [
      "/Users/dev/work/beacon",
      "/home/dev/repos/atlas",
      "/workspace/repo",
      "/repos/app",
      "./repo",
      "../repo",
      "foo\\bar",
      "   ",
      "~/dev/secret-repo",
      "C:\\Users\\dev\\repo",
      "\\\\fileserver\\share\\repo",
      "directory:/Users/dev/work/beacon",
      "proj:deadbeef1234",
      "pwr_10000001-aaaa-4bbb-8ccc-000000000001",
      "10000001-aaaa-4bbb-8ccc-000000000001",
    ];
    for (const label of opaqueLabels) {
      const thread = makeThread({
        checkoutProject: { key: "proj:opaque-check", label },
        linkedDirectories: [],
      });
      const row = threadRow(thread, EMPTY_INDEX, 1_700_000_000_000, "list");
      expect(row.has(20), `field 20 should omit opaque label: ${JSON.stringify(label)}`).toBe(false);

      // When checkoutProject.label is opaque/whitespace, fall through to a valid linked directory label.
      const fallbackThread = makeThread({
        checkoutProject: { key: "proj:opaque-check", label },
        linkedDirectories: [{
          id: "dir-1",
          kind: "local",
          label: "atlas",
          path: "/workspace/atlas",
        }],
      });
      const fallbackRow = threadRow(fallbackThread, EMPTY_INDEX, 1_700_000_000_000, "list");
      expect(fallbackRow.get(20), `should fall through past ${JSON.stringify(label)}`).toBe("atlas");
    }
  });
});
