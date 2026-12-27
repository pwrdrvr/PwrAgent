import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRepoThread } from "@pwragent/shared/factory-delivery-loop";
import { checkedPeerInventory, holdAbsentMemberBranches } from "../factory/factory-setup-inventory";

// Thread links carry only well-formed instance ids.
const ids = {
  m2: "pwr_00000000-0000-4000-8000-000000000002",
  m5: "pwr_00000000-0000-4000-8000-000000000005",
  guest: "pwr_00000000-0000-4000-8000-000000000009",
};
type Host = keyof typeof ids;
const BASE = "main";
const branches = ["topic/a", "topic/b", "topic/c", BASE, "HEAD"];
const row = fc.record({
  // Local threads, two enrolled machines, and one instance outside the project.
  host: fc.constantFrom<Host | undefined>(undefined, "m2", "m5", "guest"),
  online: fc.boolean(),
  adoptable: fc.boolean(),
  branches: fc.uniqueArray(fc.constantFrom(...branches), { maxLength: 2 }),
  pullRequest: fc.option(fc.record({
    number: fc.integer({ min: 1, max: 4 }), headBranch: fc.option(fc.constantFrom(...branches), { nil: undefined }),
  }), { nil: undefined }),
});

function thread(input: typeof row extends fc.Arbitrary<infer T> ? T : never, index: number): FactoryRepoThread {
  return {
    threadRef: buildThreadUrl({
      backend: "codex", threadId: `019f0000-0000-7000-8000-${String(index).padStart(12, "0")}`,
      ...(input.host ? { instanceId: ids[input.host] } : {}),
    }),
    title: `Thread ${index}`, hostLabel: input.host?.toUpperCase() ?? "This machine",
    status: input.host && !input.online ? "offline" : "idle",
    ...(input.host ? {} : { adoptionAllowed: input.adoptable }),
    branches: input.branches, issueReferences: [],
    pullRequests: input.pullRequest ? [{
      number: input.pullRequest.number, title: "Change", headBranch: input.pullRequest.headBranch,
    }] : [],
  };
}

const heads = (item: FactoryRepoThread) => [
  ...item.branches, ...item.pullRequests.flatMap((pr) => pr.headBranch ?? []),
].filter((branch) => branch !== BASE && branch !== "HEAD");

