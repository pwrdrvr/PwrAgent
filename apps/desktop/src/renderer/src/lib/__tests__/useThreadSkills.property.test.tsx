import { act, cleanup, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  NavigationLaunchpadDraft,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import { useThreadSkills } from "../useThreadSkills";

function launchpad(project: number, remote: boolean): NavigationLaunchpadDraft {
  return {
    backend: "codex",
    directoryKey: `directory:/project-${project}`,
    directoryKind: "directory",
    directoryLabel: `project-${project}`,
    directoryPath: `/project-${project}`,
    executionMode: "default",
    prompt: "",
    workMode: "local",
    createdAt: 1,
    updatedAt: 1,
    ...(remote ? { federationTarget: { scope: "remote", instanceId: "peer" } as const } : {}),
  };
}

describe("skill picker catalog freshness", () => {
  it("reads the remote owner's current profiles on every visit without opening the skill picker", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 2, maxLength: 6 }), async (changes) => {
      const remote = launchpad(0, true);
      const local = launchpad(0, false);
      const profile = (visit: number) => ({ id: "deploy", name: `Deploy ${visit}`, hiddenSkills: [`skill-${visit}`] });
      let ownerProfiles = [profile(0)];
      const listSkills = vi.fn(async () => ({
        backend: "codex" as const, fetchedAt: 1, data: [], codexSkillProfiles: ownerProfiles,
      }));
      const desktopApi: DesktopApi = { listSkills };
      const { result, rerender, unmount } = renderHook((selected) => useThreadSkills({
        desktopApi, launchpad: selected, now: () => 1,
      }), { initialProps: local });
      try {
        for (const [visit, deleted] of [false, false, true, ...changes].entries()) {
          ownerProfiles = deleted ? [] : [profile(visit)];
          await act(async () => { rerender(remote); });
          expect(result.current.response?.codexSkillProfiles).toEqual(ownerProfiles);
          await act(async () => { rerender({ ...remote }); });
          expect(listSkills).toHaveBeenCalledTimes(visit + 1);
          await act(async () => { rerender(local); });
        }
      } finally {
        unmount();
      }
    }), { numRuns: 10 });
  });

  it("keeps the newer visit's profiles when the previous visit replies late", async () => {
    const profile = { id: "deploy", name: "Deploy", hiddenSkills: ["publish"] };
    const response = (codexSkillProfiles: typeof profile[]) => ({
      backend: "codex" as const, fetchedAt: 1, data: [], codexSkillProfiles,
    });
    let resolvePrevious!: (value: ReturnType<typeof response>) => void;
    const previous = new Promise<ReturnType<typeof response>>((resolve) => { resolvePrevious = resolve; });
    const listSkills = vi.fn().mockReturnValueOnce(previous).mockResolvedValueOnce(response([]));
    const desktopApi: DesktopApi = { listSkills };
    const remote = launchpad(0, true);
    const { result, rerender, unmount } = renderHook((launchpad) => useThreadSkills({
      desktopApi, launchpad,
    }), { initialProps: remote });
    try {
      await act(async () => { rerender(launchpad(0, false)); });
      await act(async () => { rerender(remote); });
      expect(result.current.response?.codexSkillProfiles).toEqual([]);
      await act(async () => { resolvePrevious(response([profile])); });
      expect(result.current.response?.codexSkillProfiles).toEqual([]);
    } finally {
      unmount();
    }
  });

  it("reuses a catalog for 30 seconds, while explicit refresh always reads the owner", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({ elapsed: fc.integer({ min: 0, max: 60_000 }), force: fc.boolean() }), { maxLength: 12 }),
      async (operations) => {
        let now = 0;
        let catalog = "initial";
        let expected = catalog;
        let loadedAt = 0;
        const listSkills = vi.fn(async () => ({
          backend: "codex" as const,
          fetchedAt: 999_999_999, // A remote owner's clock cannot decide freshness.
          data: [{ skills: [{ name: catalog, description: catalog }] }],
        }));
        const { result, unmount } = renderHook(() => useThreadSkills({
          desktopApi: { listSkills }, launchpad: launchpad(0, false), now: () => now,
        }));
        try {
          await act(async () => { await result.current.ensureLoaded(); });
          for (const [index, operation] of [
            { elapsed: 0, force: false },
            { elapsed: 29_999, force: false },
            { elapsed: 1, force: false },
            { elapsed: 0, force: true },
            ...operations,
          ].entries()) {
            now += operation.elapsed;
            catalog = `catalog-${index}`;
            const requests = listSkills.mock.calls.length;
            const refresh = operation.force || now - loadedAt >= 30_000;
            if (refresh) { expected = catalog; loadedAt = now; }
            await act(async () => {
              await Promise.all([
                result.current.ensureLoaded({ force: operation.force }),
                result.current.ensureLoaded({ force: operation.force }),
              ]);
            });
            expect(result.current.skills.map((skill) => skill.name)).toEqual([expected]);
            expect(listSkills.mock.calls.length - requests).toBe(refresh ? 1 : 0);
          }
        } finally {
          unmount();
        }
      },
    ), { numRuns: 25 });
  });

  it("explicitly refreshes warmed launchpads and existing main threads after a remote merge is pulled locally", async () => {
    const main = "/fixture/main";
    const authoring = "/fixture/authoring-worktree";
    const newWorktree = "/fixture/new-main-worktree";
    const skill = "paper-rewriter-pwragent";
    // Model the separate on-disk checkouts: a remote merge cannot change
    // local main until pull, or an already-created worktree at its old HEAD.
    const catalogs = new Map([
      [main, new Set(["rate-math-paper"])],
      [authoring, new Set(["rate-math-paper", skill])],
    ]);
    const listSkills = vi.fn<NonNullable<DesktopApi["listSkills"]>>(async (request) => ({
      backend: "codex",
      fetchedAt: Date.now(),
      data: (request?.cwds ?? []).map((cwd) => ({
        cwd,
        skills: [...(catalogs.get(cwd) ?? [])].map((name) => ({
          name, description: name, path: `${cwd}/.agents/skills/${name}/SKILL.md`,
        })),
      })),
    }));
    const desktopApi: DesktopApi = { listSkills };
    const draft: NavigationLaunchpadDraft = {
      ...launchpad(0, false),
      directoryKey: `directory:${main}`,
      directoryLabel: "Project",
      directoryPath: main,
    };
    const thread = (id: string, worktreePath?: string): NavigationThreadSummary => ({
      id,
      title: id,
      titleSource: "explicit",
      source: "codex",
      linkedDirectories: [{
        id: main,
        kind: "local",
        path: main,
        label: "Project",
        ...(worktreePath ? { worktreePath } : {}),
      }],
      inbox: { inInbox: false },
    });
    type Target = { launchpad?: NavigationLaunchpadDraft; thread?: NavigationThreadSummary };
    const { result, rerender, unmount } = renderHook(
      (target: Target) => useThreadSkills({ desktopApi, ...target }),
      { initialProps: { launchpad: draft } as Target },
    );
    const open = async (target: Target, present: boolean, force = false) => {
      rerender(target);
      await act(async () => { await result.current.ensureLoaded({ force }); });
      expect(result.current.skills.some((entry) => entry.name === skill)).toBe(present);
    };
    try {
      await open({ thread: thread("authoring", authoring) }, true);
      // The remote merge has happened, but local main is still behind.
      await open({ launchpad: draft }, false);
      await open({ launchpad: { ...draft, workMode: "worktree" } }, false);
      await open({ thread: thread("existing-main") }, false);
      await open({ thread: thread("created-before-pull") }, false);

      // External pull within the freshness window: Refresh bypasses the
      // warmed cache even without a skills/changed event.
      catalogs.set(main, new Set(catalogs.get(authoring)));
      await open({ launchpad: draft }, true, true);
      await open({ launchpad: { ...draft, workMode: "worktree" } }, true, true);
      await open({ thread: thread("existing-main") }, true, true);
      await open({ thread: thread("created-before-pull") }, true, true);
      await open({ thread: thread("new-local-main") }, true);
      catalogs.set(newWorktree, new Set(catalogs.get(main)));
      await open({ thread: thread("new-worktree-from-main", newWorktree) }, true);
    } finally {
      unmount();
    }
  });

  it("matches the authoritative owner catalog after external edits and reopening an expired cache, without notifications", async () => {
    // Model: each owner/project has its own catalog. External edits emit no
    // event (an unborn launchpad need not have a provider watcher).
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({
        target: fc.integer({ min: 0, max: 3 }),
        name: fc.constantFrom("paper-rewriter-pwragent", "rate-math-paper", "review"),
        present: fc.boolean(),
      }), { minLength: 2, maxLength: 12 }),
      async (edits) => {
        let now = 0;
        const targets = [launchpad(0, false), launchpad(1, false), launchpad(0, true), launchpad(1, true)];
        const catalogs = targets.map(() => new Set(["rate-math-paper"]));
        const listSkills = vi.fn<NonNullable<DesktopApi["listSkills"]>>(async (request) => {
          const index = targets.findIndex((target) =>
            target.directoryPath === request?.cwd
            && target.federationTarget?.scope === request?.federationTarget?.scope);
          expect(index).toBeGreaterThanOrEqual(0);
          return {
            backend: "codex",
            fetchedAt: Date.now(),
            data: [{ cwd: request?.cwd, skills: [...catalogs[index]].map((name) => ({
              name,
              description: name,
              path: `${request?.cwd}/.agents/skills/${name}/SKILL.md`,
            })) }],
          };
        });
        const desktopApi: DesktopApi = { listSkills };
        const { result, rerender } = renderHook(
          ({ target }) => useThreadSkills({ desktopApi, launchpad: target, now: () => now }),
          { initialProps: { target: targets[0] } },
        );
        try {
          for (const target of targets) {
            rerender({ target });
            await act(async () => { await result.current.ensureLoaded(); });
          }
          for (const edit of [
            { target: 0, name: "paper-rewriter-pwragent", present: true },
            { target: 0, name: "rate-math-paper", present: false },
            ...edits,
          ]) {
            rerender({ target: targets[edit.target] });
            await act(async () => { await result.current.ensureLoaded(); });
            if (edit.present) catalogs[edit.target].add(edit.name);
            else catalogs[edit.target].delete(edit.name);
            now += 30_000;

            // Reopen for the SAME cache key. Concurrent opens share a request.
            const requests = listSkills.mock.calls.length;
            await act(async () => {
              await Promise.all([result.current.ensureLoaded(), result.current.ensureLoaded()]);
            });
            expect(result.current.skills.map((skill) => skill.name)).toEqual([...catalogs[edit.target]].sort());
            expect(listSkills.mock.calls.length - requests).toBe(1);
            // Navigating among warm caches must not leak the edited project's
            // catalog into another project or another owner of the same path.
            for (const [index, target] of targets.entries()) {
              rerender({ target });
              expect(result.current.skills.map((skill) => skill.name)).toEqual([...catalogs[index]].sort());
            }
          }
        } finally {
          cleanup();
        }
      },
    ), { numRuns: 25 });
  });
});

