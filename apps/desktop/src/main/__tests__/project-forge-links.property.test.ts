import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ForgeCiClient, PROJECT_CARD_TOKEN_BUCKET_CAPACITY } from "../pr-status/forge-ci-client";
import type { NamedForgeRemote } from "../pr-status/git-remote";
import {
  createProjectForgeLinksReader,
  forgeRepositoryKey,
  MAX_REPOSITORY_METADATA_READS,
  parseGitHubRepositoryMetadata,
  parseGitLabRepositoryMetadata,
  PROJECT_FORGE_LINKS_MIN_INTERVAL_MS,
  selectProjectForgeLinks,
  type RepositoryMetadata,
} from "../pr-status/project-forge-links";

const HOST = "github.com";
const remote = (name: string, nameWithOwner: string): NamedForgeRemote => {
  const [owner, repo] = nameWithOwner.split("/") as [string, string];
  return { name, provider: "github", repo: { host: HOST, owner, repo } };
};
const keyOf = (name: string) => forgeRepositoryKey("github", HOST, name);
const metadataFrom = (answers: Record<string, RepositoryMetadata | undefined>) =>
  (r: NamedForgeRemote) => answers[`${r.repo.owner}/${r.repo.repo}`];

// Remotes as a checkout has them: distinct names, possibly sharing a
// repository; and the forge's answer per repository, which a fork's parent
// makes consistent (a parent is never the repository itself).
const REPOS = ["acme/app", "alice/app", "bob/app", "acme/tools"];
const scenario = fc.record({
  remotes: fc.uniqueArray(
    fc.record({
      name: fc.constantFrom("origin", "upstream", "alice", "bob", "fork"),
      repo: fc.constantFrom(...REPOS),
    }),
    { selector: ({ name }) => name, minLength: 0, maxLength: 5 },
  ),
  answers: fc.dictionary(
    fc.constantFrom(...REPOS),
    fc.option(fc.record({
      parent: fc.option(fc.constantFrom(...REPOS), { nil: undefined }),
      notFork: fc.boolean(),
      canPush: fc.option(fc.boolean(), { nil: undefined }),
    }), { nil: undefined }),
  ),
}).map(({ remotes, answers }) => {
  const metadata: Record<string, RepositoryMetadata | undefined> = {};
  for (const [repo, answer] of Object.entries(answers)) {
    if (!answer) continue;
    const parent = answer.parent && answer.parent !== repo ? answer.parent : undefined;
    metadata[repo] = {
      nameWithOwner: repo,
      isFork: parent ? true : answer.notFork ? false : undefined,
      parent,
      canPush: answer.canPush,
    };
  }
  return { remotes: remotes.map(({ name, repo }) => remote(name, repo)), metadata };
});