describe("work next to an absent machine", () => {
  it("holds only the branches and pull requests any identifiable offline peer had, without project-wide lockout", () => {
    fc.assert(fc.property(fc.array(row, { maxLength: 8 }), fc.subarray<Host>(["m2", "m5"]), (inputs, members) => {
      const rows = inputs.map(thread);
      const held = holdAbsentMemberBranches(rows, members.map((host) => ids[host]));
      const absent = inputs.map((input, index) => ({ input, item: rows[index]! })).filter(({ input }) => input.host && !input.online);

      // Every offline row here carries a valid peer instanceId (member, non-member, or ordinary local project).
      // None may cause a project-wide unverified lockout.
      expect(held.unverified).toBe(false);

      const kept = new Set(held.rows.filter((item) => item.adoptionAllowed).map((item) => item.threadRef));
      const theirs = absent.map(({ item }) => item);
      for (const item of rows.filter((candidate) => candidate.adoptionAllowed)) {
        const shared = theirs.some((other) => heads(other).some((name) => heads(item).includes(name))
          || other.pullRequests.some((pr) => item.pullRequests.some((mine) => mine.number === pr.number)));
        expect(kept.has(item.threadRef)).toBe(!shared);
      }
      // Every identifiable offline host (<= 5 hosts in this generator) is named clearly in notices.
      for (const hostLabel of new Set(theirs.map((item) => item.hostLabel))) {
        expect(held.notices.some((notice) => notice.includes(hostLabel))).toBe(true);
      }
      expect(held.rows.map((item) => item.threadRef)).toEqual(rows.map((item) => item.threadRef));

      // Notices and heldThreads are order-independent across row permutations.
      const reversed = holdAbsentMemberBranches([...rows].reverse(), members.map((host) => ids[host]));
      expect(reversed.unverified).toBe(held.unverified);
      expect(reversed.notices).toEqual(held.notices);
      expect(reversed.heldThreads).toEqual(held.heldThreads);
    }), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  });

  it("repro M4 1.6.41: offline non-member M5 with seven pinned summaries holds only affected branches and names M5", () => {
    const localBase = { host: undefined, online: true, adoptable: true };
    const m5Base = { host: "m5" as const, online: false, adoptable: false };
    const rows = [
      { ...localBase, branches: ["topic/shared"], pullRequest: undefined },
      { ...localBase, branches: ["topic/m4-work"], pullRequest: undefined },
      { ...localBase, branches: ["topic/pr-only"], pullRequest: { number: 77, headBranch: undefined } },
      // Seven offline pinned summaries on M5 across feature branches, PRs, main, detached HEAD, and unrecorded branch.
      { ...m5Base, branches: ["topic/shared"], pullRequest: undefined },
      { ...m5Base, branches: ["topic/other-m5"], pullRequest: undefined },
      { ...m5Base, branches: ["main"], pullRequest: { number: 77, headBranch: "main" } },
      { ...m5Base, branches: ["main"], pullRequest: undefined },
      { ...m5Base, branches: ["HEAD"], pullRequest: undefined },
      { ...m5Base, branches: [], pullRequest: undefined },
      { ...m5Base, branches: ["topic/m5-extra"], pullRequest: { number: 88, headBranch: "topic/m5-extra" } },
    ].map(thread);

    // Ordinary local project (no shared fleet members)
    const localHeld = holdAbsentMemberBranches(rows, []);
    expect(localHeld.unverified).toBe(false);
    expect(localHeld.unverifiedReasons).toEqual([]);
    expect(localHeld.rows.slice(0, 3).map((item) => item.adoptionAllowed)).toEqual([false, true, false]);
    expect(localHeld.notices).toEqual([
      "M5 is offline. Its branches stay with it: #77, topic/m5-extra, topic/other-m5, topic/shared.",
    ]);
    expect(localHeld.heldThreads).toEqual({
      [rows[0]!.threadRef]: "Held while M5 is offline (topic/shared stays with M5).",
      [rows[2]!.threadRef]: "Held while M5 is offline (#77 stays with M5).",
    });

    // Shared fleet project where M5 is a non-member (only M2 is in members)
    const fleetHeld = holdAbsentMemberBranches(rows, [ids.m2]);
    expect(fleetHeld.unverified).toBe(false);
    expect(fleetHeld.rows.slice(0, 3).map((item) => item.adoptionAllowed)).toEqual([false, true, false]);
    expect(fleetHeld.notices).toEqual([
      "M5 is offline (not in this shared project). Its branches stay with it: #77, topic/m5-extra, topic/other-m5, topic/shared.",
    ]);
    expect(fleetHeld.heldThreads).toEqual(localHeld.heldThreads);
  });

  it("explains offline peers whose cached threads only have base branches or no recorded branch/PR", () => {
    const local = { host: undefined, online: true, adoptable: true, branches: ["topic/mine"], pullRequest: undefined };
    const m5BaseOnly = [
      local,
      { host: "m5" as const, online: false, adoptable: false, branches: ["main"], pullRequest: undefined },
    ].map(thread);
    const baseHeld = holdAbsentMemberBranches(m5BaseOnly, []);
    expect(baseHeld.unverified).toBe(false);
    expect(baseHeld.rows[0]!.adoptionAllowed).toBe(true);
    expect(baseHeld.heldThreads).toEqual({});
    expect(baseHeld.notices).toEqual([
      "M5 is offline. Its cached project threads were on base branches; no local branches or pull requests are held.",
    ]);

    const m5Unbranched = [
      local,
      { host: "m5" as const, online: false, adoptable: false, branches: [], pullRequest: undefined },
      { host: "m5" as const, online: false, adoptable: false, branches: ["HEAD"], pullRequest: undefined },
    ].map(thread);
    const unbranchedHeld = holdAbsentMemberBranches(m5Unbranched, [ids.m2]);
    expect(unbranchedHeld.unverified).toBe(false);
    expect(unbranchedHeld.rows[0]!.adoptionAllowed).toBe(true);
    expect(unbranchedHeld.heldThreads).toEqual({});
    expect(unbranchedHeld.notices).toEqual([
      "M5 is offline (not in this shared project). 2 cached project threads have no recorded branch or pull request; local work on other branches continues.",
    ]);
  });

  it("falls back to instanceId when hostLabel is blank and suppresses duplicate offline notices for failed connected peers", () => {
    const localRow: FactoryRepoThread = {
      threadRef: "pwragent://thread/019f0000-0000-7000-8000-000000000001?backend=codex",
      title: "Local", hostLabel: "M4", status: "idle", adoptionAllowed: true,
      branches: ["topic/shared"], issueReferences: [], pullRequests: [],
    };
    const blankLabelRow: FactoryRepoThread = {
      threadRef: buildThreadUrl({ backend: "codex", threadId: "019f0000-0000-7000-8000-000000000002", instanceId: ids.m5 }),
      title: "Peer", hostLabel: "   ", status: "offline",
      branches: ["topic/shared"], issueReferences: [], pullRequests: [],
    };
    const blankHeld = holdAbsentMemberBranches([localRow, blankLabelRow], []);
    expect(blankHeld.unverified).toBe(false);
    expect(blankHeld.rows[0]!.adoptionAllowed).toBe(false);
    expect(blankHeld.notices[0]).toContain(ids.m5);
    expect(blankHeld.heldThreads[localRow.threadRef]).toContain(ids.m5);

    const failedPeerRow: FactoryRepoThread = {
      threadRef: buildThreadUrl({ backend: "codex", threadId: "019f0000-0000-7000-8000-000000000003", instanceId: ids.m2 }),
      title: "M2 cached", hostLabel: "M2 Max", status: "offline",
      branches: ["topic/shared"], issueReferences: [], pullRequests: [],
    };
    const suppressed = holdAbsentMemberBranches([localRow, failedPeerRow], [], {
      suppressNoticeInstanceIds: new Set([ids.m2]),
    });
    expect(suppressed.unverified).toBe(false);
    expect(suppressed.rows[0]!.adoptionAllowed).toBe(false);
    expect(suppressed.notices).toEqual([]);
    expect(suppressed.heldThreads[localRow.threadRef]).toBe(
      "Held while M2 Max ownership inventory is unavailable (topic/shared).",
    );

    const mixedHeld = holdAbsentMemberBranches(
      [
        localRow,
        failedPeerRow,
        {
          threadRef: buildThreadUrl({ backend: "codex", threadId: "019f0000-0000-7000-8000-000000000004", instanceId: ids.m5 }),
          title: "M5 offline", hostLabel: "M5 Max", status: "offline",
          branches: ["topic/shared"], issueReferences: [], pullRequests: [],
        },
      ],
      [],
      { suppressNoticeInstanceIds: new Set([ids.m2]) },
    );
    expect(mixedHeld.notices).toEqual(["M5 Max is offline. Its branches stay with it: topic/shared."]);
    expect(mixedHeld.heldThreads[localRow.threadRef]).toBe(
      "Held while M2 Max, M5 Max ownership inventory is unavailable or offline (topic/shared).",
    );
  });

  it("still fails closed as unverified when an offline row has no identifiable machine", () => {
    const held = holdAbsentMemberBranches([
      {
        threadRef: "pwragent://thread/019f0000-0000-7000-8000-000000000001?backend=codex",
        title: "Local", hostLabel: "This machine", status: "idle", adoptionAllowed: true,
        branches: ["topic/mine"], issueReferences: [], pullRequests: [],
      },
      {
        threadRef: "pwragent://thread/019f0000-0000-7000-8000-000000000002?backend=codex",
        title: "Ambiguous offline", hostLabel: "Unknown", status: "offline",
        branches: ["topic/mystery"], issueReferences: [], pullRequests: [],
      },
    ], [ids.m5]);
    expect(held.unverified).toBe(true);
    expect(held.unverifiedReasons).toEqual([
      "An offline project thread has no identifiable machine, so ownership could not be verified.",
    ]);
  });

  it("bounds heldThreads and offline host notices while still enforcing adoptionAllowed=false on every colliding local thread", () => {
    const offlineRows: FactoryRepoThread[] = Array.from({ length: 8 }, (_, i) => ({
      threadRef: buildThreadUrl({
        backend: "codex",
        threadId: `019f0000-0000-7000-8000-${String(i).padStart(12, "0")}`,
        instanceId: `pwr_00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      }),
      title: `Peer ${i}`,
      hostLabel: `Host ${i}`,
      status: "offline",
      branches: [`topic/peer-${i}-${"b".repeat(120)}`],
      issueReferences: [],
      pullRequests: [],
    }));
    const localRows: FactoryRepoThread[] = Array.from({ length: 24 }, (_, i) => ({
      threadRef: buildThreadUrl({
        backend: "codex",
        threadId: `019f0000-0000-7000-8000-${String(100 + i).padStart(12, "0")}`,
      }),
      title: `Local ${i}`,
      hostLabel: "M4",
      status: "idle",
      adoptionAllowed: true,
      branches: [offlineRows[i % offlineRows.length]!.branches[0]!],
      issueReferences: [],
      pullRequests: [],
    }));
    const remoteOnlineRows: FactoryRepoThread[] = Array.from({ length: 4 }, (_, i) => ({
      threadRef: buildThreadUrl({
        backend: "codex",
        threadId: `019f0000-0000-7000-8000-${String(50 + i).padStart(12, "0")}`,
        instanceId: ids.m2,
      }),
      title: `Online Remote ${i}`,
      hostLabel: "M2 Max",
      status: "idle",
      adoptionAllowed: true,
      branches: [offlineRows[0]!.branches[0]!],
      issueReferences: [],
      pullRequests: [],
    }));
    const held = holdAbsentMemberBranches([...offlineRows, ...remoteOnlineRows, ...localRows], []);
    expect(held.unverified).toBe(false);
    // Every single colliding thread (remote online or local) is fenced fail-closed regardless of the diagnostic cap.
    expect(held.rows.slice(offlineRows.length).every((item) => item.adoptionAllowed === false)).toBe(true);
    // Diagnostic payloads remain bounded and deterministic for ordinary setup responses (local threads only).
    expect(Object.keys(held.heldThreads)).toHaveLength(16);
    expect(Object.keys(held.heldThreads)).toEqual(
      localRows.slice(0, 16).map((item) => item.threadRef),
    );
    const reversedHeld = holdAbsentMemberBranches([...localRows].reverse().concat(offlineRows, remoteOnlineRows), []);
    expect(reversedHeld.heldThreads).toEqual(held.heldThreads);
    expect(reversedHeld.notices).toEqual(held.notices);
    // preserveAdoptionAllowed keeps adoptionAllowed intact while recording offlineHoldReason on EVERY colliding row (>16).
    const preserved = holdAbsentMemberBranches([...offlineRows, ...remoteOnlineRows, ...localRows], [], {
      preserveAdoptionAllowed: true,
    });
    expect(preserved.rows.slice(offlineRows.length).every((item) => item.adoptionAllowed === true && Boolean(item.offlineHoldReason))).toBe(true);
    expect(Object.keys(preserved.heldThreads)).toHaveLength(16);
    // Peer inventory wire validation rejects peer-supplied offlineHoldReason.
    expect(() => checkedPeerInventory({
      items: [],
      deliveryOwnership: {
        "github.com/pwrdrvr/pwragent": [{
          threadRef: "pwragent://thread/019f0000-0000-7000-8000-000000000001?backend=codex",
          title: "Spoofed",
          hostLabel: "M2",
          status: "idle",
          offlineHoldReason: "spoofed",
          branches: [],
          issueReferences: [],
          pullRequests: [],
        }],
      },
    }, "github.com/pwrdrvr/pwragent", "M2")).toThrow("Invalid thread in inventory");
    for (const reason of Object.values(held.heldThreads)) {
      expect(reason.length).toBeLessThanOrEqual(256);
    }
    expect(held.notices).toHaveLength(6);
    expect(held.notices.at(-1)).toBe("And 3 more offline machines hold cached project threads.");
  });

  it("scales linearly in O(R + M) across mixed offline non-members, members, and local rows", () => {
    for (const size of [32, 64, 128]) {
      let branchReads = 0;
      let memberReads = 0;
      const members = new Proxy(
        Array.from({ length: size / 2 }, (_, i) => `pwr_00000000-0000-4000-8000-${String(i).padStart(12, "0")}`),
        {
          get(target, prop, receiver) {
            if (typeof prop === "string" && /^\d+$/.test(prop)) memberReads += 1;
            return Reflect.get(target, prop, receiver);
          },
        },
      );
      const trackedBranches = (list: string[]) => new Proxy(list, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) branchReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      const rows: FactoryRepoThread[] = [
        ...Array.from({ length: size }, (_, i) => ({
          threadRef: buildThreadUrl({
            backend: "codex",
            threadId: `019f0000-0000-7000-8000-${String(i).padStart(12, "0")}`,
            instanceId: `pwr_00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
          }),
          title: `Offline ${i}`,
          hostLabel: `Host ${i}`,
          status: "offline" as const,
          branches: trackedBranches([`topic/peer-${i}`]),
          issueReferences: [],
          pullRequests: [],
        })),
        ...Array.from({ length: size }, (_, i) => ({
          threadRef: buildThreadUrl({
            backend: "codex",
            threadId: `019f0000-0000-7000-8000-${String(size + i).padStart(12, "0")}`,
          }),
          title: `Local ${i}`,
          hostLabel: "M4",
          status: "idle" as const,
          adoptionAllowed: true,
          branches: trackedBranches([i % 2 === 0 ? `topic/peer-${i}` : `topic/local-${i}`]),
          issueReferences: [],
          pullRequests: [],
        })),
      ];
      const held = holdAbsentMemberBranches(rows, members);
      expect(held.unverified).toBe(false);
      expect(held.rows.slice(size).filter((item) => item.adoptionAllowed === false)).toHaveLength(size / 2);
      expect(Object.keys(held.heldThreads)).toHaveLength(16);
      expect(memberReads).toBe(size / 2);
      // Each row's branch array is visited once (size offline + size local).
      expect(branchReads).toBe(size * 2);
    }
  });

  it("does not hold the base branch or detached HEAD, which no thread owns", () => {
    const base = { online: false, adoptable: true };
    const { rows, notices, unverified } = holdAbsentMemberBranches([
      { ...base, host: undefined, branches: ["main"], pullRequest: undefined },
      { ...base, host: undefined, branches: ["HEAD"], pullRequest: undefined },
      { ...base, host: "m5" as const, branches: ["main", "HEAD"], pullRequest: { number: 3, headBranch: "main" } },
    ].map(thread), [ids.m5]);
    expect(unverified).toBe(false);
    expect(rows[0]!.adoptionAllowed).toBe(true);
    expect(rows[1]!.adoptionAllowed).toBe(true);
    expect(notices).toEqual(["M5 is offline. Its branches stay with it: #3."]);
  });

  it("names the absent machine and the branches it holds", () => {
    const base = { online: false, adoptable: true, pullRequest: undefined };
    const { rows, notices, unverified } = holdAbsentMemberBranches([
      { ...base, host: undefined, branches: ["topic/a"] },
      { ...base, host: undefined, branches: ["topic/b"] },
      { ...base, host: "m5" as const, branches: ["topic/a"] },
    ].map(thread), [ids.m2, ids.m5]);
    expect(unverified).toBe(false);
    expect(rows.map((item) => item.adoptionAllowed)).toEqual([false, true, undefined]);
    expect(notices).toEqual(["M5 is offline. Its branches stay with it: topic/a."]);
  });
});
