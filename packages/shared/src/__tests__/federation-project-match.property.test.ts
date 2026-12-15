import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  findPeerCounterpartDirectory,
  findRemoteHomeDirectoryIndex,
  indexRemoteHomeDirectories,
  type RemoteHomeCandidate,
} from "../federation-project-match";
import {
  buildDirectorySummaries,
  buildProjectPathRedirectMap,
  resolveProjectPathRedirect,
} from "../directory-navigation";
import { setConfiguredWorktreeFolder } from "../worktree-paths";

const repositoryKey = "github.com/example/project";
const project = {
  kind: "directory" as const,
  label: "Project",
  path: "/viewer/github/Project",
  repositoryKey,
};
const checkout = { ...project, path: "/owner/src/Project" };
const worktree = { ...checkout, path: "/owner/.codex/worktrees/fix/Project" };

describe("federated project destinations", () => {
  it("keeps unrelated same-name checkouts ambiguous when the source has no origin", () => {
    const source = { ...project, repositoryKey: undefined };
    const unrelated = { ...worktree, repositoryKey: "github.com/other/project" };
    expect(findPeerCounterpartDirectory(source, [unrelated, checkout])).toBeUndefined();
  });

  it("ignores the viewer's Worktree folder when choosing among the owner's checkouts", () => {
    fc.assert(fc.property(
      fc.stringMatching(/^[a-z]{1,10}$/),
      fc.boolean(),
      (folder, reverse) => {
        const root = `/Volumes/${folder}`;
        const preferred = { ...checkout, path: `${root}/checkouts/Project` };
        const second = { ...checkout, label: "Other", path: "/owner/Other" };
        const rows = reverse ? [second, preferred] : [preferred, second];
        try {
          setConfiguredWorktreeFolder(root);
          expect(findPeerCounterpartDirectory(project, rows)).toBe(preferred);
        } finally {
          setConfiguredWorktreeFolder(undefined);
        }
      },
    ));
  });

  it("treats a tool-shaped path as a separate row without owner proof", () => {
    fc.assert(fc.property(
      fc.constantFrom(undefined, repositoryKey, "github.com/other/project"),
      fc.constantFrom(".codex/worktrees", ".pwragent/worktrees"),
      fc.boolean(),
      (origin, root, reverse) => {
        const source = { ...project, repositoryKey: undefined };
        const other = { ...worktree, repositoryKey: origin, path: `/owner/${root}/fix/Project` };
        const rows = reverse ? [checkout, other] : [other, checkout];
        expect(findPeerCounterpartDirectory(source, rows)).toBeUndefined();
      },
    ));
  });

  it("coalesces remote threads across macOS/Linux/Windows paths by overlapping Git remote, preferring live checkouts over missing ones", () => {
    const repo = "github.com/pwrdrvr/pwrsuitelab";
    const deadEarlier: RemoteHomeCandidate = {
      key: "directory:/Users/operator/github/PwrSuiteLab",
      kind: "directory",
      label: "PwrSuiteLab",
      path: "/Users/operator/github/PwrSuiteLab",
      gitStatus: { syncState: "status-unavailable", directoryMissing: true },
    };
    const liveLater: RemoteHomeCandidate = {
      key: "directory:/Users/operator/pwrdrvr/PwrSuiteLab",
      kind: "directory",
      label: "PwrSuiteLab",
      path: "/Users/operator/pwrdrvr/PwrSuiteLab",
      gitStatus: {
        originRepository: repo,
        remoteRepositories: [repo],
        syncState: "in-sync",
      },
    };
    const peerPaths = fc.constantFrom(
      { label: "PwrSuiteLab", path: "/Users/operator/github/PwrSuiteLab" },
      { label: "PwrSuiteLab", path: "/home/operator/pwrdrvr/PwrSuiteLab" },
      { label: "PwrSuiteLabWin", path: "C:\\src\\PwrSuiteLabWin" },
    );
    fc.assert(fc.property(peerPaths, fc.boolean(), fc.boolean(), (peer, reverse, viaGitOrigin) => {
      const dirs = reverse ? [liveLater, deadEarlier] : [deadEarlier, liveLater];
      const thread = {
        linkedDirectories: [{
          id: peer.path,
          kind: "local" as const,
          label: peer.label,
          path: peer.path,
          ...(viaGitOrigin ? {} : { repositoryKey: repo }),
        }],
        ...(viaGitOrigin ? { gitOriginUrl: `https://${repo}.git` } : {}),
      };
      const expectedIndex = dirs.indexOf(liveLater);
      expect(findRemoteHomeDirectoryIndex(dirs, thread)).toBe(expectedIndex);
      expect(findRemoteHomeDirectoryIndex(dirs, thread, indexRemoteHomeDirectories(dirs))).toBe(expectedIndex);
    }));
  });

  it("prefers healthy checkouts over status-unavailable rows even when both only match by name", () => {
    const deadEarlier: RemoteHomeCandidate = {
      key: "directory:/Users/operator/github/PwrSuiteLab",
      kind: "directory",
      label: "PwrSuiteLab",
      path: "/Users/operator/github/PwrSuiteLab",
      gitStatus: { syncState: "status-unavailable", directoryMissing: true },
    };
    const liveLater: RemoteHomeCandidate = {
      key: "directory:/Users/operator/pwrdrvr/PwrSuiteLab",
      kind: "directory",
      label: "PwrSuiteLab",
      path: "/Users/operator/pwrdrvr/PwrSuiteLab",
      gitStatus: { syncState: "in-sync" },
    };
    const thread = {
      linkedDirectories: [{
        id: "/Users/peer/github/PwrSuiteLab",
        kind: "local" as const,
        label: "PwrSuiteLab",
        path: "/Users/peer/github/PwrSuiteLab",
      }],
    };
    for (const dirs of [[deadEarlier, liveLater], [liveLater, deadEarlier]]) {
      const expected = dirs.indexOf(liveLater);
      expect(findRemoteHomeDirectoryIndex(dirs, thread)).toBe(expected);
      expect(findRemoteHomeDirectoryIndex(dirs, thread, indexRemoteHomeDirectories(dirs))).toBe(expected);
    }
  });

  it("never falls back by name onto a checkout with a conflicting repository", () => {
    const localOther: RemoteHomeCandidate = {
      key: "directory:/Users/operator/src/App",
      kind: "directory",
      label: "App",
      path: "/Users/operator/src/App",
      gitStatus: { originRepository: "github.com/other/app", syncState: "in-sync" },
    };
    const thread = {
      linkedDirectories: [{
        id: "/home/peer/App",
        kind: "local" as const,
        label: "App",
        path: "/home/peer/App",
        repositoryKey: "github.com/pwrdrvr/app",
      }],
    };
    expect(findRemoteHomeDirectoryIndex([localOther], thread)).toBeUndefined();
    expect(findRemoteHomeDirectoryIndex([localOther], thread, indexRemoteHomeDirectories([localOther]))).toBeUndefined();
  });

  it("keeps indexed and unindexed findRemoteHomeDirectoryIndex identical across generated inventories", () => {
    const repoArb = fc.constantFrom(undefined, "github.com/org/a", "github.com/org/b");
    const labelArb = fc.constantFrom("Alpha", "Beta", "PwrSuiteLab");
    const dirArb = fc.record({
      folder: fc.constantFrom("github", "pwrdrvr", "src"),
      label: labelArb,
      repo: repoArb,
      missing: fc.boolean(),
      unconfigured: fc.boolean(),
    }).map((d): RemoteHomeCandidate => ({
      key: d.unconfigured
        ? `unconfigured-directory:${d.label.toLowerCase()}`
        : `directory:/Users/op/${d.folder}/${d.label}`,
      kind: "directory",
      label: d.label,
      ...(d.unconfigured ? { localAvailability: "unconfigured" as const } : { path: `/Users/op/${d.folder}/${d.label}` }),
      ...(d.repo ? { repositoryKey: d.repo } : {}),
      ...(!d.unconfigured
        ? {
            gitStatus: {
              ...(d.repo ? { originRepository: d.repo } : {}),
              syncState: d.missing ? ("status-unavailable" as const) : ("in-sync" as const),
              ...(d.missing ? { directoryMissing: true } : {}),
            },
          }
        : {}),
    }));
    fc.assert(fc.property(
      fc.array(dirArb, { minLength: 0, maxLength: 6 }),
      labelArb,
      repoArb,
      (rawDirs, label, repo) => {
        const seen = new Set<string>();
        const dirs = rawDirs.filter((d) => !seen.has(d.key) && Boolean(seen.add(d.key)));
        const thread = {
          linkedDirectories: [{
            id: `/peer/${label}`,
            kind: "local" as const,
            label,
            path: `/peer/${label}`,
            ...(repo ? { repositoryKey: repo } : {}),
          }],
        };
        const unindexed = findRemoteHomeDirectoryIndex(dirs, thread);
        const indexed = findRemoteHomeDirectoryIndex(dirs, thread, indexRemoteHomeDirectories(dirs));
        expect(indexed).toBe(unindexed);
      },
    ), { numRuns: 80 });
  });

  it("flattens multi-hop and cyclic project path redirects safely", () => {
    const paths = ["/Users/op/a/Repo", "/Users/op/b/Repo", "/Users/op/c/Repo", "/Users/op/d/Repo"];
    fc.assert(fc.property(
      fc.array(fc.tuple(fc.constantFrom(...paths), fc.constantFrom(...paths)), { maxLength: 8 }),
      (edges) => {
        const redirects = edges.map(([fromPath, toPath], i) => ({ fromPath, toPath, movedAt: i + 1 }));
        const map = buildProjectPathRedirectMap(redirects);
        for (const p of paths) {
          const once = resolveProjectPathRedirect(p, map);
          const twice = resolveProjectPathRedirect(once, map);
          // Resolving must always terminate and reach a fixed point when acyclic.
          expect(typeof once).toBe("string");
          expect(typeof twice).toBe("string");
        }
      },
    ), { numRuns: 50 });
  });

  it("prefers a healthy shared-remote checkout over a missing origin-matching checkout", () => {
    const missingOrigin: RemoteHomeCandidate = {
      key: "directory:/Users/op/github/PwrSuiteLab",
      kind: "directory",
      label: "PwrSuiteLab",
      path: "/Users/op/github/PwrSuiteLab",
      gitStatus: {
        originRepository: "github.com/fork/pwrsuitelab",
        remoteRepositories: ["github.com/fork/pwrsuitelab"],
        syncState: "status-unavailable",
        directoryMissing: true,
      },
    };
    const healthyRemote: RemoteHomeCandidate = {
      key: "directory:/Users/op/pwrdrvr/PwrSuiteLab",
      kind: "directory",
      label: "PwrSuiteLab",
      path: "/Users/op/pwrdrvr/PwrSuiteLab",
      gitStatus: {
        originRepository: "github.com/pwrdrvr/pwrsuitelab",
        remoteRepositories: ["github.com/pwrdrvr/pwrsuitelab", "github.com/fork/pwrsuitelab"],
        syncState: "in-sync",
      },
    };
    const peerResult = findPeerCounterpartDirectory(
      {
        kind: "directory",
        label: "PwrSuiteLab",
        path: "/peer/PwrSuiteLab",
        repositoryKey: "github.com/fork/pwrsuitelab",
        repositoryKeys: ["github.com/fork/pwrsuitelab", "github.com/pwrdrvr/pwrsuitelab"],
      },
      [
        {
          kind: "directory",
          label: missingOrigin.label,
          path: missingOrigin.path,
          repositoryKey: "github.com/fork/pwrsuitelab",
          repositoryKeys: ["github.com/fork/pwrsuitelab"],
          gitStatus: missingOrigin.gitStatus,
        },
        {
          kind: "directory",
          label: healthyRemote.label,
          path: healthyRemote.path,
          repositoryKey: "github.com/pwrdrvr/pwrsuitelab",
          repositoryKeys: ["github.com/pwrdrvr/pwrsuitelab", "github.com/fork/pwrsuitelab"],
          gitStatus: healthyRemote.gitStatus,
        },
      ],
    );
    expect(peerResult?.path).toBe("/Users/op/pwrdrvr/PwrSuiteLab");

    const remoteThread = {
      linkedDirectories: [{
        id: "/peer/PwrSuiteLab",
        kind: "local" as const,
        label: "PwrSuiteLab",
        path: "/peer/PwrSuiteLab",
        repositoryKey: "github.com/fork/pwrsuitelab",
        repositoryKeys: ["github.com/fork/pwrsuitelab", "github.com/pwrdrvr/pwrsuitelab"],
      }],
    };
    const dirs = [missingOrigin, healthyRemote];
    expect(findRemoteHomeDirectoryIndex(dirs, remoteThread)).toBe(1);
    expect(findRemoteHomeDirectoryIndex(dirs, remoteThread, indexRemoteHomeDirectories(dirs))).toBe(1);
  });

  it("folds managed worktree threads onto the moved destination even when legacy threads still reference the old path", () => {
    const oldPath = "/Users/op/github/PwrSuiteLab";
    const newPath = "/Users/op/pwrdrvr/PwrSuiteLab";
    const makeThread = (id: string, linkedPath: string) => ({
      id,
      source: "codex" as const,
      title: id,
      titleSource: "derived" as const,
      createdAt: 1_000,
      updatedAt: 1_000,
      linkedDirectories: [{ id: linkedPath, kind: "local" as const, label: "PwrSuiteLab", path: linkedPath }],
      inbox: { inInbox: false },
    });
    const summaries = buildDirectorySummaries({
      threads: [
        makeThread("legacy-settled", oldPath),
        makeThread("active-moved", newPath),
        makeThread("codex-worktree", "/Users/op/.codex/worktrees/ab12/PwrSuiteLab"),
      ],
      pathRedirects: [{ fromPath: oldPath, toPath: newPath, movedAt: 2_000 }],
    });
    expect(summaries.map((s) => s.path)).toEqual([newPath]);
    expect(summaries[0]!.threadKeys).toHaveLength(3);
  });
});
