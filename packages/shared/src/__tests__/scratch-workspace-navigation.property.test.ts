import fc from "fast-check";
import { expect, it } from "vitest";
import { rankDirectoryMentionMatches } from "../directory-mention-match";
import { buildDirectorySummaries, classifyDirectory } from "../directory-navigation";
import { findRemoteHomeDirectoryIndex, remoteThreadPlaceholderDirectory } from "../federation-project-match";
import { buildNavigationSnapshot } from "../navigation-state";
import type { AppServerThreadSummary } from "../contracts/normalized-app-server";

it("groups scratch links using the owner's configured profile roots", () => {
  fc.assert(fc.property(fc.nat(), fc.boolean(), (suffix, windows) => {
    const home = windows ? `C:/Outpost-${suffix}` : `/outpost-${suffix}`;
    const root = `${home}/profiles/Work/projects`;
    const directoryPath = (path: string) => windows ? path.toUpperCase().replaceAll("/", "\\") : path;
    const thread = (id: string, path: string): AppServerThreadSummary => ({
      id, source: "codex", title: id, titleSource: "explicit",
      linkedDirectories: [{ id: path, label: id, kind: "local", path }],
    });
    const snapshot = buildNavigationSnapshot({
      backend: "all", fetchedAt: 0, firstSnapshot: true, unchanged: false,
      overlayByThreadKey: {}, previousKnownThreadKeys: [], workspaceRoots: [root],
      threads: [
        thread("scratch", directoryPath(`${root}/2026-11-22-a1b2c3`)),
        thread("inactive", directoryPath(`${home}/profiles/Other/projects/2026-11-22-d4e5f6`)),
        thread("external", directoryPath(`${root}-extra/2026-11-22-000001`)),
      ],
    });
    expect(snapshot.directories.map(({ kind, threadKeys }) => ({ kind, threadKeys }))).toEqual([
      { kind: "directory", threadKeys: ["codex:external"] },
      { kind: "workspace", threadKeys: ["codex:scratch"] },
    ]);
    const scratch = snapshot.threads[0]!;
    expect(scratch.linkedDirectories[0]?.path).toBe(directoryPath(`${root}/2026-11-22-a1b2c3`));
    expect(classifyDirectory(scratch.linkedDirectories[0]!)).toMatchObject({ key: `workspace:${root}`, path: root });
    const viewerDirectories = [
      { kind: "directory", key: "directory:/elsewhere", label: "scratch", path: "/elsewhere" },
      { kind: "workspace", key: "workspace:/viewer/projects", label: "Workspaces", path: "/viewer/projects" },
    ] as const;
    expect(findRemoteHomeDirectoryIndex(viewerDirectories, scratch)).toBe(1);
    expect(findRemoteHomeDirectoryIndex(viewerDirectories, snapshot.threads[1]!)).toBeUndefined();
  }));
});

function checkInactiveWorktreeAlias(home: string, label: string) {
  const inactivePath = `${home}/profiles/other/projects/${label}`;
  const path = `${home}/.codex/worktrees/ab12/${label}`;
  const thread = (id: string, cwd: string): AppServerThreadSummary => ({
    id, source: "codex", title: id, titleSource: "explicit",
    linkedDirectories: [{ id: cwd, kind: "local", label, path: cwd }],
  });
  const directories = (threads: AppServerThreadSummary[]) => buildNavigationSnapshot({
    backend: "all", fetchedAt: 1, firstSnapshot: true, unchanged: false,
    overlayByThreadKey: {}, previousKnownThreadKeys: [],
    workspaceRoots: [`${home}/profiles/default/projects`], threads,
  }).directories;
  const worktree = thread("worktree", path);
  const visible = directories([worktree]);
  expect(visible).toMatchObject([{ path, threadKeys: ["codex:worktree"] }]);
  expect(directories([thread("inactive", inactivePath), worktree])).toEqual(visible);
}

it("keeps a same-named worktree from borrowing an inactive custom scratch path", () => {
  checkInactiveWorktreeAlias("/state", "catalog");
});

