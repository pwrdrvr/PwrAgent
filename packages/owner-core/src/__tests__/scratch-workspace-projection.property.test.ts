import fc from "fast-check";
import { expect, it } from "vitest";
import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  projectNavigationQuery,
  type NavigationQueryIndex,
} from "../navigation-query-projection";

type WorkspaceCase = {
  incomingLabel: string;
  key: string;
  path: string;
  hasThread: boolean;
  scratchpadFirst: boolean;
};

const workspaceCaseArb: fc.Arbitrary<WorkspaceCase> = fc.record({
  incomingLabel: fc.constantFrom("Workspaces", "Scratch", "Workspaces Scratchpad", ""),
  key: fc.constantFrom(
    "workspace:/Users/test/.pwragent/projects",
    "workspace:/Users/test/.pwragent/profiles/work/projects",
    "unconfigured-workspace",
  ),
  path: fc.constantFrom(
    "/Users/test/.pwragent/projects",
    "/Users/test/.pwragent/profiles/work/projects",
    "C:/Users/test/.pwragent/projects",
  ),
  hasThread: fc.boolean(),
  scratchpadFirst: fc.boolean(),
});

function checkProjectedScratchLabel(testCase: WorkspaceCase) {
  const threadKey = "codex:scratch-1";
  const thread: NavigationThreadSummary = {
    id: "scratch-1",
    source: "codex",
    title: "Scratch thread",
    titleSource: "explicit",
    updatedAt: 1_000,
    createdAt: 900,
    linkedDirectories: [
      {
        id: `${testCase.path}/2026-12-01-abc123`,
        kind: "local",
        label: "2026-12-01-abc123",
        path: `${testCase.path}/2026-12-01-abc123`,
        scratchWorkspaceRoot: testCase.path,
      },
    ],
    inbox: { inInbox: false },
  };
  const workspaceDir: NavigationDirectorySummary = {
    key: testCase.key,
    kind: "workspace",
    label: testCase.incomingLabel,
    path: testCase.path,
    threadKeys: testCase.hasThread ? [threadKey] : [],
    needsAttentionCount: 0,
    latestUpdatedAt: 1_000,
  };
  const projectDir: NavigationDirectorySummary = {
    key: "directory:/Users/test/repo",
    kind: "directory",
    label: "repo",
    path: "/Users/test/repo",
    threadKeys: [],
    needsAttentionCount: 0,
    latestUpdatedAt: 500,
  };
  const index: NavigationQueryIndex = {
    threads: testCase.hasThread ? [thread] : [],
    directories: [workspaceDir, projectDir],
  };

  const directoriesPage = projectNavigationQuery({
    index,
    request: { protocol: 2, consumer: "main-sidebar", query: { kind: "directory-index" } },
  });
  const scratchFromDirectories = directoriesPage.directories?.find(
    (directory) => directory.kind === "workspace",
  );

  const indexPage = projectNavigationQuery({
    index,
    request: {
      protocol: 2,
      consumer: "main-sidebar",
      query: { kind: "directory-index", filter: "Scratch" },
    },
  });
  const scratchFromIndexFilter = indexPage.directories?.find(
    (directory) => directory.kind === "workspace",
  );

  const mentionPage = projectNavigationQuery({
    index,
    request: {
      protocol: 2,
      consumer: "main-sidebar",
      query: { kind: "directory-index", filter: "Scratch", match: "mention" },
    },
  });
  const scratchFromMention = mentionPage.directories?.find(
    (directory) => directory.kind === "workspace",
  );

  const messagingPage = projectNavigationQuery({
    index,
    request: {
      protocol: 2,
      consumer: "main-sidebar",
      query: {
        kind: "messaging-projects",
        filter: "Scratch",
        scratchpadFirst: testCase.scratchpadFirst,
      },
    },
  });
  const scratchFromMessaging = messagingPage.directories?.find(
    (directory) => directory.kind === "workspace",
  );

  expect({
    directories: scratchFromDirectories?.label,
    indexFilter: scratchFromIndexFilter?.label,
    mention: scratchFromMention?.label,
    messaging: scratchFromMessaging?.label,
  }).toEqual({
    directories: "Scratch",
    indexFilter: "Scratch",
    mention: "Scratch",
    messaging: "Scratch",
  });
}

// Pinned counterexample: a legacy peer or pre-rename snapshot carrying label "Workspaces".
it("canonicalizes legacy Workspaces summaries to Scratch across projected queries", () => {
  checkProjectedScratchLabel({
    incomingLabel: "Workspaces",
    key: "workspace:/Users/test/.pwragent/projects",
    path: "/Users/test/.pwragent/projects",
    hasThread: true,
    scratchpadFirst: true,
  });
});

it("always projects and matches kind=workspace directories as Scratch", () => {
  fc.assert(fc.property(workspaceCaseArb, checkProjectedScratchLabel), {
    numRuns: Number(process.env.MBT_RUNS ?? 50),
  });
});
