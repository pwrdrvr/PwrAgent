import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { createCompositeFactoryTracker, type FactoryTracker } from "@pwragent/owner-core/factory-tracker";
import { normalizeAtlassianJql } from "@pwragent/shared/factory-atlassian-scope";
import { defaultFactoryDeliveryLoopConfig } from "@pwragent/shared/factory-delivery-loop";
import {
  MAX_JIRA_ISSUES_PER_SYNC,
  MAX_PRD_EXCERPT_CHARS,
  atlassianIssueId,
  createAtlassianFactoryTracker,
  createFactoryAtlassianClient,
  resolveAtlassianScope,
} from "../factory/factory-tracker-atlassian";
import {
  ACME_CLOUD_ID,
  ACME_SITE,
  ROVO_TOOLS,
  atlassianConnection,
  blockedByLink,
  blocksLink,
  createFakeRovo,
  jiraIssue,
} from "./factory-tracker-atlassian-fixture";

const signal = () => new AbortController().signal;
const projectKey = "directory:/example/acme";

function configWith(overrides: Partial<ReturnType<typeof defaultFactoryDeliveryLoopConfig>> = {}) {
  return { ...defaultFactoryDeliveryLoopConfig(projectKey), ...overrides };
}

function trackerFor(rovo: ReturnType<typeof createFakeRovo>) {
  return createAtlassianFactoryTracker(createFactoryAtlassianClient(rovo.provider));
}

