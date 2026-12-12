import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { evaluateDeliveryLoopTick } from "@pwragent/owner-core/factory-delivery-loop";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopState,
} from "@pwragent/shared/factory-delivery-loop";
import { createFactoryDeliveryLoopOwnerWiring } from "../factory/factory-delivery-loop-wiring";
import {
  atlassianIssueId,
  createFactoryAtlassianClient,
  isJiraFallbackState,
  mapJiraStatusToDeliveryLoopState,
} from "../factory/factory-tracker-atlassian";
import {
  ACME_SITE,
  DEFAULT_WORKFLOW,
  blockedByLink,
  createFakeRovo,
  jiraIssue,
  type FakeJiraIssue,
  type FakeRovoOptions,
} from "./factory-tracker-atlassian-fixture";

/**
 * Rules for Jira rows in the delivery loop:
 * - a sync shows exactly the in-scope Jira issues, with mapped states;
 * - a failed Jira read never retires a persisted Jira row (fail closed);
 * - only a complete, unfiltered read of the configured project retires rows,
 *   and never rows that belong to a different Jira project or site;
 * - a coarse Jira status keeps a more specific local state only while the
 *   issue still has the Jira status Factory moved it to; a person's move wins;
 * - a machine without Atlassian opens no session and reports no Jira data.
 */

const PROJECT_KEY = "directory:/tmp/acme-web";

function scopedConfig(overrides: Partial<FactoryDeliveryLoopConfig> = {}): FactoryDeliveryLoopConfig {
  return {
    ...defaultFactoryDeliveryLoopConfig(PROJECT_KEY),
    atlassianSite: ACME_SITE,
    atlassianProjectKey: "ACME",
    ...overrides,
  };
}

function wiringFor(options: FakeRovoOptions) {
  const rovo = createFakeRovo(options);
  const wiring = createFactoryDeliveryLoopOwnerWiring({
    atlassianClient: createFactoryAtlassianClient(rovo.provider),
    githubClient: {
      fetchPullRequests: async () => [],
      armAutoMerge: async () => {},
      disarmAutoMerge: async () => {},
    },
    dispatchThread: async () => ({ threadId: "t-1" }),
  });
  return { rovo, wiring };
}

function persistedJira(
  key: string,
  state: FactoryDeliveryLoopState,
  overrides: Partial<FactoryDeliveryLoopIssueInput> = {},
): FactoryDeliveryLoopIssueInput {
  const number = Number(key.split("-")[1] ?? "1");
  return {
    id: atlassianIssueId(ACME_SITE, String(10_000 + number)),
    key,
    title: `Acme task ${key}`,
    source: "atlassian",
    state,
    labels: [],
    updatedAt: 1,
    blockedBy: [],
    preflightStatus: "skipped",
    attempts: createEmptyDeliveryLoopAttempts(),
    ...overrides,
  } as FactoryDeliveryLoopIssueInput;
}

const statusArb = fc.constantFrom(...DEFAULT_WORKFLOW);
const issueSetArb = fc.uniqueArray(
  fc.record({ number: fc.integer({ min: 1, max: 60 }), status: statusArb }),
  { selector: (entry) => entry.number, minLength: 0, maxLength: 12 },
);

function toFakeIssues(entries: ReadonlyArray<{ number: number; status: { name: string; category: FakeJiraIssue["category"] } }>) {
  return entries.map(({ number, status }) => jiraIssue({
    key: `ACME-${number}`,
    status: status.name,
    category: status.category,
  }));
}

const FALLBACK_SUBSTATES: FactoryDeliveryLoopState[] = [
  "pending_ci",
  "ready_for_owner_review",
  "external_review_required",
  "applying_feedback",
  "approved",
  "deferred",
  "waiting_on_subtasks",
];

/** Factory moves the issue through the delivery-loop port, as a live tick does. */
async function factoryMoves(
  wiring: ReturnType<typeof wiringFor>["wiring"],
  key: string,
  nextState: FactoryDeliveryLoopState,
) {
  return await wiring.ports.transitionIssueState!({
    projectKey: PROJECT_KEY,
    issueId: persistedJira(key, nextState).id,
    issueKey: key,
    source: "atlassian",
    nextState,
    reason: "test",
  });
}

