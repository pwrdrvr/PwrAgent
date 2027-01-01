import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GithubPollingTelemetryEvent } from "@pwragent/shared/app-observability";
import type {
  PrSummary,
  PullRequestPollingHealthSnapshot,
} from "@pwragent/shared/contracts/navigation";
import {
  initializeDesktopAppServerService,
  resetAppServerServiceForTests,
} from "../app-server/desktop-app-server-service";
import { Pwf3OtlpExporter, type OtlpFetch } from "../federation/pwf3-otlp-exporter";
import {
  classifyGithubPollingFailure,
  GithubGraphqlPrClient,
} from "../pr-status/github-graphql-client";
import { TranscriptPrSubscriptions } from "../pr-status/transcript-pr-subscriptions";
import {
  _resetWindowChannelsForTests,
  registerWindowChannels,
  WINDOW_KIND_MAIN,
} from "../shell/window-channels";
import { GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL } from "../../shared/ipc";

afterEach(() => {
  _resetWindowChannelsForTests();
  resetAppServerServiceForTests();
});

function connectTimeoutError(message = "Connect Timeout Error"): Error {
  return Object.assign(new Error(message), { status: 500 });
}

function serverError(status = 502, headers: Record<string, string> = {}): Error {
  return Object.assign(new Error(`HTTP ${status} Bad Gateway`), {
    status,
    response: { status, headers },
  });
}

function rateLimitError(headers: Record<string, string> = { "retry-after": "120" }): Error {
  return Object.assign(new Error("API rate limit exceeded"), {
    status: 429,
    response: { status: 429, headers },
  });
}

function prSummary(overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github.com",
    number: 172,
    org: "acme",
    repo: "dormer",
    state: "pending",
    checkState: "pending",
    lifecycleState: "open",
    reviewState: "draft",
    mergeState: "mergeable",
    url: "https://github.com/acme/dormer/pull/172",
    ...overrides,
  };
}

describe("classifyGithubPollingFailure", () => {
  it("distinguishes dropped connections, rate limits, and server errors", () => {
    expect(classifyGithubPollingFailure(connectTimeoutError())).toBe("unreachable");
    expect(
      classifyGithubPollingFailure(Object.assign(new Error("fetch failed"), { code: "ECONNRESET" })),
    ).toBe("unreachable");
    expect(classifyGithubPollingFailure(rateLimitError())).toBe("rate_limited");
    expect(
      classifyGithubPollingFailure(
        Object.assign(new Error("secondary rate limit"), {
          status: 403,
          response: { status: 403, headers: { "x-ratelimit-remaining": "0" } },
        }),
      ),
    ).toBe("rate_limited");
    expect(
      classifyGithubPollingFailure(
        Object.assign(new Error("abuse detection"), {
          status: 403,
          response: { status: 403, headers: { "retry-after": "60" } },
        }),
      ),
    ).toBe("rate_limited");
    expect(classifyGithubPollingFailure(serverError(502))).toBe("server_error");
    expect(classifyGithubPollingFailure(serverError(503, { "retry-after": "30" }))).toBe(
      "server_error",
    );
    expect(classifyGithubPollingFailure(serverError(500))).toBe("server_error");
  });
});

