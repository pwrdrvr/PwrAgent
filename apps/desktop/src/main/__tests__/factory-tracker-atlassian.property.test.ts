import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FACTORY_DELIVERY_LOOP_STATES, type FactoryDeliveryLoopState } from "@pwragent/shared/factory-delivery-loop";
import {
  MAX_JIRA_ISSUES_PER_SYNC,
  MAX_JIRA_LINKS_PER_ISSUE,
  MAX_JIRA_LINK_ENTRIES_SCANNED,
  atlassianIssueId,
  chooseJiraTransition,
  createFactoryAtlassianClient,
  isJiraFallbackState,
  mapJiraPriorityToNormalized,
  mapJiraStatusToDeliveryLoopState,
  parseAtlassianIssueId,
  parseJiraSearchPage,
  readJiraIssueLinks,
  sanitizeConfluenceExcerpt,
  type JiraTransitionOption,
} from "../factory/factory-tracker-atlassian";
import { ACME_SITE, blockedByLink, createFakeRovo, jiraIssue } from "./factory-tracker-atlassian-fixture";

const categories = fc.constantFrom("new", "indeterminate", "done", "undefined", "", "weird");

describe("Jira status mapping", () => {
  it("follows the status category for status names Factory does not know", () => {
    // Oracle: Factory reads Jira's three status categories as todo, in progress, done.
    const oracle: Record<string, FactoryDeliveryLoopState> = {
      new: "todo",
      indeterminate: "in_progress",
      done: "done",
    };
    const unknownName = fc.stringMatching(/^[A-Z][a-z]{2,6} [a-z]{2,6}$/)
      .filter((name) => !/\b(?:review|block|wait|cancel|done|progress|todo|backlog|triage|ready|approv|defer|duplicate|feedback|ci|input|human|start|complete|merge|close|open|new|hold)/i.test(name));
    fc.assert(
      fc.property(unknownName, fc.constantFrom("new", "indeterminate", "done"), (name, category) => {
        expect(mapJiraStatusToDeliveryLoopState(name, category)).toBe(oracle[category]);
      }),
      { numRuns: 100 },
    );
    expect(mapJiraStatusToDeliveryLoopState("To Do", "new")).toBe("todo");
    expect(mapJiraStatusToDeliveryLoopState("In Progress", "indeterminate")).toBe("in_progress");
    expect(mapJiraStatusToDeliveryLoopState("Done", "done")).toBe("done");
    expect(mapJiraStatusToDeliveryLoopState("Selected for Development", "new")).toBe("todo");
  });

  it("is total: any input yields a Factory state, and a done resolution that was not done never reads as done", () => {
    fc.assert(
      fc.property(
        fc.option(fc.string(), { nil: undefined }),
        fc.option(categories, { nil: undefined }),
        fc.option(fc.constantFrom("Done", "Fixed", "Won't Do", "Duplicate", "Declined", "Cannot Reproduce"), { nil: undefined }),
        (name, category, resolution) => {
          const state = mapJiraStatusToDeliveryLoopState(name, category, resolution);
          expect(FACTORY_DELIVERY_LOOP_STATES).toContain(state);
          if (category === "done" && resolution === "Duplicate" && state === "done") throw new Error("duplicate read as done");
          if (category === "done" && resolution === "Won't Do" && state === "done") throw new Error("won't do read as done");
        },
      ),
      { numRuns: 100 },
    );
  });

  it("orders priorities by Jira's ranking", () => {
    const rank = ["Highest", "High", "Medium", "Low", "Lowest"];
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 4 }), fc.integer({ min: 0, max: 4 }), (a, b) => {
        const pa = mapJiraPriorityToNormalized({ name: rank[a] });
        const pb = mapJiraPriorityToNormalized({ name: rank[b] });
        const ia = mapJiraPriorityToNormalized({ id: String(a + 1), name: "Custom" });
        expect(pa).toBe(ia);
        if (a < b) expect(pa).toBeLessThanOrEqual(pb);
        expect(pa).toBeGreaterThanOrEqual(0);
        expect(pa).toBeLessThanOrEqual(3);
      }),
      { numRuns: 100 },
    );
    expect(mapJiraPriorityToNormalized(undefined)).toBe(4);
  });
});

