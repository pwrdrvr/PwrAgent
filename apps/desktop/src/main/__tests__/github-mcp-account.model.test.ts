import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { GithubMcpAccountCheck, GithubMcpAccountSource } from "@pwragent/shared/github-mcp";
import {
  GithubMcpAccountStatusCache,
  GITHUB_API_USER_URL,
  checkGithubMcpAccount,
  describeGithubMcpToken,
  githubMcpHostedFetch,
  parseGithubScopesHeader,
  readGithubMcpToken,
  type GithubMcpTokenSources,
} from "../mcp-connections/github-mcp-account";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

/**
 * The token-source state machine, against a model of the world it reads.
 *
 * The world: whether `gh` is installed, the token it is signed in with (or
 * none), and the token stored for the connection (or none, or unreadable).
 * The rule a GitHub connection owes the operator: every connect reads the
 * source as it is now. A `gh auth login` as someone else, a `gh auth
 * logout`, or a pasted replacement applies to the very next connect, and a
 * connect after a logout stops rather than reusing the last token.
 */
type World = {
  ghInstalled: boolean;
  ghToken: string | null;
  stored: string | undefined | "unreadable";
};

const token = fc.stringMatching(/^gh[op]_[A-Za-z0-9]{8,20}$/);

/** What one connect must get, read straight off the model. */
function expected(world: World, source: GithubMcpAccountSource) {
  if (source === "token") {
    if (world.stored === "unreadable" || !world.stored) return { ok: false, state: "token_missing" } as const;
    return { ok: true, token: world.stored } as const;
  }
  if (!world.ghInstalled) return { ok: false, state: "gh_missing" } as const;
  if (!world.ghToken) return { ok: false, state: "signed_out" } as const;
  return { ok: true, token: world.ghToken } as const;
}

function sourcesFor(world: World, calls: { gh: number }): GithubMcpTokenSources {
  return {
    findGh: async () => world.ghInstalled ? "/opt/homebrew/bin/gh" : undefined,
    readGhToken: async () => {
      calls.gh += 1;
      // A signed-out gh exits non-zero; readGithubAuthToken throws then.
      if (world.ghToken === null) throw new Error(`no oauth token found for github.com`);
      return `${world.ghToken}\n`;
    },
    readStoredToken: async () => {
      if (world.stored === "unreadable") throw new Error("decrypt failed");
      return world.stored;
    },
  };
}

type Command =
  | { kind: "install"; installed: boolean }
  | { kind: "login"; token: string }
  | { kind: "logout" }
  | { kind: "store"; token: string | undefined | "unreadable" }
  | { kind: "connect"; source: GithubMcpAccountSource };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.boolean().map((installed) => ({ kind: "install", installed }) as const),
  token.map((value) => ({ kind: "login", token: value }) as const),
  fc.constant({ kind: "logout" } as const),
  fc.oneof(token, fc.constant(undefined), fc.constant("unreadable" as const))
    .map((value) => ({ kind: "store", token: value }) as const),
  fc.constantFrom<GithubMcpAccountSource>("gh_cli", "token").map((source) => ({ kind: "connect", source }) as const),
);