describe("GithubGraphqlPrClient steady host outage state", () => {
  it("stays active across cooldown expiry and reconnect bypass until a request succeeds", async () => {
    let now = 1_000_000;
    let mode: "timeout" | "rate_limit" | "ok" = "timeout";
    const outageChanges: Array<Array<{ host: string; reason: string }>> = [];

    const client = new GithubGraphqlPrClient({
      now: () => now,
      sleep: async () => {},
      getToken: async () => "token",
      onOutageStateChange: (outages) => {
        outageChanges.push(outages.map((o) => ({ host: o.host, reason: o.reason })));
      },
      request: async () => {
        if (mode === "timeout") throw connectTimeoutError();
        if (mode === "rate_limit") throw rateLimitError({ "retry-after": "60" });
        return {};
      },
    });

    const refs = [{ owner: "acme", repo: "dormer", number: 172 }];

    // First failed cycle starts the outage.
    await client.fetchPullRequests(refs);
    expect(client.getHostOutage("github.com")).toEqual({
      host: "github.com",
      reason: "unreachable",
      startedAt: now,
    });
    expect(client.getActiveOutages()).toEqual([
      { host: "github.com", reason: "unreachable", startedAt: now },
    ]);

    // Advancing past the cooldown does NOT clear the outage (no flicker between retries).
    const startedAt = now;
    now += 30_000;
    expect(client.getCooldown("github.com")).toBeUndefined();
    expect(client.getHostOutage("github.com")).toEqual({
      host: "github.com",
      reason: "unreachable",
      startedAt,
    });

    // Reconnect bypass clears cooldown but keeps outage active until a request succeeds.
    client.noteNetworkReconnect();
    expect(client.getCooldown("github.com")).toBeUndefined();
    expect(client.getHostOutage("github.com")?.reason).toBe("unreachable");

    // Reason changes update outage while preserving original startedAt.
    mode = "rate_limit";
    await client.fetchPullRequests(refs);
    expect(client.getHostOutage("github.com")).toEqual({
      host: "github.com",
      reason: "rate_limited",
      startedAt,
    });

    // Recovery on a live request clears the outage cleanly.
    now += 120_000;
    mode = "ok";
    await client.fetchPullRequests(refs);
    expect(client.getHostOutage("github.com")).toBeUndefined();
    expect(client.getActiveOutages()).toEqual([]);

    expect(outageChanges).toEqual([
      [{ host: "github.com", reason: "unreachable" }],
      [{ host: "github.com", reason: "rate_limited" }],
      [],
    ]);
  });

  it("does not emit duplicate outage changes for concurrent failures in the same cycle", async () => {
    const now = 1_000_000;
    const outageChanges: Array<Array<string>> = [];
    const client = new GithubGraphqlPrClient({
      now: () => now,
      sleep: async () => {},
      getToken: async () => "token",
      onOutageStateChange: (outages) => {
        outageChanges.push(outages.map((o) => o.reason));
      },
      request: async () => {
        throw connectTimeoutError();
      },
    });

    await Promise.all([
      client.fetchPullRequestsForBranches([{ owner: "a", repo: "r", branch: "b1" }]),
      client.fetchPullRequestsForBranches([{ owner: "a", repo: "r", branch: "b2" }]),
      client.fetchPullRequestsForBranches([{ owner: "a", repo: "r", branch: "b3" }]),
    ]);
    expect(outageChanges).toEqual([["unreachable"]]);
  });

  it("does not let a stale pre-recovery HTTP failure resurrect a cleared outage with zero consecutiveFailures", async () => {
    let now = 1_000_000;
    const staleGate = Promise.withResolvers<void>();
    const outageChanges: Array<Array<string>> = [];
    const slowModeEvents: Array<Extract<GithubPollingTelemetryEvent, { kind: "slow_mode" }>> = [];
    let failInitial = true;

    const client = new GithubGraphqlPrClient({
      now: () => now,
      sleep: async () => {},
      getToken: async () => "token",
      onOutageStateChange: (outages) => {
        outageChanges.push(outages.map((o) => o.reason));
      },
      onTelemetry: (event) => {
        if (event.kind === "slow_mode") slowModeEvents.push(event);
      },
      request: async (_query, variables) => {
        // Initial poll fails all retry attempts to start the outage (epoch 0 -> 1).
        if (failInitial) throw connectTimeoutError();
        // Stale overlapping request (branch "stale") starts before recovery and hangs on retry.
        if (variables.b0 === "stale") {
          await staleGate.promise;
          throw rateLimitError({ "retry-after": "60" });
        }
        // Recovery request succeeds (clears outage, epoch 1 -> 2).
        return {};
      },
    });

    // 1. Start an outage.
    await client.fetchPullRequests([{ owner: "a", repo: "r", number: 1 }]);
    expect(client.getHostOutage("github.com")?.reason).toBe("unreachable");
    failInitial = false;

    // 2. Advance past cooldown so a stale request and a recovery request can overlap.
    now += 30_000;
    const stalePromise = client.fetchPullRequestsForBranches([
      { owner: "a", repo: "r", branch: "stale" },
    ]);
    await Promise.resolve();
    await Promise.resolve();

    // 3. Recovery succeeds while the stale request is still in flight.
    await client.fetchPullRequests([{ owner: "a", repo: "r", number: 1 }]);
    expect(client.getHostOutage("github.com")).toBeUndefined();
    expect(client.getCooldown("github.com")).toBeUndefined();

    // 4. Stale pre-recovery HTTP 429 finishes AFTER recovery — must NOT resurrect outage or emit 0-failure slow_mode.
    staleGate.resolve();
    await stalePromise;
    expect(client.getHostOutage("github.com")).toBeUndefined();
    expect(client.getCooldown("github.com")).toBeUndefined();
    expect(outageChanges).toEqual([["unreachable"], []]);
    expect(slowModeEvents.map((e) => ({
      transition: e.transition,
      consecutiveFailures: e.consecutiveFailures,
    }))).toEqual([
      { transition: "entered", consecutiveFailures: 1 },
      { transition: "exited", consecutiveFailures: undefined },
    ]);
  });
});