describe("Jira issue ids", () => {
  it("round-trip with their site and reject other hosts", () => {
    const site = fc.oneof(
      fc.stringMatching(/^[a-z][a-z0-9-]{0,10}[a-z0-9]$/).map((label) => `${label}.atlassian.net`),
      fc.uuid().map((id) => id.toLowerCase()),
    );
    const issue = fc.oneof(
      fc.integer({ min: 1, max: 99_999_999 }).map(String),
      fc.tuple(fc.stringMatching(/^[A-Z][A-Z0-9]{0,6}$/), fc.integer({ min: 1, max: 99_999 })).map(([k, n]) => `${k}-${n}`),
    );
    fc.assert(
      fc.property(site, issue, (s, i) => {
        expect(parseAtlassianIssueId(atlassianIssueId(s, i))).toEqual({ site: s, issueIdOrKey: i });
      }),
      { numRuns: 100 },
    );
    expect(parseAtlassianIssueId("atlassian:evil.example.com:ACME-1")).toBeUndefined();
    expect(parseAtlassianIssueId("linear:ACME-1")).toBeUndefined();
    expect(parseAtlassianIssueId(`atlassian:${ACME_SITE}:ACME-1; drop`)).toBeUndefined();
  });
});

type LinkSpec = {
  direction: "inward" | "outward";
  phrase: string;
  key?: string;
  status?: { name: string; category: string };
};

const dependencyPhrases = { inward: "is blocked by", outward: "blocks" };

describe("Jira issue links", () => {
  it("reads blockers from the holding issue's side and fails closed on anything unreadable", () => {
    const linkArb: fc.Arbitrary<LinkSpec> = fc.record({
      direction: fc.constantFrom("inward", "outward"),
      phrase: fc.constantFrom("is blocked by", "blocks", "relates to", "is cloned by", "depends on", "is depended on by"),
      key: fc.option(fc.integer({ min: 1, max: 6 }).map((n) => `ACME-${n}`), { nil: undefined, freq: 8 }),
      status: fc.option(
        fc.constantFrom(
          { name: "To Do", category: "new" },
          { name: "In Progress", category: "indeterminate" },
          { name: "Done", category: "done" },
        ),
        { nil: undefined },
      ),
    });
    fc.assert(
      fc.property(fc.array(linkArb, { maxLength: 12 }), (specs) => {
        const raw = specs.map((spec) => {
          const target = {
            ...(spec.key ? { key: spec.key, id: String(10_000 + Number(spec.key.slice(5))) } : {}),
            ...(spec.status
              ? { fields: { status: { name: spec.status.name, statusCategory: { key: spec.status.category } } } }
              : {}),
          };
          return {
            type: {
              name: "Custom",
              inward: spec.direction === "inward" ? spec.phrase : "other",
              outward: spec.direction === "outward" ? spec.phrase : "other",
            },
            [spec.direction === "inward" ? "inwardIssue" : "outwardIssue"]: target,
          };
        });
        const read = readJiraIssueLinks(ACME_SITE, raw);

        // Oracle: classify each link by the phrase that applies to this issue.
        const blockedBy = new Map<string, FactoryDeliveryLoopState>();
        const blocks = new Map<string, FactoryDeliveryLoopState>();
        let hydrated = true;
        for (const spec of specs) {
          const isBlockedBy = ["is blocked by", "depends on"].includes(spec.phrase);
          const isBlocks = ["blocks", "is depended on by"].includes(spec.phrase);
          if (!isBlockedBy && !isBlocks) continue;
          if (!spec.key) {
            hydrated = false;
            continue;
          }
          const state: FactoryDeliveryLoopState = spec.status
            ? ({ new: "todo", indeterminate: "in_progress", done: "done" } as const)[spec.status.category as "new"]
            : "backlog";
          const target = isBlockedBy ? blockedBy : blocks;
          if (!target.has(spec.key)) target.set(spec.key, state);
        }
        expect(read.hydrated).toBe(hydrated);
        expect(new Map(read.blockedBy.map((ref) => [ref.key, ref.state]))).toEqual(blockedBy);
        expect(new Map(read.blocks.map((ref) => [ref.key, ref.state]))).toEqual(blocks);
        // A blocker with no readable status keeps blocking.
        for (const ref of read.blockedBy) expect(ref.state === "done" || ref.state === "canceled").toBe(blockedBy.get(ref.key) === "done");
      }),
      { numRuns: 100 },
    );
    expect(readJiraIssueLinks(ACME_SITE, undefined).hydrated).toBe(false);
    expect(readJiraIssueLinks(ACME_SITE, null).hydrated).toBe(false);
  });

  it("fails closed when an issue has more links than Factory reads", () => {
    const many = Array.from({ length: 51 }, (_, i) => ({
      type: dependencyPhrases,
      inwardIssue: { id: String(20_000 + i), key: `ACME-${i + 1}` },
    }));
    expect(readJiraIssueLinks(ACME_SITE, many).hydrated).toBe(false);
    expect(readJiraIssueLinks(ACME_SITE, many.slice(0, 50)).hydrated).toBe(true);
  });

  it("caps dependency links only, so unrelated links never hide a blocker", () => {
    // Regression: the cap counted "relates to" links, so 50 of them plus one
    // "is blocked by" read as fully hydrated with no blockers.
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 120 }),
        fc.integer({ min: 0, max: 55 }),
        fc.boolean(),
        (unrelated, dependencies, blockersFirst) => {
          const relates = Array.from({ length: unrelated }, (_, i) => ({
            type: { name: "Relates", inward: "relates to", outward: "relates to" },
            outwardIssue: { id: String(30_000 + i), key: `ACME-${500 + i}` },
          }));
          const blockers = Array.from({ length: dependencies }, (_, i) => blockedByLink(
            `ACME-${1 + i}`,
            { name: "To Do", category: "new" },
          ));
          const read = readJiraIssueLinks(ACME_SITE, blockersFirst ? [...blockers, ...relates] : [...relates, ...blockers]);
          expect(read.hydrated).toBe(dependencies <= MAX_JIRA_LINKS_PER_ISSUE);
          if (read.hydrated) {
            expect(read.blockedBy.map((ref) => ref.key)).toEqual(blockers.map((link) => link.inwardIssue.key));
          }
        },
      ),
      { numRuns: 100 },
    );
    const flood = Array.from({ length: MAX_JIRA_LINK_ENTRIES_SCANNED + 1 }, (_, i) => ({
      type: { name: "Relates", inward: "relates to", outward: "relates to" },
      outwardIssue: { id: String(40_000 + i), key: `ACME-${1_000 + i}` },
    }));
    expect(readJiraIssueLinks(ACME_SITE, flood).hydrated).toBe(false);
  });
});