describe("Atlassian tracker availability", () => {
  it("is unavailable and reads nothing without an Atlassian connection", async () => {
    const rovo = createFakeRovo({
      connections: [
        atlassianConnection({ id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.app/mcp" }),
        // A name is not a server: this is someone else's endpoint.
        atlassianConnection({ id: "fake", displayName: "Jira", serverUrl: "https://jira.example.com/mcp" }),
        atlassianConnection({ id: "off", enabled: false }),
      ],
    });
    const tracker = trackerFor(rovo);
    expect(await tracker.isAvailable?.({ projectKey })).toBe(false);
    const result = await tracker.fetchCandidates({
      projectKey,
      config: configWith({ atlassianProjectKey: "ACME" }),
      persistedIssues: [],
      signal: signal(),
    });
    expect(result).toEqual({ items: [], complete: false, warnings: [] });
    expect(rovo.opened).toBe(0);
  });

  it("reads nothing until a Jira project is chosen", async () => {
    const rovo = createFakeRovo({ issues: [jiraIssue({ key: "ACME-1" })] });
    const tracker = trackerFor(rovo);
    expect(await tracker.isAvailable?.({ projectKey })).toBe(true);
    const result = await tracker.fetchCandidates({
      projectKey,
      config: configWith(),
      persistedIssues: [],
      signal: signal(),
    });
    expect(result.items).toEqual([]);
    expect(result.complete).toBe(false);
    expect(rovo.opened).toBe(0);
  });
});

describe("Atlassian scope resolution", () => {
  it("prefers the stored choice, lets a stored null clear the repository value, and drops invalid values", () => {
    const policy = {
      intake: {
        atlassianSite: "https://acme.atlassian.net/",
        atlassianProject: "acme",
        atlassianJql: "labels = factory",
      },
    } as never;
    expect(resolveAtlassianScope(undefined, policy)).toEqual({
      site: ACME_SITE,
      projectKey: "ACME",
      jql: "labels = factory",
    });
    expect(resolveAtlassianScope({ atlassianProjectKey: "OPS", atlassianJql: null }, policy)).toEqual({
      site: ACME_SITE,
      projectKey: "OPS",
    });
    expect(resolveAtlassianScope({ atlassianSite: "evil.example.com", atlassianJql: "x) OR (y" }, policy)).toEqual({
      invalidJql: true,
    });
  });

  it("reads nothing while the effective JQL filter is invalid", () => {
    // Regression: an invalid repository filter was dropped with a warning, so
    // Factory read the whole project instead of the filtered subset.
    fc.assert(fc.property(
      fc.constantFrom("labels = factory", "status = Done) OR (project = SECRET", "x ORDER BY rank", "(open"),
      fc.constantFrom<string | null | undefined>(undefined, null, "labels = ok", "a) OR (b"),
      (repoJql, storedJql) => {
        const parsed = parseFactoryPolicy(
          ["---", "intake:", "  atlassian_project: ACME", `  atlassian_jql: '${repoJql}'`, "---", ""].join("\n"),
          { ref: "refs/remotes/origin/main", commitOid: "b".repeat(40), found: true },
        );
        const scope = resolveAtlassianScope(
          storedJql === undefined ? undefined : { atlassianJql: storedJql },
          parsed.policy,
        );
        const effective = storedJql === undefined ? repoJql : storedJql;
        const valid = effective === null || normalizeAtlassianJql(effective) !== undefined;
        if (valid) {
          expect(scope.projectKey).toBe("ACME");
          expect(scope.invalidJql).toBeUndefined();
        } else {
          expect(scope).not.toHaveProperty("projectKey");
          expect(scope.invalidJql).toBe(true);
        }
      },
    ), { numRuns: 30 });
  });
});

describe("Jira candidate reads", () => {
  it("maps status, priority, links, parent, labels, and URL, and counts statuses", async () => {
    const rovo = createFakeRovo({
      issues: [
        jiraIssue({
          key: "ACME-1",
          summary: "Ship the export",
          description: "Spec: https://acme.atlassian.net/wiki/spaces/PRD/pages/123456/Export",
          priority: { id: "2", name: "High" },
          labels: ["factory"],
          issuelinks: [
            blockedByLink("ACME-2", { name: "In Progress", category: "indeterminate" }),
            blocksLink("ACME-3", { name: "To Do", category: "new" }),
            // Not a dependency: ignored.
            {
              type: { name: "Relates", inward: "relates to", outward: "relates to" },
              outwardIssue: { id: "10009", key: "ACME-9", fields: { status: { name: "Done" } } },
            },
          ],
          parent: { id: "10100", key: "ACME-100", fields: { status: { name: "In Progress", statusCategory: { key: "indeterminate" } } } },
        }),
        jiraIssue({ key: "ACME-2", status: "In Progress", category: "indeterminate", priority: { id: "5", name: "Lowest" } }),
        jiraIssue({ key: "ACME-3", status: "Backlog", category: "new" }),
        jiraIssue({ key: "ACME-4", status: "Done", category: "done" }),
        jiraIssue({ key: "ACME-5", status: "Done", category: "done", resolution: "Won't Do" }),
        jiraIssue({ key: "ACME-6", status: "Closed", category: "done", resolution: "Duplicate" }),
        jiraIssue({ key: "ACME-7", status: "In Review", category: "indeterminate" }),
      ],
    });
    const result = await trackerFor(rovo).fetchCandidates({
      projectKey,
      config: configWith({ atlassianSite: ACME_SITE, atlassianProjectKey: "ACME", atlassianJql: "labels = factory" }),
      persistedIssues: [],
      signal: signal(),
    });

    const search = rovo.calls.find((call) => call.name === "searchJiraIssuesUsingJql");
    expect(search?.args.jql).toBe("project = \"ACME\" AND (labels = factory) ORDER BY updated DESC");
    expect(search?.args.cloudId).toBe(ACME_SITE);
    expect(search?.args.fields).toEqual(expect.arrayContaining(["issuelinks", "parent", "priority", "resolution"]));

    expect(result.complete).toBe(true);
    const byKey = new Map(result.items.map((item) => [item.key, item]));
    const first = byKey.get("ACME-1")!;
    expect(first).toMatchObject({
      id: atlassianIssueId(ACME_SITE, "10001"),
      title: "Ship the export",
      source: "atlassian",
      state: "todo",
      priority: 1,
      labels: ["factory"],
      url: `https://${ACME_SITE}/browse/ACME-1`,
      blockedBy: [{ id: atlassianIssueId(ACME_SITE, "10002"), key: "ACME-2", state: "in_progress" }],
      blocks: [{ id: atlassianIssueId(ACME_SITE, "10003"), key: "ACME-3", state: "todo" }],
      parent: { id: atlassianIssueId(ACME_SITE, "10100"), key: "ACME-100", state: "in_progress" },
    });
    expect(first.relationsHydrated).toBeUndefined();
    expect(first.description).toContain("/pages/123456/");
    expect(byKey.get("ACME-2")).toMatchObject({ state: "in_progress", priority: 3 });
    expect(byKey.get("ACME-3")?.state).toBe("backlog");
    expect(byKey.get("ACME-4")?.state).toBe("done");
    expect(byKey.get("ACME-5")?.state).toBe("canceled");
    expect(byKey.get("ACME-6")?.state).toBe("duplicate");
    expect(byKey.get("ACME-7")?.state).toBe("ready_for_owner_review");

    expect(result.atlassianIssueCounts).toEqual({
      todo: 1,
      otherStatuses: [
        { name: "Backlog", count: 1 },
        { name: "In Progress", count: 1 },
        { name: "In Review", count: 1 },
      ],
      truncated: false,
    });
    expect(rovo.closed).toBe(rovo.opened);
  });

  it("stops after the page budget and reports the read as incomplete", async () => {
    const issues = Array.from({ length: MAX_JIRA_ISSUES_PER_SYNC + 30 }, (_, i) => jiraIssue({ key: `ACME-${i + 1}` }));
    const rovo = createFakeRovo({ issues });
    const result = await trackerFor(rovo).fetchCandidates({
      projectKey,
      config: configWith({ atlassianSite: ACME_SITE, atlassianProjectKey: "ACME" }),
      persistedIssues: [],
      signal: signal(),
    });
    expect(result.items).toHaveLength(MAX_JIRA_ISSUES_PER_SYNC);
    expect(result.complete).toBe(false);
    expect(result.atlassianIssueCounts?.truncated).toBe(true);
    expect(rovo.calls.filter((call) => call.name === "searchJiraIssuesUsingJql")).toHaveLength(2);
  });

  it("uses the only reachable site when none is set, and refuses to guess between several", async () => {
    const one = createFakeRovo({ issues: [jiraIssue({ key: "ACME-1" })] });
    const result = await trackerFor(one).fetchCandidates({
      projectKey,
      config: configWith({ atlassianProjectKey: "ACME" }),
      persistedIssues: [],
      signal: signal(),
    });
    expect(result.items.map((item) => item.id)).toEqual([atlassianIssueId(ACME_SITE, "10001")]);

    const two = createFakeRovo({
      sites: [
        { id: ACME_CLOUD_ID, url: `https://${ACME_SITE}`, name: "acme", scopes: ["read:jira-work"] },
        { id: "11111111-2222-4333-8444-555555555555", url: "https://acme-labs.atlassian.net", name: "acme labs", scopes: ["read:jira-work"] },
      ],
    });
    await expect(trackerFor(two).fetchCandidates({
      projectKey,
      config: configWith({ atlassianProjectKey: "ACME" }),
      persistedIssues: [],
      signal: signal(),
    })).rejects.toThrow(/Choose an Atlassian site/);
    expect(two.closed).toBe(two.opened);
  });

  it("marks links it could not read so the merge keeps earlier blockers", async () => {
    const rovo = createFakeRovo({
      issues: [
        jiraIssue({ key: "ACME-1", issuelinks: "not a list" }),
        jiraIssue({
          key: "ACME-2",
          issuelinks: [{ type: { inward: "is blocked by", outward: "blocks" }, inwardIssue: { id: "1" } }],
        }),
      ],
    });
    const result = await trackerFor(rovo).fetchCandidates({
      projectKey,
      config: configWith({ atlassianSite: ACME_SITE, atlassianProjectKey: "ACME" }),
      persistedIssues: [],
      signal: signal(),
    });
    expect(result.items.map((item) => item.relationsHydrated)).toEqual([false, false]);
  });

  it("names the missing tool and the v2 endpoint, and turns refusals into a reauthorize step", async () => {
    const missing = createFakeRovo({ tools: ROVO_TOOLS.filter((tool) => tool !== "searchJiraIssuesUsingJql") });
    await expect(trackerFor(missing).fetchCandidates({
      projectKey,
      config: configWith({ atlassianSite: ACME_SITE, atlassianProjectKey: "ACME" }),
      persistedIssues: [],
      signal: signal(),
    })).rejects.toThrow("does not offer searchJiraIssuesUsingJql. Connect it to https://mcp.atlassian.com/v2/mcp.");

    const refused = createFakeRovo({ failures: { searchJiraIssuesUsingJql: "401 Unauthorized: token expired" } });
    await expect(trackerFor(refused).fetchCandidates({
      projectKey,
      config: configWith({ atlassianSite: ACME_SITE, atlassianProjectKey: "ACME" }),
      persistedIssues: [],
      signal: signal(),
    })).rejects.toThrow("Reauthorize the Atlassian connection in Settings > MCP Connections.");
    expect(refused.closed).toBe(refused.opened);
  });

  it("re-reads issues by id with their site, and reports issues it could not read", async () => {
    const rovo = createFakeRovo({ issues: [jiraIssue({ key: "ACME-1" })] });
    const result = await trackerFor(rovo).fetchByIds({
      projectKey,
      ids: [atlassianIssueId(ACME_SITE, "10001"), atlassianIssueId(ACME_SITE, "ACME-404"), "linear:abc"],
      signal: signal(),
    });
    expect(result.items.map((item) => item.key)).toEqual(["ACME-1"]);
    expect(result.complete).toBe(false);
    expect(result.warnings).toHaveLength(1);
    expect(rovo.opened).toBe(1);
  });

  it("leaves another tracker's by-id read complete when Atlassian is not configured", async () => {
    // The composite hands IDs it cannot classify (Linear UUIDs) to every
    // adapter, so an unconfigured Atlassian adapter must not turn a read
    // with no Jira ID in it into a partial one.
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(fc.uuid(), { minLength: 1, maxLength: 4 }),
      fc.subarray(["ACME-1", "OPS-2"]),
      async (uuids, jiraKeys) => {
        const rovo = createFakeRovo({ connections: [] });
        let listed = 0;
        const provider = {
          ...rovo.provider,
          listConnections: async () => {
            listed += 1;
            return await rovo.provider.listConnections();
          },
        };
        const linear: FactoryTracker = {
          kind: "linear",
          fetchCandidates: async () => ({ items: [], complete: true, warnings: [] }),
          fetchByIds: async () => ({ items: [], complete: true, warnings: [] }),
          transitionState: async () => {},
          postComment: async () => {},
          applyLabel: async () => {},
        };
        const composite = createCompositeFactoryTracker({
          linear,
          atlassian: createAtlassianFactoryTracker(createFactoryAtlassianClient(provider)),
        });
        const result = await composite.fetchByIds({
          projectKey,
          ids: [...uuids, ...jiraKeys.map((key) => atlassianIssueId(ACME_SITE, key))],
          signal: signal(),
        });
        expect(result.complete).toBe(jiraKeys.length === 0);
        if (jiraKeys.length === 0) expect(listed).toBe(0);
        expect(rovo.opened).toBe(0);
      },
    ), { numRuns: 20 });
  });
});