it.each([
  { order: "before", commandsArriveFirst: true },
  { order: "after", commandsArriveFirst: false },
])("keeps both Antigravity catalogs when commands arrive $order skills", async ({ commandsArriveFirst }) => {
  const thread: NavigationThreadSummary = {
    id: "agy-session", source: "acp:antigravity", title: "Garden release", titleSource: "explicit",
    inbox: { inInbox: false },
    linkedDirectories: [{ id: "repo", path: "/repo", label: "Repo", kind: "local" }],
  };
  const skill = { name: "release", path: "/repo/.agents/skills/release/SKILL.md" };
  const response = { backend: "acp:antigravity" as const, fetchedAt: 1, data: [{ skills: [skill] }] };
  let finish!: (value: typeof response) => void;
  const pending = new Promise<typeof response>((resolve) => { finish = resolve; });
  let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
  const { result, unmount } = renderHook(() => useThreadSkills({
    thread,
    desktopApi: {
      listSkills: () => pending,
      onAgentEvent: (listener) => {
        emit = listener;
        return () => {};
      },
    },
  }));
  try {
    const commands = [{ name: "compact" }];
    const advertise = () => emit({
      backend: "acp:antigravity",
      notification: {
        method: "thread/availableCommands/updated",
        params: { threadId: thread.id, commands },
      },
    });
    let request!: Promise<void>;
    await act(async () => { request = result.current.ensureLoaded(); });
    if (commandsArriveFirst) await act(async () => { advertise(); });
    await act(async () => { finish(response); await request; });
    if (!commandsArriveFirst) await act(async () => { advertise(); });
    expect(result.current.skills).toEqual([expect.objectContaining(skill)]);
    expect(result.current.providerCommands).toEqual(commands);
  } finally {
    unmount();
  }
});