it("keeps worktree placement independent of a same-named inactive scratch link", () => {
  fc.assert(fc.property(fc.constantFrom("/state", "C:/Outpost"), fc.nat(), (home, suffix) => {
    checkInactiveWorktreeAlias(home, `catalog-${suffix}`);
  }));
});

function checkCanonicalScratchLabel(params: {
  windows: boolean;
  legacyHomeDir: boolean;
  profileName?: string;
  persistedLaunchpadLabel?: string;
  remoteLinkedLabel: string;
}) {
  const baseHome = params.windows ? "C:/Users/dev" : "/Users/dev";
  const dotDir = params.legacyHomeDir ? ".pwragnt" : ".pwragent";
  const root = params.profileName
    ? `${baseHome}/${dotDir}/profiles/${params.profileName}/projects`
    : `${baseHome}/${dotDir}/projects`;
  const rawPath = `${root}/2026-12-01-a1b2c3`;
  const threadPath = params.windows ? rawPath.replaceAll("/", "\\") : rawPath;
  const linked = {
    id: threadPath,
    kind: "local" as const,
    label: params.remoteLinkedLabel,
    path: threadPath,
  };
  const classified = classifyDirectory(linked);
  const key = `workspace:${root}`;
  const summaries = buildDirectorySummaries({
    threads: [
      {
        id: "t1",
        source: "codex",
        title: "Scratch chat",
        titleSource: "explicit",
        updatedAt: 1_000,
        createdAt: 900,
        linkedDirectories: [linked],
        inbox: { inInbox: false },
      },
    ],
    launchpadsByKey: params.persistedLaunchpadLabel !== undefined
      ? {
          [key]: {
            directoryKey: key,
            directoryKind: "workspace",
            directoryLabel: params.persistedLaunchpadLabel,
            directoryPath: root,
            backend: "codex",
            executionMode: "default",
            workMode: "local",
            prompt: "draft",
            createdAt: 1_000,
            updatedAt: 1_100,
          },
        }
      : undefined,
    workspaceRoots: [root],
  });
  const workspaceSummary = summaries.find((summary) => summary.kind === "workspace");
  const placeholder = remoteThreadPlaceholderDirectory({ linkedDirectories: [linked] });
  const mentionMatches = rankDirectoryMentionMatches(
    [{ kind: "workspace", label: params.persistedLaunchpadLabel || "Workspaces", path: root }],
    "Scratch",
  );

  expect({
    classifiedKind: classified.kind,
    classifiedLabel: classified.label,
    summaryLabel: workspaceSummary?.label,
    launchpadLabel: workspaceSummary?.launchpad?.directoryLabel,
    placeholderLabel: placeholder?.label,
    mentionMatched: mentionMatches.length,
  }).toEqual({
    classifiedKind: "workspace",
    classifiedLabel: "Scratch",
    summaryLabel: "Scratch",
    launchpadLabel: params.persistedLaunchpadLabel !== undefined ? "Scratch" : undefined,
    placeholderLabel: "Scratch",
    mentionMatched: 1,
  });
}

// Pinned counterexample: persisted SQLite workspace launchpad carrying legacy "Workspaces" label.
it("canonicalizes legacy Workspaces launchpads and scratch paths to Scratch", () => {
  checkCanonicalScratchLabel({
    windows: false,
    legacyHomeDir: false,
    profileName: "default",
    persistedLaunchpadLabel: "Workspaces",
    remoteLinkedLabel: "2026-12-01-a1b2c3",
  });
});

it("labels every scratch workspace Scratch across classification, launchpads, placeholders, and mentions", () => {
  fc.assert(
    fc.property(
      fc.record({
        windows: fc.boolean(),
        legacyHomeDir: fc.boolean(),
        profileName: fc.option(fc.constantFrom("default", "work"), { nil: undefined }),
        persistedLaunchpadLabel: fc.option(
          fc.constantFrom("Workspaces", "Scratch", "", "workspace:/tmp/projects"),
          { nil: undefined },
        ),
        remoteLinkedLabel: fc.constantFrom("Workspaces", "Scratch", "2026-12-01-a1b2c3"),
      }),
      checkCanonicalScratchLabel,
    ),
    { numRuns: 50 },
  );
});