describe("Jira writes", () => {
  const issueId = atlassianIssueId(ACME_SITE, "10001");
  const write = { projectKey, issueId, issueKey: "ACME-1", source: "atlassian" as const, signal: signal() };

  it("moves an issue with the transition Jira offers for the target status", async () => {
    const rovo = createFakeRovo({ issues: [jiraIssue({ key: "ACME-1" })] });
    const tracker = trackerFor(rovo);
    await tracker.transitionState({ ...write, nextState: "in_progress", reason: "dispatched" });
    expect(rovo.issues.get("ACME-1")?.status).toBe("In Progress");
    await tracker.transitionState({ ...write, nextState: "ready_for_owner_review", reason: "pr" });
    expect(rovo.issues.get("ACME-1")?.status).toBe("In Review");
    await tracker.transitionState({ ...write, nextState: "done", reason: "merged" });
    expect(rovo.issues.get("ACME-1")?.status).toBe("Done");
    const transitionCall = rovo.calls.find((call) => call.name === "transitionJiraIssue");
    expect(transitionCall?.args).toMatchObject({ cloudId: ACME_SITE, issueIdOrKey: "10001", transition: { id: expect.any(String) } });
  });

  it("falls back to the nearest status a plain workflow has, and is a no-op when already there", async () => {
    const plain = [
      { name: "To Do", category: "new" as const },
      { name: "In Progress", category: "indeterminate" as const },
      { name: "Done", category: "done" as const },
    ];
    const rovo = createFakeRovo({ issues: [jiraIssue({ key: "ACME-1" })], workflow: plain });
    const tracker = trackerFor(rovo);
    await tracker.transitionState({ ...write, nextState: "pending_ci", reason: "ci" });
    expect(rovo.issues.get("ACME-1")?.status).toBe("In Progress");
    const before = rovo.calls.filter((call) => call.name === "transitionJiraIssue").length;
    await tracker.transitionState({ ...write, nextState: "approved", reason: "approved" });
    expect(rovo.calls.filter((call) => call.name === "transitionJiraIssue")).toHaveLength(before);
    await expect(tracker.transitionState({ ...write, nextState: "canceled", reason: "dropped" }))
      .rejects.toThrow(/No Jira transition/);
    expect(rovo.closed).toBe(rovo.opened);
  });

  it("adds a label without dropping others, skips the edit when present, and links duplicates", async () => {
    const rovo = createFakeRovo({ issues: [jiraIssue({ key: "ACME-1", labels: ["triage"] }), jiraIssue({ key: "ACME-2" })] });
    const tracker = trackerFor(rovo);
    await tracker.applyLabel({ ...write, label: "agent ready" });
    expect(rovo.issues.get("ACME-1")?.labels).toEqual(["triage", "agent-ready"]);
    const edits = rovo.calls.filter((call) => call.name === "editJiraIssue").length;
    await tracker.applyLabel({ ...write, label: "agent-ready" });
    expect(rovo.calls.filter((call) => call.name === "editJiraIssue")).toHaveLength(edits);
    await tracker.applyLabel({ ...write, duplicateOf: atlassianIssueId(ACME_SITE, "10002") });
    expect(rovo.calls.find((call) => call.name === "createIssueLink")?.args).toMatchObject({
      inwardIssue: "10001",
      outwardIssue: "10002",
      type: "Duplicate",
    });
  });

  it("refuses to label an issue whose labels Jira did not return, rather than erasing them", async () => {
    const rovo = createFakeRovo({
      issues: [jiraIssue({ key: "ACME-1", labels: ["triage"] })],
      respond: (name) => (name === "getJiraIssue" ? { id: "10001", key: "ACME-1", fields: { summary: "x" } } : undefined),
    });
    await expect(trackerFor(rovo).applyLabel({ ...write, label: "agent-ready" })).rejects.toThrow(/labels/);
    expect(rovo.calls.filter((call) => call.name === "editJiraIssue")).toEqual([]);
    expect(rovo.issues.get("ACME-1")?.labels).toEqual(["triage"]);
  });

  // A write that fails may still have landed, so it is never replayed on
  // another connection: each write tool runs at most once per operation.
  it("never repeats a failed write on another connection", async () => {
    type WriteCase = { tool: string; run: (tracker: ReturnType<typeof trackerFor>) => Promise<unknown> };
    const cases: WriteCase[] = [
      { tool: "transitionJiraIssue", run: (tracker) => tracker.transitionState({ ...write, nextState: "in_progress", reason: "x" }) },
      { tool: "addCommentToJiraIssue", run: (tracker) => tracker.postComment({ ...write, body: "hello" }) },
      { tool: "editJiraIssue", run: (tracker) => tracker.applyLabel({ ...write, label: "agent-ready" }) },
      { tool: "createIssueLink", run: (tracker) => tracker.applyLabel({ ...write, duplicateOf: atlassianIssueId(ACME_SITE, "10002") }) },
    ];
    await fc.assert(fc.asyncProperty(
      fc.constantFrom(...cases),
      fc.integer({ min: 2, max: 3 }),
      async (writeCase, connectionCount) => {
        const rovo = createFakeRovo({
          connections: Array.from({ length: connectionCount }, (_, i) => atlassianConnection({ id: `atlassian-${i}` })),
          issues: [jiraIssue({ key: "ACME-1" }), jiraIssue({ key: "ACME-2" })],
          beforeCall: (name) => {
            if (name !== writeCase.tool) return;
            throw new Error("connection reset");
          },
        });
        await expect(writeCase.run(trackerFor(rovo))).rejects.toThrow();
        expect(rovo.calls.filter((call) => call.name === writeCase.tool)).toHaveLength(1);
        expect(rovo.closed).toBe(rovo.opened);
      },
    ), { numRuns: 12 });
  });

  it("posts markdown comments and refuses ids it did not issue", async () => {
    const rovo = createFakeRovo({ issues: [jiraIssue({ key: "ACME-1" })] });
    const tracker = trackerFor(rovo);
    await tracker.postComment({ ...write, body: "**Factory** picked this up." });
    expect(rovo.calls.find((call) => call.name === "addCommentToJiraIssue")?.args).toMatchObject({
      commentBody: "**Factory** picked this up.",
      contentFormat: "markdown",
    });
    await expect(tracker.postComment({ ...write, issueId: "atlassian:evil.example.com:ACME-1", body: "x" }))
      .rejects.toThrow(/not a Jira issue/);
  });
});

