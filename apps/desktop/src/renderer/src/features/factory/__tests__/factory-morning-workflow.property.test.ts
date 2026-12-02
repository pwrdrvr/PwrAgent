import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import type { FactoryRow } from "../factory-board";
import { buildHandoffStatusIndex, filterProjectDecisionTodos, handoffLiveStatus } from "../FactoryDecisionInbox";
import {
  buildBacklogStartRequest,
  createEmptyFederatedTodoSnapshotState,
  deriveCrossHostMorningHandoffs,
  formatBacklogContinueAfterStatus,
  partitionProjectTodos,
  reconcileFederatedTodoSnapshot,
} from "../factory-federation-todos";
import { boardPreparationItems } from "../FactoryPreparation";
import {
  projectRecentHandoffs,
  readFactoryHandoffs,
  rememberFactoryBriefHandoff,
  rememberFactoryHandoffs,
  rememberFactoryPolicyHandoff,
  sameFactoryProjectKey,
  type FactoryHandoff,
  type FactoryHandoffDelivery,
} from "../factory-handoffs";
import { canPrepareAttachedPr } from "../prepare-for-merge";
import { sidebarPreparationItems } from "../SidebarPreparationDialog";
import { eligibleThreadFactoryPrs } from "../ThreadFactoryActions";

function installMemoryStorage() {
  const store = new Map<string, string>();
  const win = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => { store.clear(); },
    },
    dispatchEvent: () => true,
  };
  (globalThis as { window?: unknown }).window = win;
  return win;
}

