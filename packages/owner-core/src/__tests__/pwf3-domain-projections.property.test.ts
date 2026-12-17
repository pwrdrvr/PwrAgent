import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { collectionNames, type CollectionManifest } from "@pwragent/shared/contracts/pwf3-domain";
import { buildPeerDirDelta, projectBranches, projectThreadDetailHeader,
  projectThreadIndexRow, projectWorkspaceGitSummary, restoreBranches } from "../pwf3-domain-projections";

// Independent definite-length CBOR size oracle. All schema field IDs fit one byte.
function width(n: number | bigint): number {
  return n < 24 ? 1 : n <= 255 ? 2 : n <= 65535 ? 3 : n <= 0xffffffff ? 5 : 9;
}

function size(value: unknown): number {
  if (typeof value === "number" || typeof value === "bigint") return width(value);
  if (typeof value === "string" || value instanceof Uint8Array) {
    const n = typeof value === "string" ? new TextEncoder().encode(value).length : value.length;
    return width(n) + n;
  }
  if (Array.isArray(value)) return width(value.length) + value.reduce<number>((n, v) => n + size(v), 0);
  if (value instanceof Map) {
    return [...value].reduce((n, [k, v]) => n + size(k) + size(v), width(value.size));
  }
  if (!value || typeof value !== "object") throw new Error("Unsupported CBOR value");
  const fields = Object.values(value).filter((v) => v !== undefined);
  return width(fields.length) + fields.reduce<number>((n, v) => n + 1 + size(v), 0);
}

it("keeps an explicit zero timestamp and false checkout status", () => {
  const input = { branchDetails: [{ name: "a", lastCommitAt: 0, inUse: false }] };
  const projected = projectBranches(input);
  expect(projected.entries).toEqual([{ name: "a", flags: 1, lastCommitAtMs: 0n }]);
  expect(restoreBranches(projected)).toStrictEqual(input);
});

it("round trips overlapping lists including duplicates and conflicting details", () => {
  const name: fc.Arbitrary<string> = fc.constantFrom("a", "b", "c");
  const names = fc.array(name);
  const details = fc.array(fc.record({ name, inUse: fc.boolean(), lastCommitAt: fc.nat() }));
  fc.assert(fc.property(fc.record({
    branches: names, localBranches: names, remoteBranches: names, recentBranches: names,
    allBranches: names, baseBranches: names, handoffBranches: names,
    branchDetails: details, baseBranchDetails: details,
  }), (input) => {
    const projected = projectBranches(input);
    expect(restoreBranches(projected)).toEqual(input);
    expect(new Set(projected.entries.map((entry) => entry.name)).size).toBe(projected.entries.length);
    for (const entry of projected.entries) {
      const key = entry.name;
      const local = input.branchDetails.filter((d) => d.name === key);
      const base = input.baseBranchDetails.filter((d) => d.name === key);
      const tips = [...local, ...base];
      expect(entry.flags).toBe((local.length || input.localBranches.includes(key)
        || ((base.length || input.baseBranches.includes(key)) && !input.remoteBranches.includes(key)) ? 1 : 0)
        + (input.remoteBranches.includes(key) ? 2 : 0)
        + (base.length || input.baseBranches.includes(key) ? 4 : 0)
        + (tips.some((d) => d.inUse) ? 8 : 0)
        + (input.handoffBranches.includes(key) ? 16 : 0));
      expect(entry.lastCommitAtMs).toBe(tips.length
        ? BigInt(Math.max(...tips.map((d) => d.lastCommitAt))) * 1000n : undefined);
    }
  }), { numRuns: 50 });
});

it("bounds 100 repos with 100 branches and 20 commits apiece", () => {
  const id = "0193cc09-d335-7122-a923-5434a1cfc04a";
  const thread = { id, source: "acp:antigravity" as const, title: "Review the navigation baseline cache", linkedDirectories: [],
    capabilities: ["private"], draft: "private", auditLogs: ["private"] };
  const summaries = Array.from({ length: 100 }, (_, i) => {
    const branches = Array.from({ length: 100 }, (_, j) => "feature/" + i + "/" + j);
    const branchDetails = branches.map((name) => ({ name, inUse: true, lastCommitAt: 100 }));
    const input = { branches, branchDetails, baseBranches: branches,
      baseBranchDetails: branchDetails, handoffBranches: branches };
    const result = projectBranches(input, new Map(branches.map((name) => [name, 2])));
    expect(result.entries.length).toBe(100);
    expect(result.entries.every((entry) => entry.flags === 31)).toBe(true);
    expect(restoreBranches(result)).toStrictEqual(input);
    return projectWorkspaceGitSummary({
      ...input, currentBranch: branches[0], originRepository: "github.com/example/repository-" + i,
      recentCommits: Array.from({ length: 20 }, () => ({ sha: id, shortSha: "deadbee", subject: "update" })),
    }, { dirId: id.slice(0, 34) + i, path: "/Users/example/src/repository-" + i,
      gitFlags: 0, gitRev: new Uint8Array(16) });
  });
  expect(summaries.every((s) => s.branchCount === 100 && s.commitCount === 20 && size(s) <= 180)).toBe(true);
  const manifest = Object.fromEntries(collectionNames.map((name) =>
    [name, { count: name === "workspaceDirs" ? 100 : 0, rev: new Uint8Array(32) }])) as CollectionManifest;
  const header = projectThreadDetailHeader(thread, summaries, manifest);
  expect(header.workspaceSummaries).toHaveLength(16);
  expect(header.workspaceSummaryCount).toBe(100);
  expect(size(header) + size(summaries)).toBeLessThan(25 * 1024);
  const row = projectThreadIndexRow(thread, {
    rootThreadId: id, providerKind: 3, attentionRank: 1n, updatedAtMs: 1700000000000n,
    rowRev: new Uint8Array(16), statusFlags: 0, unreadCount: 1, pendingRequestCount: 0, queueDepth: 0,
  });
  expect(row.backendId).toBe(thread.source);
  expect(size(row)).toBeLessThanOrEqual(250);
  for (const key of ["capabilities", "draft", "auditLogs", "linkedDirectories"]) {
    expect(row).not.toHaveProperty(key);
    expect(header).not.toHaveProperty(key);
  }
});