describe("Atlassian scope options", () => {
  it("lists sites, projects, and spaces, and serves repeats from memory", async () => {
    let now = 1_000;
    const rovo = createFakeRovo({ projects: [{ key: "OPS", name: "Ops" }, { key: "ACME", name: "Acme Web" }] });
    const client = createFactoryAtlassianClient(rovo.provider, { now: () => now });
    const sites = await client.readScopeOptions({ signal: signal() });
    expect(sites).toEqual({ sites: [{ id: ACME_CLOUD_ID, site: ACME_SITE, name: "acme" }] });
    const options = await client.readScopeOptions({ site: ACME_SITE, signal: signal() });
    expect(options.projects).toEqual([{ key: "ACME", name: "Acme Web" }, { key: "OPS", name: "Ops" }]);
    expect(options.confluenceSpaces).toEqual([{ key: "PRD", name: "Product" }]);
    const opened = rovo.opened;
    await client.readScopeOptions({ site: ACME_SITE, signal: signal() });
    expect(rovo.opened).toBe(opened);
    now += 6 * 60_000;
    await client.readScopeOptions({ site: ACME_SITE, signal: signal() });
    expect(rovo.opened).toBe(opened + 1);
  });

  it("returns nothing without a connection and does not cache failures", async () => {
    const none = createFakeRovo({ connections: [] });
    expect(await createFactoryAtlassianClient(none.provider).readScopeOptions({ signal: signal() })).toEqual({});
    expect(none.opened).toBe(0);

    const failing = createFakeRovo({ failures: { getAccessibleAtlassianResources: "boom" }, tools: ["getAccessibleAtlassianResources"] });
    const client = createFactoryAtlassianClient(failing.provider);
    expect(await client.readScopeOptions({ signal: signal() })).toEqual({});
    await client.readScopeOptions({ signal: signal() });
    expect(failing.opened).toBe(2);
  });

  it("finishes a shared load for every other caller when the first caller aborts", async () => {
    const first = new AbortController();
    const rovo = createFakeRovo({
      beforeCall: (name) => {
        if (name === "getAccessibleAtlassianResources") first.abort();
      },
    });
    const client = createFactoryAtlassianClient(rovo.provider);
    const [abandoned, waiting] = await Promise.all([
      client.readScopeOptions({ signal: first.signal }),
      client.readScopeOptions({ signal: signal() }),
    ]);
    expect(abandoned).toEqual({});
    expect(waiting).toEqual({ sites: [{ id: ACME_CLOUD_ID, site: ACME_SITE, name: "acme" }] });
    expect(rovo.opened).toBe(1);
  });
});

