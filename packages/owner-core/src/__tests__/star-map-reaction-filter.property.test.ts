import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  NavigationQuery,
  NavigationReactionFilter,
  NavigationStarMapFilterSelection,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  mergeNavigationReactionFacets,
  navigationReactionKey,
} from "@pwragent/shared/navigation-reaction-filter";
import {
  navigationQueryKey,
  projectNavigationQuery,
  type NavigationQueryIndex,
} from "../navigation-query-projection";
import { NavigationQueryStore } from "../navigation-query-store";

// Oracle property for the Star Map emoji filter:
//
// 1. Filtered map === unfiltered map filtered by the emoji rule, in the exact
//    same order — both for the whole map and for any per-project page, and
//    under any combination of existing facets (including pins and Attention
//    turn-rank order).
// 2. `facets.attentionReactions` counts every thread in the map's Attention
//    population (active || unread, passing non-attention facets) carrying each
//    emoji, invariant under the emoji filter itself so chip clicks never move
//    a count.
// 3. Summing per-owner `facets.attentionReactions` across multiple owners via
//    `mergeNavigationReactionFacets` equals counting across the combined fleet,
//    including U+FE0F variation-selector normalization.

const EMOJI = ["👀", "🔥", "🧊", "✅", "❤", "❤️"] as const;
const PROJECTS = ["/repo/alpha", "/repo/beta"] as const;
const sameEmoji = (left: string, right: string) => left.replace(/️/g, "") === right.replace(/️/g, "");

type Spec = {
  reactions: string[];
  pinned: boolean;
  unread: boolean;
  active: boolean;
  approval: boolean;
  openPr: boolean;
  unpushed: boolean;
  agent: boolean;
  projectIndex: number;
  updatedAt: number;
};

const triState = fc.constantFrom(undefined, "neutral" as const, "include" as const, "exclude" as const);
const filterSelection: fc.Arbitrary<NavigationStarMapFilterSelection> = fc.record({
  attention: triState,
  approval: triState,
  pr: triState,
  unpushed: triState,
  pinned: triState,
  agent: triState,
}, { requiredKeys: [] }).map((raw) => {
  const selection: NavigationStarMapFilterSelection = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined) selection[key as keyof NavigationStarMapFilterSelection] = value;
  }
  return selection;
});

const reactionFilter: fc.Arbitrary<NavigationReactionFilter> = fc.record({
  include: fc.uniqueArray(fc.constantFrom(...EMOJI), { maxLength: 3 }),
  exclude: fc.uniqueArray(fc.constantFrom(...EMOJI), { maxLength: 2 }),
});

const spec: fc.Arbitrary<Spec> = fc.record({
  reactions: fc.array(fc.constantFrom(...EMOJI), { maxLength: 3 }),
  pinned: fc.boolean(),
  unread: fc.boolean(),
  active: fc.boolean(),
  approval: fc.boolean(),
  openPr: fc.boolean(),
  unpushed: fc.boolean(),
  agent: fc.boolean(),
  projectIndex: fc.integer({ min: 0, max: PROJECTS.length }),
  updatedAt: fc.integer({ min: 1, max: 50 }),
});

/** Hand-written emoji rule oracle (independent of `passesNavigationReactionFilter`). */
function emojiRuleAdmits(carried: readonly string[], selection: NavigationReactionFilter): boolean {
  const excluded = selection.exclude ?? [];
  const included = (selection.include ?? []).filter(
    (candidate) => !excluded.some((other) => sameEmoji(other, candidate)),
  );
  if (excluded.some((candidate) => carried.some((own) => sameEmoji(own, candidate)))) return false;
  return included.length === 0 || included.some((candidate) => carried.some((own) => sameEmoji(own, candidate)));
}