function naiveHandoffLiveStatus(
  item: FactoryHandoff,
  cards: readonly ThreadTodo[],
  rows: readonly FactoryRow[],
): { label: string; tone: "success" | "warning" | "accent" | "info" | "neutral" } {
  const prKey = item.prUrl ? (normalizeFactoryPrUrl(item.prUrl) ?? item.prUrl.toLowerCase()) : "";
  // Domain promise: a PR handoff is Ready for merge iff an open merge_pull_request
  // card targets THAT PR's URL; a brief/policy handoff (no PR URL yet) is Ready for
  // merge iff its owning thread has an open merge_pull_request card.
  const hasMatchingMerge = cards.some((card) => {
    if (card.action?.type !== "merge_pull_request") return false;
    if (prKey) {
      return (normalizeFactoryPrUrl(card.action.pullRequest) ?? card.action.pullRequest.toLowerCase()) === prKey;
    }
    return buildThreadUrl(card) === item.threadRef;
  });
  if (hasMatchingMerge) {
    return { label: "Ready for merge", tone: "success" };
  }
  if (cards.some((card) => card.action?.type !== "merge_pull_request" && buildThreadUrl(card) === item.threadRef)) {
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
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });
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

  // Pinned MBT counterexample: on a multi-PR thread, a merge card for PR #1 must
  // never mark PR #2 on the same thread as "Ready for merge".
  it("keeps multi-PR thread handoffLiveStatus isolated per PR URL", () => {
    const pr2Handoff: FactoryHandoff = {
      kind: "pr",
      projectKey: "directory:/aster",
      prUrl: "https://github.com/northwind/aster/pull/2",
      number: 2,
      title: "PR 2",
      threadRef: "pwragent://thread/t1?backend=codex",
      acceptedAt: 1_790_000_000_000,
      delivery: "queued",
    };
    const pr1MergeCard: ThreadTodo = {
      id: "m-pr1",
      backend: "codex",
      threadId: "t1",
      kind: "merge",
      status: "open",
      title: "Merge #1",
      action: { type: "merge_pull_request", pullRequest: "https://github.com/northwind/aster/pull/1" },
      createdAt: 1,
      updatedAt: 1,
    };
    const index = buildHandoffStatusIndex([pr1MergeCard], []);
    expect(handoffLiveStatus(pr2Handoff, index)).toEqual({ label: "Queued in thread", tone: "info" });
  });

  // Pinned MBT counterexample: writing a brief or policy handoff on (project, thread)
  // must preserve an existing PR handoff on that same (project, thread).
  it("preserves cross-kind handoffs on the same thread and matches the handoff storage model", async () => {
    const win = installMemoryStorage();
    const canonicalKey = (item: FactoryHandoff) => {
      const proj = item.projectKey.replace(/^directory:\/private\/var\//, "directory:/var/");
      const kind = item.kind === "brief" ? "brief" : item.kind === "policy" ? "policy" : "pr";
      return kind === "pr"
        ? `${proj}|pr|${normalizeFactoryPrUrl(item.prUrl) ?? item.prUrl.toLowerCase()}`
        : `${proj}|${kind}|${item.threadRef}`;
    };

    // Pinned shrunk sequence: pr(aster, t1, #1) -> brief(aster, t1) -> policy(aster, t1)
    await rememberFactoryHandoffs([{
      projectKey: "directory:/aster",
      pr: { url: "https://github.com/northwind/aster/pull/1", number: 1, title: "PR 1" },
      threadRef: "pwragent://thread/t1?backend=codex",
      meta: { delivery: "started" },
    }]);
    await rememberFactoryBriefHandoff("directory:/aster", "Spec", "pwragent://thread/t1?backend=codex", "attention");
    await rememberFactoryPolicyHandoff("directory:/aster", "Policy", "pwragent://thread/t1?backend=codex", "new_worktree");
    expect(new Set(readFactoryHandoffs().map(canonicalKey))).toEqual(new Set([
      "directory:/aster|pr|https://github.com/northwind/aster/pull/1",
      "directory:/aster|brief|pwragent://thread/t1?backend=codex",
      "directory:/aster|policy|pwragent://thread/t1?backend=codex",
    ]));

    type Cmd =
      | { kind: "pr"; project: string; thread: string; prNum: number; suffix: string; delivery: FactoryHandoffDelivery }
      | { kind: "brief"; project: string; thread: string; delivery: FactoryHandoffDelivery }
      | { kind: "policy"; project: string; thread: string; delivery: FactoryHandoffDelivery };

    const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
      fc.record({
        kind: fc.constant("pr" as const),
        project: fc.constantFrom("directory:/aster", "directory:/private/var/aster", "directory:/birch"),
        thread: fc.constantFrom("t1", "t2", "t3"),
        prNum: fc.integer({ min: 1, max: 4 }),
        suffix: fc.constantFrom("", "/", "#r1"),
        delivery: fc.constantFrom<FactoryHandoffDelivery>("started", "queued", "new_worktree", "attention"),
      }),
      fc.record({
        kind: fc.constant("brief" as const),
        project: fc.constantFrom("directory:/aster", "directory:/birch"),
        thread: fc.constantFrom("t1", "t2", "t3"),
        delivery: fc.constantFrom<FactoryHandoffDelivery>("started", "attention"),
      }),
      fc.record({
        kind: fc.constant("policy" as const),
        project: fc.constantFrom("directory:/aster", "directory:/birch"),
        thread: fc.constantFrom("t1", "t2", "t3"),
        delivery: fc.constantFrom<FactoryHandoffDelivery>("new_worktree", "attention"),
      }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(cmdArb, { minLength: 2, maxLength: 16, size: "max" }), async (cmds) => {
        win.localStorage.clear();
        const model = new Map<string, FactoryHandoffDelivery>();
        for (const cmd of cmds) {
          const normProj = cmd.project.replace(/^directory:\/private\/var\//, "directory:/var/");
          const threadRef = `pwragent://thread/${cmd.thread}?backend=codex`;
          if (cmd.kind === "pr") {
            const url = `https://github.com/northwind/aster/pull/${cmd.prNum}${cmd.suffix}`;
            await rememberFactoryHandoffs([{
              projectKey: cmd.project,
              pr: { url, number: cmd.prNum, title: `PR ${cmd.prNum}` },
              threadRef,
              meta: { delivery: cmd.delivery },
            }]);
            model.set(`${normProj}|pr|https://github.com/northwind/aster/pull/${cmd.prNum}`, cmd.delivery);
          } else if (cmd.kind === "brief") {
            await rememberFactoryBriefHandoff(cmd.project, "Spec", threadRef, cmd.delivery);
            model.set(`${normProj}|brief|${threadRef}`, cmd.delivery);
          } else {
            await rememberFactoryPolicyHandoff(cmd.project, "Policy", threadRef, cmd.delivery);
            model.set(`${normProj}|policy|${threadRef}`, cmd.delivery);
          }
          const stored = readFactoryHandoffs();
          expect(stored.length).toBe(model.size);
          expect(new Map(stored.map((item) => [canonicalKey(item), item.delivery]))).toEqual(model);
        }
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 40) },
    );
  });

  // Pinned MBT counterexample + property: filterProjectDecisionTodos must isolate
  // projects even when passed unfiltered handoffs and stay in lockstep with projectRecentHandoffs.
  it("filterProjectDecisionTodos isolates projects across unfiltered handoffs and matches projectRecentHandoffs", () => {
    const birchHandoff: FactoryHandoff = {
      kind: "pr",
      projectKey: "directory:/birch",
      prUrl: "https://github.com/northwind/birch/pull/1",
      number: 1,
      title: "Birch PR",
      threadRef: "pwragent://thread/t3?backend=codex",
      acceptedAt: 1_790_000_000_000,
    };
    const birchWorktreeTodo: ThreadTodo = {
      id: "todo-birch-wt",
      backend: "codex",
      threadId: "t3",
      kind: "reminder",
      status: "open",
      title: "Birch blocker",
      sourceProject: { key: "directory:/Users/op/.pwragent/worktrees/x/birch", label: "birch", path: "/Users/op/.pwragent/worktrees/x/birch" },
      createdAt: 1,
      updatedAt: 1,
    };
    expect(filterProjectDecisionTodos([birchWorktreeTodo], "directory:/aster", [birchHandoff])).toEqual([]);

    const scopedHandoffArb = fc.record({
      kind: fc.constantFrom<"pr" | "brief" | "policy">("pr", "brief", "policy"),
      projectKey: fc.constantFrom("directory:/aster", "directory:/birch"),
      threadId: fc.constantFrom("t1", "t2", "t3"),
      prNum: fc.integer({ min: 1, max: 4 }),
    }).map(({ kind, projectKey, threadId, prNum }): FactoryHandoff => ({
      kind,
      projectKey,
      prUrl: kind === "pr" ? `https://github.com/northwind/repo/pull/${prNum}` : "",
      number: kind === "pr" ? prNum : 0,
      title: "H",
      threadRef: `pwragent://thread/${threadId}?backend=codex`,
      acceptedAt: 1_790_000_000_000,
    }));

    const worktreeTodoArb = fc.record({
      threadId: fc.constantFrom("t1", "t2", "t3"),
      isMerge: fc.boolean(),
      prNum: fc.integer({ min: 1, max: 4 }),
    }).map(({ threadId, isMerge, prNum }): ThreadTodo => ({
      id: `todo-${threadId}-${isMerge}-${prNum}`,
      backend: "codex",
      threadId,
      kind: isMerge ? "merge" : "reminder",
      status: "open",
      title: "Card",
      sourceProject: { key: "directory:/Users/op/.pwragent/worktrees/x/repo", label: "repo", path: "/Users/op/.pwragent/worktrees/x/repo" },
      ...(isMerge ? { action: { type: "merge_pull_request" as const, pullRequest: `https://github.com/northwind/repo/pull/${prNum}` } } : {}),
      createdAt: 1,
      updatedAt: 1,
    }));

    fc.assert(
      fc.property(
        fc.array(scopedHandoffArb, { minLength: 1, maxLength: 10 }),
        fc.array(worktreeTodoArb, { minLength: 1, maxLength: 10 }),
        (allHandoffs, todos) => {
          const asterRecent = projectRecentHandoffs(allHandoffs, "directory:/aster");
          expect(asterRecent.every((item) => sameFactoryProjectKey(item.projectKey, "directory:/aster"))).toBe(true);
          expect(filterProjectDecisionTodos(todos, "directory:/aster", allHandoffs)?.map((c) => c.id))
            .toEqual(filterProjectDecisionTodos(todos, "directory:/aster", asterRecent)?.map((c) => c.id));
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) },
    );
  });

  it("filterProjectDecisionTodos and eligibleThreadFactoryPrs scale linearly with inputs", () => {
    const H = 80;
    const T = 160;
    let todoReads = 0;
    const handoffs: FactoryHandoff[] = Array.from({ length: H }, (_, i) => ({
      kind: i % 3 === 0 ? "policy" : "pr",
      projectKey: "directory:/aster",
      prUrl: i % 3 === 0 ? "" : `https://github.com/northwind/aster/pull/${i + 1}`,
      number: i % 3 === 0 ? 0 : i + 1,
      title: `Handoff ${i}`,
      threadRef: `pwragent://thread/t${i}?backend=codex`,
      acceptedAt: 1_790_000_000_000 - i,
    }));
    const todos: ThreadTodo[] = Array.from({ length: T }, (_, i) => new Proxy({
      id: `todo-${i}`,
      backend: "codex" as const,
      threadId: `other-${i}`,
      kind: "merge" as const,
      status: "open" as const,
      title: `Merge ${i}`,
      action: { type: "merge_pull_request" as const, pullRequest: `https://github.com/northwind/aster/pull/${10_000 + i}` },
      sourceProject: { key: "directory:/Users/op/.pwragent/worktrees/w/aster", label: "aster", path: "/Users/op/.pwragent/worktrees/w/aster" },
      createdAt: 1,
      updatedAt: 1,
    }, {
      get(target, prop, receiver) {
        if (prop === "threadId") todoReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    }));
    filterProjectDecisionTodos(todos, "directory:/aster", handoffs);
    expect(todoReads).toBeLessThanOrEqual(T);

    const P = 120;
    let prUrlReads = 0;
    const prs: PrSummary[] = Array.from({ length: P }, (_, i) => new Proxy({
      provider: "github.com",
      number: i + 1,
      org: "northwind",
      repo: "aster",
      url: `https://github.com/northwind/aster/pull/${i + 1}`,
      title: `PR ${i + 1}`,
      state: "passing" as const,
      lifecycleState: "open" as const,
    }, {
      get(target, prop, receiver) {
        if (prop === "url") prUrlReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    }));
    expect(eligibleThreadFactoryPrs(prs, prs[0])).toHaveLength(P);
    expect(prUrlReads).toBeLessThanOrEqual(P * 4);
  });

  it("joins federated to-dos strictly by canonical repository identity across differing paths and never collides basenames", () => {
    const repoPathArb = fc.constantFrom(
      "/Users/alice/src/PwrAgent",
      "/workspace/PwrAgent",
      "/srv/build/PwrAgent",
      "C:/dev/PwrAgent",
    );
    const repoIdArb = fc.constantFrom(
      "github.com/pwrdrvr/pwragent",
      "github.com/PwrDrvr/PwrAgent",
      "github.com/other-org/pwragent",
      "gitlab.com/pwrdrvr/pwragent",
    );
    const peerIdArb = fc.constantFrom("peer-mac", "peer-linux", "peer-win");

    fc.assert(
      fc.property(
        repoPathArb,
        fc.array(
          fc.record({
            id: fc.integer({ min: 1, max: 50 }),
            path: repoPathArb,
            repo: repoIdArb,
            peer: peerIdArb,
            useTarget: fc.boolean(),
          }),
          { minLength: 1, maxLength: 16 },
        ),
        (localPath, specs) => {
          const projectRepo = "github.com/pwrdrvr/pwragent";
          const todos: ThreadTodo[] = specs.map((spec, idx) => {
            const proj = {
              key: `directory:${spec.path}`,
              label: "PwrAgent",
              path: spec.path,
              repositoryKey: spec.repo,
            };
            return {
              id: `remote-todo:${spec.peer}:c-${spec.id}-${idx}`,
              backend: "codex",
              threadId: `t-${idx}`,
              kind: "reminder",
              status: "open",
              title: `Card ${idx}`,
              ...(spec.useTarget ? { targetProject: proj } : { sourceProject: proj }),
              federationTarget: { scope: "remote", instanceId: spec.peer },
              createdAt: idx + 1,
              updatedAt: idx + 1,
            };
          });
          const matched = filterProjectDecisionTodos(todos, {
            projectKey: `directory:${localPath}`,
            projectRepositoryKeys: [projectRepo],
          })!;
          const expectedIds = todos
            .filter((_, idx) => specs[idx]!.repo.toLowerCase() === projectRepo)
            .map((card) => card.id);
          expect(matched.map((card) => card.id)).toEqual(expectedIds);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) },
    );
  });

  it("never offers duplicate local New worktree when a remote peer owns a PR (connected or disconnected)", () => {
    const peerStatusArb = fc.constantFrom(
      "connected" as const,
      "disconnected" as const,
      "connecting" as const,
      "degraded" as const,
    );
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            number: fc.integer({ min: 1, max: 20 }),
            running: fc.boolean(),
            settled: fc.boolean(),
            peerStatus: peerStatusArb,
          }),
          { minLength: 1, maxLength: 10 },
        ),
        (prSpecs) => {
          const seen = new Set<number>();
          const unique = prSpecs.filter((spec) => {
            if (seen.has(spec.number)) return false;
            seen.add(spec.number);
            return true;
          });
          const rows: FactoryRow[] = unique.map((spec) => {
            const online = spec.peerStatus === "connected";
            const running = online && spec.running;
            return {
              key: `pr:repo:${spec.number}`,
              lane: running ? "Agents working" : "Waiting",
              title: `PR #${spec.number}`,
              context: `#${spec.number}`,
              reason: running ? "Running on Mac Studio" : "Checks passing",
              pr: {
                number: spec.number,
                url: `https://github.com/northwind/aster/pull/${spec.number}`,
                title: `PR #${spec.number}`,
                lifecycle: "open",
                draft: false,
                firstParty: true,
                localState: {
                  threads: [{
                    threadRef: `pwragent://thread/t-${spec.number}?backend=codex&instanceId=peer-mac`,
                    running,
                    snoozed: false,
                    settled: !running && spec.settled,
                    instanceId: "peer-mac",
                    instanceLabel: "Mac Studio",
                    peerStatus: spec.peerStatus,
                  }],
                  agentRunning: running,
                  snoozed: false,
                  settled: !running && spec.settled,
                },
              },
            };
          });
          const items = boardPreparationItems(rows, true, "directory:/aster");
          expect(items).toHaveLength(unique.length);
          for (let i = 0; i < items.length; i += 1) {
            const item = items[i]!;
            const spec = unique[i]!;
            // A remote-owned PR must NEVER offer a duplicate local worktree.
            expect(item.createThread).toBe(false);
            if (spec.peerStatus !== "connected") {
              expect(item.target).toBeUndefined();
              expect(item.reason).toContain("Mac Studio");
              expect(item.reason).toContain("offline");
            } else if (spec.running) {
              expect(item.defaultSkipReason).toContain("Mac Studio");
            } else {
              expect(item.reason).toBeUndefined();
              expect(item.defaultSkipReason).toBeUndefined();
              expect(item.target?.federationTarget).toEqual({ scope: "remote", instanceId: "peer-mac" });
            }
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) },
    );
  });

  it("reconciles out-of-order peer snapshots, preserves disconnected stale cards, and replaces on reconnect (MBT)", () => {
    const peerIdArb = fc.constantFrom("peer-a", "peer-b");
    const cmdArb = fc.oneof(
      fc.record({
        type: fc.constant("connected_snapshot" as const),
        peer: peerIdArb,
        cardIds: fc.uniqueArray(fc.integer({ min: 1, max: 6 }), { maxLength: 3 }),
      }),
      fc.record({
        type: fc.constant("disconnect" as const),
        peer: peerIdArb,
      }),
      fc.record({
        type: fc.constant("late_stale_snapshot" as const),
        peer: peerIdArb,
        staleOffset: fc.integer({ min: 1, max: 3 }),
      }),
      fc.record({
        type: fc.constant("reconnect" as const),
        peer: peerIdArb,
        cardIds: fc.uniqueArray(fc.integer({ min: 10, max: 16 }), { maxLength: 3 }),
      }),
    );

    const makePeerCard = (peer: string, n: number): ThreadTodo => ({
      id: `remote-todo:${peer}:c-${n}`,
      backend: "codex",
      threadId: `t-${n}`,
      kind: "reminder",
      status: "open",
      title: `Card ${peer} #${n}`,
      federationTarget: { scope: "remote", instanceId: peer },
      createdAt: n * 10,
      updatedAt: n * 10,
    });

    fc.assert(
      fc.property(fc.array(cmdArb, { minLength: 1, maxLength: 20 }), (commands) => {
        let state = createEmptyFederatedTodoSnapshotState();
        let seq = 0;
        const modelCards = new Map<string, ThreadTodo[]>();
        const modelDisconnected = new Set<string>();

        for (const cmd of commands) {
          if (cmd.type === "late_stale_snapshot") {
            const oldSeq = Math.max(0, seq - cmd.staleOffset);
            if (oldSeq < state.lastSeq) {
              const before = state;
              state = reconcileFederatedTodoSnapshot(state, {
                seq: oldSeq,
                response: { todos: [makePeerCard(cmd.peer, 99)] },
              });
              expect(state).toBe(before);
            }
            continue;
          }

          seq += 1;
          if (cmd.type === "connected_snapshot" || cmd.type === "reconnect") {
            const peerCards = cmd.cardIds.map((n) => makePeerCard(cmd.peer, n));
            modelCards.set(cmd.peer, peerCards);
            modelDisconnected.delete(cmd.peer);
          } else if (cmd.type === "disconnect") {
            modelDisconnected.add(cmd.peer);
          }

          const liveTodos: ThreadTodo[] = [];
          const unavailable: Array<{ instanceId: string; label: string; reason: "disconnected" }> = [];
          for (const peer of ["peer-a", "peer-b"]) {
            if (modelDisconnected.has(peer)) {
              unavailable.push({ instanceId: peer, label: peer.toUpperCase(), reason: "disconnected" });
            } else {
              liveTodos.push(...(modelCards.get(peer) ?? []));
            }
          }

          state = reconcileFederatedTodoSnapshot(state, {
            seq,
            response: { todos: liveTodos, unavailableInstances: unavailable },
          });

          // Every disconnected peer stays flagged stale and retains its previously observed cards.
          for (const peer of ["peer-a", "peer-b"]) {
            expect(state.disconnectedInstanceIds.has(peer)).toBe(modelDisconnected.has(peer));
            const expectedIds = (modelCards.get(peer) ?? []).map((card) => card.id).sort();
            const actualIds = state.todos
              .filter((card) => card.federationTarget?.instanceId === peer)
              .map((card) => card.id)
              .sort();
            expect(actualIds).toEqual(expectedIds);
          }
          // Never duplicate card IDs.
          expect(new Set(state.todos.map((card) => card.id)).size).toBe(state.todos.length);
        }
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) },
    );
  });

  it("partitions lanes, builds cross-host backlog start requests with worktree default, and derives cross-host handoffs in O(H+T+R)", () => {
    const remoteStartCard: ThreadTodo = {
      id: "remote-todo:peer-a:backlog-1",
      backend: "codex",
      threadId: "t-origin",
      kind: "handoff",
      status: "open",
      title: "Follow-up pagination",
      federationTarget: { scope: "remote", instanceId: "peer-a" },
      action: {
        type: "start_thread",
        prompt: "Implement pagination",
        executionMode: "full-access",
        continueAfter: {
          mode: "all",
          continuation: "Implement pagination",
          conditions: [{ backend: "codex", threadId: "t-origin", when: "pr_merged", prUrl: "https://github.com/northwind/aster/pull/42" }],
        },
      },
      createdAt: 100,
      updatedAt: 100,
    };

    const lanes = partitionProjectTodos([remoteStartCard]);
    expect(lanes.backlogCards).toHaveLength(1);
    expect(lanes.mergeCards).toHaveLength(0);
    expect(lanes.decisionCards).toHaveLength(0);
    expect(formatBacklogContinueAfterStatus(remoteStartCard)).toEqual({
      gated: true,
      label: "Waiting on PR #42 merge",
    });

    // Starting on the card's own owner omits startOnInstanceId and enforces worktree mode + seenExecutionMode.
    expect(buildBacklogStartRequest({
      card: remoteStartCard,
      targetHostKey: "peer-a",
      localInstanceId: "local-id",
    })).toEqual({
      id: remoteStartCard.id,
      federationTarget: { scope: "remote", instanceId: "peer-a" },
      workMode: "worktree",
      seenExecutionMode: "full-access",
      seenNativeAccessMode: "none",
    });

    // Starting on this machine routes startOnInstanceId = localInstanceId.
    expect(buildBacklogStartRequest({
      card: remoteStartCard,
      targetHostKey: "local",
      localInstanceId: "local-id",
    })).toEqual({
      id: remoteStartCard.id,
      federationTarget: { scope: "remote", instanceId: "peer-a" },
      startOnInstanceId: "local-id",
      workMode: "worktree",
      seenExecutionMode: "full-access",
      seenNativeAccessMode: "none",
    });

    // Linear O(H + T + R) scaling for cross-host derived handoffs with empty localStorage.
    const N = 200;
    let rowReads = 0;
    const rows: FactoryRow[] = Array.from({ length: N }, (_, i) => new Proxy({
      key: `pr:r:${i + 1}`,
      lane: "Agents working" as const,
      title: `PR #${i + 1}`,
      context: `#${i + 1}`,
      reason: "Running on Mac Studio",
      pr: {
        number: i + 1,
        url: `https://github.com/northwind/aster/pull/${i + 1}`,
        title: `PR #${i + 1}`,
        lifecycle: "open" as const,
        draft: false,
        firstParty: true,
        localState: {
          threads: [{
            threadRef: `pwragent://thread/rt-${i + 1}?backend=codex&instanceId=peer-a`,
            running: true,
            snoozed: false,
            settled: false,
            instanceId: "peer-a",
            instanceLabel: "Mac Studio",
            peerStatus: "connected" as const,
          }],
          agentRunning: true,
          snoozed: false,
          settled: false,
        },
      },
    }, {
      get(target, prop, receiver) {
        if (prop === "pr") rowReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    }));
    const index = buildHandoffStatusIndex([], rows);
    const derived = deriveCrossHostMorningHandoffs({
      rows,
      cards: [],
      optimisticHandoffs: [],
      statusIndex: index,
      peerLabels: new Map([["peer-a", "Mac Studio"]]),
      disconnectedInstanceIds: new Set(),
    });
    expect(derived).toHaveLength(N);
    expect(derived[0]?.status.label).toBe("Running on Mac Studio");
    expect(rowReads).toBeLessThanOrEqual(N * 4);
  });
});
