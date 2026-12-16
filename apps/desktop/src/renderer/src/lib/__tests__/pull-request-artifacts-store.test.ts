import { describe, expect, it, vi } from "vitest";
import type {
  ListPullRequestArtifactsRequest,
  ListPullRequestArtifactsResponse,
  PullRequestArtifactTarget,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import {
  PR_ARTIFACTS_STALE_AFTER_MS,
  PullRequestArtifactsStore,
  pullRequestArtifactsStoreKey,
  resolvePullRequestArtifactItem,
} from "../pull-request-artifacts-store";

const PR_LOWER: PullRequestArtifactTarget = {
  provider: "github.com",
  org: "pwrdrvr",
  repo: "pwragent",
  number: 5517,
  url: "https://github.com/pwrdrvr/pwragent/pull/5517",
};

const PR_MIXED: PullRequestArtifactTarget = {
  provider: "github.com",
  org: "pwrdrvr",
  repo: "PwrAgent",
  number: 5517,
  url: "https://github.com/pwrdrvr/PwrAgent/pull/5517",
};

describe("PullRequestArtifactsStore", () => {
  it("deduplicates mixed-case repo targets into one store entry and one IPC call", async () => {
    let resolveList!: (response: ListPullRequestArtifactsResponse) => void;
    const listArtifacts = vi.fn(
      (_request: ListPullRequestArtifactsRequest) =>
        new Promise<ListPullRequestArtifactsResponse>((resolve) => {
          resolveList = resolve;
        }),
    );

    const store = new PullRequestArtifactsStore(listArtifacts, () => 1_000);
    const keyLower = pullRequestArtifactsStoreKey(PR_LOWER)!;
    const keyMixed = pullRequestArtifactsStoreKey(PR_MIXED)!;
    expect(keyLower).toBe(keyMixed);

    const listener = vi.fn();
    store.subscribe(keyLower, PR_LOWER, listener);

    // Idle before visibility triggers fetch.
    expect(store.getSnapshot(keyLower).status).toBe("idle");
    expect(listArtifacts).not.toHaveBeenCalled();

    store.ensureFetched(keyLower, PR_LOWER);
    store.ensureFetched(keyMixed, PR_MIXED);
    expect(listArtifacts).toHaveBeenCalledTimes(1);
    expect(listArtifacts).toHaveBeenCalledWith({
      pr: PR_LOWER,
      commitOid: "all",
    });
    expect(store.getSnapshot(keyLower).status).toBe("loading");

    resolveList({
      ok: true,
      artifacts: [
        {
          number: 1,
          name: "Project memory walkthrough",
          type: "generic",
          url: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/1",
        },
      ],
      hasMore: false,
      artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
    });
    await Promise.resolve();
    await Promise.resolve();

    const snapshot = store.getSnapshot(keyMixed);
    expect(snapshot.status).toBe("ready");
    if (snapshot.status === "ready") {
      expect(snapshot.artifacts).toHaveLength(1);
      expect(snapshot.refreshing).toBe(false);
    }
    expect(listener).toHaveBeenCalled();
  });

  it("revalidates in the background only when a card opens on data older than 60s", async () => {
    let now = 10_000;
    let resolveSecond!: (response: ListPullRequestArtifactsResponse) => void;
    const listArtifacts = vi
      .fn<NonNullable<(req: ListPullRequestArtifactsRequest) => Promise<ListPullRequestArtifactsResponse>>>()
      .mockResolvedValueOnce({
        ok: true,
        artifacts: [
          {
            number: 1,
            name: "Initial name",
            type: "generic",
            url: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/1",
          },
        ],
        hasMore: false,
        artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
      })
      .mockImplementationOnce(
        () =>
          new Promise<ListPullRequestArtifactsResponse>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const store = new PullRequestArtifactsStore(listArtifacts, () => now);
    const key = pullRequestArtifactsStoreKey(PR_MIXED)!;
    store.ensureFetched(key, PR_MIXED);
    await Promise.resolve();
    await Promise.resolve();
    expect(listArtifacts).toHaveBeenCalledTimes(1);

    // Within 60s -> no refresh on card open.
    now += PR_ARTIFACTS_STALE_AFTER_MS;
    store.refreshOnCardOpen(key, PR_MIXED);
    expect(listArtifacts).toHaveBeenCalledTimes(1);

    // Past 60s -> background refresh keeps showing previous ready data.
    now += 1;
    store.refreshOnCardOpen(key, PR_MIXED);
    expect(listArtifacts).toHaveBeenCalledTimes(2);
    const duringRefresh = store.getSnapshot(key);
    expect(duringRefresh.status).toBe("ready");
    if (duringRefresh.status === "ready") {
      expect(duringRefresh.refreshing).toBe(true);
      expect(duringRefresh.artifacts[0]?.name).toBe("Initial name");
    }

    resolveSecond({
      ok: true,
      artifacts: [
        {
          number: 1,
          name: "Updated name",
          type: "generic",
          url: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/1",
        },
      ],
      hasMore: false,
      artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
    });
    await Promise.resolve();
    await Promise.resolve();

    const afterRefresh = store.getSnapshot(key);
    expect(afterRefresh.status).toBe("ready");
    if (afterRefresh.status === "ready") {
      expect(afterRefresh.refreshing).toBe(false);
      expect(afterRefresh.artifacts[0]?.name).toBe("Updated name");
    }
  });

  it("maps unauthenticated to signed_out, other errors to error, and retries on card reopen or retry", async () => {
    const listArtifacts = vi
      .fn<(req: ListPullRequestArtifactsRequest) => Promise<ListPullRequestArtifactsResponse>>()
      .mockResolvedValueOnce({
        ok: false,
        code: "unauthenticated",
        message: "Not signed in",
      })
      .mockResolvedValueOnce({
        ok: false,
        code: "rate_limited",
        message: "Rate limit exceeded",
      })
      .mockResolvedValueOnce({
        ok: true,
        artifacts: [],
        hasMore: false,
        artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
      });

    const store = new PullRequestArtifactsStore(listArtifacts, () => 1_000);
    const key = pullRequestArtifactsStoreKey(PR_MIXED)!;

    store.ensureFetched(key, PR_MIXED);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot(key).status).toBe("signed_out");

    // Reopening card retries after signed_out.
    store.refreshOnCardOpen(key, PR_MIXED);
    await Promise.resolve();
    await Promise.resolve();
    const errorSnap = store.getSnapshot(key);
    expect(errorSnap.status).toBe("error");
    if (errorSnap.status === "error") {
      expect(errorSnap.code).toBe("rate_limited");
    }

    // Explicit Retry recovers.
    store.retry(key, PR_MIXED);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot(key).status).toBe("ready");
    expect(listArtifacts).toHaveBeenCalledTimes(3);
  });

  it("resolves missing vs unknown items strictly by hasMore", () => {
    const readyComplete = {
      status: "ready" as const,
      artifacts: [
        {
          number: 1,
          name: "Walkthrough",
          type: "generic",
          url: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/1",
        },
      ],
      hasMore: false,
      artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
      fetchedAt: 1_000,
      refreshing: false,
    };

    expect(resolvePullRequestArtifactItem(readyComplete, 1).status).toBe("ready");
    expect(resolvePullRequestArtifactItem(readyComplete, 99).status).toBe("missing");

    const readyTruncated = { ...readyComplete, hasMore: true };
    expect(resolvePullRequestArtifactItem(readyTruncated, 99).status).toBe("unknown");
  });

  it("does not leave inFlight stuck when listArtifacts throws synchronously", async () => {
    let calls = 0;
    const listArtifacts = vi.fn((_req: ListPullRequestArtifactsRequest): Promise<ListPullRequestArtifactsResponse> => {
      calls += 1;
      if (calls === 1) {
        throw new Error("contextBridge synchronous failure");
      }
      return Promise.resolve({
        ok: true,
        artifacts: [],
        hasMore: false,
        artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
      });
    });

    const store = new PullRequestArtifactsStore(listArtifacts, () => 1_000);
    const key = pullRequestArtifactsStoreKey(PR_MIXED)!;

    store.ensureFetched(key, PR_MIXED);
    expect(store.getSnapshot(key).status).toBe("error");

    store.retry(key, PR_MIXED);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot(key).status).toBe("ready");
    expect(listArtifacts).toHaveBeenCalledTimes(2);
  });
});
