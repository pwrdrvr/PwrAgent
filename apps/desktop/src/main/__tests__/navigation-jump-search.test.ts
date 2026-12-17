import { describe, expect, it, vi } from "vitest";
import {
  NAVIGATION_QUERY_MAX_RESULT_BYTES,
  type FederationJumpSearchProgress,
  type NavigationQueryRequest,
} from "@pwragent/shared/contracts/navigation";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { stampRemoteNavigationQueryPage } from "../federation/federation-navigation-query";
import { searchNavigationOwners } from "../app-server/navigation-jump-search";

const owner = (id: string) => ({ label: id, target: { scope: "remote" as const, instanceId: id } });
async function page(request: NavigationQueryRequest, title = "Navigation work") {
  const target = request.federationTarget;
  if (target?.scope !== "remote") throw new Error("Expected an explicit owner");
  const result = await new NavigationQueryStore().readPage({ scopeKey: target.instanceId, request,
    loadIndex: async () => ({ directories: [], threads: [{ id: "same-id", source: "codex",
      title, titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false },
    }] }) });
  return stampRemoteNavigationQueryPage({ target, instanceLabel: target.instanceId, page: result });
}

describe("bounded navigation jump search", () => {
  it("returns abbreviation matches from the federated owner's compact search", async () => {
    const result = await searchNavigationOwners({ request: { query: "pWs" }, owners: [owner("lab")],
      readPage: (request) => page(request, "PwrSuiteLab") });
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({ title: "PwrSuiteLab", ref: { ownerInstanceId: "lab" } });
    expect(result.incomplete).toBeUndefined();
  });

  it("preserves equal thread ids on different owners and publishes a fast owner independently", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const progress: FederationJumpSearchProgress[] = [];
    const readPage = vi.fn(async (request: NavigationQueryRequest) => {
      if (request.federationTarget?.scope === "remote" && request.federationTarget.instanceId === "slow") await gate;
      return page(request);
    });
    const pending = searchNavigationOwners({ request: { query: "Navigation" }, owners: [owner("fast"), owner("slow")],
      readPage, onProgress: (value) => progress.push(value) });
    await vi.waitFor(() => expect(progress).toHaveLength(1));
    expect(progress[0]).toMatchObject({ completedPeerCount: 1, totalPeerCount: 2, complete: false,
      results: [{ ref: { ownerInstanceId: "fast", threadId: "same-id" } }] });
    finish();
    const result = await pending;
    expect(result.results).toHaveLength(2);
    expect(result.incomplete).toBeUndefined();
    expect(readPage.mock.calls.every(([request]) => request.pageSize === 8 && request.inventory === "owner")).toBe(true);
  });

  it("searches every other mention owner once with at most eight reads in flight", async () => {
    const ids = Array.from({ length: 17 }, (_, index) => `peer-${index}`);
    const seen: string[] = [];
    let active = 0;
    let peak = 0;
    const result = await searchNavigationOwners({
      request: { query: "Navigation", mentions: { primaryInstanceId: "mini" } },
      owners: ["mini", ...ids, ids[0]!].map(owner),
      readPage: async (request) => {
        const id = request.federationTarget?.scope === "remote" ? request.federationTarget.instanceId : "";
        seen.push(id);
        peak = Math.max(peak, ++active);
        try {
          return await page(request, id === "peer-16" ? "Navigation work" : "Other work");
        } finally {
          active--;
        }
      },
    });
    expect(seen.sort()).toEqual(ids.sort());
    expect(peak).toBeLessThanOrEqual(8);
    expect(result.results).toMatchObject([{ ref: { ownerInstanceId: "peer-16" } }]);
    expect(result.incomplete).toBeUndefined();
  });

  it("reports upgrade failure and omitted owners without a snapshot fallback", async () => {
    const readPage = vi.fn(async () => { throw new Error("Upgrade the owning instance to navigation query protocol 2."); });
    const result = await searchNavigationOwners({ request: { query: "Navigation" },
      owners: Array.from({ length: 12 }, (_, index) => owner(`peer-${index}`)), readPage });
    expect(readPage).toHaveBeenCalledTimes(8);
    expect(result).toMatchObject({ results: [], incomplete: true });
    expect(result.notes?.join(" ")).toContain("Upgrade the owning instance");
    expect(result.notes?.join(" ")).toContain("eight instances");
  });

  it("rejects a row stamped with a different owner instead of resolving a same-id thread", async () => {
    const result = await searchNavigationOwners({ request: { query: "Navigation" }, owners: [owner("requested")],
      readPage: async (request) => {
        const response = await page(request);
        response.entries[0]!.row.ref.ownerInstanceId = "wrong-owner";
        return response;
      } });
    expect(result.results).toEqual([]);
    expect(result.incomplete).toBe(true);
    expect(result.notes?.join(" ")).toContain("mismatched search identity");
  });

  it("produces deterministic ordering regardless of peer completion race on equal timestamps", async () => {
    const runOrder = async (first: "alpha" | "beta") => {
      const gates: Record<string, () => void> = {};
      const pending = searchNavigationOwners({
        request: { query: "Navigation", limit: 8 },
        owners: [owner("alpha"), owner("beta")],
        readPage: (request) => new Promise((resolve) => {
          const id = request.federationTarget?.scope === "remote" ? request.federationTarget.instanceId : "";
          gates[id] = () => {
            void page(request).then((response) => {
              response.entries[0]!.row.updatedAt = 1_000;
              resolve(response);
            });
          };
        }),
      });
      const second = first === "alpha" ? "beta" : "alpha";
      gates[first]!();
      await Promise.resolve();
      gates[second]!();
      const result = await pending;
      return result.results.map((row) => row.id);
    };

    expect(await runOrder("alpha")).toEqual(await runOrder("beta"));
  });

  it("terminates cleanly under maximal multi-byte error notes and oversized candidate rows without looping", async () => {
    const owners = Array.from({ length: 12 }, (_, index) => ({
      label: `peer-${index}-${"💡".repeat(80)}`,
      target: { scope: "remote" as const, instanceId: `peer-${index}` },
    }));
    const result = await searchNavigationOwners({
      request: { query: "Navigation", limit: 50 },
      owners,
      readPage: async (request) => {
        const id = request.federationTarget?.scope === "remote" ? request.federationTarget.instanceId : "";
        if (id !== "peer-0") {
          throw new Error(`${"\"\\\n🚀".repeat(10_000)} huge failure from ${id}`);
        }
        return {
          protocol: 2,
          queryKey: "search:peer-0",
          ownerEpoch: "epoch-1",
          generation: "g-1",
          countsRevision: "c-1",
          counts: { total: 1, unread: 0, active: 0, review: 0 },
          complete: true,
          coverage: { state: "complete" },
          entries: [{
            orderKey: "0",
            placement: { kind: "root" as const },
            row: {
              ref: { backend: "codex" as const, threadId: "oversized", ownerInstanceId: "peer-0" },
              id: "oversized",
              source: "codex" as const,
              title: `Navigation ${"z".repeat(NAVIGATION_QUERY_MAX_RESULT_BYTES)}`,
              titleSource: "explicit" as const,
              linkedDirectories: [],
              inbox: { inInbox: false },
              rowRevision: "rev-0",
              ordinaryChildCount: 0,
              nativeSubAgentGroupPresent: false,
              queueCount: 0,
              queueState: "ready" as const,
            },
          }],
        };
      },
    });
    expect(result.results).toEqual([]);
    expect(result.incomplete).toBe(true);
    expect(result.notes).toContain("Search results reached the response size limit.");
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
  });
});
