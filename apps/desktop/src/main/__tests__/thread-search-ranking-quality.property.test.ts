import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import type {
  AppServerReadThreadResponse,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  ThreadSearchResponse,
  ThreadSearchResult,
} from "@pwragent/shared/contracts/thread-search";
import {
  searchFederatedContent,
  type ContentSearchPeer,
} from "../federation/federated-content-search-service";
import { StateDb } from "../state/state-db";
import { ThreadSearchStore } from "../storage/thread-search-store";
import {
  ProviderTranscriptThreadSearchAdapter,
  scoreTranscriptTextForTest,
} from "../thread-search/thread-search-provider-adapters";
import { ThreadSearchService } from "../thread-search/thread-search-service";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const databases: StateDb[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function createDb(): StateDb {
  const db = openInMemoryStateDb();
  databases.push(db);
  return db;
}

function makeThread(
  overrides: Partial<AppServerThreadSummary> & Pick<AppServerThreadSummary, "id" | "title">,
): AppServerThreadSummary {
  return {
    source: "codex",
    titleSource: "explicit",
    linkedDirectories: [],
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeReplay(
  threadId: string,
  params: {
    messages?: Array<{ id: string; role: "user" | "assistant"; text: string; turnId?: string }>;
    commandOutputs?: Array<{ id: string; label?: string; displayCommand?: string; output: string; turnId?: string }>;
  },
): AppServerReadThreadResponse {
  const messages = (params.messages ?? []).map((message) => ({
    id: message.id,
    role: message.role,
    text: message.text,
  }));
  const messageEntries = (params.messages ?? []).map((message) => ({
    type: "message" as const,
    id: message.id,
    role: message.role,
    text: message.text,
    ...(message.turnId ? { turn: { id: message.turnId } } : {}),
  }));
  const activityEntries = (params.commandOutputs ?? []).map((activity) => ({
    type: "activity" as const,
    id: activity.id,
    summary: activity.label ?? "Ran command",
    ...(activity.turnId ? { turn: { id: activity.turnId } } : {}),
    details: [
      {
        id: `${activity.id}-detail`,
        kind: "command" as const,
        label: activity.label ?? "shell",
        command: {
          displayCommand: activity.displayCommand ?? "cat file.rs",
          rawCommand: activity.displayCommand ?? "cat file.rs",
          source: "shell" as const,
          output: activity.output,
        },
      },
    ],
  }));
  return {
    backend: "codex",
    fetchedAt: 1_000,
    threadId,
    replay: {
      messages,
      entries: [...messageEntries, ...activityEntries],
      pagination: { supportsPagination: false, hasPreviousPage: false },
    },
  };
}

function makeOwnerService(
  threads: AppServerThreadSummary[],
  replays: ReadonlyMap<string, AppServerReadThreadResponse>,
): ThreadSearchService {
  const db = createDb();
  const store = new ThreadSearchStore(db);
  return new ThreadSearchService(
    store,
    async () => threads,
    new ProviderTranscriptThreadSearchAdapter(async ({ threadId }) =>
      replays.get(threadId) ?? makeReplay(threadId, {}),
    ),
  );
}

describe("thread search ranking quality (MBT & counterexamples)", () => {
  // Counterexample from real report (Screenshots 1-3): searching `issue #889` or `#889`
  // flashed the exact match from Linux VM, then newer threads containing `issue` + `8889`
  // UUIDs / timestamps / `889:` line numbers pushed it out of the top 25.
  it.each(["issue #889", "#889", '"issue #889"'])(
    "keeps exact %s message match at #1 and rejects UUID/timestamp/line-number noise across owners",
    async (query) => {
      const targetThread = makeThread({
        id: "pwrsnap-linux",
        title: "Make PwrSnap Work on Linux",
        updatedAt: 1_000, // 1 day older than noise
      });
      const linuxService = makeOwnerService(
        [targetThread],
        new Map([
          [
            "pwrsnap-linux",
            makeReplay("pwrsnap-linux", {
              messages: [
                {
                  id: "m-target",
                  role: "assistant",
                  turnId: "turn-target",
                  text: "Filed [GitHub issue #889 — Sign Linux downloads and verify native updates before installation](https://github.com/pwrdrvr/PwrSnap/issues/889).",
                },
              ],
            }),
          ],
        ]),
      );

      const noiseThreads: AppServerThreadSummary[] = [];
      const noiseReplays = new Map<string, AppServerReadThreadResponse>();
      for (let i = 0; i < 30; i += 1) {
        const id = `noise-${i}`;
        noiseThreads.push(
          makeThread({
            id,
            title: `Recent unrelated thread ${i}`,
            updatedAt: 100_000 + i,
          }),
        );
        const kind = i % 4;
        if (kind === 0) {
          // UUID containing `8889` + unrelated `issue`
          noiseReplays.set(
            id,
            makeReplay(id, {
              messages: [
                {
                  id: `m-${i}`,
                  role: "assistant",
                  text: "Track the Forge issue here: pwragent://thread/40f3511d-8125-4735-8389-8889b29d7e68",
                },
              ],
            }),
          );
        } else if (kind === 1) {
          // Timestamp containing `9708889Z` + `issue`
          noiseReplays.set(
            id,
            makeReplay(id, {
              messages: [
                {
                  id: `m-${i}`,
                  role: "assistant",
                  text: "Fixed the CI issue at 2026-12-14T14:16:15.9708889Z during test lane 6.",
                },
              ],
            }),
          );
        } else if (kind === 2) {
          // Line-numbered command output with `889:` + `issued`
          noiseReplays.set(
            id,
            makeReplay(id, {
              messages: [
                {
                  id: `m-${i}`,
                  role: "assistant",
                  text: "The probes issued during download gave p50/p95.",
                },
              ],
              commandOutputs: [
                {
                  id: `act-${i}`,
                  output: "887: return Err(e);\n888: }\n889: let mode = index_mode(executable);\n890: // issue check",
                },
              ],
            }),
          );
        } else {
          // Scattered `issue` and standalone `889` far apart in raw command output (no `#`)
          noiseReplays.set(
            id,
            makeReplay(id, {
              commandOutputs: [
                {
                  id: `act-${i}`,
                  output: `issue log start ${"x ".repeat(1500)} exit code 889`,
                },
              ],
            }),
          );
        }
      }
      const localService = makeOwnerService(noiseThreads, noiseReplays);

      const linuxPeer: ContentSearchPeer = {
        instanceId: "linux-vm",
        label: "Linux VM",
        backend: {
          searchThreadContent: async ({ request }, options) =>
            await linuxService.search(request, options?.signal),
          cancelThreadContentSearch: async () => {},
        },
      };

      const response = await searchFederatedContent({
        request: { query, limit: 25, contentMode: "available" },
        local: async (request, signal) => await localService.search(request, signal),
        peers: [linuxPeer],
      });

      expect(response.results[0]?.threadId).toBe("pwrsnap-linux");
      expect(response.results[0]?.snippets[0]?.text).toContain("issue #889");
      // Noise threads with UUID `8889b29d`, timestamp `9708889Z`, or `889:` line-number command output
      // must never outrank (or even match `#889` / `issue #889` as false substrings).
      const matchedIds = new Set(response.results.map((r) => r.threadId));
      for (let i = 0; i < 30; i += 1) {
        if (i % 4 !== 3) {
          expect(matchedIds.has(`noise-${i}`)).toBe(false);
        }
      }
    },
  );

  // Counterexample for Bug 3: early-stop in ProviderTranscriptThreadSearchAdapter stopped after
  // `limit` weak matches in recent candidates, never even reading candidate #30's exact match.
  it("does not stop scanning early on weak matches and hide a later exact match", async () => {
    const threads: AppServerThreadSummary[] = [
      ...Array.from({ length: 10 }, (_, i) =>
        makeThread({ id: `weak-${i}`, title: `Recent log ${i}`, updatedAt: 20_000 - i }),
      ),
      makeThread({ id: "exact-older", title: "Older target thread", updatedAt: 1_000 }),
    ];
    const replays = new Map<string, AppServerReadThreadResponse>([
      ...Array.from({ length: 10 }, (_, i): [string, AppServerReadThreadResponse] => [
        `weak-${i}`,
        makeReplay(`weak-${i}`, {
          commandOutputs: [
            {
              id: `act-${i}`,
              output: `branch check ${"padding ".repeat(200)} drift detected`,
            },
          ],
        }),
      ]),
      [
        "exact-older",
        makeReplay("exact-older", {
          messages: [
            {
              id: "m-exact",
              role: "user",
              turnId: "turn-exact",
              text: "Fix the branch drift dialog regression.",
            },
          ],
        }),
      ],
    ]);
    const service = makeOwnerService(threads, replays);
    const response = await service.search({ query: "branch drift", limit: 3 });

    expect(response.results[0]?.threadId).toBe("exact-older");
    expect(response.results[0]?.snippets[0]?.turnId).toBe("turn-exact");
  });

  // Counterexample for Bug 4: an early weak match in message 1 or early occurrence of term 0
  // must not shadow a later exact phrase match in the same thread or distort its snippet.
  it("picks the highest-scoring message and tightest snippet window within a thread", async () => {
    const target = makeThread({ id: "multi-msg", title: "Linux port", updatedAt: 1_000 });
    const weaker = makeThread({ id: "only-weak", title: "Other", updatedAt: 2_000 });
    const padding = "filler word ".repeat(80);
    const service = makeOwnerService(
      [weaker, target],
      new Map([
        [
          "only-weak",
          makeReplay("only-weak", {
            messages: [
              {
                id: "w-1",
                role: "assistant",
                turnId: "turn-w",
                text: `There is an issue with formatting. ${padding} status 889.`,
              },
            ],
          }),
        ],
        [
          "multi-msg",
          makeReplay("multi-msg", {
            messages: [
              {
                id: "m-1",
                role: "assistant",
                turnId: "turn-early",
                text: `First issue note. ${padding} count 889.`,
              },
              {
                id: "m-2",
                role: "assistant",
                turnId: "turn-best",
                text: `Earlier issue mentioned here. ${padding} Filed GitHub issue #889 — Sign Linux downloads.`,
              },
            ],
          }),
        ],
      ]),
    );

    const response = await service.search({ query: "issue #889", limit: 5 });
    expect(response.results[0]?.threadId).toBe("multi-msg");
    expect(response.results[0]?.snippets[0]?.turnId).toBe("turn-best");
    expect(response.results[0]?.snippets[0]?.text).toContain("issue #889");
  });

  // Counterexample for Bug 6: corpus-size BM25 skew + flat +25 content score let a huge peer's
  // path match or weak content match beat a small peer's exact title match.
  it("ranks an exact title match on a small owner ahead of a path or weak content match on a large owner", async () => {
    const smallOwner = makeOwnerService(
      [makeThread({ id: "title-hit", title: "Issue #889", updatedAt: 1_000 })],
      new Map(),
    );
    const largeThreads: AppServerThreadSummary[] = [
      makeThread({
        id: "path-hit",
        title: "Unrelated work",
        updatedAt: 99_000,
        linkedDirectories: [
          { id: "d1", label: "issue 889", path: "/repos/issue-889/checkout", kind: "local" },
        ],
      }),
      makeThread({
        id: "weak-content-hit",
        title: "Recent logs",
        updatedAt: 100_000,
      }),
      ...Array.from({ length: 80 }, (_, i) =>
        makeThread({ id: `filler-${i}`, title: `Routine thread ${i}`, updatedAt: 500 + i }),
      ),
    ];
    const largeReplays = new Map<string, AppServerReadThreadResponse>([
      [
        "weak-content-hit",
        makeReplay("weak-content-hit", {
          commandOutputs: [
            {
              id: "act-1",
              output: `issued warning ${"log line ".repeat(100)} #889`,
            },
          ],
        }),
      ],
    ]);
    const largeOwner = makeOwnerService(largeThreads, largeReplays);

    const smallPeer: ContentSearchPeer = {
      instanceId: "small-vm",
      label: "Small VM",
      backend: {
        searchThreadContent: async ({ request }, options) =>
          await smallOwner.search(request, options?.signal),
        cancelThreadContentSearch: async () => {},
      },
    };

    const response = await searchFederatedContent({
      request: { query: "issue #889", limit: 10 },
      local: async (request, signal) => await largeOwner.search(request, signal),
      peers: [smallPeer],
    });

    const ids = response.results.map((result) => result.threadId);
    expect(ids[0]).toBe("title-hit");
    expect(ids).toContain("path-hit");
    expect(ids).toContain("weak-content-hit");
  });

  // Counterexample for Bug 7 + Review Finding 1: numeric FTS tokens must match
  // trailing FTS tokenchars (`#889:`, `#889.`, `#889-followup`, `12345678-abcd-...`)
  // without prefix-matching longer numbers (`#90`, `#8890`).
  it("matches numeric tokens with trailing tokenchars without matching longer numbers", () => {
    const db = createDb();
    const store = new ThreadSearchStore(db);
    store.upsertThreads([
      makeThread({ id: "pr-90", title: "Follow up on PR #90", updatedAt: 2_000 }),
      makeThread({ id: "pr-9", title: "Follow up on PR #9", updatedAt: 1_000 }),
      makeThread({ id: "issue-8890", title: "Investigate issue #8890", updatedAt: 2_000 }),
      makeThread({ id: "issue-889", title: "Investigate issue #889", updatedAt: 1_000 }),
      makeThread({ id: "issue-889-colon", title: "Issue #889: Sign Linux downloads", updatedAt: 1_500 }),
      makeThread({ id: "issue-889-dot", title: "Fix issue #889.", updatedAt: 1_400 }),
      makeThread({ id: "issue-889-dash", title: "PR #889-followup", updatedAt: 1_300 }),
      makeThread({
        id: "12345678-abcd-4ef0-9123-456789abcdef",
        title: "UUID thread",
        updatedAt: 1_200,
      }),
    ]);

    expect(store.search({ query: "#9", limit: 10 }).map((r) => r.threadId)).toEqual(["pr-9"]);
    const hash889 = store.search({ query: "#889", limit: 10 }).map((r) => r.threadId);
    expect(hash889).toEqual(
      expect.arrayContaining(["issue-889", "issue-889-colon", "issue-889-dot", "issue-889-dash"]),
    );
    expect(hash889).not.toContain("issue-8890");
    // Exact issue #889 query must keep `#889:` and `#889.` as positive exact matches, not partial.
    const issue889 = store.search({ query: "issue #889", limit: 10 });
    expect(issue889.filter((r) => r.score > 0).map((r) => r.threadId)).toEqual(
      expect.arrayContaining(["issue-889", "issue-889-colon", "issue-889-dot"]),
    );
    expect(store.search({ query: "12345678", limit: 10 }).map((r) => r.threadId)).toEqual([
      "12345678-abcd-4ef0-9123-456789abcdef",
    ]);
    // Partial and typo queries with numeric tokens must also remain valid FTS5 syntax.
    expect(store.search({ query: "missingword #889", limit: 10 }).map((r) => r.threadId)).toContain(
      "issue-889-colon",
    );
    expect(store.search({ query: "issux #889", limit: 10 }).map((r) => r.threadId)).toContain(
      "issue-889-colon",
    );
  });

  // Counterexample for Review Finding 2: short/numeric queries and provider prefixes must not
  // promote accidental UUID/ID substrings to top tier 120 ahead of exact titles.
  it("does not promote short or prefix-only queries to thread_id tier 120", () => {
    const db = createDb();
    const store = new ThreadSearchStore(db);
    store.upsertThreads([
      makeThread({
        id: "9a29cd70-3455-4b1d-bbcf-474fb3cbc889",
        title: "Unrelated summary work",
        summary: "Step 9 and #889 notes",
        updatedAt: 5_000,
      }),
      makeThread({
        id: "aaaa0000-1111-4222-8333-444455556666",
        title: "9",
        updatedAt: 1_000,
      }),
      makeThread({
        id: "session_e31f5e66-7410-4235-aa19-3bbb63ee8c3d",
        title: "Other session notes",
        updatedAt: 5_000,
      }),
      makeThread({
        id: "bbbb0000-1111-4222-8333-444455556666",
        title: "session",
        updatedAt: 1_000,
      }),
    ]);

    const nineResults = store.search({ query: "9", limit: 10 });
    expect(nineResults[0]?.threadId).toBe("aaaa0000-1111-4222-8333-444455556666");
    expect(nineResults[0]?.matchReasons[0]?.kind).toBe("exact_title");
    expect(nineResults.find((r) => r.threadId.startsWith("9a29"))?.matchReasons[0]?.kind).not.toBe(
      "thread_id_match",
    );

    const sessionResults = store.search({ query: "session", limit: 10 });
    expect(sessionResults[0]?.threadId).toBe("bbbb0000-1111-4222-8333-444455556666");
    expect(sessionResults[0]?.matchReasons[0]?.kind).toBe("exact_title");

    // Genuine 8+ char anchored UUID / ACP ID prefixes still promote to tier 120.
    const prefixHit = store.search({ query: "session_e31f5e66", limit: 10 });
    expect(prefixHit[0]?.threadId).toBe("session_e31f5e66-7410-4235-aa19-3bbb63ee8c3d");
    expect(prefixHit[0]?.matchReasons[0]?.kind).toBe("thread_id_match");
    expect(prefixHit[0]!.score).toBeGreaterThanOrEqual(120);

    const embeddedUuidHit = store.search({ query: "e31f5e66", limit: 10 });
    expect(embeddedUuidHit[0]?.threadId).toBe("session_e31f5e66-7410-4235-aa19-3bbb63ee8c3d");
    expect(embeddedUuidHit[0]?.matchReasons[0]?.kind).toBe("thread_id_match");
    expect(embeddedUuidHit[0]!.score).toBeGreaterThanOrEqual(120);
  });

  // Counterexample for Wiggle 4 + Review Finding 3: SQL LIMIT must not truncate higher-tier
  // exact matches (exact title, thread_id, literal `#889`) before JS tier re-ranking.
  it("preserves top-1 tier ranking under limit=1 without SQL truncation", () => {
    const db = createDb();
    const store = new ThreadSearchStore(db);
    store.upsertThreads([
      makeThread({ id: "bare-newer", title: "Fix issue 889 on Linux", updatedAt: 5_000 }),
      makeThread({ id: "hash-older", title: "Fix issue #889 on Linux", updatedAt: 1_000 }),
      makeThread({
        id: "multi-col",
        title: "issue #889 tracking notes for issue #889",
        summary: "issue #889 details",
        gitBranch: "issue-889",
        updatedAt: 9_000,
      }),
      makeThread({ id: "exact-title", title: "Issue #889", updatedAt: 500 }),
    ]);

    const top1 = store.search({ query: "issue #889", limit: 1 });
    const top10 = store.search({ query: "issue #889", limit: 10 });
    expect(top1.map((r) => r.threadId)).toEqual(["exact-title"]);
    expect(top1.map((r) => r.threadId)).toEqual(top10.slice(0, 1).map((r) => r.threadId));
    expect(top10.findIndex((r) => r.threadId === "hash-older")).toBeLessThan(
      top10.findIndex((r) => r.threadId === "bare-newer"),
    );

    // Also check limit=1 when only hash-older and bare-newer compete.
    const pairDb = createDb();
    const pairStore = new ThreadSearchStore(pairDb);
    pairStore.upsertThreads([
      makeThread({ id: "bare", title: "Fix issue 889 on Linux", updatedAt: 2_000 }),
      makeThread({ id: "hash", title: "Fix issue #889 on Linux", updatedAt: 1_000 }),
    ]);
    expect(pairStore.search({ query: "issue #889", limit: 1 }).map((r) => r.threadId)).toEqual(["hash"]);
  });

  // Counterexample for Review Finding 4: early-stop must respect tie-breakers and non-monotonic
  // candidate order so it never drops a tie-winning or higher-ranked later candidate.
  it("does not stop early before tie-winning or higher-ranked later candidates", async () => {
    const replayMap = new Map<string, AppServerReadThreadResponse>([
      ["z", makeReplay("z", { messages: [{ id: "m1", role: "assistant", text: "Filed issue #889." }] })],
      ["a", makeReplay("a", { messages: [{ id: "m2", role: "assistant", text: "Filed issue #889." }] })],
      ["mid", makeReplay("mid", { messages: [{ id: "m3", role: "assistant", text: "Filed issue #889." }] })],
      ["high-meta", makeReplay("high-meta", { messages: [{ id: "m4", role: "assistant", text: "Filed issue #889." }] })],
    ]);
    const adapter = new ProviderTranscriptThreadSearchAdapter(async ({ threadId }) =>
      replayMap.get(threadId)!,
    );

    // Equal timestamps: `codex:a` wins identityKey tie-break over `codex:z` even when listed second.
    const tieCandidates: ThreadSearchResult[] = ["z", "a"].map((id) => ({
      backend: "codex",
      source: "codex",
      threadId: id,
      identityKey: `codex:${id}`,
      title: id,
      updatedAt: 1_000,
      linkedDirectories: [],
      score: 0,
      confidence: "low",
      matchReasons: [],
      snippets: [],
    }));
    const tieRes = await adapter.searchContent({ candidates: tieCandidates, limit: 1, query: "issue #889" });
    expect(tieRes.results.map((r) => r.threadId)).toEqual(["a"]);

    // Non-monotonic candidates: a higher-metadata candidate after a zero-metadata candidate must be reached.
    const nonMonotonic: ThreadSearchResult[] = [
      { ...tieCandidates[0]!, threadId: "z", identityKey: "codex:z", score: 0, updatedAt: 5_000 },
      { ...tieCandidates[0]!, threadId: "mid", identityKey: "codex:mid", score: 0, updatedAt: 4_000 },
      { ...tieCandidates[0]!, threadId: "high-meta", identityKey: "codex:high-meta", score: 95, updatedAt: 1_000 },
    ];
    const nonMonoRes = await adapter.searchContent({ candidates: nonMonotonic, limit: 1, query: "issue #889" });
    expect(nonMonoRes.results.map((r) => r.threadId)).toEqual(["high-meta"]);
  });

  // Counterexample for Review Finding 5: k-pointer window scan must find allExact hits even when
  // an earlier non-exact hit precedes an exact hit for a later term.
  it("finds allExact multi-term windows even when a non-exact hit precedes an exact hit", () => {
    const hashExact = scoreTranscriptTextForTest(
      "Fix issue from build 889 (tracked in #889).",
      "issue #889",
      "message",
    );
    const hashBareOnly = scoreTranscriptTextForTest(
      "Fix issue from build 889 (tracked in 889).",
      "issue #889",
      "message",
    );
    expect(hashExact).toBeDefined();
    expect(hashBareOnly).toBeDefined();
    expect(hashExact!.fidelity).toBeGreaterThan(26);
    expect(hashExact!.score).toBeGreaterThan(hashBareOnly!.score);

    const wordExact = scoreTranscriptTextForTest(
      "Look at branch: drifted away from drift target",
      "branch drift",
      "message",
    );
    const wordPrefixOnly = scoreTranscriptTextForTest(
      "Look at branch: drifted away from other target",
      "branch drift",
      "message",
    );
    expect(wordExact).toBeDefined();
    expect(wordPrefixOnly).toBeDefined();
    expect(wordExact!.fidelity).toBeGreaterThan(26);
    expect(wordExact!.score).toBeGreaterThan(wordPrefixOnly!.score);
  });

  // Counterexample for Review Finding 6: exact literal query matches like `fix a bug` or `foo & bar`
  // must outrank shorter dropped-token variants like `fix bug` or `foo bar`.
  it("keeps exact query matches with single-letter words or punctuation ahead of shorter variants", () => {
    const exactFix = scoreTranscriptTextForTest("Please fix a bug in the parser.", "fix a bug", "message");
    const droppedFix = scoreTranscriptTextForTest("Please fix bug in the parser.", "fix a bug", "message");
    expect(exactFix?.exactPhrase).toBe(true);
    expect(droppedFix?.exactPhrase).toBe(false);
    expect(exactFix!.score).toBeGreaterThan(droppedFix!.score);

    const exactAmp = scoreTranscriptTextForTest("Compare foo & bar outputs.", "foo & bar", "message");
    const droppedAmp = scoreTranscriptTextForTest("Compare foo bar outputs.", "foo & bar", "message");
    expect(exactAmp?.exactPhrase).toBe(true);
    expect(droppedAmp?.exactPhrase).toBe(false);
    expect(exactAmp!.score).toBeGreaterThan(droppedAmp!.score);
  });

  // Property: Single-owner content search early-stop ALWAYS agrees with scanning all candidates
  // and taking the top-limit highest-scoring matches.
  it("agrees with a full-candidate scan oracle across mixed exact and weak transcripts", async () => {
    const qualityArb = fc.constantFrom(
      "none" as const,
      "cmd_weak" as const,
      "msg_scattered" as const,
      "msg_tight" as const,
      "msg_exact" as const,
      "msg_exact_repeated" as const,
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            quality: qualityArb,
            metaScore: fc.constantFrom(0, 0, 0, 40, 95),
            updatedAt: fc.integer({ min: 1_000, max: 1_004 }),
          }),
          { minLength: 2, maxLength: 14, size: "max" },
        ),
        fc.integer({ min: 1, max: 5 }),
        async (specs, limit) => {
          const padding = "filler ".repeat(60);
          const replayFor = (id: string, quality: typeof specs[number]["quality"]): AppServerReadThreadResponse => {
            if (quality === "none") {
              return makeReplay(id, {
                messages: [{ id: "m", role: "user", text: "Unrelated 8889b29d timestamp 9708889Z" }],
              });
            }
            if (quality === "cmd_weak") {
              return makeReplay(id, {
                commandOutputs: [{ id: "a", output: `issued warning ${padding} #889` }],
              });
            }
            if (quality === "msg_scattered") {
              return makeReplay(id, {
                messages: [{ id: "m", role: "assistant", text: `issue note ${padding} ref 889` }],
              });
            }
            if (quality === "msg_tight") {
              return makeReplay(id, {
                messages: [{ id: "m", role: "assistant", text: "This issue maps to #889." }],
              });
            }
            if (quality === "msg_exact_repeated") {
              return makeReplay(id, {
                messages: [
                  {
                    id: "m",
                    role: "assistant",
                    text: "GitHub issue #889 — tracking issue #889 and issue #889.",
                  },
                ],
              });
            }
            return makeReplay(id, {
              messages: [{ id: "m", role: "assistant", text: "Filed GitHub issue #889 for signing." }],
            });
          };

          const candidates: ThreadSearchResult[] = specs.map((spec, index) => {
            // Reverse lexical order (`z`, `y`, ...) so equal-score equal-timestamp ties
            // exercise identityKey tie-breaking against candidate iteration order.
            const id = `cand-${String(99 - index).padStart(2, "0")}`;
            return {
              backend: "codex",
              source: "codex",
              threadId: id,
              identityKey: `codex:${id}`,
              title: `Candidate ${index}`,
              updatedAt: spec.updatedAt,
              linkedDirectories: [],
              score: spec.metaScore,
              confidence: spec.metaScore > 0 ? "high" : "low",
              matchReasons: [],
              snippets: [],
            };
          });
          const replayMap = new Map(
            specs.map((spec, index) => {
              const id = candidates[index]!.threadId;
              return [id, replayFor(id, spec.quality)];
            }),
          );
          const adapter = new ProviderTranscriptThreadSearchAdapter(async ({ threadId }) =>
            replayMap.get(threadId)!,
          );

          const actual = await adapter.searchContent({ candidates, limit, query: "issue #889" });
          const fullOracle = await adapter.searchContent({
            candidates,
            limit: candidates.length,
            query: "issue #889",
          });

          expect(actual.results.map((r) => r.threadId)).toEqual(
            fullOracle.results.slice(0, limit).map((r) => r.threadId),
          );
        },
      ),
      { numRuns: 5 },
    );
  });

  // Scaling probe (pwragent-scaling-audit): k-pointer minimum-window proximity scan stays strictly
  // linear O(n) as repeated occurrences of both query terms grow 2x/4x/8x (never O(n^2)).
  it.each([250, 500, 1000, 2000])(
    "scans repeated multi-term matches in linear O(n) window steps at n=%i",
    (n) => {
      // Interleave `issue` and `#889` with padding so the exact phrase does not trigger,
      // forcing the k-pointer sliding window across all `n` occurrences of each term.
      const chunk = "issue alpha beta #889 gamma ";
      const text = chunk.repeat(n);
      const scored = scoreTranscriptTextForTest(text, "issue #889", "message");
      expect(scored).toBeDefined();
      expect(scored!.exactPhrase).toBe(false);
      expect(scored!.score).toBeGreaterThan(60);
      // Two terms with `n` occurrences each must take at most 2 * n window steps (linear, not n^2).
      expect(scored!.windowSteps).toBeLessThanOrEqual(2 * n);
    },
  );

  // Property: Federated merge is 100% invariant to peer arrival order and uses createdAt fallback.
  it("produces the exact same top-limit results regardless of peer arrival order", async () => {
    const resultArb = fc.record({
      score: fc.constantFrom(-1.5, 0.5, 10, 25, 60, 80, 110),
      updatedAt: fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }),
      createdAt: fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.array(resultArb, { minLength: 0, maxLength: 6 }), { minLength: 2, maxLength: 4 }),
        fc.integer({ min: 1, max: 6 }),
        async (ownerSpecs, limit) => {
          const buildOwners = () =>
            ownerSpecs.map((rows, ownerIndex) => {
              const items: ThreadSearchResult[] = rows.map((row, rowIndex) => ({
                backend: "codex",
                source: "codex",
                threadId: `o${ownerIndex}-t${rowIndex}`,
                identityKey: `codex:o${ownerIndex}-t${rowIndex}`,
                title: `Thread ${ownerIndex}-${rowIndex}`,
                linkedDirectories: [],
                score: row.score,
                confidence: "medium",
                matchReasons: [{ kind: "provider_content_match" }],
                snippets: [],
                ...(row.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {}),
                ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
              }));
              return { ownerIndex, items };
            });

          const owners = buildOwners();
          const makeResponse = (items: ThreadSearchResult[]): ThreadSearchResponse => ({
            backend: "all",
            fetchedAt: 1,
            query: "issue #889",
            filters: {},
            contentMode: "available",
            semanticMode: "disabled",
            results: items,
            searchedScopes: ["metadata", "provider_content"],
            unavailableScopes: [],
          });

          const runWithOrder = async (resolveOrder: number[]): Promise<ThreadSearchResult[]> => {
            const gates = owners.map(() => Promise.withResolvers<void>());
            const [localOwner, ...peerOwners] = owners;
            const searchPromise = searchFederatedContent({
              request: { query: "issue #889", limit },
              local: async () => {
                await gates[0]!.promise;
                return makeResponse(localOwner!.items);
              },
              peers: peerOwners.map((owner, idx) => ({
                instanceId: `peer-${idx + 1}`,
                label: `Peer ${idx + 1}`,
                backend: {
                  searchThreadContent: async () => {
                    await gates[idx + 1]!.promise;
                    return makeResponse(owner.items);
                  },
                  cancelThreadContentSearch: async () => {},
                },
              })),
            });
            for (const index of resolveOrder) {
              gates[index]!.resolve();
              await Promise.resolve();
            }
            return (await searchPromise).results;
          };

          const forward = owners.map((_, i) => i);
          const reverse = [...forward].reverse();
          const resForward = await runWithOrder(forward);
          const resReverse = await runWithOrder(reverse);

          // Oracle: union of all items (with federated identity keys for remote peers), sorted by
          // (score DESC, (updatedAt ?? createdAt ?? 0) DESC, identityKey ASC), sliced to limit.
          const allKeyed = owners.flatMap((owner, idx) =>
            idx === 0
              ? owner.items
              : owner.items.map((item) => ({
                  ...item,
                  identityKey: `remote:peer-${idx}:${item.backend}:${item.threadId}`,
                })),
          );
          const timeOf = (item: ThreadSearchResult): number =>
            item.updatedAt ?? item.createdAt ?? 0;
          const oracle = [...allKeyed]
            .sort(
              (a, b) =>
                b.score - a.score
                || timeOf(b) - timeOf(a)
                || a.identityKey.localeCompare(b.identityKey),
            )
            .slice(0, limit)
            .map((item) => item.identityKey);

          expect(resForward.map((item) => item.identityKey)).toEqual(oracle);
          expect(resReverse.map((item) => item.identityKey)).toEqual(oracle);
        },
      ),
      { numRuns: 5 },
    );
  });

  // Property: Randomly generated federation of exact vs weaker threads across owners
  // ALWAYS ranks the exact phrase message match #1 regardless of timestamp, noise volume, or peer order.
  it("never lets newer weaker matches evict or outrank an older exact message match", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }), // number of remote peers
        fc.integer({ min: 0, max: 3 }), // which owner holds the exact match (mod ownerCount)
        fc.integer({ min: 1, max: 5 }), // limit
        fc.boolean(), // exact owner responds first or last
        async (peerCount, targetOwnerRaw, limit, exactArrivesFirst) => {
          const ownerCount = peerCount + 1;
          const targetOwnerIndex = targetOwnerRaw % ownerCount;
          const gates = Array.from({ length: ownerCount }, () => Promise.withResolvers<void>());

          const runDbs: StateDb[] = [];
          try {
            const services = Array.from({ length: ownerCount }, (_, ownerIdx) => {
              const threads: AppServerThreadSummary[] = [];
              const replays = new Map<string, AppServerReadThreadResponse>();
              // Every owner gets `limit + 2` newer weak/noise threads.
              for (let i = 0; i < limit + 2; i += 1) {
                const id = `o${ownerIdx}-weak-${i}`;
                threads.push(makeThread({ id, title: `Recent work ${i}`, updatedAt: 50_000 + ownerIdx * 100 + i }));
                replays.set(
                  id,
                  makeReplay(id, {
                    commandOutputs: [
                      {
                        id: `a-${i}`,
                        output: `issued warning ${"token ".repeat(120)} status 889`,
                      },
                    ],
                  }),
                );
              }
              if (ownerIdx === targetOwnerIndex) {
                const id = "target-exact";
                threads.push(makeThread({ id, title: "Older Linux thread", updatedAt: 100 }));
                replays.set(
                  id,
                  makeReplay(id, {
                    messages: [
                      {
                        id: "m-exact",
                        role: "assistant",
                        turnId: "turn-target",
                        text: "Opened GitHub issue #889 for signed downloads.",
                      },
                    ],
                  }),
                );
              }
              const db = openInMemoryStateDb();
              runDbs.push(db);
              return new ThreadSearchService(
                new ThreadSearchStore(db),
                async () => threads,
                new ProviderTranscriptThreadSearchAdapter(async ({ threadId }) =>
                  replays.get(threadId) ?? makeReplay(threadId, {}),
                ),
              );
            });

            const searchPromise = searchFederatedContent({
              request: { query: "issue #889", limit },
              local: async (req, sig) => {
                await gates[0]!.promise;
                return await services[0]!.search(req, sig);
              },
              peers: services.slice(1).map((service, idx) => ({
                instanceId: `peer-${idx + 1}`,
                label: `Peer ${idx + 1}`,
                backend: {
                  searchThreadContent: async ({ request }, options) => {
                    await gates[idx + 1]!.promise;
                    return await service.search(request, options?.signal);
                  },
                  cancelThreadContentSearch: async () => {},
                },
              })),
            });

            const others = Array.from({ length: ownerCount }, (_, i) => i).filter((i) => i !== targetOwnerIndex);
            const order = exactArrivesFirst
              ? [targetOwnerIndex, ...others]
              : [...others, targetOwnerIndex];
            for (const idx of order) {
              gates[idx]!.resolve();
              await Promise.resolve();
            }

            const result = await searchPromise;
            expect(result.results[0]?.threadId).toBe("target-exact");
          } finally {
            for (const db of runDbs) {
              db.close();
            }
          }
        },
      ),
      { numRuns: 5 },
    );
  });

  // Scaling probe: skips command output scanning when a message already has a top-tier match,
  // and stops reading further candidates once `limit` unbeatable exact-phrase message matches exist.
  it("avoids scanning command outputs after a top-tier message match and caps reads on exact matches", async () => {
    const readCommandOutput = vi.fn(() => "889: huge command output");
    const adapter = new ProviderTranscriptThreadSearchAdapter(async ({ threadId }) => {
      const replay = makeReplay(threadId, {
        messages: [
          {
            id: "m-1",
            role: "assistant",
            turnId: "t-1",
            text: "Filed GitHub issue #889 for Linux downloads.",
          },
        ],
      });
      // Attach a lazy getter on command.output to prove command outputs are not touched
      // once a message already produced a top-tier exact-phrase match.
      replay.replay.entries.push({
        type: "activity",
        id: "act-lazy",
        summary: "Ran rg",
        details: [
          {
            id: "d-lazy",
            kind: "command",
            label: "rg",
            command: {
              displayCommand: "rg 889",
              rawCommand: "rg 889",
              source: "shell",
              get output() {
                return readCommandOutput();
              },
            },
          },
        ],
      });
      return replay;
    });

    const candidates: ThreadSearchResult[] = Array.from({ length: 20 }, (_, i) => ({
      backend: "codex",
      source: "codex",
      threadId: `t-${i}`,
      identityKey: `codex:t-${i}`,
      title: `Thread ${i}`,
      updatedAt: 20_000 - i,
      linkedDirectories: [],
      score: 0,
      confidence: "low",
      matchReasons: [],
      snippets: [],
    }));

    const response = await adapter.searchContent({
      candidates,
      limit: 3,
      query: "issue #889",
    });

    expect(response.results).toHaveLength(3);
    expect(response.readsByBackend).toEqual({ codex: 3 });
    expect(readCommandOutput).not.toHaveBeenCalled();
  });
});
