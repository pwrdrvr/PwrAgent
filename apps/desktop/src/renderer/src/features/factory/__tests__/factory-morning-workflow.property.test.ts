import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import type { FactoryRow } from "../factory-board";
import { buildHandoffStatusIndex, filterProjectDecisionTodos, handoffLiveStatus } from "../FactoryDecisionInbox";
import type { FactoryHandoff, FactoryHandoffDelivery } from "../factory-handoffs";
import { canPrepareAttachedPr } from "../prepare-for-merge";
import { sidebarPreparationItems } from "../SidebarPreparationDialog";
import { eligibleThreadFactoryPrs } from "../ThreadFactoryActions";

function naiveHandoffLiveStatus(
  item: FactoryHandoff,
  cards: readonly ThreadTodo[],
  rows: readonly FactoryRow[],
): { label: string; tone: "success" | "warning" | "accent" | "info" | "neutral" } {
  const prKey = item.prUrl ? (normalizeFactoryPrUrl(item.prUrl) ?? item.prUrl.toLowerCase()) : "";
  const matchingCards = cards.filter((card) => {
    if (buildThreadUrl(card) === item.threadRef) return true;
    if (
      prKey
      && card.action?.type === "merge_pull_request"
      && (normalizeFactoryPrUrl(card.action.pullRequest) ?? card.action.pullRequest.toLowerCase()) === prKey
    ) {
      return true;
    }
    return false;
  });
  if (matchingCards.some((card) => card.action?.type === "merge_pull_request")) {
    return { label: "Ready for merge", tone: "success" };
  }
  if (matchingCards.length > 0) {
    return { label: item.kind === "brief" ? "Spec ready to review" : "Needs decision", tone: "warning" };
  }
  if (prKey) {
    const row = rows.find((candidate) => {
      const candidateKey = candidate.pr?.url
        ? (normalizeFactoryPrUrl(candidate.pr.url) ?? candidate.pr.url.toLowerCase())
        : "";
      return candidateKey === prKey;
    });
    if (row?.pr?.lifecycle === "merged") return { label: "Merged", tone: "success" };
    if (row?.pr?.localState?.agentRunning || row?.linkedThread?.running || row?.run?.status === "active") {
      return { label: "Agent running", tone: "accent" };
    }
  }
  switch (item.delivery) {
    case "attention": return { label: "Needs attention", tone: "warning" };
    case "new_worktree": return { label: "Started in worktree", tone: "info" };
    case "queued": return { label: "Queued in thread", tone: "info" };
    case "started": return { label: "Started in thread", tone: "info" };
    default: return { label: "Sent to thread", tone: "neutral" };
  }
}

const prNumberArb = fc.integer({ min: 1, max: 8 });
const threadIdArb = fc.constantFrom("t1", "t2", "t3", "t4", "t5");
const prUrlVariant = (num: number) => fc.constantFrom(
  `https://github.com/northwind/aster/pull/${num}`,
  `https://github.com/Northwind/Aster/pull/${num}/`,
  `https://github.com/northwind/aster/pull/${num}#discussion_r1`,
  `https://github.com/northwind/aster/pull/${num}?w=1`,
);
const deliveryArb: fc.Arbitrary<FactoryHandoffDelivery | undefined> = fc.constantFrom(
  undefined, "started", "queued", "new_worktree", "attention",
);

const handoffArb: fc.Arbitrary<FactoryHandoff> = fc.oneof(
  fc.tuple(prNumberArb, threadIdArb, deliveryArb).chain(([num, threadId, delivery]) =>
    prUrlVariant(num).map((prUrl): FactoryHandoff => ({
      kind: "pr",
      projectKey: "directory:/aster",
      prUrl,
      number: num,
      title: `PR ${num}`,
      threadRef: `pwragent://thread/${threadId}?backend=codex`,
      acceptedAt: 1_790_000_000_000,
      ...(delivery ? { delivery } : {}),
    })),
  ),
  fc.tuple(threadIdArb, deliveryArb).map(([threadId, delivery]): FactoryHandoff => ({
    kind: "brief",
    projectKey: "directory:/aster",
    prUrl: "",
    number: 0,
    title: "Spec",
    threadRef: `pwragent://thread/${threadId}?backend=codex`,
    acceptedAt: 1_790_000_000_000,
    ...(delivery ? { delivery } : {}),
  })),
  fc.tuple(threadIdArb, deliveryArb).map(([threadId, delivery]): FactoryHandoff => ({
    kind: "policy",
    projectKey: "directory:/aster",
    prUrl: "",
    number: 0,
    title: "Add .pwragent/factory.toml (semi_auto)",
    threadRef: `pwragent://thread/${threadId}?backend=codex`,
    acceptedAt: 1_790_000_000_000,
    ...(delivery ? { delivery } : {}),
  })),
);