describe("Jira search pagination", () => {
  const nodes = [{ id: "1" }, { id: "2" }];
  const ambiguousShapes: Array<(page: unknown[]) => unknown> = [
    (page) => ({ issues: page, isLast: false }),
    (page) => ({ issues: page, total: 500 }),
    (page) => ({ issues: { nodes: page, pageInfo: { hasNextPage: true } } }),
    (page) => ({ issues: { nodes: page, totalCount: 500 } }),
  ];
  const ambiguous: unknown[] = [
    ...ambiguousShapes.map((shape) => shape(nodes)),
    Array.from({ length: 100 }, (_, i) => ({ id: String(i) })),
  ];
  const final: unknown[] = [
    { issues: nodes, isLast: true, nextPageToken: "ignored" },
    { issues: nodes },
    { issues: nodes, total: 2 },
    { issues: { nodes, pageInfo: { hasNextPage: false } } },
    { issues: { nodes, totalCount: 2 } },
    nodes,
  ];

  it("ends a read only on an explicit or provable last page", () => {
    // Regression: a page that said "more" without a usable token, or whose
    // total exceeded what it returned, read as the last page and retired rows.
    for (const raw of ambiguous) {
      const page = parseJiraSearchPage(raw);
      expect(page?.nextPageToken).toBeUndefined();
      expect(page?.ended, JSON.stringify(raw).slice(0, 80)).toBe(false);
    }
    for (const raw of final) {
      expect(parseJiraSearchPage(raw)?.ended, JSON.stringify(raw).slice(0, 80)).toBe(true);
    }
    expect(parseJiraSearchPage({ issues: nodes, nextPageToken: "abc" })).toMatchObject({ nextPageToken: "abc", ended: false });
  });

  it("reports an ambiguous last page as truncated", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...ambiguousShapes), async (shape) => {
        const rovo = createFakeRovo({ issues: [jiraIssue({ key: "ACME-1" })], searchResponse: shape });
        const result = await createFactoryAtlassianClient(rovo.provider).fetchScopeIssues({
          projectKey: "ACME",
          signal: new AbortController().signal,
        });
        expect(result.issues.map((issue) => issue.item.key)).toEqual(["ACME-1"]);
        expect(result.truncated).toBe(true);
      }),
      { numRuns: 8 },
    );
  });
});