describe("TranscriptPrSubscriptions in-memory checkedAt", () => {
  it("records checkedAt only on live reads, never on persisted cache hydration, and filters by host", () => {
    const subs = new TranscriptPrSubscriptions();
    const pr = prSummary();
    const key = "github.com/acme/dormer#172";

    subs.set(1, { updates: [{ url: pr.url, visible: true }], removedUrls: [] }, () => {});
    // Never polled yet -> no checkedAt reported.
    expect(subs.getCheckedAtByPrKey(new Set(["github.com"]))).toEqual({});

    // Non-live cache hydration updates fetchedAt for rendering, NOT checkedAt.
    subs.observe([pr], 4_000_000);
    expect(subs.getCachedStatus(key)?.fetchedAt).toBe(4_000_000);
    expect(subs.getCheckedAtByPrKey(new Set(["github.com"]))).toEqual({});

    // Explicit hydration with undefined checkedAt (from persisted pr_status_cache) still leaves checkedAt absent.
    subs.observe([pr], 4_500_000, undefined, { checkedAt: undefined });
    expect(subs.getCheckedAtByPrKey(new Set(["github.com"]))).toEqual({});

    // Live poll observe records checkedAt in memory.
    subs.observe([pr], 5_010_000, undefined, { liveRead: true });
    expect(subs.getCheckedAtByPrKey(new Set(["github.com"]))).toEqual({ [key]: 5_010_000 });
    expect(subs.getCheckedAtByPrKey(new Set(["github.corp.example"]))).toEqual({});
    subs.clearSender(1);
  });
});

