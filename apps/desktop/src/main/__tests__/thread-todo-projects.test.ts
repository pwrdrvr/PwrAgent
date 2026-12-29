import { describe, expect, it } from "vitest";
import {
  findPeerThreadTodoProject,
  hydrateThreadTodosProjectIdentity,
  matchThreadTodoProject,
  threadTodoProjectChoices,
  threadTodoProjectIdentity,
  type ThreadTodoProjectCandidate,
} from "../thread-todos/thread-todo-projects";

const CANDIDATES: ThreadTodoProjectCandidate[] = [
  { key: "directory:/src/pwragent", label: "PwrAgent", kind: "directory", path: "/src/pwragent" },
  { key: "directory:/src/PwrSnap", label: "PwrSnap", kind: "directory", path: "/src/PwrSnap" },
  { key: "directory:/src/pwrgit", label: "pwrgit", kind: "directory", path: "/src/pwrgit" },
  { key: "directory:/forks/pwrgit", label: "pwrgit (fork)", kind: "directory", path: "/forks/pwrgit" },
  { key: "workspace:notes", label: "Notes", kind: "workspace" },
];

describe("matchThreadTodoProject", () => {
  it("matches a name without regard to case", () => {
    expect(matchThreadTodoProject("pwrsnap", CANDIDATES)).toEqual({
      ok: true,
      project: { key: "directory:/src/PwrSnap", label: "PwrSnap", path: "/src/PwrSnap" },
    });
  });

  it("prefers an exact path or key over a name", () => {
    const byPath = matchThreadTodoProject("/forks/pwrgit/", CANDIDATES);
    expect(byPath).toMatchObject({ ok: true, project: { key: "directory:/forks/pwrgit" } });
    const byKey = matchThreadTodoProject("directory:/src/pwrgit", CANDIDATES);
    expect(byKey).toMatchObject({ ok: true, project: { key: "directory:/src/pwrgit" } });
  });

  it("refuses a name two projects share instead of guessing", () => {
    const match = matchThreadTodoProject("pwrgit", CANDIDATES);
    expect(match.ok).toBe(false);
    expect(!match.ok && match.message).toContain("/src/pwrgit, /forks/pwrgit");
  });

  it("names the known projects when nothing matches, and never a workspace", () => {
    expect(matchThreadTodoProject("Notes", CANDIDATES)).toEqual({
      ok: false,
      message: 'No project named "Notes". Known projects: PwrAgent, PwrSnap, pwrgit, pwrgit (fork). list_instance_projects gives each one\'s projectKey.',
    });
  });

  it("resolves a path inside a project to that project", () => {
    expect(matchThreadTodoProject("/src/PwrSnap/apps/agent", CANDIDATES)).toMatchObject({
      ok: true,
      project: { key: "directory:/src/PwrSnap" },
    });
    // A sibling whose name only starts with the root is not inside it.
    expect(matchThreadTodoProject("/src/pwragent-docs", CANDIDATES).ok).toBe(false);
  });

  it("prefers the deepest project when one holds another", () => {
    const nested: ThreadTodoProjectCandidate[] = [
      ...CANDIDATES,
      { key: "directory:/src/pwragent/vendor/lib", label: "lib", kind: "directory", path: "/src/pwragent/vendor/lib" },
    ];
    expect(matchThreadTodoProject("/src/pwragent/vendor/lib/src", nested)).toMatchObject({
      ok: true,
      project: { key: "directory:/src/pwragent/vendor/lib" },
    });
  });

  it("tries a path again without case, as macOS and Windows compare it", () => {
    expect(matchThreadTodoProject("/src/pwrsnap/apps/agent", CANDIDATES)).toMatchObject({
      ok: true,
      project: { key: "directory:/src/PwrSnap" },
    });
    expect(matchThreadTodoProject("/SRC/PWRSNAP", CANDIDATES)).toMatchObject({
      ok: true,
      project: { key: "directory:/src/PwrSnap" },
    });
  });

  it("resolves a worktree outside the project by its folder name", () => {
    expect(matchThreadTodoProject("~/.codex/worktrees/k3p/PwrSnap", CANDIDATES)).toMatchObject({
      ok: true,
      project: { key: "directory:/src/PwrSnap" },
    });
    expect(matchThreadTodoProject("C:\\worktrees\\k3p\\pwragent", CANDIDATES)).toMatchObject({
      ok: true,
      project: { key: "directory:/src/pwragent" },
    });
    // Two clones share the folder name: refused, as a bare name would be.
    const match = matchThreadTodoProject("/tmp/worktrees/abc/pwrgit", CANDIDATES);
    expect(match.ok).toBe(false);
  });
});