it("honors a slash request while a Grok draft skill list is pending", async () => {
  const draft = { ...launchpad(0, false), backend: "acp:grok" as const };
  const gate = Promise.withResolvers<void>();
  const calls: Array<string | undefined> = [];
  const desktopApi: DesktopApi = { listSkills: async (request) => {
    calls.push(request?.catalog);
    if (request?.catalog === "skills") await gate.promise;
    return { backend: draft.backend, fetchedAt: 1, data: [{ skills: [], commands: request?.catalog ? [] : [{ name: "compact" }] }] };
  } };
  const { result, unmount } = renderHook(() => useThreadSkills({ desktopApi, launchpad: draft }));
  try {
    await act(async () => {
      const skills = result.current.ensureLoaded();
      const slash = result.current.ensureLoaded({ includeCommands: true });
      const again = result.current.ensureLoaded({ includeCommands: true });
      gate.resolve();
      await Promise.all([skills, slash, again]);
    });
    expect(calls).toEqual(["skills", undefined]);
    expect(result.current.providerCommands.map(({ name }) => name)).toEqual(["compact"]);
  } finally {
    unmount();
  }
});

it("rereads a Grok draft after workspace trust changes in a thread", async () => {
  const draft = { ...launchpad(0, false), backend: "acp:grok" as const };
  const file = { name: "loc-accounting", path: `${draft.directoryPath}/.agents/skills/loc-accounting/SKILL.md` };
  let trusted = false;
  const desktopApi: DesktopApi = {
    listSkills: async () => ({ backend: draft.backend, fetchedAt: 1, data: [{ skills: trusted ? [file] : [] }] }),
  };
  const { result, rerender, unmount } = renderHook(
    (open: boolean) => useThreadSkills({ desktopApi, launchpad: open ? draft : undefined }), { initialProps: true },
  );
  try {
    await act(async () => { await result.current.ensureLoaded(); });
    expect(result.current.skills).toEqual([]);
    rerender(false);
    trusted = true;
    rerender(true);
    await act(async () => { await result.current.ensureLoaded(); });
    expect(result.current.skills.map((skill) => skill.path)).toEqual([file.path]);
  } finally {
    unmount();
  }
});

