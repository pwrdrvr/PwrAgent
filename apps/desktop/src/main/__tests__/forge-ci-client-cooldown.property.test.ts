import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ForgeCiClient } from "../pr-status/forge-ci-client";
import { ForgeHostRegistry, setForgeHostRegistryForTesting } from "../pr-status/forge-host-registry";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";
import { GitLabPrFetcher } from "../pr-status/gitlab-pr-fetcher";

/*
 * The admission a forge read promises (`ForgeCiClient.admit`):
 *
 *   1. No request reaches GitHub while the host's cooldown is active. A 429,
 *      or a 403 that reports an exhausted limit, starts a cooldown that lasts
 *      at least a minute and at least until the provider's Retry-After or
 *      reset time. A later success or an explained refusal never shortens it.
 *   2. A refused admission spends nothing: every shared-budget token taken
 *      is one request sent.
 *
 * The oracle is the cooldown deadline computed from the responses the fake
 * GitHub returned, not read from the client.
 */
afterEach(() => {
  setForgeHostRegistryForTesting(undefined);
  vi.restoreAllMocks();
});

const REPO: ForgeRepository = { provider: "github", host: "github.com", owner: "example", repo: "project" };
const START = Date.parse("2026-11-11T12:00:00Z");

const enterprise = vi.hoisted(() => ({ host: "", login: "" }));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    resolveGithubEnterpriseHosts: () => [enterprise.host],
    resolveGithubEnterpriseAccount: () => enterprise.login,
  }),
}));

it.each([1, 2, 3])("never switches GitHub accounts after deployment request %i", async (switchAfter) => {
  let sent = 0;
  const fetcher = vi.fn<typeof fetch>(async () => {
    sent++;
    return Response.json({});
  });
  const client = new ForgeCiClient({
    fetch: fetcher, githubToken: async () => sent < switchAfter ? "fixture-first" : "fixture-second",
    gitlab: { readApi: vi.fn() }, enabled: () => true, takeToken: () => true,
  });
  const approval = client.withCiDeploymentCredential(async (request) => {
    await request(REPO, { path: "example/pending_deployments" });
    await request(REPO, { path: "example/run" });
    return request(REPO, { path: "example/pending_deployments", method: "POST" });
  });
  if (switchAfter < 3) await expect(approval).rejects.toThrow("account changed during approval");
  else await expect(approval).resolves.toEqual({});
  expect(sent).toBe(switchAfter);
});

it("binds enterprise approval preflight and write to one credential and refuses account changes", async () => {
  await fc.assert(fc.asyncProperty(fc.nat(), fc.boolean(), async (id, changed) => {
    enterprise.host = `ghe${id}.example.com`;
    enterprise.login = "reviewer";
    const githubToken = vi.fn(async () => `fixture-${enterprise.login}`);
    const fetcher = vi.fn(async (_url: string, options: RequestInit) => {
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer fixture-reviewer");
      return Response.json({});
    });
    const client = new ForgeCiClient({
      fetch: fetcher as unknown as typeof fetch, githubToken, gitlab: { readApi: vi.fn() },
      enabled: () => true, takeToken: () => true,
    });
    const repository = { ...REPO, host: enterprise.host };
    const approval = client.withCiDeploymentCredential(async (request) => {
      await request(repository, { path: "example/preflight" });
      if (changed) enterprise.login = "new-reviewer";
      return await request(repository, { path: "example/approve", method: "POST" });
    });
    if (changed) await expect(approval).rejects.toThrow("account changed during approval");
    else await expect(approval).resolves.toEqual({});
    expect(githubToken).toHaveBeenCalledExactlyOnceWith(enterprise.host);
    expect(fetcher).toHaveBeenCalledTimes(changed ? 1 : 2);
  }));
});

const response = fc.oneof(
  fc.constant({ kind: "ok" as const }),
  fc.constant({ kind: "not-found" as const }),
  fc.constant({ kind: "server-error" as const }),
  fc.integer({ min: 1, max: 600 }).map((seconds) => ({ kind: "retry-after" as const, seconds })),
  fc.integer({ min: -120, max: 900 }).map((seconds) => ({ kind: "reset" as const, seconds })),
);
const step = fc.record({
  advance: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 30_000 }), fc.integer({ min: 0, max: 400_000 })),
  response,
  budget: fc.boolean(),
});