const todoArb: fc.Arbitrary<ThreadTodo> = fc.oneof(
  fc.tuple(prNumberArb, threadIdArb).chain(([num, threadId]) =>
    prUrlVariant(num).map((pullRequest): ThreadTodo => ({
      id: `m-${num}-${threadId}`,
      backend: "codex",
      threadId,
      kind: "merge",
      status: "open",
      title: `Merge #${num}`,
      action: { type: "merge_pull_request", pullRequest },
      createdAt: 1,
      updatedAt: 1,
    })),
  ),
  threadIdArb.map((threadId): ThreadTodo => ({
    id: `d-${threadId}`,
    backend: "codex",
    threadId,
    kind: "reminder",
    status: "open",
    title: "Blocker",
    createdAt: 1,
    updatedAt: 1,
  })),
);

const rowArb: fc.Arbitrary<FactoryRow> = fc.tuple(
  prNumberArb,
  fc.constantFrom("open" as const, "merged" as const, "closed" as const),
  fc.boolean(),
).chain(([num, lifecycle, running]) =>
  prUrlVariant(num).map((url): FactoryRow => ({
    key: `pr:${num}`,
    lane: "Waiting",
    reason: "Open",
    title: `PR ${num}`,
    context: `#${num}`,
    pr: {
      number: num,
      title: `PR ${num}`,
      url,
      lifecycle,
      draft: false,
      firstParty: true,
      localState: {
        threads: [],
        agentRunning: running,
        snoozed: false,
        settled: false,
      },
    },
  })),
);