it("reopens a background Grok thread with its latest owner catalog", async () => {
  const first: NavigationThreadSummary = {
    id: "one", source: "acp:grok", title: "First", titleSource: "explicit", inbox: { inInbox: false }, linkedDirectories: [],
  };
  const skill = { name: "release", path: "/old/SKILL.md" };
  let available = [skill];
  let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
  const desktopApi: DesktopApi = {
    listSkills: async (request) => ({ backend: first.source, fetchedAt: 1, data: [{
      skills: request?.federationTarget ? [{ name: "remote", path: "/peer/SKILL.md" }] : available,
    }] }),
    onAgentEvent: (listener) => { emit = listener; return () => {}; },
  };
  const { result, rerender, unmount } = renderHook((thread) => useThreadSkills({ thread, desktopApi }), { initialProps: first });
  try {
    await act(async () => { await result.current.ensureLoaded(); });
    expect(result.current.skills.map(({ path }) => path)).toEqual([skill.path]);
    // The peer has the same provider session ID and its own catalog.
    rerender({ ...first, federation: { instanceLabel: "Peer", ref: {
      backend: "acp:grok", threadId: first.id, target: { scope: "remote", instanceId: "peer" },
    } } });
    await act(async () => { await result.current.ensureLoaded(); });
    available = [];
    act(() => emit({ backend: first.source, notification: {
      method: "thread/availableCommands/updated", params: { threadId: first.id, skills: [], commands: [] },
    } }));
    expect(result.current.skills.map(({ name }) => name)).toEqual(["remote"]);
    const target = { scope: "remote" as const, instanceId: "peer" };
    const reload = vi.spyOn(desktopApi, "listSkills");
    await act(async () => { emit({ backend: first.source, federationTarget: target, notification: {
      method: "skills/changed", params: { threadId: "other" },
    } }); });
    expect(reload).not.toHaveBeenCalled();
    await act(async () => { emit({ backend: first.source, federationTarget: target, notification: {
      method: "skills/changed", params: { threadId: first.id },
    } }); });
    expect(reload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ federationTarget: target, threadId: first.id }));
    rerender(first);
    await act(async () => { await result.current.ensureLoaded(); });
    expect(result.current.skills).toEqual([]);
  } finally {
    unmount();
  }
});