describe("selectProjectForgeLinks", () => {
  it("links at most two distinct repositories, each a remote or a fork's reported parent", () => {
    fc.assert(fc.property(scenario, ({ remotes, metadata }) => {
      const links = selectProjectForgeLinks(remotes, metadataFrom(metadata));
      expect(links.length).toBeLessThanOrEqual(2);
      expect(links.length === 0).toBe(remotes.length === 0);
      const keys = links.map((link) => keyOf(link.nameWithOwner));
      expect(new Set(keys).size).toBe(keys.length);
      const known = new Set(remotes.flatMap(({ repo }) => {
        const name = `${repo.owner}/${repo.repo}`;
        const parent = metadata[name]?.parent;
        return parent ? [keyOf(name), keyOf(parent)] : [keyOf(name)];
      }));
      for (const link of links) {
        expect(known.has(keyOf(link.nameWithOwner))).toBe(true);
        expect(link.url).toBe(`https://${HOST}/${link.nameWithOwner}`);
      }
    }));
  });

  it("leads with a repository the account can push to, origin first, else origin or the first remote", () => {
    fc.assert(fc.property(scenario, ({ remotes, metadata }) => {
      const links = selectProjectForgeLinks(remotes, metadataFrom(metadata));
      if (remotes.length === 0) return;
      const nameOf = (r: NamedForgeRemote) => `${r.repo.owner}/${r.repo.repo}`;
      const ordered = [...remotes.filter((r) => r.name === "origin"), ...remotes.filter((r) => r.name !== "origin")];
      const pushable = ordered.find((r) => metadata[nameOf(r)]?.canPush === true);
      expect(links[0]!.nameWithOwner).toBe(nameOf(pushable ?? ordered[0]!));
      if (pushable) expect(links[0]!.canPush).toBe(true);
    }));
  });

  it("follows a fork to its parent, and never to an `upstream` remote the forge says is unrelated", () => {
    fc.assert(fc.property(scenario, ({ remotes, metadata }) => {
      const links = selectProjectForgeLinks(remotes, metadataFrom(metadata));
      const primary = links[0];
      if (!primary) return;
      const answer = metadata[primary.nameWithOwner];
      if (answer?.parent) {
        expect(primary.role).toBe("fork");
        expect(links[1]).toMatchObject({ nameWithOwner: answer.parent, role: "upstream" });
      } else if (answer?.isFork === false) {
        expect(links).toHaveLength(1);
        expect(primary.role).toBe("repository");
      } else if (links[1]) {
        // No parent from the forge: only the conventional remote stands in.
        expect(links[1].role).toBe("upstream");
        expect(remotes.some((r) => r.name === "upstream"
          && `${r.repo.owner}/${r.repo.repo}` === links[1]!.nameWithOwner)).toBe(true);
      }
    }));
  });

  it("links a fork you push to and the repository it came from", () => {
    const links = selectProjectForgeLinks(
      [remote("origin", "alice/app"), remote("upstream", "acme/app")],
      metadataFrom({
        "alice/app": { nameWithOwner: "alice/app", isFork: true, parent: "acme/app", canPush: true },
        "acme/app": { nameWithOwner: "acme/app", isFork: false, canPush: false },
      }),
    );
    expect(links).toEqual([
      { provider: "github", host: HOST, nameWithOwner: "alice/app", url: "https://github.com/alice/app", role: "fork", canPush: true },
      { provider: "github", host: HOST, nameWithOwner: "acme/app", url: "https://github.com/acme/app", role: "upstream", canPush: false },
    ]);
  });

  it("leads with your fork when origin is the read-only upstream (gh's fork remote layout)", () => {
    const links = selectProjectForgeLinks(
      [remote("origin", "acme/app"), remote("alice", "alice/app")],
      metadataFrom({
        "acme/app": { nameWithOwner: "acme/app", isFork: false, canPush: false },
        "alice/app": { nameWithOwner: "alice/app", isFork: true, parent: "acme/app", canPush: true },
      }),
    );
    expect(links.map(({ nameWithOwner, role }) => [nameWithOwner, role])).toEqual([
      ["alice/app", "fork"], ["acme/app", "upstream"],
    ]);
  });

  it("links a fork's parent that no remote names", () => {
    const links = selectProjectForgeLinks(
      [remote("origin", "alice/app")],
      metadataFrom({ "alice/app": { nameWithOwner: "alice/app", isFork: true, parent: "acme/app", canPush: true } }),
    );
    expect(links.map(({ nameWithOwner, role }) => [nameWithOwner, role])).toEqual([
      ["alice/app", "fork"], ["acme/app", "upstream"],
    ]);
  });

  it("shows one link for a repository you maintain, even with a fork remote beside it", () => {
    const links = selectProjectForgeLinks(
      [remote("origin", "acme/app"), remote("alice", "alice/app")],
      metadataFrom({
        "acme/app": { nameWithOwner: "acme/app", isFork: false, canPush: true },
        "alice/app": { nameWithOwner: "alice/app", isFork: true, parent: "acme/app", canPush: true },
      }),
    );
    expect(links.map(({ nameWithOwner, role }) => [nameWithOwner, role])).toEqual([["acme/app", "repository"]]);
  });

  it("falls back to origin and an `upstream` remote when the forge did not answer", () => {
    const links = selectProjectForgeLinks(
      [remote("upstream", "acme/app"), remote("origin", "alice/app")],
      () => undefined,
    );
    expect(links.map(({ nameWithOwner, role, canPush }) => [nameWithOwner, role, canPush])).toEqual([
      ["alice/app", "repository", undefined], ["acme/app", "upstream", undefined],
    ]);
  });

  it("uses the forge's canonical name for a renamed repository", () => {
    const links = selectProjectForgeLinks(
      [remote("origin", "acme/old-name")],
      metadataFrom({ "acme/old-name": { nameWithOwner: "acme/new-name", isFork: false } }),
    );
    expect(links[0]!.url).toBe("https://github.com/acme/new-name");
  });
});