describe("Factory morning workflow properties & scaling bounds", () => {
  it("indexed handoffLiveStatus matches the naive reference scan across arbitrary handoffs, cards, and rows", () => {
    fc.assert(
      fc.property(
        fc.array(handoffArb, { maxLength: 16 }),
        fc.array(todoArb, { maxLength: 16 }),
        fc.array(rowArb, { maxLength: 16 }),
        (handoffs, cards, rows) => {
          const index = buildHandoffStatusIndex(cards, rows);
          for (const item of handoffs) {
            expect(handoffLiveStatus(item, index)).toEqual(naiveHandoffLiveStatus(item, cards, rows));
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) },
    );
  });

  it("indexed handoffLiveStatus visits each card and row O(1) times regardless of handoff count H", () => {
    const H = 80;
    const T = 160;
    const R = 160;
    let cardReads = 0;
    let rowReads = 0;
    const handoffs: FactoryHandoff[] = Array.from({ length: H }, (_, i) => ({
      kind: "pr",
      projectKey: "directory:/aster",
      prUrl: `https://github.com/northwind/aster/pull/${i + 1}`,
      number: i + 1,
      title: `PR ${i + 1}`,
      threadRef: `pwragent://thread/t${i + 1}?backend=codex`,
      acceptedAt: 1_790_000_000_000 - i,
    }));
    const cards: ThreadTodo[] = Array.from({ length: T }, (_, i) => new Proxy({
      id: `todo-${i}`,
      backend: "codex" as const,
      threadId: `other-${i}`,
      kind: "reminder" as const,
      status: "open" as const,
      title: `Todo ${i}`,
      createdAt: 1,
      updatedAt: 1,
    }, {
      get(target, prop, receiver) {
        if (prop === "threadId") cardReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    }));
    const rows: FactoryRow[] = Array.from({ length: R }, (_, i) => new Proxy({
      key: `row-${i}`,
      lane: "Waiting" as const,
      reason: "Open",
      title: `Row ${i}`,
      context: `#${10_000 + i}`,
      pr: {
        number: 10_000 + i,
        title: `Row ${i}`,
        url: `https://github.com/northwind/aster/pull/${10_000 + i}`,
        lifecycle: "open" as const,
        draft: false,
        firstParty: true,
      },
    }, {
      get(target, prop, receiver) {
        if (prop === "pr") rowReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    }));

    const index = buildHandoffStatusIndex(cards, rows);
    for (const item of handoffs) {
      handoffLiveStatus(item, index);
    }
    // Linear bound O(T) and O(R); pre-fix quadratic scan read H * T = 12,800 cards and H * R = 12,800 rows.
    expect(cardReads).toBeLessThanOrEqual(T);
    expect(rowReads).toBeLessThanOrEqual(R);
  });

  it("sidebarPreparationItems deduplicates PR URL variants and exposes threadOptions instead of dead-ending multi-thread PRs", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^t[0-9]{1,3}$/), { minLength: 2, maxLength: 5 }),
        fc.integer({ min: 1, max: 999 }),
        (ids, prNumber) => {
          const threads: NavigationThreadSummary[] = ids.map((id, i) => ({
            id,
            source: "codex",
            title: `Thread ${id}`,
            createdAt: 1,
            updatedAt: 1,
            linkedDirectories: [{ path: "/aster", label: "Aster" }],
            prs: [{
              provider: "github.com",
              number: prNumber,
              org: i % 2 === 0 ? "Northwind" : "northwind",
              repo: "Aster",
              url: `https://github.com/${i % 2 === 0 ? "Northwind" : "northwind"}/Aster/pull/${prNumber}${i === 1 ? "/" : ""}`,
              title: `PR ${prNumber}`,
              state: "passing",
            } satisfies PrSummary],
          } as unknown as NavigationThreadSummary));
          const items = sidebarPreparationItems(threads);
          expect(items).toHaveLength(1);
          expect(items[0]!.reason).toBeUndefined();
          expect(items[0]!.threadOptions?.map((o) => o.target.threadId)).toEqual(ids);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 40) },
    );
  });

  it("eligibleThreadFactoryPrs deduplicates URLs, excludes ineligible PRs, and keeps an eligible lead PR first", () => {
    const candidateArb: fc.Arbitrary<PrSummary> = fc.tuple(
      fc.integer({ min: 1, max: 6 }),
      fc.constantFrom("github.com", "gitlab.com"),
      fc.constantFrom("passing", "pending", "failing", "merged", "closed"),
      fc.boolean(),
      fc.constantFrom("", "/", "#discussion_r1"),
    ).map(([number, provider, state, isFork, suffix]): PrSummary => ({
      provider,
      number,
      org: "Northwind",
      repo: "Aster",
      url: `https://${provider}/Northwind/Aster/pull/${number}${suffix}`,
      title: `PR ${number}`,
      state: state as PrSummary["state"],
      ...(isFork ? { sourceRepository: { provider, org: "external", repo: "Aster" } } : {}),
    }));

    fc.assert(
      fc.property(
        fc.array(candidateArb, { maxLength: 10 }),
        fc.option(candidateArb, { nil: undefined }),
        (prs, leadPr) => {
          const result = eligibleThreadFactoryPrs(prs, leadPr);
          const keys = result.map((item) => normalizeFactoryPrUrl(item.url) ?? item.url.toLowerCase());
          expect(new Set(keys).size).toBe(keys.length);
          for (const item of result) {
            expect(canPrepareAttachedPr(item)).toBe(true);
          }
          if (leadPr && canPrepareAttachedPr(leadPr)) {
            expect(keys[0]).toBe(normalizeFactoryPrUrl(leadPr.url) ?? leadPr.url.toLowerCase());
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) },
    );
  });

  it("filterProjectDecisionTodos includes worktree merge cards from policy handoffs while isolating unrelated PR handoffs", () => {
    const policyHandoff: FactoryHandoff = {
      kind: "policy",
      projectKey: "directory:/aster",
      prUrl: "",
      number: 0,
      title: "Add .pwragent/factory.toml (semi_auto)",
      threadRef: "pwragent://thread/wt-pol?backend=codex",
      acceptedAt: 1_790_000_000_000,
      delivery: "new_worktree",
    };
    const prHandoff: FactoryHandoff = {
      kind: "pr",
      projectKey: "directory:/aster",
      prUrl: "https://github.com/northwind/aster/pull/10",
      number: 10,
      title: "PR 10",
      threadRef: "pwragent://thread/wt-pr?backend=codex",
      acceptedAt: 1_790_000_000_000,
      delivery: "new_worktree",
    };
    const policyMergeCard: ThreadTodo = {
      id: "todo-pol-merge",
      backend: "codex",
      threadId: "wt-pol",
      kind: "merge",
      status: "open",
      title: "Merge semi-auto policy PR",
      sourceProject: { key: "directory:/Users/op/.pwragent/worktrees/abc/aster", label: "aster", path: "/Users/op/.pwragent/worktrees/abc/aster" },
      action: { type: "merge_pull_request", pullRequest: "https://github.com/northwind/aster/pull/99" },
      createdAt: 1,
      updatedAt: 1,
    };
    const unrelatedPrMergeCard: ThreadTodo = {
      id: "todo-other-merge",
      backend: "codex",
      threadId: "wt-pr",
      kind: "merge",
      status: "open",
      title: "Merge unrelated PR",
      sourceProject: { key: "directory:/Users/op/.pwragent/worktrees/def/other", label: "other", path: "/Users/op/.pwragent/worktrees/def/other" },
      action: { type: "merge_pull_request", pullRequest: "https://github.com/other/repo/pull/55" },
      createdAt: 1,
      updatedAt: 1,
    };

    const matched = filterProjectDecisionTodos(
      [policyMergeCard, unrelatedPrMergeCard],
      "directory:/aster",
      [policyHandoff, prHandoff],
    );
    expect(matched?.map((card) => card.id)).toEqual(["todo-pol-merge"]);
  });
});