function buildIndex(nodes: readonly Spec[]): NavigationQueryIndex {
  const approvalKeys = new Set<string>();
  const threads: NavigationThreadSummary[] = nodes.map((node, index) => {
    const id = `thread-${index}`;
    if (node.approval) approvalKeys.add(`codex:${id}`);
    const projectPath = PROJECTS[node.projectIndex];
    return {
      id,
      source: "codex",
      title: `Thread ${index}`,
      titleSource: "explicit",
      linkedDirectories: projectPath
        ? [{ id: `dir-${node.projectIndex}`, label: projectPath.split("/").pop()!, path: projectPath, kind: "local" }]
        : [],
      updatedAt: node.updatedAt,
      createdAt: index + 1,
      threadStatus: node.active ? "active" : "idle",
      inbox: node.unread ? { inInbox: true, reason: "updated-since-seen", lastSeenAt: 0 } : { inInbox: false, lastSeenAt: 0 },
      ...(node.reactions.length ? { reactions: node.reactions } : {}),
      ...(node.pinned ? { pinnedRank: `r${index.toString().padStart(3, "0")}` } : {}),
      ...(node.openPr ? { prs: [{ provider: "github.com", org: "o", repo: "r", number: index + 1, state: "passing", lifecycleState: "open", url: `https://github.com/o/r/pull/${index + 1}` }] } : {}),
      ...(node.unpushed ? { gitWorkingState: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1 } } : {}),
      ...(node.agent ? { agent: { name: "Bot", instructionLineCount: 1, instructionsTooLong: false, updatedAt: 1 } } : {}),
    };
  });
  return {
    threads,
    directories: [],
    approvalRequestThreadKeys: approvalKeys,
  };
}

function readMap(index: NavigationQueryIndex, query: Extract<NavigationQuery, { kind: "star-map" }>) {
  return projectNavigationQuery({
    index,
    request: { protocol: 2, consumer: "star-map", inventory: "owner", query, pageSize: 100 },
  });
}

const ids = (page: { entries: { row: { id: string } }[] }) => page.entries.map(({ row }) => row.id);