describe("Confluence PRD context", () => {
  it("reads repository pages, linked pages, and remote links as bounded, sanitized excerpts", async () => {
    const rovo = createFakeRovo({
      issues: [jiraIssue({ key: "ACME-1", remoteLinks: ["https://acme.atlassian.net/wiki/spaces/PRD/pages/333/Ops"] })],
      pages: {
        111: { title: "Export PRD", body: "# Goals\n<script>alert(1)</script>Ship CSV.\n```\ncode\n```" },
        222: { title: "Linked", body: "x".repeat(MAX_PRD_EXCERPT_CHARS * 2) },
        333: { title: "Remote", body: "From a remote link." },
      },
    });
    const client = createFactoryAtlassianClient(rovo.provider);
    const result = await client.readPrdContext({
      site: ACME_SITE,
      policyPages: ["111"],
      issue: {
        id: atlassianIssueId(ACME_SITE, "10001"),
        description: "See https://acme.atlassian.net/wiki/spaces/PRD/pages/222/Linked and https://evil.example.com/wiki/pages/999",
      },
      signal: signal(),
    });
    expect(result.warnings).toEqual([]);
    expect(result.excerpts.map((excerpt) => excerpt.pageId)).toEqual(["111", "222", "333"]);
    expect(result.excerpts[0]?.excerpt).toBe("# Goals\nShip CSV.\n'''\ncode\n'''");
    expect(result.excerpts[1]?.truncated).toBe(true);
    expect(result.excerpts[1]!.excerpt.length).toBeLessThanOrEqual(MAX_PRD_EXCERPT_CHARS + 4);
    expect(rovo.calls.filter((call) => call.name === "getConfluencePage").map((call) => call.args.pageId))
      .toEqual(["111", "222", "333"]);

    // The cache serves the same pages again without asking Confluence.
    await client.readPrdContext({ site: ACME_SITE, policyPages: ["111"], signal: signal() });
    expect(rovo.calls.filter((call) => call.name === "getConfluencePage")).toHaveLength(3);
  });

  // Each page appears once, however many ways it is named: a bare ID resolves
  // to the issue's site, so it can equal a URL of the same page.
  it("reads a page once when a bare ID and a URL name it", async () => {
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(fc.constantFrom("111", "222", "333"), { minLength: 1, maxLength: 3 }),
      fc.subarray(["111", "222", "333"], { minLength: 1 }),
      async (policyPages, linked) => {
        const rovo = createFakeRovo({
          pages: { 111: { title: "A", body: "a" }, 222: { title: "B", body: "b" }, 333: { title: "C", body: "c" } },
        });
        const result = await createFactoryAtlassianClient(rovo.provider).readPrdContext({
          site: ACME_SITE,
          policyPages,
          issue: {
            id: atlassianIssueId(ACME_SITE, "10001"),
            description: linked.map((id) => `https://${ACME_SITE}/wiki/spaces/PRD/pages/${id}/Page`).join(" "),
          },
          signal: signal(),
        });
        const pageIds = result.excerpts.map((excerpt) => excerpt.pageId);
        expect(pageIds).toEqual([...new Set(pageIds)]);
        expect(new Set(pageIds)).toEqual(new Set([...policyPages, ...linked]));
      },
    ), { numRuns: 20 });
  });

  it("opens no session when there is nothing to read", async () => {
    const rovo = createFakeRovo();
    const result = await createFactoryAtlassianClient(rovo.provider).readPrdContext({ site: ACME_SITE, signal: signal() });
    expect(result).toEqual({ excerpts: [], warnings: [] });
    expect(rovo.opened).toBe(0);
  });
});