it("keeps the latest Grok advertisement when an older refresh resolves, including an empty replacement", async () => {
  const thread: NavigationThreadSummary = {
    id: "grok-session", source: "acp:grok", title: "Release", titleSource: "explicit",
    inbox: { inInbox: false }, linkedDirectories: [],
  };
  const skill = { name: "release", path: "/skills/release/SKILL.md" };
  const stale = { backend: "acp:grok" as const, fetchedAt: 1, data: [{ skills: [] }] };
  let finish!: (value: typeof stale) => void;
  const listSkills = vi.fn(() => new Promise<typeof stale>((resolve) => { finish = resolve; }));
  let emit!: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0];
  const desktopApi: DesktopApi = { listSkills, onAgentEvent: (listener) => { emit = listener; return () => {}; } };
  const { result, unmount } = renderHook(() => useThreadSkills({ thread, desktopApi }));
  const advertise = (skills: typeof skill[]) => emit({
    backend: "acp:grok", notification: {
      method: "thread/availableCommands/updated", params: { threadId: thread.id, commands: [{ name: "compact" }], skills },
    },
  });
  try {
    let request!: Promise<void>;
    await act(async () => { request = result.current.ensureLoaded({ force: true }); });
    await act(async () => { advertise([skill]); });
    await act(async () => { finish(stale); await request; await result.current.ensureLoaded(); });
    expect(result.current.skills.map(({ path }) => path)).toEqual([skill.path]);
    expect(result.current.providerCommands.map(({ name }) => name)).toEqual(["compact"]);
    expect(listSkills).toHaveBeenCalledTimes(1);
    await act(async () => { advertise([]); });
    expect(result.current.skills).toEqual([]);
  } finally {
    unmount();
  }
});