describe("Forge CI client cooldown (model)", () => {
  it.each([503, 429, 403])("isolates optional HTTP %i outages while honoring explicit GitHub rate limits", async (status) => {
    const fetcher = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/actions/runs")
      ? new Response(null, { status, headers: status === 403 ? { "x-ratelimit-remaining": "0" } : {} })
      : Response.json({ checks: [] }));
    const client = new ForgeCiClient({
      fetch: fetcher, githubToken: async () => "fixture-token", gitlab: { readApi: vi.fn() },
      enabled: () => true, takeToken: () => true,
    });
    await expect(client.requestGithubWorkflowMetadata(REPO, "repos/a/b/actions/runs"))
      .rejects.toMatchObject({ code: status === 503 ? "provider_error" : "rate_limited" });
    const required = client.requestGithub(REPO, { path: "repos/a/b/commits/sha/check-runs" });
    if (status === 503) await expect(required).resolves.toEqual({ checks: [] });
    else await expect(required).rejects.toMatchObject({ code: "rate_limited" });
    expect(fetcher).toHaveBeenCalledTimes(status === 503 ? 2 : 1);
  });

  it("leaves one forge slot for required reads when optional workflow requests stall", async () => {
    const blocked = Promise.withResolvers<void>();
    const saturated = Promise.withResolvers<void>();
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      if (!String(url).includes("/actions/runs")) return Response.json({ checks: [] });
      if (fetcher.mock.calls.length === 2) saturated.resolve();
      await blocked.promise;
      return Response.json({});
    });
    const client = new ForgeCiClient({
      fetch: fetcher, githubToken: async () => "fixture-token", gitlab: { readApi: vi.fn() },
      enabled: () => true, takeToken: () => true,
    });
    const pending = [1, 2].map((id) => client.requestGithubWorkflowMetadata(REPO, `repos/a/b/actions/runs?head_sha=${id}`));
    try {
      await saturated.promise;
      await expect(client.requestGithubWorkflowMetadata(REPO, "repos/a/b/actions/runs?head_sha=3"))
        .rejects.toMatchObject({ code: "busy" });
      await expect(client.requestGithub(REPO, { path: "repos/a/b/commits/sha/check-runs" })).resolves.toEqual({ checks: [] });
    } finally {
      blocked.resolve();
      await Promise.all(pending);
    }
  });

  it("skips a cancelled waiter and applies a new cooldown before spending queued tokens", async () => {
    const rateLimited = Promise.withResolvers<Response>();
    const holds = Promise.withResolvers<void>();
    const saturated = Promise.withResolvers<void>();
    const paths: string[] = [];
    const takeToken = vi.fn(() => true);
    const client = new ForgeCiClient({
      githubToken: async () => "fixture-token", gitlab: { readApi: vi.fn() },
      enabled: () => true, takeToken,
      fetch: async (input) => {
        const path = new URL(String(input)).pathname.split("/").at(-1)!;
        paths.push(path);
        if (paths.length === 3) saturated.resolve();
        if (path === "first") return await rateLimited.promise;
        if (path === "held") await holds.promise;
        return Response.json({});
      },
    });
    const first = client.requestGithub(REPO, { path: "first" });
    const held = [client.requestGithub(REPO, { path: "held" }), client.requestGithub(REPO, { path: "held" })];
    await saturated.promise;
    const controller = new AbortController();
    const cancelled = client.requestGithub(REPO, { path: "cancelled" }, controller.signal);
    const cooled = client.requestGithub(REPO, { path: "cooled" });
    // Another host uses its own request slots and is not blocked by github.com.
    const otherHost = client.requestGithub({ ...REPO, host: "ghe.example.com" }, { path: "other" });
    const cancelledCheck = expect(cancelled).rejects.toMatchObject({ code: "cancelled" });
    const cooledCheck = expect(cooled).rejects.toMatchObject({
      code: "rate_limited", message: expect.stringContaining("Provider cooldown is active"),
    });
    const otherCheck = expect(otherHost).resolves.toEqual({});
    const firstCheck = expect(first).rejects.toMatchObject({ code: "rate_limited" });

    controller.abort();
    await otherCheck;
    expect(takeToken).toHaveBeenCalledTimes(4);
    rateLimited.resolve(new Response(null, { status: 429 }));
    await Promise.all([firstCheck, cancelledCheck, cooledCheck]);
    expect(paths).toEqual(["first", "held", "held", "other"]);
    expect(takeToken).toHaveBeenCalledTimes(4);
    holds.resolve();
    await Promise.all(held);
  });

  it("enforces per-host enablement before admitting CI requests", async () => {
    const registry = new ForgeHostRegistry({
      readSelection: () => ({ mode: "selected", allowedHosts: ["github.com"] }),
      readExtraKnownHosts: () => [],
    });
    setForgeHostRegistryForTesting(registry);
    const fetcher = vi.fn(async () => Response.json({}));
    const client = new ForgeCiClient({
      fetch: fetcher as unknown as typeof fetch,
      githubToken: async () => "fixture-token",
      gitlab: { readApi: vi.fn() },
      enabled: () => true,
      takeToken: () => true,
    });
    await expect(
      client.requestGithub({ ...REPO, host: "github.shuttercorp.net" }, { path: "repos/a/b" }),
    ).rejects.toMatchObject({ code: "provider_disabled" });
    expect(fetcher).not.toHaveBeenCalled();

    await expect(client.requestGithub(REPO, { path: "repos/a/b" })).resolves.toEqual({});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("can start a GitLab read as soon as the local budget permits it", async () => {
    let budgetAvailable = false;
    const run = vi.fn(async () => "{}");
    const gitlab = new GitLabPrFetcher({
      discover: async () => ({ candidates: [], selectedCommand: "/fixture/glab" }),
      tryTakeRequestToken: () => budgetAvailable,
      run,
    });
    const client = new ForgeCiClient({ gitlab, enabled: () => true, takeToken: () => true });
    const repository: ForgeRepository = { ...REPO, provider: "gitlab", host: "gitlab.com" };
    await expect(client.readGitlab(repository, "fixture")).rejects.toMatchObject({ code: "rate_limited" });
    expect(run).not.toHaveBeenCalled();

    budgetAvailable = true;
    await expect(client.readGitlab(repository, "fixture")).resolves.toEqual({});
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps the longest retry deadline across overlapping provider responses", async () => {
    let now = START;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const slowerResponse = Promise.withResolvers<Response>();
    const sent = Promise.withResolvers<void>();
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      if (String(input).endsWith("/slow")) {
        sent.resolve();
        return await slowerResponse.promise;
      }
      return new Response(null, { status: 429, headers: { "retry-after": "120" } });
    });
    const client = new ForgeCiClient({
      fetch: fetcher, githubToken: async () => "fixture-token", gitlab: { readApi: vi.fn() },
      enabled: () => true, takeToken: () => true,
    });
    const slower = client.requestGithub(REPO, { path: "slow" });
    await sent.promise;
    await expect(client.requestGithub(REPO, { path: "fast" })).rejects.toMatchObject({ code: "rate_limited" });
    slowerResponse.resolve(new Response(null, { status: 429, headers: { "retry-after": "60" } }));
    await expect(slower).rejects.toMatchObject({ code: "rate_limited" });

    now += 90_000;
    await expect(client.requestGithub(REPO, { path: "retry" })).rejects.toMatchObject({
      code: "rate_limited", message: expect.stringContaining(new Date(START + 120_000).toISOString()),
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("sends nothing during a cooldown and spends a token only on a sent request", async () => {
    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 30 }), async (steps) => {
      let now = START;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      let next = steps[0]!;
      let sent = 0;
      let tokensTaken = 0;
      // The deadline the promise sets, from the responses alone.
      let cooldownUntil = Number.NEGATIVE_INFINITY;
      // The client catches what the fetcher throws, so record and assert after.
      const early: number[] = [];
      const fetcher = vi.fn(async () => {
        if (now < cooldownUntil) early.push(cooldownUntil - now);
        sent += 1;
        const reply = next.response;
        if (reply.kind === "ok") return new Response("{}", { status: 200 });
        if (reply.kind === "not-found") return new Response("{}", { status: 404 });
        cooldownUntil = Math.max(cooldownUntil, now + 60_000);
        if (reply.kind === "server-error") return new Response("{}", { status: 502 });
        if (reply.kind === "retry-after") {
          cooldownUntil = Math.max(cooldownUntil, now + reply.seconds * 1000);
          return new Response("{}", { status: 429, headers: { "retry-after": String(reply.seconds) } });
        }
        const reset = Math.floor(now / 1000) + reply.seconds;
        cooldownUntil = Math.max(cooldownUntil, reset * 1000);
        return new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } });
      });
      const client = new ForgeCiClient({
        fetch: fetcher as unknown as typeof fetch,
        githubToken: async () => "fixture-token",
        gitlab: { readApi: vi.fn() },
        enabled: () => true,
        takeToken: () => {
          if (!next.budget) return false;
          tokensTaken += 1;
          return true;
        },
      });
      for (const item of steps) {
        now += item.advance;
        next = item;
        await client.requestGithub(REPO, { path: "repos/example/project/actions/runs" }).catch(() => undefined);
        expect(early, "a request went out during the cooldown").toEqual([]);
        expect(tokensTaken, "a refused admission spent a token").toBe(sent);
      }
    }));
  });

  it("keeps operator merge preflight available during transient outage cooldowns, blocks it on rate limits, and logs both", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom(
        { kind: "outage" as const, status: 500 },
        { kind: "outage" as const, status: 502 },
        { kind: "outage" as const, status: 503 },
        { kind: "rate_limit" as const, status: 429 },
        { kind: "rate_limit" as const, status: 403 },
      ),
      fc.constantFrom("github.com", "GitHub.com"),
      async (failure, host) => {
        let now = START;
        vi.spyOn(Date, "now").mockImplementation(() => now);
        const warn = vi.fn();
        let calls = 0;
        const fetcher = vi.fn<typeof fetch>(async () => {
          calls += 1;
          if (calls === 1) {
            if (failure.status === 429) return new Response(null, { status: 429, headers: { "retry-after": "60" } });
            if (failure.status === 403) return new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(now / 1000) + 60) } });
            return new Response(null, { status: failure.status });
          }
          return Response.json({ ok: true });
        });
        const client = new ForgeCiClient({
          fetch: fetcher,
          githubToken: async () => "fixture-token",
          gitlab: { readApi: vi.fn() },
          enabled: () => true,
          takeToken: () => true,
          logger: { warn },
        });
        const repoWithCase = { ...REPO, host };
        await expect(client.requestGithub(repoWithCase, { path: "repos/example/project/commits/abc/check-runs?filter=latest" })).rejects.toThrow();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith("forge provider cooldown armed", expect.objectContaining({
          hostKey: "github:github.com",
          kind: failure.kind,
          source: "shared",
          status: failure.status,
          path: "repos/example/project/commits/abc/check-runs",
        }));
        // Background shared requests are always blocked during both outage and rate-limit cooldowns.
        await expect(client.requestGithub(REPO, { path: "repos/example/project/actions/runs" }))
          .rejects.toMatchObject({ code: "rate_limited", message: expect.stringContaining("Provider cooldown is active") });

        // Operator merge preflight is blocked only by real rate limits, never a transient outage blip.
        const preflight = client.requestGithubForOperatorMergePreflight(REPO, { path: "repos/example/project/pulls/5293" });
        if (failure.kind === "rate_limit") {
          await expect(preflight).rejects.toMatchObject({
            code: "rate_limited",
            message: expect.stringContaining("rate limited"),
          });
          expect(fetcher).toHaveBeenCalledTimes(1);
        } else {
          await expect(preflight).resolves.toEqual({ ok: true });
          expect(fetcher).toHaveBeenCalledTimes(2);
        }
      },
    ));
  });

  it("reuses conditional ETag responses on 304 without arming a cooldown and isolates cache entries by token", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({
        token: fc.constantFrom("token-a", "token-b"),
        changed: fc.boolean(),
        generation: fc.integer({ min: 1, max: 100 }),
      }), { minLength: 2, maxLength: 16 }),
      async (steps) => {
        const warn = vi.fn();
        let activeToken = "token-a";
        let currentEtag = 'W/"gen-0"';
        let currentPayload: { gen: number; owner: string } = { gen: 0, owner: "token-a" };
        let nextChanged = true;
        let notModifiedCount = 0;
        let expectedNotModifiedCount = 0;
        const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
          const headers = new Headers(init?.headers);
          const sentEtag = headers.get("if-none-match");
          if (!nextChanged && sentEtag === currentEtag) {
            notModifiedCount += 1;
            return new Response(null, { status: 304, headers: { etag: currentEtag } });
          }
          return new Response(JSON.stringify(currentPayload), {
            status: 200,
            headers: { "content-type": "application/json", etag: currentEtag },
          });
        });
        const client = new ForgeCiClient({
          fetch: fetcher,
          githubToken: async () => activeToken,
          gitlab: { readApi: vi.fn() },
          enabled: () => true,
          takeToken: () => true,
          logger: { warn },
        });
        const expectedByToken = new Map<string, { etag: string; payload: { gen: number; owner: string } }>();
        for (const item of steps) {
          activeToken = item.token;
          const prev = expectedByToken.get(activeToken);
          if (item.changed || !prev) {
            nextChanged = true;
            currentEtag = `W/"${activeToken}-${item.generation}"`;
            currentPayload = { gen: item.generation, owner: activeToken };
          } else {
            nextChanged = false;
            expectedNotModifiedCount += 1;
            currentEtag = prev.etag;
            currentPayload = prev.payload;
          }
          const result = await client.requestGithub(REPO, {
            path: "repos/example/project/commits/abc/check-runs?filter=latest",
            conditional: true,
          });
          expect(result).toEqual(currentPayload);
          expectedByToken.set(activeToken, { etag: currentEtag, payload: currentPayload });
        }
        expect(notModifiedCount).toBe(expectedNotModifiedCount);
        expect(warn).not.toHaveBeenCalled();
      },
    ));
  });

  it("evicts a stale conditional ETag cache entry when a 200 response omits ETag", async () => {
    const sentIfNoneMatch: (string | null)[] = [];
    let call = 0;
    const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
      sentIfNoneMatch.push(new Headers(init?.headers).get("if-none-match"));
      call += 1;
      if (call === 1) {
        return new Response(JSON.stringify({ gen: 1 }), {
          status: 200,
          headers: { "content-type": "application/json", etag: 'W/"gen-1"' },
        });
      }
      if (call === 2) {
        // Newer 200 response without an ETag must clear the cached validator.
        return new Response(JSON.stringify({ gen: 2 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ gen: 3 }), {
        status: 200,
        headers: { "content-type": "application/json", etag: 'W/"gen-3"' },
      });
    });
    const client = new ForgeCiClient({
      fetch: fetcher,
      githubToken: async () => "fixture-token",
      gitlab: { readApi: vi.fn() },
      enabled: () => true,
      takeToken: () => true,
      logger: { warn: vi.fn() },
    });
    const path = "repos/example/project/commits/abc/check-runs?filter=latest";
    await expect(client.requestGithub(REPO, { path, conditional: true })).resolves.toEqual({ gen: 1 });
    await expect(client.requestGithub(REPO, { path, conditional: true })).resolves.toEqual({ gen: 2 });
    await expect(client.requestGithub(REPO, { path, conditional: true })).resolves.toEqual({ gen: 3 });
    expect(sentIfNoneMatch).toEqual([null, 'W/"gen-1"', null]);
  });
});