describe("DesktopAppServerService polling health checkedAt republish", () => {
  it("republishes batch 1's fresh checkedAt when batch 2 fails in the same poll, and stays silent when healthy", async () => {
    const published: PullRequestPollingHealthSnapshot[] = [];
    const fakeWebContents = {
      id: 42,
      isDestroyed: () => false,
      on: () => {},
      once: () => {},
      send: (channel: string, payload: unknown) => {
        if (channel === GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL) {
          published.push(payload as PullRequestPollingHealthSnapshot);
        }
      },
    };
    const fakeWindow = {
      isDestroyed: () => false,
      isFocused: () => false,
      on: () => {},
      once: () => {},
      webContents: fakeWebContents,
    };
    registerWindowChannels(
      fakeWindow as never,
      WINDOW_KIND_MAIN,
      [GITHUB_PR_POLLING_HEALTH_EVENT_CHANNEL],
    );

    const service = initializeDesktopAppServerService();
    let now = 2_000_000;
    const client = new GithubGraphqlPrClient({
      batchSize: 1,
      now: () => now,
      sleep: async () => {},
      getToken: async () => "token",
      onOutageStateChange: () => {
        (service as unknown as { publishPullRequestPollingHealth: () => void })
          .publishPullRequestPollingHealth();
      },
      request: async (_query, variables) => {
        const num = Number(variables.p0);
        if (num === 11) {
          throw connectTimeoutError();
        }
        return {
          r0: {
            pullRequest: {
              number: num,
              title: `PR #${num}`,
              url: `https://github.com/acme/dormer/pull/${num}`,
              state: "OPEN",
              isDraft: false,
              headRefName: `feat/${num}`,
            },
          },
        };
      },
    });
    (service as unknown as { prGraphqlClient: GithubGraphqlPrClient }).prGraphqlClient = client;

    // 1. Healthy poll: rememberPrStatuses must NOT publish any polling-health event.
    const healthyPrs = await client.fetchPullRequests([
      { owner: "acme", repo: "dormer", number: 10 },
    ]);
    expect(healthyPrs).toHaveLength(1);
    (service as unknown as {
      rememberPrStatuses: (
        prs: PrSummary[],
        fetchedAt: number,
        source: string,
        opts: { liveRead?: boolean },
      ) => void;
    }).rememberPrStatuses(healthyPrs, now, "background-poll", { liveRead: true });
    expect(published).toEqual([]);

    // 2. Partial poll: batch 1 (#10) succeeds, batch 2 (#11) fails and starts an outage.
    now += 12 * 60_000;
    const partialPrs = await client.fetchPullRequests([
      { owner: "acme", repo: "dormer", number: 10 },
      { owner: "acme", repo: "dormer", number: 11 },
    ]);
    expect(partialPrs.map((pr) => pr.number)).toEqual([10]);
    // onOutageStateChange fired before rememberPrStatuses, so that earlier snapshot still had the old time.
    expect(published).toHaveLength(1);
    expect(published[0]!.checkedAtByPrKey["github.com/acme/dormer#10"]).toBe(2_000_000);

    // rememberPrStatuses records batch 1's new checkedAt and republishes once with the fresh time.
    (service as unknown as {
      rememberPrStatuses: (
        prs: PrSummary[],
        fetchedAt: number,
        source: string,
        opts: { liveRead?: boolean },
      ) => void;
    }).rememberPrStatuses(partialPrs, now, "background-poll", { liveRead: true });
    expect(published).toHaveLength(2);
    expect(published.at(-1)!.outagesByHost["github.com"]?.reason).toBe("unreachable");
    expect(published.at(-1)!.checkedAtByPrKey["github.com/acme/dormer#10"]).toBe(now);

    // 3. Persisted cache load into prStatusRegistry + hydrateTranscriptPrTarget must NOT leak into checkedAtByPrKey.
    const cachedPr = prSummary({ number: 77, url: "https://github.com/acme/dormer/pull/77" });
    (service as unknown as {
      transcriptPrSubscriptions: TranscriptPrSubscriptions;
      hydrateTranscriptPrTarget: (target: { prKey: string; pr: PrSummary; threadKeys: string[] }) => unknown;
      observeTranscriptPullRequests: (prs: PrSummary[], fetchedAt: number) => void;
    }).transcriptPrSubscriptions.set(
      42,
      { updates: [{ url: cachedPr.url, visible: true }], removedUrls: [] },
      () => {},
    );
    (service as unknown as {
      rememberPrStatuses: (
        prs: PrSummary[],
        fetchedAt: number,
        source: string,
        opts: { liveRead?: boolean },
      ) => void;
    }).rememberPrStatuses([cachedPr], 1_000_000, "pr-status-cache", { liveRead: false });
    (service as unknown as {
      hydrateTranscriptPrTarget: (target: { prKey: string; pr: PrSummary; threadKeys: string[] }) => unknown;
    }).hydrateTranscriptPrTarget({
      prKey: "github.com/acme/dormer#77",
      pr: cachedPr,
      threadKeys: [],
    });
    expect(
      service.getPullRequestPollingHealth().checkedAtByPrKey["github.com/acme/dormer#77"],
    ).toBeUndefined();

    // 4. Mention-only live poll via observeTranscriptPullRequests DOES record checkedAt and republishes during outage.
    now += 30_000;
    const countBeforeMention = published.length;
    (service as unknown as {
      observeTranscriptPullRequests: (prs: PrSummary[], fetchedAt: number) => void;
    }).observeTranscriptPullRequests([cachedPr], now);
    expect(published.length).toBe(countBeforeMention + 1);
    expect(published.at(-1)!.checkedAtByPrKey["github.com/acme/dormer#77"]).toBe(now);
    vi.restoreAllMocks();
  });
});