describe("threadTodoProjectChoices", () => {
  it("offers Scratch in the operator picker without adding it to agent name matching", () => {
    const scratch = { key: "workspace:/projects", kind: "workspace" as const, label: "Scratch", path: "/projects" };
    expect(threadTodoProjectChoices([scratch], true)).toEqual([{ key: scratch.key, label: scratch.label, path: scratch.path }]);
    expect(matchThreadTodoProject("Scratch", [scratch])).toMatchObject({ ok: false });
  });

  it("lists directories once each, without workspaces", () => {
    expect(threadTodoProjectChoices([...CANDIDATES, CANDIDATES[0]!]).map((project) => project.label))
      .toEqual(["PwrAgent", "PwrSnap", "pwrgit", "pwrgit (fork)"]);
  });
});

describe("findPeerThreadTodoProject", () => {
  const peer: ThreadTodoProjectCandidate[] = [
    { key: "directory:/Users/peer/code/snap", label: "PwrSnap", kind: "directory", path: "/Users/peer/code/snap" },
    { key: "directory:/Users/peer/code/pwragent", label: "agent", kind: "directory", path: "/Users/peer/code/pwragent" },
  ];

  it("matches a peer's project by label, then by folder name", () => {
    expect(findPeerThreadTodoProject(
      { key: "directory:/src/PwrSnap", label: "PwrSnap", path: "/src/PwrSnap" },
      peer,
    )?.key).toBe("directory:/Users/peer/code/snap");
    expect(findPeerThreadTodoProject(
      { key: "directory:/src/pwragent", label: "PwrAgent", path: "/src/pwragent" },
      peer,
    )?.key).toBe("directory:/Users/peer/code/pwragent");
  });

  it("finds nothing for a project the peer does not have", () => {
    expect(findPeerThreadTodoProject(
      { key: "directory:/src/pwrgit", label: "pwrgit", path: "/src/pwrgit" },
      peer,
    )).toBeUndefined();
  });
});

