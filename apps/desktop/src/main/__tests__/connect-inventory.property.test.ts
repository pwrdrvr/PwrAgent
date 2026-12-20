import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { LinkedDirectorySummary } from "@pwragent/shared/contracts/normalized-app-server";
import { classifyDirectory, SCRATCH_WORKSPACE_LABEL } from "@pwragent/shared/directory-navigation";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { boundedText, ownerSummaries, project, threadRow } from "../federation/connect-inventory";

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
              fc.string({ minLength: 101, maxLength: 130 }),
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
});