describe("GitHub polling OTLP telemetry", () => {
  it("exports poll outcomes, slow-mode transitions, wait length, and failure kind to /v1/metrics and /v1/logs", async () => {
    let now = 1_700_000_000_000;
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const fetchImpl: OtlpFetch = async (url, init) => {
      requests.push({
        path: new URL(url).pathname,
        body: JSON.parse(init?.body ?? "{}") as Record<string, unknown>,
      });
      return { ok: true, status: 200 };
    };
    const exporter = new Pwf3OtlpExporter({
      endpoint: "http://127.0.0.1:4318",
      instanceId: "pwr_local",
      appVersion: "1.6.48",
      now: () => now,
      fetchImpl,
    });

    const events: GithubPollingTelemetryEvent[] = [];
    let behavior: "ok" | "timeout" | "rate_limit" | "server_error" | "no_token" = "ok";

    const client = new GithubGraphqlPrClient({
      now: () => now,
      sleep: async () => {},
      getToken: async () => (behavior === "no_token" ? null : "gho_secret_token_value"),
      onTelemetry: (event) => {
        events.push(event);
        exporter.recordGithubPolling(event);
      },
      request: async () => {
        if (behavior === "timeout") throw connectTimeoutError("Connect Timeout Error");
        if (behavior === "rate_limit") throw rateLimitError({ "retry-after": "90" });
        if (behavior === "server_error") throw serverError(503);
        return {
          r0: {
            pullRequest: {
              number: 172,
              title: "Secret PR Title",
              url: "https://github.com/acme/dormer/pull/172",
              state: "OPEN",
              isDraft: true,
              headRefName: "secret-branch",
            },
          },
        };
      },
    });

    const refs = [{ owner: "acme", repo: "dormer", number: 172 }];

    // 1. Successful poll
    await client.fetchPullRequests(refs);

    // 2. Dropped connection -> enters slow mode (15s wait)
    behavior = "timeout";
    now += 10_000;
    await client.fetchPullRequests(refs);

    // 3. Deferred poll during slow mode
    now += 5_000;
    await client.fetchPullRequests(refs);

    // 4. Rate limit after cooldown -> extends slow mode (90s wait)
    behavior = "rate_limit";
    now += 20_000;
    await client.fetchPullRequests(refs);

    // 5. Server error after cooldown -> extends slow mode
    behavior = "server_error";
    now += 95_000;
    await client.fetchPullRequests(refs);

    // 6. Recovery after the 2nd retryable failure's 120s backoff -> exits slow mode with total duration
    behavior = "ok";
    now += 125_000;
    await client.fetchPullRequests(refs);

    // 7. No token
    behavior = "no_token";
    now += 5_000;
    await client.fetchPullRequests(refs);

    expect(events.filter((e) => e.kind === "slow_mode").map((e) => ({
      transition: e.kind === "slow_mode" ? e.transition : undefined,
      failureKind: e.kind === "slow_mode" ? e.failureKind : undefined,
      hostKind: e.hostKind,
      hasWait: e.kind === "slow_mode" && typeof e.waitMs === "number" && e.waitMs > 0,
      hasDuration: e.kind === "slow_mode" && typeof e.durationMs === "number" && e.durationMs > 0,
    }))).toEqual([
      { transition: "entered", failureKind: "unreachable", hostKind: "github.com", hasWait: true, hasDuration: false },
      { transition: "extended", failureKind: "rate_limited", hostKind: "github.com", hasWait: true, hasDuration: false },
      { transition: "extended", failureKind: "server_error", hostKind: "github.com", hasWait: true, hasDuration: false },
      { transition: "exited", failureKind: "server_error", hostKind: "github.com", hasWait: false, hasDuration: true },
    ]);

    expect(await exporter.flush()).toBe(true);
    const metricsReq = requests.find((r) => r.path === "/v1/metrics");
    const logsReq = requests.find((r) => r.path === "/v1/logs");
    expect(metricsReq).toBeDefined();
    expect(logsReq).toBeDefined();

    const metrics = (
      metricsReq!.body as {
        resourceMetrics: Array<{
          scopeMetrics: Array<{ metrics: Array<{ name: string }> }>;
        }>;
      }
    ).resourceMetrics[0]!.scopeMetrics[0]!.metrics;
    const metricNames = metrics.map((m) => m.name);
    expect(metricNames).toEqual(
      expect.arrayContaining([
        "pwragent.github.polls",
        "pwragent.github.slow_mode.transitions",
        "pwragent.github.slow_mode.wait",
        "pwragent.github.slow_mode.duration",
        "pwragent.github.slow_mode.active",
      ]),
    );

    const logRecords = (
      logsReq!.body as {
        resourceLogs: Array<{
          scopeLogs: Array<{ logRecords: Array<{ body: { stringValue: string } }> }>;
        }>;
      }
    ).resourceLogs[0]!.scopeLogs[0]!.logRecords;
    const logBodies = logRecords.map((r) => r.body.stringValue);
    expect(logBodies).toEqual(
      expect.arrayContaining([
        "github.polling.slow_mode.entered",
        "github.polling.slow_mode.extended",
        "github.polling.slow_mode.exited",
        "github.polling.poll.failed",
      ]),
    );
  });

  it("property: never leaks repository names, PR numbers, titles, branches, GHE hosts, or raw errors in OTLP payloads", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          owner: fc.stringMatching(/^org-[a-z]{5,10}$/),
          repo: fc.stringMatching(/^repo-[a-z]{5,10}$/),
          number: fc.integer({ min: 712341, max: 987654 }),
          title: fc.stringMatching(/^SECRET_TITLE_[A-Z0-9]{6,12}$/),
          branch: fc.stringMatching(/^secret-branch-[a-z0-9]{6,12}$/),
          gheHost: fc.stringMatching(/^ghe-[a-z0-9]{4,10}\.corp\.internal$/),
          rawErr: fc.stringMatching(/^RAW_ERR_MARKER_[A-Z0-9]{6,12}$/),
          failureMode: fc.constantFrom("unreachable", "rate_limited", "server_error"),
        }),
        async ({ owner, repo, number, title, branch, gheHost, rawErr, failureMode }) => {
          let now = 1_700_000_000_000;
          const exported: string[] = [];
          const exporter = new Pwf3OtlpExporter({
            endpoint: "http://127.0.0.1:4318",
            now: () => now,
            fetchImpl: async (_url, init) => {
              exported.push(init?.body ?? "");
              return { ok: true, status: 200 };
            },
          });

          let fail = true;
          const client = new GithubGraphqlPrClient({
            now: () => now,
            sleep: async () => {},
            getToken: async () => `gho_${rawErr}`,
            onTelemetry: (event) => exporter.recordGithubPolling(event),
            request: async () => {
              if (fail) {
                if (failureMode === "unreachable") {
                  throw connectTimeoutError(`${rawErr} ${owner}/${repo}#${number} ${gheHost}`);
                }
                if (failureMode === "rate_limited") {
                  throw Object.assign(new Error(`${rawErr} ${title}`), {
                    status: 429,
                    response: { status: 429, headers: { "retry-after": "30" } },
                  });
                }
                throw Object.assign(new Error(`${rawErr} ${branch}`), {
                  status: 502,
                  response: { status: 502, headers: {} },
                });
              }
              return {
                r0: {
                  pullRequest: {
                    number,
                    title,
                    url: `https://${gheHost}/${owner}/${repo}/pull/${number}`,
                    state: "OPEN",
                    headRefName: branch,
                  },
                },
              };
            },
          });

          const ref = { host: gheHost, owner, repo, number };
          await client.fetchPullRequests([ref]);
          now += 5_000;
          await client.fetchPullRequests([ref]); // deferred
          fail = false;
          now += 120_000;
          await client.fetchPullRequests([ref]); // recovery
          await client.fetchPullRequestsForBranches([{ host: gheHost, owner, repo, branch }]);

          await exporter.flush();
          expect(exported.length).toBeGreaterThanOrEqual(2);
          const combined = exported.join("\n");
          for (const secret of [owner, repo, String(number), title, branch, gheHost, rawErr]) {
            expect(combined).not.toContain(secret);
          }
          expect(combined).toContain("github_enterprise");
        },
      ),
      { numRuns: 20 },
    );
  });

  it("DST/MBT: keeps outage state, slow-mode telemetry transitions, activeHosts gauge, and exporter series bounded across multi-host async interleavings and clock jumps", async () => {
    type Step =
      | { kind: "poll"; host: string; outcome: "ok" | "partial" | "timeout" | "rate_limit" | "server_error" | "non_retryable" | "no_token" }
      | { kind: "reconnect" }
      | { kind: "advance"; deltaMs: number }
      | { kind: "jumpBack"; deltaMs: number };

    const hosts = ["github.com", "ghe-a.corp.example", "ghe-b.corp.example"] as const;
    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({
        kind: fc.constant("poll" as const),
        host: fc.constantFrom(...hosts),
        outcome: fc.constantFrom("ok", "partial", "timeout", "rate_limit", "server_error", "non_retryable", "no_token"),
      }),
      fc.constant({ kind: "reconnect" as const }),
      fc.record({ kind: fc.constant("advance" as const), deltaMs: fc.integer({ min: 1_000, max: 180_000 }) }),
      fc.record({ kind: fc.constant("jumpBack" as const), deltaMs: fc.integer({ min: 1_000, max: 60_000 }) }),
    );

    const numRuns = Number(process.env.MBT_RUNS ?? 15);
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 5, maxLength: 35, size: "max" }),
        async (steps) => {
          let now = 5_000_000;
          const exporter = new Pwf3OtlpExporter({
            endpoint: "http://127.0.0.1:4318",
            now: () => now,
          });
          const activeByHost = new Map<string, string>(); // host -> expected reason
          let prevOutageSnapshotKey = "[]";
          const slowModeEvents: Array<Extract<GithubPollingTelemetryEvent, { kind: "slow_mode" }>> = [];
          let currentOutcome: Extract<Step, { kind: "poll" }>["outcome"] = "ok";

          const client = new GithubGraphqlPrClient({
            now: () => now,
            sleep: async () => {},
            getToken: async () => (currentOutcome === "no_token" ? null : "token"),
            onOutageStateChange: (outages) => {
              const key = JSON.stringify(outages);
              // Never emit duplicate identical snapshots.
              expect(key).not.toBe(prevOutageSnapshotKey);
              prevOutageSnapshotKey = key;
              expect(outages).toEqual(client.getActiveOutages());
            },
            onTelemetry: (event) => {
              exporter.recordGithubPolling(event);
              if (event.kind === "slow_mode") {
                slowModeEvents.push(event);
                if (event.waitMs !== undefined) expect(event.waitMs).toBeGreaterThanOrEqual(0);
                if (event.durationMs !== undefined) expect(event.durationMs).toBeGreaterThanOrEqual(0);
              }
            },
            request: async (_query, _variables, host) => {
              if (currentOutcome === "timeout") throw connectTimeoutError();
              if (currentOutcome === "rate_limit") throw rateLimitError({ "retry-after": "30" });
              if (currentOutcome === "server_error") throw serverError(502);
              if (currentOutcome === "non_retryable") {
                throw Object.assign(new Error("Unauthorized"), {
                  status: 401,
                  response: { status: 401, headers: {} },
                });
              }
              if (currentOutcome === "partial") {
                throw Object.assign(new Error("Partial"), {
                  data: {
                    r0: {
                      pullRequest: {
                        number: 1,
                        url: `https://${host}/acme/dormer/pull/1`,
                        state: "OPEN",
                      },
                    },
                  },
                });
              }
              return {
                r0: {
                  pullRequest: {
                    number: 1,
                    url: `https://${host}/acme/dormer/pull/1`,
                    state: "OPEN",
                  },
                },
              };
            },
          });

          for (const step of steps) {
            if (step.kind === "advance") {
              now += step.deltaMs;
              // Advancing past cooldown never clears an active outage.
              for (const [host, reason] of activeByHost) {
                expect(client.getHostOutage(host)?.reason).toBe(reason);
              }
              continue;
            }
            if (step.kind === "jumpBack") {
              now = Math.max(1_000, now - step.deltaMs);
              continue;
            }
            if (step.kind === "reconnect") {
              client.noteNetworkReconnect();
              // Reconnect probe clears cooldown but never clears steady outage.
              for (const [host, reason] of activeByHost) {
                expect(client.getHostOutage(host)?.reason).toBe(reason);
              }
              continue;
            }
            const wasDeferred = client.getCooldown(step.host) !== undefined;
            currentOutcome = step.outcome;
            await client.fetchPullRequests([
              { host: step.host, owner: "acme", repo: "dormer", number: 1 },
            ]);
            if (wasDeferred || step.outcome === "no_token") {
              // Deferred or no-token calls must not alter outage state.
              expect(client.getHostOutage(step.host)?.reason).toBe(activeByHost.get(step.host));
            } else if (step.outcome === "ok" || step.outcome === "partial" || step.outcome === "non_retryable") {
              activeByHost.delete(step.host);
              expect(client.getHostOutage(step.host)).toBeUndefined();
            } else {
              const expectedReason =
                step.outcome === "timeout"
                  ? "unreachable"
                  : step.outcome === "rate_limit"
                    ? "rate_limited"
                    : "server_error";
              activeByHost.set(step.host, expectedReason);
              expect(client.getHostOutage(step.host)?.reason).toBe(expectedReason);
            }
          }

          // Check balanced slow-mode transitions per hostKind: activeHosts never goes negative
          // and final active count matches activeByHost.
          const finalDotCom = activeByHost.has("github.com") ? 1 : 0;
          const finalGhe = [...activeByHost.keys()].filter((h) => h !== "github.com").length;
          const lastDotCom = slowModeEvents.filter((e) => e.hostKind === "github.com").at(-1);
          const lastGhe = slowModeEvents.filter((e) => e.hostKind === "github_enterprise").at(-1);
          if (lastDotCom) expect(lastDotCom.activeHosts).toBe(finalDotCom);
          if (lastGhe) expect(lastGhe.activeHosts).toBe(finalGhe);

          // Scaling invariant: OTLP series cardinality stays tightly bounded regardless of step count.
          const payload = await exporter.collectMetricsPayload();
          const metrics = payload.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
          for (const metric of metrics) {
            const count =
              "sum" in metric
                ? metric.sum.dataPoints.length
                : "gauge" in metric
                  ? metric.gauge.dataPoints.length
                  : metric.histogram.dataPoints.length;
            expect(count).toBeLessThanOrEqual(40);
          }
        },
      ),
      { numRuns },
    );
  });
});