describe("matching a project across machines by its repository", () => {
  const ORIGIN = "github.com/pwrdrvr/pwragent";
  // The Mac files the checkout as PwrAgnt; the Windows peer as PwrAgent.
  const mac: ThreadTodoProjectCandidate[] = [
    { key: "directory:/Users/fixture/src/PwrAgnt", label: "PwrAgnt", kind: "directory",
      path: "/Users/fixture/src/PwrAgnt", repositoryKey: ORIGIN },
  ];
  const card = { key: "directory:/Users/fixture/src/PwrAgnt", label: "PwrAgnt", path: "/Users/fixture/src/PwrAgnt" };
  const windows: ThreadTodoProjectCandidate[] = [
    // A same-named folder that clones something else must lose to the origin.
    { key: "directory:C:/scratch/PwrAgnt", label: "PwrAgnt", kind: "directory",
      path: "C:\\scratch\\PwrAgnt", repositoryKey: "github.com/fixture-user/pwragnt-notes" },
    { key: "directory:C:/src/PwrAgent", label: "PwrAgent", kind: "directory",
      path: "C:\\src\\PwrAgent", repositoryKey: ORIGIN },
  ];

  it("reads the card's repository from this machine's row, by key and then by path", () => {
    expect(threadTodoProjectIdentity(card, mac)).toEqual({ ...card, repositoryKey: ORIGIN });
    expect(threadTodoProjectIdentity({ ...card, key: "directory:stale" }, mac).repositoryKey).toBe(ORIGIN);
    expect(threadTodoProjectIdentity(card, [])).toEqual(card);
  });

  it("uses the same exact path as the card preview only when no repository identity is known", () => {
    const samePath = { ...card, label: "renamed", kind: "directory" as const, repositoryKey: "other/repo" };
    const sameName = { ...windows[1]!, label: card.label };
    expect(findPeerThreadTodoProject(card, [sameName, samePath])).toBe(samePath);
    expect(findPeerThreadTodoProject({ ...card, repositoryKey: ORIGIN }, [sameName, samePath])).toBe(sameName);
  });

  it("finds the peer's copy under another name by its origin", () => {
    const identity = threadTodoProjectIdentity(card, mac);
    expect(findPeerThreadTodoProject(identity, windows)?.key).toBe("directory:C:/src/PwrAgent");
  });

  it("finds a fork's copy through a shared fetch remote", () => {
    const fork = [{ key: "directory:C:/src/agent-fork", label: "agent-fork", kind: "directory" as const,
      path: "C:\\src\\agent-fork", repositoryKey: "github.com/fixture-user/pwragent", repositoryKeys: [ORIGIN] }];
    expect(findPeerThreadTodoProject({ ...card, repositoryKey: ORIGIN }, fork)?.key).toBe("directory:C:/src/agent-fork");
  });

  it("never matches two different repositories by name", () => {
    expect(findPeerThreadTodoProject({ ...card, repositoryKey: ORIGIN }, [windows[0]!])).toBeUndefined();
  });

  it("falls back to the name, including a Windows folder name, when either side has no remote", () => {
    const unknown = [{ key: "directory:C:/src/PwrAgnt", label: "agent", kind: "directory" as const, path: "C:\\src\\PwrAgnt" }];
    expect(findPeerThreadTodoProject({ ...card, repositoryKey: ORIGIN }, unknown)?.key).toBe("directory:C:/src/PwrAgnt");
    expect(findPeerThreadTodoProject(card, unknown)?.key).toBe("directory:C:/src/PwrAgnt");
  });

  it("skips a row the peer has no checkout for", () => {
    expect(findPeerThreadTodoProject({ ...card, repositoryKey: ORIGIN }, [
      { ...windows[1]!, localAvailability: "unconfigured" },
    ])).toBeUndefined();
  });

  it("ignores malformed repository keys in a peer's request", () => {
    const request = { ...card, repositoryKey: 42, repositoryKeys: [null, ORIGIN] } as unknown as typeof card;
    expect(findPeerThreadTodoProject(request, windows)?.key).toBe("directory:C:/src/PwrAgent");
  });

  it("hydrates missing canonical repository identity onto stored to-do cards in O(P + T) without extra git spawns", () => {
    const stored = [
      {
        id: "t1",
        backend: "codex" as const,
        threadId: "th-1",
        kind: "reminder" as const,
        status: "open" as const,
        title: "Older stored card",
        sourceProject: { key: "directory:/Users/fixture/src/PwrAgnt", label: "PwrAgnt", path: "/Users/fixture/src/PwrAgnt" },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "t2",
        backend: "codex" as const,
        threadId: "th-2",
        kind: "reminder" as const,
        status: "open" as const,
        title: "Already stamped",
        sourceProject: {
          key: "directory:/Users/fixture/src/PwrAgnt",
          label: "PwrAgnt",
          path: "/Users/fixture/src/PwrAgnt",
          repositoryKey: ORIGIN,
        },
        createdAt: 2,
        updatedAt: 2,
      },
    ];
    const peer = { ...stored[0]!, targetProject: stored[0]!.sourceProject,
      action: { type: "start_thread" as const, prompt: "Go",
        directorDestination: { instanceId: "peer", instanceLabel: "Studio", isLocal: false } },
    };
    const hydrated = hydrateThreadTodosProjectIdentity([...stored, peer], mac);
    expect(hydrated[2]?.targetProject?.repositoryKey).toBeUndefined();
    expect(hydrated[0]?.sourceProject?.repositoryKey).toBe(ORIGIN);
    // Already-stamped card keeps the exact same reference (no unnecessary allocations).
    expect(hydrated[1]).toBe(stored[1]);
  });
});