describe("star-map reaction filter oracle", () => {
  it("equals the unfiltered map filtered by the emoji rule, across whole map and per-project pages", () => {
    fc.assert(
      fc.property(fc.array(spec, { maxLength: 24 }), filterSelection, reactionFilter, (nodes, filters, reactions) => {
        const index = buildIndex(nodes);
        const carried = (id: string) => nodes[Number(id.slice("thread-".length))]!.reactions;

        const unfiltered = readMap(index, { kind: "star-map", filters });
        const filtered = readMap(index, { kind: "star-map", filters, reactions });

        // Filtered map equals unfiltered map filtered by the emoji rule, in order.
        expect(ids(filtered)).toEqual(ids(unfiltered).filter((id) => emojiRuleAdmits(carried(id), reactions)));

        // Emoji counts cover the map's Attention population regardless of `reactions`.
        expect(filtered.facets?.attentionReactions).toEqual(unfiltered.facets?.attentionReactions);

        // Verify attentionReactions counts by hand against the Attention population
        // passing the non-attention facets (`pinned` and `agent`).
        const expectedEmoji = new Map<string, number>();
        for (const node of nodes) {
          const passesPinned = filters.pinned === "exclude" ? !node.pinned : filters.pinned === "include" ? node.pinned : true;
          const passesAgent = filters.agent === "exclude" ? !node.agent : filters.agent === "include" ? node.agent : true;
          if (!passesPinned || !passesAgent) continue;
          if (!node.active && !node.unread) continue;
          const seen = new Set<string>();
          for (const emoji of node.reactions) {
            const key = navigationReactionKey(emoji);
            if (seen.has(key)) continue;
            seen.add(key);
            expectedEmoji.set(key, (expectedEmoji.get(key) ?? 0) + 1);
          }
        }
        const reportedEmoji = new Map(
          (filtered.facets?.attentionReactions ?? []).map((facet) => [navigationReactionKey(facet.emoji), facet.count]),
        );
        expect(reportedEmoji).toEqual(expectedEmoji);

        // Per-project star-map pages obey the exact same oracle.
        const firstProject = PROJECTS[0];
        const projectUnfiltered = readMap(index, { kind: "star-map", projectKey: firstProject, filters });
        const projectFiltered = readMap(index, { kind: "star-map", projectKey: firstProject, filters, reactions });
        expect(ids(projectFiltered)).toEqual(
          ids(projectUnfiltered).filter((id) => emojiRuleAdmits(carried(id), reactions)),
        );
      }),
    );
  });

  it("sums per-owner attentionReactions identically to counting across the combined fleet", () => {
    fc.assert(
      fc.property(
        fc.array(spec, { maxLength: 14 }),
        fc.array(spec, { maxLength: 14 }),
        filterSelection,
        reactionFilter,
        (localNodes, peerNodes, filters, reactions) => {
          const localPage = readMap(buildIndex(localNodes), { kind: "star-map", filters, reactions });
          const peerPage = readMap(buildIndex(peerNodes), { kind: "star-map", filters, reactions });
          const combinedPage = readMap(buildIndex([...localNodes, ...peerNodes]), { kind: "star-map", filters, reactions });
          const summed = mergeNavigationReactionFacets([
            localPage.facets?.attentionReactions,
            peerPage.facets?.attentionReactions,
          ]);
          const toKeyCounts = (facets: readonly { emoji: string; count: number }[] | undefined) =>
            (facets ?? []).map((facet) => [navigationReactionKey(facet.emoji), facet.count]);
          expect(toKeyCounts(summed)).toEqual(toKeyCounts(combinedPage.facets?.attentionReactions));
        },
      ),
    );
  });

  it("filters pinned threads and treats U+FE0F variants as one emoji", () => {
    const nodes: Spec[] = [
      { reactions: ["❤️"], pinned: true, unread: true, active: false, approval: false, openPr: false, unpushed: false, agent: false, projectIndex: 0, updatedAt: 10 },
      { reactions: ["🧊"], pinned: true, unread: true, active: false, approval: false, openPr: false, unpushed: false, agent: false, projectIndex: 0, updatedAt: 9 },
      { reactions: ["❤", "🧊"], pinned: false, unread: false, active: true, approval: false, openPr: false, unpushed: false, agent: false, projectIndex: 0, updatedAt: 8 },
    ];
    const index = buildIndex(nodes);
    const filtered = readMap(index, {
      kind: "star-map",
      filters: {},
      reactions: { include: ["❤"], exclude: ["🧊"] },
    });
    expect(ids(filtered)).toEqual(["thread-0"]);
    expect(filtered.facets?.attentionReactions).toEqual([
      { emoji: "❤️", count: 2 },
      { emoji: "🧊", count: 2 },
    ]);
  });

  it("normalizes star-map reactions so equivalent queries share one query key", () => {
    const keyOf = (reactions: NavigationReactionFilter | undefined) => navigationQueryKey({
      protocol: 2,
      consumer: "star-map",
      query: { kind: "star-map", filters: {}, ...(reactions !== undefined ? { reactions } : {}) },
    });
    expect(keyOf(undefined)).toBe(keyOf({}));
    expect(keyOf(undefined)).toBe(keyOf({ include: [], exclude: [] }));
    expect(keyOf({ include: ["👀", "🔥"], exclude: ["🧊"] }))
      .toBe(keyOf({ include: ["🔥", "👀", "🧊"], exclude: ["🧊"] }));
  });

  it("refuses malformed reactions on star-map queries with navigation_invalid_request", async () => {
    const store = new NavigationQueryStore();
    const index: NavigationQueryIndex = { threads: [], directories: [] };
    const readPage = (reactions: unknown) => store.readPage({
      scopeKey: "owner",
      loadIndex: async () => index,
      request: {
        protocol: 2,
        consumer: "star-map",
        inventory: "owner",
        query: { kind: "star-map", filters: {}, reactions: reactions as NavigationReactionFilter },
      },
    });
    await expect(readPage(null)).rejects.toMatchObject({ code: "navigation_invalid_request" });
    await expect(readPage(["👀"])).rejects.toMatchObject({ code: "navigation_invalid_request" });
    await expect(readPage({ include: "👀" })).rejects.toMatchObject({ code: "navigation_invalid_request" });
    await expect(readPage({ include: [42] })).rejects.toMatchObject({ code: "navigation_invalid_request" });
    await expect(readPage({ exclude: [""] })).rejects.toMatchObject({ code: "navigation_invalid_request" });
    await expect(readPage({ include: ["x".repeat(33)] })).rejects.toMatchObject({ code: "navigation_invalid_request" });
    await expect(readPage({ include: Array.from({ length: 40 }, (_, position) => `e${position}`) }))
      .rejects.toMatchObject({ code: "navigation_invalid_request" });
    await expect(readPage({ include: ["👀"], exclude: ["🧊"] })).resolves.toBeDefined();
  });
});