it("reads linearly many peer IDs and emits only joins, leaves and changes", () => {
  fc.assert(fc.property(fc.integer({ min: 3, max: 300 }), (count) => {
    let reads = 0;
    const peer = (i: number) => ({
      get peerId() { reads++; return String(i); },
      displayName: "Peer " + i, coreFeatures: 1n << 60n,
      domainProfiles: new Map([[1, 2]]), statusFlags: 0,
    });
    const previous = Array.from({ length: count }, (_, i) => peer(i));
    const current = Array.from({ length: count }, (_, i) => peer(i + 1));
    current[0].domainProfiles.set(1, 3);
    const delta = buildPeerDirDelta(previous, current, { epoch: 1n, baseSeq: 1n, newSeq: 2n });
    expect(reads).toBeLessThanOrEqual(4 * count);
    expect(delta.removes).toEqual(["0"]);
    expect(delta.upserts.map((p) => p.peerId)).toEqual(["1", String(count)]);
    expect(size(delta.upserts[0])).toBeLessThanOrEqual(90);
  }), { numRuns: 30 });
});

it("requires inventory classification for base refs missing from the capped local list", () => {
  const status = {
    branches: ["feature/local"],
    baseBranches: ["feature/local", "origin/main"],
    baseBranchDetails: [{ name: "origin/main" }, { name: "release/old" }],
  };
  expect(() => projectBranches(status)).toThrow(RangeError);
  const inventory = new Map([["origin/main", 2], ["release/old", 1]]);
  expect(projectBranches(status, inventory).entries).toEqual([
    { name: "feature/local", flags: 5 },
    { name: "origin/main", flags: 6 },
    { name: "release/old", flags: 5 },
  ]);
});

it("accepts only u16 profile IDs and versions", () => {
  const cursor = { epoch: 1n, baseSeq: 1n, newSeq: 2n };
  fc.assert(fc.property(fc.constantFrom(-1, 0.5, 65536, Infinity, NaN), fc.boolean(), (invalid, key) => {
    const domainProfiles = new Map([[key ? invalid : 0, key ? 0 : invalid]]);
    const peer = { peerId: "a", displayName: "A", coreFeatures: 0n, statusFlags: 0, domainProfiles };
    expect(() => buildPeerDirDelta([], [peer], cursor)).toThrow(RangeError);
  }), { numRuns: 20, examples: [[-1, false], [65536, true], [0.5, false]] });
});

it("snapshots peer profiles at the advertised sequence", () => {
  const domainProfiles = new Map([[0, 65535], [65535, 0]]);
  const peer = { peerId: "a", displayName: "A", coreFeatures: 0n, statusFlags: 0, domainProfiles };
  const delta = buildPeerDirDelta([], [peer], { epoch: 1n, baseSeq: 1n, newSeq: 2n });
  domainProfiles.clear();
  expect([...delta.upserts[0].domainProfiles]).toEqual([[0, 65535], [65535, 0]]);
});

it("copies profiles for the changed peer only", () => {
  const previous = ["a", "b", "c"].map((peerId) => ({
    peerId, displayName: peerId, coreFeatures: 0n, statusFlags: 0, domainProfiles: new Map([[1, 2]]),
  }));
  const current = previous.map((peer) => ({ ...peer, domainProfiles: new Map(peer.domainProfiles) }));
  current[1].statusFlags = 1;
  const writes = vi.spyOn(Map.prototype, "set");
  try {
    buildPeerDirDelta(previous, current, { epoch: 1n, baseSeq: 1n, newSeq: 2n });
    const copies = writes.mock.calls.filter(([id]) => typeof id === "number").length;
    expect(copies).toBe(1);
  } finally {
    writes.mockRestore();
  }
});