describe("repository metadata", () => {
  it("reads GitHub's fork parent and push permission", () => {
    expect(parseGitHubRepositoryMetadata({
      full_name: "alice/app", fork: true, parent: { full_name: "acme/app" },
      permissions: { admin: false, maintain: false, push: true, pull: true },
    })).toEqual({ nameWithOwner: "alice/app", isFork: true, parent: "acme/app", canPush: true });
    // Signed out: no permissions, so no answer about pushing.
    expect(parseGitHubRepositoryMetadata({ full_name: "acme/app", fork: false })?.canPush).toBeUndefined();
  });

  it("rejects names that are not owner/repo", () => {
    expect(parseGitHubRepositoryMetadata({ full_name: "acme/app/../x", fork: true, parent: { full_name: "a b/c" } }))
      .toMatchObject({ nameWithOwner: undefined, parent: undefined });
  });

  it("reads GitLab's fork source and Developer access", () => {
    expect(parseGitLabRepositoryMetadata({
      path_with_namespace: "alice/group/app",
      forked_from_project: { path_with_namespace: "acme/group/app" },
      permissions: { project_access: { access_level: 30 }, group_access: null },
    })).toEqual({ nameWithOwner: "alice/group/app", isFork: true, parent: "acme/group/app", canPush: true });
    expect(parseGitLabRepositoryMetadata({
      path_with_namespace: "acme/app",
      permissions: { project_access: { access_level: 20 }, group_access: null },
    })).toEqual({ nameWithOwner: "acme/app", isFork: undefined, parent: undefined, canPush: false });
  });

  it("does not call inherited or administrator GitLab access read-only", () => {
    // GitLab reports neither level for a parent-group member or an admin.
    expect(parseGitLabRepositoryMetadata({
      path_with_namespace: "acme/group/app",
      permissions: { project_access: null, group_access: null },
    })?.canPush).toBeUndefined();
  });
});