/** The row a live tick persists after that move: the new state plus what the port reported. */
function rowAfterFactoryMove(
  key: string,
  state: FactoryDeliveryLoopState,
  moved: Awaited<ReturnType<typeof factoryMoves>>,
): FactoryDeliveryLoopIssueInput {
  return persistedJira(key, state, moved?.statusName ? { jiraStatusName: moved.statusName } : {});
}

function personMoves(rovo: ReturnType<typeof wiringFor>["rovo"], key: string, status: { name: string; category: FakeJiraIssue["category"] }) {
  const issue = rovo.issues.get(key)!;
  issue.status = status.name;
  issue.category = status.category;
}

async function sync(
  wiring: ReturnType<typeof wiringFor>["wiring"],
  persistedIssues: FactoryDeliveryLoopIssueInput[],
  config = scopedConfig(),
) {
  return await wiring.syncProjectIssues({
    projectKey: PROJECT_KEY,
    config,
    persistedIssues,
    signal: new AbortController().signal,
  });
}

describe("Factory delivery loop over Jira (Atlassian Rovo MCP)", () => {
  it("shows exactly the in-scope Jira issues with mapped states and counts", async () => {
    await fc.assert(
      fc.asyncProperty(issueSetArb, async (entries) => {
        const fake = toFakeIssues(entries);
        const { wiring } = wiringFor({ issues: fake });
        const synced = await sync(wiring, []);
        const jira = synced.issues.filter((issue) => issue.source === "atlassian");
        expect(jira.map((issue) => issue.key).sort()).toEqual(fake.map((issue) => issue.key).sort());
        for (const issue of fake) {
          const row = jira.find((candidate) => candidate.key === issue.key);
          expect(row?.state).toBe(mapJiraStatusToDeliveryLoopState(issue.status, issue.category));
        }
        expect(synced.atlassianReadFailed).toBeUndefined();
        expect(synced.atlassianIssueCounts).toBeDefined();
      }),
      { numRuns: 40 },
    );
  });

  it("fails closed: a failed Jira read keeps every persisted Jira row and reports the failure", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.integer({ min: 1, max: 60 }), { minLength: 1, maxLength: 8 }),
        fc.constantFrom<FactoryDeliveryLoopState>("todo", "in_progress", "pending_ci", "ready_for_owner_review"),
        fc.constantFrom("Unauthorized: token expired", "Rate limit exceeded", "Internal server error"),
        async (numbers, state, failure) => {
          const persisted = numbers.map((number) => persistedJira(`ACME-${number}`, state));
          const { wiring } = wiringFor({ failures: { searchJiraIssuesUsingJql: failure } });
          const synced = await sync(wiring, persisted);
          expect(synced.atlassianReadFailed).toBe(true);
          expect(synced.issues.map((issue) => issue.id).sort()).toEqual(persisted.map((issue) => issue.id).sort());
          for (const issue of synced.issues) {
            expect(issue.state).toBe(state);
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("retires persisted rows only after a complete unfiltered read of the same project and site", async () => {
    await fc.assert(
      fc.asyncProperty(
        issueSetArb,
        fc.uniqueArray(fc.integer({ min: 61, max: 90 }), { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (entries, staleNumbers, withJql, withForeignRow, withOtherSiteRow, siteConfigured) => {
          const fake = toFakeIssues(entries);
          const stale = staleNumbers.map((number) => persistedJira(`ACME-${number}`, "todo"));
          const foreign = withForeignRow ? [persistedJira("OPS-7", "todo")] : [];
          // Project keys repeat across sites: ACME-95 on another site is not this project.
          const otherSite = withOtherSiteRow
            ? [persistedJira("ACME-95", "todo", { id: atlassianIssueId("other.atlassian.net", "10095") })]
            : [];
          const { wiring } = wiringFor({ issues: fake });
          const synced = await sync(
            wiring,
            [...stale, ...foreign, ...otherSite],
            scopedConfig({
              ...(withJql ? { atlassianJql: "labels = factory" } : {}),
              ...(siteConfigured ? {} : { atlassianSite: undefined }),
            }),
          );
          const ids = new Set(synced.issues.map((issue) => issue.id));
          // Without a configured site, only the fetched issues say which site was read.
          const readSiteKnown = siteConfigured || fake.length > 0;
          const mayRetire = !withJql && !withForeignRow && !withOtherSiteRow && readSiteKnown;
          for (const row of stale) {
            expect(ids.has(row.id)).toBe(!mayRetire);
          }
          for (const row of [...foreign, ...otherSite]) {
            expect(ids.has(row.id)).toBe(true);
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("keeps a same-key row from another site, and every row when the read site is unknown", async () => {
    const otherSite = persistedJira("ACME-95", "todo", { id: atlassianIssueId("other.atlassian.net", "10095") });
    const { wiring } = wiringFor({ issues: [jiraIssue({ key: "ACME-1" })] });
    const synced = await sync(wiring, [otherSite]);
    expect(synced.issues.map((issue) => issue.id)).toContain(otherSite.id);

    // No configured site and no fetched issue: nothing says which site was read.
    const stale = persistedJira("ACME-61", "todo");
    const empty = wiringFor({ issues: [] });
    const unknown = await sync(empty.wiring, [stale], scopedConfig({ atlassianSite: undefined }));
    expect(unknown.issues.map((issue) => issue.id)).toContain(stale.id);
  });

  it("keeps a specific local state on a coarse Jira status when the row records no Jira status", async () => {
    // Rows persisted before Factory recorded the status it moved an issue to.
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...FALLBACK_SUBSTATES), statusArb, async (localState, status) => {
        const jiraState = mapJiraStatusToDeliveryLoopState(status.name, status.category);
        const { wiring } = wiringFor({
          issues: [jiraIssue({ key: "ACME-5", status: status.name, category: status.category })],
        });
        const synced = await sync(wiring, [persistedJira("ACME-5", localState)]);
        const row = synced.issues.find((issue) => issue.key === "ACME-5");
        if (isJiraFallbackState(localState, jiraState)) {
          expect(row?.state).toBe(localState);
        }
      }),
      { numRuns: 20 },
    );
  });

  it("keeps a local substate exactly while Jira shows the status Factory moved the issue to", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...FALLBACK_SUBSTATES),
        statusArb,
        statusArb,
        async (localState, start, current) => {
          const { rovo, wiring } = wiringFor({
            issues: [jiraIssue({ key: "ACME-12", status: start.name, category: start.category })],
          });
          const move = await factoryMoves(wiring, "ACME-12", localState)
            .then((result) => ({ ok: true as const, result }), () => ({ ok: false as const }));
          fc.pre(move.ok);
          const factorySet = rovo.issues.get("ACME-12")!.status;
          const persisted = rowAfterFactoryMove("ACME-12", localState, move.ok ? move.result : undefined);

          // Someone else may move the issue (or leave it where Factory put it).
          personMoves(rovo, "ACME-12", current);
          const synced = await sync(wiring, [persisted]);
          const row = synced.issues.find((issue) => issue.key === "ACME-12")!;
          const jiraState = mapJiraStatusToDeliveryLoopState(current.name, current.category);

          const survives = current.name === factorySet || jiraState === localState;
          expect(row.state).toBe(survives ? localState : jiraState);

          // Whatever the sync settled on holds on the next sync.
          const again = await sync(wiring, [row]);
          expect(again.issues.find((issue) => issue.key === "ACME-12")?.state).toBe(row.state);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("lets a teammate move a deferred issue from Factory's Backlog to To Do", async () => {
    const { rovo, wiring } = wiringFor({ issues: [jiraIssue({ key: "ACME-12", status: "To Do", category: "new" })] });
    const moved = await factoryMoves(wiring, "ACME-12", "deferred");
    expect(rovo.issues.get("ACME-12")?.status).toBe("Backlog");
    const deferred = rowAfterFactoryMove("ACME-12", "deferred", moved);

    // Factory's own move keeps the finer local state.
    const unchanged = await sync(wiring, [deferred]);
    expect(unchanged.issues.find((issue) => issue.key === "ACME-12")?.state).toBe("deferred");

    personMoves(rovo, "ACME-12", { name: "To Do", category: "new" });
    const synced = await sync(wiring, [deferred]);
    const row = synced.issues.find((issue) => issue.key === "ACME-12");
    expect(row?.state).toBe("todo");
    expect(row?.jiraStatusName).toBe("To Do");
  });

  it("lets a person move an approved issue back to In Progress", async () => {
    const { rovo, wiring } = wiringFor({
      issues: [jiraIssue({ key: "ACME-14", status: "In Progress", category: "indeterminate" })],
    });
    const moved = await factoryMoves(wiring, "ACME-14", "approved");
    const factorySet = rovo.issues.get("ACME-14")?.status;
    expect(factorySet).not.toBe("In Progress");
    const approved = rowAfterFactoryMove("ACME-14", "approved", moved);

    personMoves(rovo, "ACME-14", { name: "In Progress", category: "indeterminate" });
    const synced = await sync(wiring, [approved]);
    expect(synced.issues.find((issue) => issue.key === "ACME-14")?.state).toBe("in_progress");
  });

  it("keeps the substate when a lagging Jira search still shows the status Factory moved the issue away from", async () => {
    // Jira's search is eventually consistent; a per-issue read is not.
    let staleStatus: { name: string; category: FakeJiraIssue["category"] } | undefined;
    const { rovo, wiring } = wiringFor({
      issues: [jiraIssue({ key: "ACME-14", status: "In Progress", category: "indeterminate" })],
      searchResponse: (nodes) => ({
        issues: {
          totalCount: nodes.length,
          nodes: nodes.map((node) => {
            const issue = node as { key: string; fields: Record<string, unknown> };
            return staleStatus && issue.key === "ACME-14"
              ? {
                ...issue,
                fields: {
                  ...issue.fields,
                  status: { name: staleStatus.name, statusCategory: { key: staleStatus.category } },
                },
              }
              : issue;
          }),
          pageInfo: { hasNextPage: false },
        },
      }),
    });
    const moved = await factoryMoves(wiring, "ACME-14", "approved");
    const factorySet = rovo.issues.get("ACME-14")?.status;
    expect(factorySet).not.toBe("In Progress");
    const approved = rowAfterFactoryMove("ACME-14", "approved", moved);

    staleStatus = { name: "In Progress", category: "indeterminate" };
    const synced = await sync(wiring, [approved]);
    const row = synced.issues.find((issue) => issue.key === "ACME-14");
    expect(row?.state).toBe("approved");
    expect(row?.jiraStatusName).toBe(factorySet);
    expect(rovo.calls.some((call) => call.name === "getJiraIssue")).toBe(true);
  });

  it("hydrates Jira 'is blocked by' links as blockers", async () => {
    const { wiring } = wiringFor({
      issues: [
        jiraIssue({ key: "ACME-1" }),
        jiraIssue({ key: "ACME-2", issuelinks: [blockedByLink("ACME-1", { name: "To Do", category: "new" })] }),
      ],
    });
    const synced = await sync(wiring, []);
    const blocked = synced.issues.find((issue) => issue.key === "ACME-2");
    expect(blocked?.blockedBy.map((ref) => ref.key)).toEqual(["ACME-1"]);
  });

  it("treats a read with unhydrated links or an ambiguous last page as incomplete", async () => {
    // Regression: a read whose links were cut, or whose last page said "more"
    // without a usable token, counted as complete, so it retired persisted
    // rows and pruned Jira blocker edges.
    const tooManyBlockers = Array.from({ length: 51 }, (_, i) => blockedByLink(
      `ACME-${200 + i}`,
      { name: "To Do", category: "new" },
    ));
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("links", "isLast", "cursor", "total"),
        fc.uniqueArray(fc.integer({ min: 61, max: 90 }), { minLength: 1, maxLength: 3 }),
        async (defect, staleNumbers) => {
          const stale = staleNumbers.map((number) => persistedJira(`ACME-${number}`, "todo"));
          const shapes: Record<string, FakeRovoOptions["searchResponse"]> = {
            isLast: (page) => ({ issues: page, isLast: false }),
            cursor: (page) => ({ issues: { nodes: page, pageInfo: { hasNextPage: true } } }),
            total: (page) => ({ issues: page, total: 500 }),
          };
          const searchResponse = shapes[defect];
          const { wiring } = wiringFor({
            issues: [jiraIssue({ key: "ACME-1", ...(defect === "links" ? { issuelinks: tooManyBlockers } : {}) })],
            ...(searchResponse ? { searchResponse } : {}),
          });
          const synced = await sync(wiring, stale);
          const ids = new Set(synced.issues.map((issue) => issue.id));
          expect(ids.has(atlassianIssueId(ACME_SITE, "10001"))).toBe(true);
          for (const row of stale) expect(ids.has(row.id)).toBe(true);
        },
      ),
      { numRuns: 12 },
    );
  });

  it("reports which issues this read returned and which of them have unread links", async () => {
    // Regression: dispatch saw every retained Jira row and every fetched row,
    // including ones whose blocker links were cut at the per-issue cap.
    const tooManyBlockers = Array.from({ length: 51 }, (_, i) => blockedByLink(
      `ACME-${200 + i}`,
      { name: "To Do", category: "new" },
    ));
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(
          fc.record({ number: fc.integer({ min: 1, max: 40 }), truncated: fc.boolean() }),
          { selector: (entry) => entry.number, minLength: 1, maxLength: 5 },
        ),
        fc.uniqueArray(fc.integer({ min: 61, max: 90 }), { maxLength: 3 }),
        async (entries, staleNumbers) => {
          const { wiring } = wiringFor({
            issues: entries.map((entry) => jiraIssue({
              key: `ACME-${entry.number}`,
              ...(entry.truncated ? { issuelinks: tooManyBlockers } : {}),
            })),
          });
          const synced = await sync(wiring, staleNumbers.map((number) => persistedJira(`ACME-${number}`, "todo")));
          const idFor = (number: number) => atlassianIssueId(ACME_SITE, String(10_000 + number));
          expect([...(synced.fetchedAtlassianIssueIds ?? [])].sort())
            .toEqual(entries.map((entry) => idFor(entry.number)).sort());
          expect([...(synced.unhydratedAtlassianIssueIds ?? [])].sort())
            .toEqual(entries.filter((entry) => entry.truncated).map((entry) => idFor(entry.number)).sort());
        },
      ),
      { numRuns: 12 },
    );
  });

  it("reads a dispatched issue's PRD on the site from the effective config", async () => {
    // Regression: dispatch passed only the repository policy, so a site chosen
    // in Settings (stored config) never reached the PRD read.
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(ACME_SITE, "beta.atlassian.net"),
        fc.constantFrom<string | undefined>(undefined, "other.atlassian.net"),
        async (configSite, policySite) => {
          const rovo = createFakeRovo({ issues: [] });
          const client = createFactoryAtlassianClient(rovo.provider);
          const sites: Array<string | undefined> = [];
          const wiring = createFactoryDeliveryLoopOwnerWiring({
            atlassianClient: {
              ...client,
              readPrdContext: async (input) => {
                sites.push(input.site);
                return { excerpts: [], warnings: [] };
              },
            },
            githubClient: {
              fetchPullRequests: async () => [],
              armAutoMerge: async () => {},
              disarmAutoMerge: async () => {},
            },
            dispatchThread: async () => ({ threadId: "t-1" }),
          });
          const config = scopedConfig({ atlassianSite: configSite, enrolled: true });
          const issue = persistedJira("ACME-7", "todo");
          const tick = evaluateDeliveryLoopTick({ config, issues: [issue], now: 1_790_000_100_000 });
          const action = tick.actions.find((entry) => entry.action.startsWith("dispatch_"));
          expect(action).toBeDefined();
          const policy = parseFactoryPolicy([
            "---",
            "intake:",
            ...(policySite ? [`  atlassian_site: ${policySite}`] : []),
            "  atlassian_project: ACME",
            "---",
            "",
          ].join("\n"), { ref: "refs/remotes/origin/main", commitOid: "b".repeat(40), found: true }).policy;
          await wiring.ports.dispatchTask!({ projectKey: PROJECT_KEY, action: action!, issue, policy, config });
          expect(sites).toEqual([configSite]);
        },
      ),
      { numRuns: 4 },
    );
  });

  it("opens no session and reports no Jira data when no Atlassian connection is configured", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), async (scoped) => {
        const { rovo, wiring } = wiringFor({ connections: [] });
        const synced = await sync(
          wiring,
          [],
          scoped ? scopedConfig() : defaultFactoryDeliveryLoopConfig(PROJECT_KEY),
        );
        expect(rovo.opened).toBe(0);
        expect(synced.issues.some((issue) => issue.source === "atlassian")).toBe(false);
        expect(synced.atlassianIssueCounts).toBeUndefined();
        if (!scoped) expect(synced.atlassianReadFailed).toBeUndefined();
      }),
      { numRuns: 4 },
    );
  });
});