describe("Jira transitions", () => {
  const fallbackChain = (state: FactoryDeliveryLoopState): FactoryDeliveryLoopState[] => {
    // Oracle, written out independently of the adapter's table.
    switch (state) {
      case "backlog": return ["backlog", "todo"];
      case "pending_ci": return ["pending_ci", "in_progress"];
      case "applying_feedback": return ["applying_feedback", "in_progress"];
      case "ready_for_owner_review": return ["ready_for_owner_review", "in_progress"];
      case "external_review_required": return ["external_review_required", "ready_for_owner_review", "in_progress"];
      case "approved": return ["approved", "ready_for_owner_review", "in_progress"];
      case "input_required": return ["input_required", "requires_human"];
      case "deferred": return ["deferred", "backlog", "todo"];
      case "waiting_on_subtasks": return ["waiting_on_subtasks", "backlog", "todo"];
      case "duplicate": return ["duplicate", "canceled"];
      default: return [state];
    }
  };

  it("picks the most specific status Jira offers and never moves an issue somewhere unrelated", () => {
    const options = fc.uniqueArray(fc.constantFrom(...FACTORY_DELIVERY_LOOP_STATES), { maxLength: 8 })
      .map((states) => states.map((state, i): JiraTransitionOption => ({ id: String(i + 1), name: state, state })));
    fc.assert(
      fc.property(options, fc.constantFrom(...FACTORY_DELIVERY_LOOP_STATES), (offered, target) => {
        const chain = fallbackChain(target);
        const expected = chain.find((state) => offered.some((option) => option.state === state));
        expect(chooseJiraTransition(offered, target)?.state).toBe(expected);
      }),
      { numRuns: 100 },
    );
  });

  it("treats a coarse Jira status as standing in for the local sub-state, so a sync never regresses it", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...FACTORY_DELIVERY_LOOP_STATES),
        fc.constantFrom(...FACTORY_DELIVERY_LOOP_STATES),
        (local, remote) => {
          const chain = fallbackChain(local);
          expect(isJiraFallbackState(local, remote)).toBe(local !== remote && chain.slice(1).includes(remote));
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("Confluence excerpt sanitizing", () => {
  it("never lets markup, control characters, or a closing fence through, and respects the cap", () => {
    const fragment = fc.oneof(
      fc.string(),
      fc.constantFrom("```", "````js", "<script>x()</script>", "<style>a{}</style>", "<!-- hidden -->", "<b>bold</b>", "\u0000", "\u001b[31m", "\n\n\n\n"),
    );
    fc.assert(
      fc.property(fc.array(fragment, { maxLength: 20 }), fc.integer({ min: 20, max: 400 }), (parts, cap) => {
        const { text, truncated } = sanitizeConfluenceExcerpt(parts.join(""), cap);
        expect(text).not.toContain("```");
        expect(text).not.toMatch(/<script|<style|<!--/i);
        expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
        expect(text.length).toBeLessThanOrEqual(cap + 4);
        if (!truncated) expect(text.length).toBeLessThanOrEqual(cap);
      }),
      { numRuns: 100 },
    );
  });
});

describe("Atlassian session lifetime (DST)", () => {
  it("closes every session and stops calling tools once a sync is aborted at any step", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: MAX_JIRA_ISSUES_PER_SYNC + 40 }),
        fc.integer({ min: 0, max: 4 }),
        async (issueCount, abortAtCall) => {
          const controller = new AbortController();
          let callIndex = 0;
          let callsAfterAbort = 0;
          const rovo = createFakeRovo({
            pageSize: 60,
            issues: Array.from({ length: issueCount }, (_, i) => jiraIssue({ key: `ACME-${i + 1}` })),
            beforeCall: async () => {
              if (controller.signal.aborted) callsAfterAbort += 1;
              if (callIndex === abortAtCall) controller.abort();
              callIndex += 1;
              await Promise.resolve();
            },
          });
          const client = createFactoryAtlassianClient(rovo.provider);
          const outcome = await client.fetchScopeIssues({
            site: ACME_SITE,
            projectKey: "ACME",
            signal: controller.signal,
          }).then(
            (result) => ({ ok: true as const, result }),
            (error: unknown) => ({ ok: false as const, error }),
          );
          expect(rovo.closed).toBe(rovo.opened);
          expect(callsAfterAbort).toBe(0);
          if (controller.signal.aborted) {
            expect(outcome.ok).toBe(false);
            if (!outcome.ok) expect((outcome.error as Error).name).toBe("AbortError");
          } else {
            expect(outcome.ok).toBe(true);
            if (outcome.ok) {
              expect(outcome.result.issues.length).toBe(Math.min(issueCount, 120));
              expect(outcome.result.truncated).toBe(issueCount > 120);
            }
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("shares one in-flight scope read between concurrent callers", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rovo = createFakeRovo({ beforeCall: async () => await gate });
    const client = createFactoryAtlassianClient(rovo.provider);
    const reads = Array.from({ length: 5 }, () => client.readScopeOptions({ site: ACME_SITE, signal: new AbortController().signal }));
    await Promise.resolve();
    release();
    const results = await Promise.all(reads);
    expect(new Set(results.map((result) => JSON.stringify(result))).size).toBe(1);
    expect(rovo.opened).toBe(1);
  });
});