it("loads Antigravity skills while an unopened launchpad's slash-command probe is pending", async () => {
  const draft = { ...launchpad(0, false), backend: "acp:antigravity" as const };
  const skill = { name: "prepare", path: "/project-0/.agents/skills/prepare/SKILL.md" };
  const listSkills = vi.fn<NonNullable<DesktopApi["listSkills"]>>((request) =>
    request?.catalog === "commands"
      ? new Promise(() => {})
      : Promise.resolve({ backend: draft.backend, fetchedAt: 1, data: [{ skills: [skill] }] }));
  const { result, unmount } = renderHook(() => useThreadSkills({
    desktopApi: { listSkills }, launchpad: draft,
  }));
  try {
    await act(async () => { void result.current.ensureLoaded({ includeCommands: true }); });
    expect(listSkills.mock.calls.map(([request]) => request?.catalog)).toEqual(["skills", "commands"]);
    expect(result.current.loading).toBe(false);
    expect(result.current.skills).toEqual([expect.objectContaining(skill)]);
  } finally {
    unmount();
  }
});

it.each([1, 2, 3, 4])(
  "retries after %i empty Antigravity command lookups and reuses the first successful result",
  async (misses) => {
    const draft = { ...launchpad(0, false), backend: "acp:antigravity" as const };
    const commands = [{ name: "compact" }];
    let attempts = 0;
    const listSkills = vi.fn<NonNullable<DesktopApi["listSkills"]>>(async (request) => ({
      backend: draft.backend,
      fetchedAt: 1,
      data: [{ skills: [], commands: request?.catalog === "commands" && ++attempts > misses ? commands : [] }],
    }));
    const { result, unmount } = renderHook(() => useThreadSkills({
      desktopApi: { listSkills }, launchpad: draft, now: () => 1,
    }));
    try {
      for (let attempt = 0; attempt < misses + 2; attempt += 1) {
        await act(async () => { await result.current.ensureLoaded({ includeCommands: true }); });
        expect(result.current.providerCommands).toEqual(attempt < misses ? [] : commands);
      }
      expect(attempts).toBe(misses + 1);
      expect(listSkills.mock.calls.filter(([request]) => request?.catalog === "skills")).toHaveLength(1);
    } finally {
      unmount();
    }
  },
);

it.each([
  ["commands", "local"],
  ["commands", "remote"],
  ["skills", "local"],
  ["skills", "remote"],
] as const)(
  "attributes only unique Antigravity slash skill matches with %s first on a %s launchpad",
  async (first, owner) => {
    const draft = { ...launchpad(0, owner === "remote"), backend: "acp:antigravity" as const };
    const backend = draft.backend;
    type Catalog = Awaited<ReturnType<NonNullable<DesktopApi["listSkills"]>>>;
    const commands = Promise.withResolvers<Catalog>();
    const skills = Promise.withResolvers<Catalog>();
    const slashRows = [
      { name: "/release", description: "Prepare the\nrelease." },
      { name: "compact", description: "Compact this session." },
      { name: "check", description: "Check the project." },
      { name: "unknown" },
      { name: "plugin-extra", description: "Check the plugin." },
    ];
    const releasePath = "/project-0/.agents/skills/release/SKILL.md";
    const listSkills: NonNullable<DesktopApi["listSkills"]> = (request) =>
      request?.catalog === "commands" ? commands.promise : skills.promise;
    const { result, unmount } = renderHook(() => useThreadSkills({ desktopApi: { listSkills }, launchpad: draft }));
    try {
      await act(async () => { void result.current.ensureLoaded({ includeCommands: true }); });
      const resolveCommands = async () => {
        await act(async () => {
          commands.resolve({ backend, fetchedAt: 1, data: [{ cwd: draft.directoryPath, commands: slashRows, skills: [] }] });
        });
      };
      if (first === "commands") {
        await resolveCommands();
        expect(result.current.providerCommands).toHaveLength(slashRows.length);
        expect(result.current.providerCommands.every((command) => !("skill" in command))).toBe(true);
      }
      await act(async () => {
        skills.resolve({ backend, fetchedAt: 1, data: [{ cwd: draft.directoryPath, skills: [
          { name: "release", description: "Prepare the release.", path: releasePath },
          { name: "compact", description: "Compact images.", path: "/project-0/.agents/skills/compact/SKILL.md" },
          { name: "check", description: "Check the project.", path: "/project-0/.agents/skills/check/SKILL.md" },
          { name: "check", description: "Check the project.", path: "/another-project/.agents/skills/check/SKILL.md" },
          { name: "unknown", path: "/project-0/.agents/skills/unknown/SKILL.md" },
          {
            name: "garden:plugin-extra", pluginId: "garden", description: "Check the plugin.",
            path: "/project-0/.agents/plugins/garden/more/extra/SKILL.md",
          },
        ] }] });
      });
      if (first === "skills") await resolveCommands();
      expect(result.current.providerCommands.find(({ name }) => name === "/release")).toMatchObject({
        name: "/release",
        skill: { path: releasePath, origin: { kind: "project", label: "project-0" } },
      });
      expect(result.current.providerCommands.find(({ name }) => name === "plugin-extra")).toMatchObject({
        skill: { name: "garden:plugin-extra", origin: { kind: "plugin", label: "garden" } },
      });
      for (const command of result.current.providerCommands.filter(({ name }) => name !== "/release" && name !== "plugin-extra")) {
        expect(command).not.toHaveProperty("skill");
      }
    } finally {
      unmount();
    }
  },
);