describe("GitHub MCP token sources", () => {
  it("reads the source fresh on every connect, whatever happened in between", async () => {
    await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 40 }), async (commands) => {
      const world: World = { ghInstalled: true, ghToken: "gho_initial0", stored: undefined };
      const calls = { gh: 0 };
      const sources = sourcesFor(world, calls);
      for (const step of commands) {
        if (step.kind === "install") world.ghInstalled = step.installed;
        else if (step.kind === "login") world.ghToken = step.token;
        else if (step.kind === "logout") world.ghToken = null;
        else if (step.kind === "store") world.stored = step.token;
        else {
          const before = calls.gh;
          const read = await readGithubMcpToken(step.source, sources);
          expect(read).toEqual(expected(world, step.source));
          // The CLI source asks gh each time it is installed; the token
          // source never runs gh.
          expect(calls.gh - before).toBe(step.source === "gh_cli" && world.ghInstalled ? 1 : 0);
        }
      }
    }), { numRuns: 300 });
  });

  it("prefers a pasted token over the stored one, and never runs gh for it", async () => {
    await fc.assert(fc.asyncProperty(token, fc.option(token, { nil: undefined }), async (pasted, stored) => {
      const world: World = { ghInstalled: true, ghToken: "gho_other000", stored };
      const calls = { gh: 0 };
      expect(await readGithubMcpToken("token", sourcesFor(world, calls), pasted)).toEqual({ ok: true, token: pasted });
      expect(calls.gh).toBe(0);
    }));
  });

  it("never puts the token in what a check reports, whatever GitHub answers", async () => {
    const answer = fc.record({
      status: fc.constantFrom(200, 200, 401, 403, 500),
      login: fc.oneof(fc.stringMatching(/^[A-Za-z0-9-]{1,20}$/), fc.string()),
      scopes: fc.option(fc.string(), { nil: null }),
      network: fc.boolean(),
    });
    await fc.assert(fc.asyncProperty(
      token, answer, fc.constantFrom<GithubMcpAccountSource>("gh_cli", "token"),
      async (secret, reply, source) => {
        const world: World = { ghInstalled: true, ghToken: secret, stored: secret };
        const seen: string[] = [];
        const fetchFn = async (input: string | URL, init?: RequestInit) => {
          seen.push(String(input));
          expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${secret}`);
          if (reply.network) throw new Error(`connect ECONNREFUSED while sending ${secret}`);
          // A hostile body that echoes the token back must not reach the result.
          return new Response(JSON.stringify({ login: reply.login, echo: secret }), {
            status: reply.status,
            headers: reply.scopes === null ? {} : { "x-oauth-scopes": reply.scopes },
          });
        };
        const { check, token: read } = await checkGithubMcpAccount(source, sourcesFor(world, { gh: 0 }), fetchFn);
        expect(read).toBe(secret);
        expect(JSON.stringify(check)).not.toContain(secret);
        expect(seen).toEqual([GITHUB_API_USER_URL]);
        const state = reply.network ? "unreachable"
          : reply.status === 401 ? "rejected"
          : reply.status === 200 ? "ready"
          : "unreachable";
        expect(check.state).toBe(state);
        expect(check.source).toBe(source);
      },
    ));
  });

  it("reads classic scopes, and none when GitHub sends no header", () => {
    expect(parseGithubScopesHeader(null)).toBeUndefined();
    expect(parseGithubScopesHeader("")).toEqual([]);
    expect(parseGithubScopesHeader("repo, read:org,gist , repo")).toEqual(["repo", "read:org", "gist"]);
    expect(parseGithubScopesHeader("repo, <script>")).toEqual(["repo"]);
  });

  it("sanitizes hostile or malformed login values from /user responses", async () => {
    for (const badLogin of [
      12345,
      null,
      { login: "octo" },
      "-leading-dash",
      "bad login",
      "../etc/passwd",
      "<script>alert(1)</script>",
      "a".repeat(105),
      "",
    ]) {
      const fetchFn = async () => new Response(JSON.stringify({ login: badLogin }), { status: 200 });
      const check = await describeGithubMcpToken("gh_cli", "gho_secret0000", fetchFn);
      expect(check).toEqual({ source: "gh_cli", state: "ready" });
      expect(check.login).toBeUndefined();
    }
    for (const goodLogin of ["slee_acme", "dependabot[bot]", "a"]) {
      const fetchFn = async () => new Response(JSON.stringify({ login: goodLogin }), { status: 200 });
      const check = await describeGithubMcpToken("gh_cli", "gho_secret0000", fetchFn);
      expect(check.login).toBe(goodLogin);
    }
  });

  it("classifies throwing or whitespace-only token sources without leaking errors", async () => {
    const tokenRead = await readGithubMcpToken("token", {
      findGh: async () => "/usr/bin/gh",
      readGhToken: async () => "gho_ignored",
      readStoredToken: async () => {
        throw new Error("keychain locked gho_secret");
      },
    });
    expect(tokenRead).toEqual({ ok: false, state: "token_missing" });

    const ghThrows = await readGithubMcpToken("gh_cli", {
      findGh: async () => "/usr/bin/gh",
      readGhToken: async () => {
        throw new Error("exit 1 gho_secret");
      },
      readStoredToken: async () => undefined,
    });
    expect(ghThrows).toEqual({ ok: false, state: "signed_out" });

    const ghBlank = await readGithubMcpToken("gh_cli", {
      findGh: async () => "/usr/bin/gh",
      readGhToken: async () => "   \n\t ",
      readStoredToken: async () => undefined,
    });
    expect(ghBlank).toEqual({ ok: false, state: "signed_out" });
  });
});

describe("githubMcpHostedFetch", () => {
  it("sends the token and GitHub's headers to GitHub's MCP origin only", async () => {
    const requests: Array<{ url: string; headers: Headers }> = [];
    const fetchFn = async (input: string | URL, init?: RequestInit) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response("{}");
    };
    const send = githubMcpHostedFetch(fetchFn, "gho_secret123", {
      toolsets: ["context", "repos"],
      readOnly: true,
      skills: true,
    });
    await send(new URL("https://api.githubcopilot.com/mcp/"), { headers: { accept: "application/json" } });
    await send(new URL("https://elsewhere.example/mcp/"), { headers: { accept: "application/json" } });
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer gho_secret123");
    expect(requests[0]!.headers.get("x-mcp-toolsets")).toBe("context,repos");
    expect(requests[0]!.headers.get("x-mcp-readonly")).toBe("true");
    expect(requests[0]!.headers.get("x-mcp-features")).toBe("skills");
    expect(requests[0]!.headers.get("accept")).toBe("application/json");
    expect(requests[1]!.headers.get("authorization")).toBeNull();
    expect(requests[1]!.headers.get("x-mcp-toolsets")).toBeNull();
  });

  it("scopes hosted requests to a GHE.com tenant's copilot-api origin and refuses Enterprise Server", async () => {
    const requests: Array<{ url: string; headers: Headers }> = [];
    const fetchFn = async (input: string | URL, init?: RequestInit) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) });
      return new Response("{}");
    };
    const send = githubMcpHostedFetch(fetchFn, "gho_tenant123", {
      host: "acme.ghe.com",
      toolsets: ["context", "repos"],
      readOnly: false,
      skills: true,
    });
    await send(new URL("https://copilot-api.acme.ghe.com/mcp"), { headers: { accept: "application/json" } });
    await send(new URL("https://api.githubcopilot.com/mcp/"), { headers: { accept: "application/json" } });
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer gho_tenant123");
    expect(requests[0]!.headers.get("x-mcp-toolsets")).toBe("context,repos");
    expect(requests[1]!.headers.get("authorization")).toBeNull();

    expect(() => githubMcpHostedFetch(fetchFn, "gho_ghes", {
      host: "github.acme.com",
      toolsets: ["context"],
      readOnly: false,
      skills: true,
    })).toThrow(/hosts no MCP server/);
  });

  it("checks GHE.com tenant and Enterprise Server accounts against their REST roots and accepts EMU underscore logins", async () => {
    const seen: string[] = [];
    const fetchFn = async (input: string | URL) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ login: "slee_acme" }), {
        headers: { "content-type": "application/json", "x-oauth-scopes": "repo, read:org" },
      });
    };
    const readHosts: string[] = [];
    const sources: GithubMcpTokenSources = {
      findGh: async () => "/opt/homebrew/bin/gh",
      readGhToken: async (_cmd, host) => {
        readHosts.push(host);
        return "gho_enterprise0";
      },
      readStoredToken: async () => undefined,
    };
    const tenant = await checkGithubMcpAccount("gh_cli", sources, fetchFn, { host: "acme.ghe.com" });
    const ghes = await checkGithubMcpAccount("gh_cli", sources, fetchFn, { host: "github.acme.com" });
    expect(readHosts).toEqual(["acme.ghe.com", "github.acme.com"]);
    expect(seen).toEqual(["https://api.acme.ghe.com/user", "https://github.acme.com/api/v3/user"]);
    expect(tenant.check).toEqual({ source: "gh_cli", state: "ready", login: "slee_acme", scopes: ["repo", "read:org"] });
    expect(ghes.check).toEqual({ source: "gh_cli", state: "ready", login: "slee_acme", scopes: ["repo", "read:org"] });
  });
});

describe("GithubMcpAccountStatusCache", () => {
  it("serves a fresh answer for a minute, per source, and runs one check at a time", async () => {
    let now = 1_000_000;
    const cache = new GithubMcpAccountStatusCache(60_000, () => now);
    let checks = 0;
    const check = async () => {
      checks += 1;
      return { source: "gh_cli" as const, state: "ready" as const, login: `user${checks}` };
    };
    const [first, second] = await Promise.all([cache.read("github", "gh_cli", check), cache.read("github", "gh_cli", check)]);
    expect(first).toEqual(second);
    expect(checks).toBe(1);
    now = 1_059_999;
    expect((await cache.read("github", "gh_cli", check)).login).toBe("user1");
    expect(cache.cached("github", "token")).toBeUndefined();
    now = 1_060_000;
    expect((await cache.read("github", "gh_cli", check)).login).toBe("user2");
    cache.forget("github");
    expect(cache.cached("github", "gh_cli")).toBeUndefined();
  });

  it("isolates concurrent in-flight reads across distinct connections and keys", async () => {
    const cache = new GithubMcpAccountStatusCache(60_000, () => 1_000_000);
    let resolveA!: (value: GithubMcpAccountCheck) => void;
    let resolveB!: (value: GithubMcpAccountCheck) => void;
    const readA = cache.read("github", "gh_cli:github.com", () => new Promise((r) => { resolveA = r; }));
    const readB = cache.read("ghe-acme", "gh_cli:acme.ghe.com", () => new Promise((r) => { resolveB = r; }));
    resolveB({ source: "gh_cli", state: "ready", login: "acme_user" });
    resolveA({ source: "gh_cli", state: "ready", login: "public_user" });
    expect((await readA).login).toBe("public_user");
    expect((await readB).login).toBe("acme_user");
  });

  it("fences stale in-flight reads across remember, forget, and backward clock jumps (pinned counterexamples)", async () => {
    let now = 1_000_000;
    const cache = new GithubMcpAccountStatusCache(60_000, () => now);

    // Counterexample 1: slow read must not overwrite a fresher remember().
    let resolveSlow!: (value: GithubMcpAccountCheck) => void;
    const slowRead = cache.read("ghe-acme", "gh_cli:acme.ghe.com", () => new Promise((r) => { resolveSlow = r; }));
    cache.remember("ghe-acme", "gh_cli:acme.ghe.com", { source: "gh_cli", state: "ready", login: "fresh_user" });
    resolveSlow({ source: "gh_cli", state: "signed_out" });
    await slowRead;
    expect(cache.cached("ghe-acme", "gh_cli:acme.ghe.com")).toEqual({
      source: "gh_cli",
      state: "ready",
      login: "fresh_user",
    });

    // Counterexample 2: read() after forget() with the same key (e.g. token rotation)
    // must not join a pre-forget pending check or repopulate the cache with stale data.
    cache.forget("ghe-acme");
    let resolvePreForget!: (value: GithubMcpAccountCheck) => void;
    const preForgetRead = cache.read("ghe-acme", "token:acme.ghe.com", () => new Promise((r) => { resolvePreForget = r; }));
    cache.forget("ghe-acme");
    let freshCalls = 0;
    const postForgetRead = cache.read("ghe-acme", "token:acme.ghe.com", async () => {
      freshCalls += 1;
      return { source: "token", state: "ready", login: "rotated_user" };
    });
    expect(await postForgetRead).toEqual({ source: "token", state: "ready", login: "rotated_user" });
    expect(freshCalls).toBe(1);
    resolvePreForget({ source: "token", state: "rejected" });
    await preForgetRead;
    expect(cache.cached("ghe-acme", "token:acme.ghe.com")).toEqual({
      source: "token",
      state: "ready",
      login: "rotated_user",
    });

    // Counterexample 3: backward clock jump (NTP/sleep adjustment) expires entry immediately.
    now -= 5_000;
    expect(cache.cached("ghe-acme", "token:acme.ghe.com")).toBeUndefined();
  });

  it("preserves cache freshness and invalidation invariants across arbitrary fc.scheduler interleavings (DST)", async () => {
    type CacheAction =
      | { kind: "read"; conn: "github" | "ghe"; key: "gh_cli" | "token" }
      | { kind: "remember"; conn: "github" | "ghe"; key: "gh_cli" | "token" }
      | { kind: "forget"; conn: "github" | "ghe" }
      | { kind: "clock"; deltaMs: number };

    const actionArb: fc.Arbitrary<CacheAction> = fc.oneof(
      fc.record({
        kind: fc.constant("read" as const),
        conn: fc.constantFrom<"github" | "ghe">("github", "ghe"),
        key: fc.constantFrom<"gh_cli" | "token">("gh_cli", "token"),
      }),
      fc.record({
        kind: fc.constant("remember" as const),
        conn: fc.constantFrom<"github" | "ghe">("github", "ghe"),
        key: fc.constantFrom<"gh_cli" | "token">("gh_cli", "token"),
      }),
      fc.record({
        kind: fc.constant("forget" as const),
        conn: fc.constantFrom<"github" | "ghe">("github", "ghe"),
      }),
      fc.record({
        kind: fc.constant("clock" as const),
        deltaMs: fc.integer({ min: -15_000, max: 75_000 }),
      }),
    );

    const parseVersion = (login?: string): number => Number(login?.slice(1) ?? -1);

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(actionArb, { minLength: 4, maxLength: 16 }),
        async (scheduler, actions) => {
          const clock = createSimulatedClock(1_000_000);
          try {
            const cache = new GithubMcpAccountStatusCache(60_000, clock.now);
            const minVersion = new Map<string, number>([["github", 0], ["ghe", 0]]);
            const writtenAtByVersion = new Map<number, number>();
            let nextVersion = 1;
            let inFlight = 0;

            const scheduledCheck = scheduler.scheduleFunction(async (
              source: GithubMcpAccountSource,
              version: number,
            ): Promise<GithubMcpAccountCheck> => ({
              source,
              state: "ready",
              login: `v${version}`,
            }));

            const assertInvariants = () => {
              for (const conn of ["github", "ghe"] as const) {
                for (const key of ["gh_cli", "token"] as const) {
                  const hit = cache.cached(conn, key);
                  if (!hit) continue;
                  const version = parseVersion(hit.login);
                  expect(version).toBeGreaterThanOrEqual(minVersion.get(conn)!);
                  const wroteAt = writtenAtByVersion.get(version);
                  if (wroteAt !== undefined) {
                    const elapsed = clock.now() - wroteAt;
                    expect(elapsed).toBeGreaterThanOrEqual(0);
                    expect(elapsed).toBeLessThan(60_000);
                  }
                }
              }
            };

            const pendingReads: Promise<void>[] = [];
            for (const step of actions) {
              if (step.kind === "clock") {
                clock.jump(step.deltaMs);
                assertInvariants();
              } else if (step.kind === "forget") {
                const v = nextVersion++;
                minVersion.set(step.conn, v);
                cache.forget(step.conn);
                expect(cache.cached(step.conn, "gh_cli")).toBeUndefined();
                expect(cache.cached(step.conn, "token")).toBeUndefined();
              } else if (step.kind === "remember") {
                const v = nextVersion++;
                minVersion.set(step.conn, v);
                writtenAtByVersion.set(v, clock.now());
                cache.remember(step.conn, step.key, { source: step.key, state: "ready", login: `v${v}` });
                assertInvariants();
              } else {
                const floorAtStart = minVersion.get(step.conn)!;
                const versionForCheck = nextVersion++;
                inFlight += 1;
                const task = cache.read(
                  step.conn,
                  step.key,
                  async () => await scheduledCheck(step.key, versionForCheck),
                ).then((result) => {
                  const resolvedVersion = parseVersion(result.login);
                  // A read started after a forget/remember must never resolve to a pre-invalidation version.
                  expect(resolvedVersion).toBeGreaterThanOrEqual(floorAtStart);
                  if (
                    !writtenAtByVersion.has(resolvedVersion)
                    && cache.cached(step.conn, step.key)?.login === result.login
                  ) {
                    writtenAtByVersion.set(resolvedVersion, clock.now());
                  }
                }).finally(() => {
                  inFlight -= 1;
                });
                pendingReads.push(task);
              }
              if (scheduler.count() > 0) {
                await scheduler.waitOne();
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
              assertInvariants();
            }

            await drainSchedulerUntil(scheduler, () => inFlight === 0 && scheduler.count() === 0);
            await Promise.all(pendingReads);
            assertInvariants();
          } finally {
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(60) },
    );
  });
});