describe("createProjectForgeLinksReader", () => {
  const remotes = [remote("origin", "alice/app")];
  const answer = { full_name: "alice/app", fork: true, parent: { full_name: "acme/app" }, permissions: { push: true } };

  function harness() {
    let now = 1_000;
    const calls = { remotes: [] as boolean[], repositories: 0 };
    const read = createProjectForgeLinksReader({
      now: () => now,
      readRemotes: async (_cwd, { fresh }) => {
        calls.remotes.push(fresh);
        return remotes;
      },
      readRepository: async () => {
        calls.repositories++;
        return answer;
      },
    });
    return { read, calls, advance: (ms: number) => { now += ms; } };
  }

  it("looks a project up at most once per interval and shares a lookup in flight", async () => {
    const { read, calls, advance } = harness();
    const [first, second] = await Promise.all([read("/p"), read("/p")]);
    expect(first).toBe(second);
    expect(first.map(({ role }) => role)).toEqual(["fork", "upstream"]);
    advance(PROJECT_FORGE_LINKS_MIN_INTERVAL_MS - 1);
    expect(await read("/p")).toBe(first);
    expect(calls.remotes).toEqual([false]);
    advance(1);
    await read("/p");
    // A later lookup re-reads Git config; the forge answer is still reused.
    expect(calls.remotes).toEqual([false, true]);
    expect(calls.repositories).toBe(1);
  });

  it("keeps the last links when a later lookup fails", async () => {
    let fail = false;
    let now = 0;
    const read = createProjectForgeLinksReader({
      now: () => now,
      readRemotes: async () => {
        if (fail) throw new Error("git failed");
        return remotes;
      },
      readRepository: async () => answer,
    });
    const first = await read("/p");
    fail = true;
    now += PROJECT_FORGE_LINKS_MIN_INTERVAL_MS;
    expect(await read("/p")).toEqual(first);
  });

  it("retries a failed refresh after the short window while keeping the last answer", async () => {
    let now = 0;
    let fail = false;
    let reads = 0;
    const read = createProjectForgeLinksReader({
      now: () => now,
      readRemotes: async () => remotes,
      readRepository: async () => {
        reads++;
        if (fail) throw new Error("rate limited");
        return answer;
      },
    });
    await read("/p");
    fail = true;
    now += 5 * 60_000;
    const kept = await read("/p");
    expect(kept.map(({ role }) => role)).toEqual(["fork", "upstream"]);
    expect(reads).toBe(2);
    fail = false;
    // 60 s later, not another five minutes, the forge is asked again.
    now += 60_000;
    await read("/p");
    expect(reads).toBe(3);
  });

  it("asks the forge once per repository however many worktrees share it", async () => {
    // Scaling audit: forge reads stay at one per repository as worktrees grow.
    const shared = [remote("origin", "alice/app"), remote("upstream", "acme/app"), remote("bob", "bob/app")];
    const counts = { git: 0, forge: 0 };
    const read = createProjectForgeLinksReader({
      readRemotes: async () => { counts.git++; return shared; },
      readRepository: async (repository) => { counts.forge++; return { full_name: `${repository.owner}/${repository.repo}` }; },
    });
    await Promise.all(Array.from({ length: 8 }, (_, index) => read(`/worktree-${index}`)));
    expect(counts).toEqual({ git: 8, forge: 3 });
  });

  it("asks the forge about a bounded number of remotes, origin and upstream first", async () => {
    const many = ["fork", "a", "b", "c", "upstream", "origin"].map((name, index) => remote(name, `owner${index}/app`));
    const asked: string[] = [];
    const read = createProjectForgeLinksReader({
      readRemotes: async () => many,
      readRepository: async (repository) => {
        asked.push(repository.owner);
        return undefined;
      },
    });
    await read("/p");
    expect(asked).toHaveLength(MAX_REPOSITORY_METADATA_READS);
    expect(asked.slice(0, 2).sort()).toEqual(["owner4", "owner5"]);
  });
});

describe("ForgeCiClient.readRepository", () => {
  it("spends its own budget, never the shared PR polling bucket", async () => {
    const takeToken = vi.fn(() => true);
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ full_name: "acme/app", fork: false }));
    const client = new ForgeCiClient({
      gitlab: { readApi: vi.fn() },
      enabled: () => true,
      takeToken,
      githubToken: async () => "test-token",
      fetch: fetcher,
    });
    const repository = { provider: "github" as const, host: "github.com", owner: "acme", repo: "app" };
    for (let index = 0; index < PROJECT_CARD_TOKEN_BUCKET_CAPACITY; index++) {
      await client.readRepository(repository);
    }
    // The card budget is spent: the next read is refused, not charged to PR polling.
    await expect(client.readRepository(repository)).rejects.toMatchObject({ code: "rate_limited" });
    expect(takeToken).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(PROJECT_CARD_TOKEN_BUCKET_CAPACITY);
  });
});