it.each([
  { workspace: "/primary", skillIsKnown: false },
  { workspace: undefined, skillIsKnown: false },
  { workspace: "/secondary", skillIsKnown: true },
])("matches slash provenance only in its reported workspace $workspace", async ({ workspace, skillIsKnown }) => {
  const thread: NavigationThreadSummary = {
    id: "multi-workspace", source: "acp:antigravity", title: "Release", titleSource: "explicit",
    inbox: { inInbox: false },
    linkedDirectories: ["primary", "secondary"].map((id) => ({ id, path: `/${id}`, label: id, kind: "local" })),
  };
  const command = { name: "release", description: "Prepare the release." };
  const skill = { ...command, path: "/secondary/.agents/skills/release/SKILL.md" };
  const desktopApi: DesktopApi = {
    listSkills: async (request) => ({
      backend: thread.source, fetchedAt: 1,
      data: request?.catalog === "commands"
        ? [{ cwd: workspace, commands: [command], skills: [] }]
        : [{ cwd: "/primary", skills: [] }, { cwd: "/secondary", skills: [skill] }],
    }),
  };
  const { result, unmount } = renderHook(() => useThreadSkills({ desktopApi, thread }));
  try {
    await act(async () => { await result.current.ensureLoaded({ includeCommands: true }); });
    expect(result.current.skills).toEqual([expect.objectContaining(skill)]);
    expect(result.current.providerCommands).toEqual([
      skillIsKnown ? { ...command, skill: expect.objectContaining(skill) } : command,
    ]);
  } finally {
    unmount();
  }
});

it("leaves slash provenance unknown when the matching skill is available only as a mention", async () => {
  const draft = { ...launchpad(0, false), backend: "acp:antigravity" as const };
  const command = { name: "compact", description: "Compact this session." };
  const fallback = { ...command, path: "/fixture/.agents/skills/compact/SKILL.md", scope: "antigravity-user", mentionOnly: true };
  const desktopApi: DesktopApi = {
    listSkills: async (request) => ({
      backend: draft.backend, fetchedAt: 1,
      data: request?.catalog === "commands"
        ? [{ cwd: draft.directoryPath, commands: [command], skills: [] }]
        : [{ cwd: draft.directoryPath, skills: [fallback] }],
    }),
  };
  const { result, unmount } = renderHook(() => useThreadSkills({ desktopApi, launchpad: draft }));
  try {
    await act(async () => { await result.current.ensureLoaded({ includeCommands: true }); });
    expect(result.current.skills).toEqual([expect.objectContaining(fallback)]);
    expect(result.current.providerCommands).toEqual([command]);
  } finally {
    unmount();
  }
});
