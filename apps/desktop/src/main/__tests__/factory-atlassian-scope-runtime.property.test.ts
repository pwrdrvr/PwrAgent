import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";
import { parseFactoryPolicy, type ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import {
  createEmptyDeliveryLoopAttempts,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopTrackerAvailability,
} from "@pwragent/shared/factory-delivery-loop";
import {
  createFactoryDeliveryLoopRuntime,
  type FactoryDeliveryLoopRuntimeOptions,
} from "../factory/factory-delivery-loop-runtime";

const PROJECT_KEY = "directory:/example/aster";
const SOURCE = { ref: "refs/remotes/origin/main", commitOid: "b".repeat(40), found: true };
const PRD_URL = "https://acme.atlassian.net/wiki/spaces/ENG/pages/123456/Checkout+PRD";

type ScopeField = "atlassianSite" | "atlassianProjectKey" | "atlassianJql";
const SCOPE_FIELDS: readonly ScopeField[] = ["atlassianSite", "atlassianProjectKey", "atlassianJql"];

interface RepoScope {
  atlassianSite?: string;
  atlassianProjectKey?: string;
  atlassianJql?: string;
  confluenceSpace?: string;
  prdPages?: string[];
}

function createMemoryStore(seed: FactoryDeliveryLoopIssueInput[] = []): FactoryDeliveryLoopStore & {
  configs: Map<string, FactoryDeliveryLoopConfig>;
} {
  const configs = new Map<string, FactoryDeliveryLoopConfig>();
  const issues = new Map<string, FactoryDeliveryLoopIssueInput[]>([[PROJECT_KEY, seed]]);
  return {
    configs,
    readConfig: (projectKey) => configs.get(projectKey),
    updateConfig: (projectKey, update) => {
      const current = configs.get(projectKey);
      const config = update(current);
      if (config === current) return { config, changed: false };
      configs.set(projectKey, config);
      return { config, changed: true };
    },
    saveConfig: (config) => {
      configs.set(config.projectKey, config);
      return true;
    },
    listIssues: (projectKey) => issues.get(projectKey) ?? [],
    saveIssuesBatch: (projectKey, next) => {
      issues.set(projectKey, [...(issues.get(projectKey) ?? []), ...next]);
      return next.length;
    },
  };
}

function repoPolicy(scope: RepoScope): ParsedFactoryPolicy {
  const lines = ["---", "intake:"];
  if (scope.atlassianSite) lines.push(`  atlassian_site: ${scope.atlassianSite}`);
  if (scope.atlassianProjectKey) lines.push(`  atlassian_project: ${scope.atlassianProjectKey}`);
  if (scope.atlassianJql) lines.push(`  atlassian_jql: '${scope.atlassianJql}'`);
  if (scope.confluenceSpace) lines.push(`  confluence_space: ${scope.confluenceSpace}`);
  if (scope.prdPages) lines.push(`  atlassian_prd_pages: [${scope.prdPages.map((page) => `"${page}"`).join(", ")}]`);
  lines.push("  label: agent-ready", "---", "");
  return parseFactoryPolicy(lines.join("\n"), SOURCE);
}

function availability(atlassian: boolean): FactoryDeliveryLoopTrackerAvailability {
  return { local: true, github: true, linear: false, atlassian };
}

function createRuntime(options: {
  policy: () => ParsedFactoryPolicy;
  atlassian?: boolean;
  seed?: FactoryDeliveryLoopIssueInput[];
  syncProjectIssues?: FactoryDeliveryLoopRuntimeOptions["syncProjectIssues"];
}) {
  const store = createMemoryStore(options.seed);
  let clock = 1_790_000_000_000;
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    readRepoPolicy: async () => options.policy(),
    now: () => ++clock,
    ports: { dispatchTask: async () => undefined },
    ...(options.syncProjectIssues ? { syncProjectIssues: options.syncProjectIssues } : {}),
    ...(options.atlassian !== undefined
      ? { checkTrackerAvailability: async () => availability(options.atlassian!) }
      : {}),
  });
  return { store, runtime };
}

async function enrollLive(runtime: ReturnType<typeof createRuntime>["runtime"]) {
  await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
  await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" });
}

const repoScope: fc.Arbitrary<RepoScope> = fc.record(
  {
    atlassianSite: fc.constantFrom("acme.atlassian.net", "lab.atlassian.net"),
    atlassianProjectKey: fc.constantFrom("ACME", "OPS"),
    atlassianJql: fc.constantFrom("labels = factory", "component = Web"),
  },
  { requiredKeys: [] },
);

/** One operator scope edit: set or clear one field, or reset to repository defaults. */
type ScopeEdit =
  | { kind: "set"; field: ScopeField; value: string }
  | { kind: "clear"; field: ScopeField }
  | { kind: "reset" }
  | { kind: "unrelated"; command: FactoryDeliveryLoopCommand };

const fieldValue: Record<ScopeField, fc.Arbitrary<string>> = {
  atlassianSite: fc.constantFrom("acme.atlassian.net", "beta.atlassian.net"),
  atlassianProjectKey: fc.constantFrom("ACME", "BETA", "WEB2"),
  atlassianJql: fc.constantFrom("labels = factory", "priority = High"),
};

const scopeEdit: fc.Arbitrary<ScopeEdit> = fc.oneof(
  fc.constantFrom(...SCOPE_FIELDS).chain((field) => fieldValue[field].map<ScopeEdit>((value) => ({ kind: "set", field, value }))),
  fc.constantFrom(...SCOPE_FIELDS).map<ScopeEdit>((field) => ({ kind: "clear", field })),
  fc.constant<ScopeEdit>({ kind: "reset" }),
  fc.oneof(
    fc.integer({ min: 1, max: 9 }).map<ScopeEdit>((implement) => ({
      kind: "unrelated",
      command: { action: "update_caps", projectKey: PROJECT_KEY, caps: { perTick: { implement } } },
    })),
    fc.boolean().map<ScopeEdit>((enabled) => ({
      kind: "unrelated",
      command: { action: "set_preflight", projectKey: PROJECT_KEY, enabled },
    })),
  ),
);

function toCommand(edit: ScopeEdit): FactoryDeliveryLoopCommand {
  switch (edit.kind) {
    case "set":
      return { action: "set_atlassian_scope", projectKey: PROJECT_KEY, [edit.field]: edit.value };
    case "clear":
      return { action: "set_atlassian_scope", projectKey: PROJECT_KEY, [edit.field]: null };
    case "reset":
      return { action: "set_atlassian_scope", projectKey: PROJECT_KEY, usePolicyDefaults: true };
    case "unrelated":
      return edit.command;
  }
}

function jiraRow(key: string, site = "acme.atlassian.net"): FactoryDeliveryLoopIssueInput {
  return {
    id: `atlassian:${site}:${key}`,
    key,
    title: `Deliver ${key}`,
    source: "atlassian",
    state: "todo",
    labels: [],
    updatedAt: 1,
    blockedBy: [],
    preflightStatus: "none",
    attempts: createEmptyDeliveryLoopAttempts(),
  };
}

describe("set_atlassian_scope runtime command", () => {
  it("agrees with the stored-override model and never leaves Live or enrollment", async () => {
    await fc.assert(fc.asyncProperty(
      repoScope,
      fc.array(scopeEdit, { minLength: 1, maxLength: 8 }),
      async (repo, edits) => {
        const policy = repoPolicy(repo);
        const { store, runtime } = createRuntime({ policy: () => policy });
        await enrollLive(runtime);
        // Model: the profile stores a field only after an explicit edit; null is a stored clear.
        const stored = new Map<ScopeField, string | null>();
        for (const edit of edits) {
          if (edit.kind === "set") stored.set(edit.field, edit.value);
          if (edit.kind === "clear") stored.set(edit.field, null);
          if (edit.kind === "reset") stored.clear();
          const result = await runtime.command(toCommand(edit));
          expect(result.config).toMatchObject({ enrolled: true, mode: "live" });

          const persisted = store.configs.get(PROJECT_KEY);
          const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
          for (const field of SCOPE_FIELDS) {
            expect(persisted?.[field]).toBe(stored.has(field) ? stored.get(field) : undefined);
            const effective = stored.has(field) ? stored.get(field) : repo[field];
            expect(snapshot.config[field]).toBe(effective);
            if (edit.kind !== "unrelated") expect(result.config[field]).toBe(effective);
          }
          const repoDeclares = SCOPE_FIELDS.some((field) => repo[field] !== undefined);
          expect(snapshot.configSources?.atlassianScope).toBe(
            stored.size > 0 ? "profile" : repoDeclares ? "repo" : undefined,
          );
          expect(snapshot.configSources?.atlassianScopeOverridesPolicy).toBe(
            stored.size > 0 && repoDeclares ? true : undefined,
          );
        }
      },
    ), { numRuns: 40 });
  });

  it("rejects malformed scope values without changing the stored config", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom<Record<string, unknown>>(
        { atlassianSite: "https://evil.example/phish" },
        { atlassianSite: 42 },
        { atlassianProjectKey: "acme project" },
        { atlassianProjectKey: "1ACME" },
        { atlassianJql: "project = ACME ORDER BY created" },
        { atlassianJql: "(unbalanced" },
        {},
        { usePolicyDefaults: true, atlassianProjectKey: "ACME" },
      ),
      async (fields) => {
        const { store, runtime } = createRuntime({ policy: () => repoPolicy({ atlassianProjectKey: "ACME" }) });
        await enrollLive(runtime);
        await runtime.command({ action: "set_atlassian_scope", projectKey: PROJECT_KEY, atlassianProjectKey: "OPS" });
        const before = structuredClone(store.configs.get(PROJECT_KEY));
        await expect(runtime.command({
          action: "set_atlassian_scope",
          projectKey: PROJECT_KEY,
          ...fields,
        } as unknown as FactoryDeliveryLoopCommand)).rejects.toThrow();
        expect(store.configs.get(PROJECT_KEY)).toEqual(before);
      },
    ), { numRuns: 8 });
  });

  it("treats a blank JQL filter as a clear", async () => {
    const { store, runtime } = createRuntime({ policy: () => repoPolicy({ atlassianJql: "labels = factory" }) });
    await enrollLive(runtime);
    const result = await runtime.command({ action: "set_atlassian_scope", projectKey: PROJECT_KEY, atlassianJql: "   " });
    expect(store.configs.get(PROJECT_KEY)?.atlassianJql).toBeNull();
    expect(result.config).toMatchObject({ mode: "live", atlassianJql: null });
  });
});

describe("Atlassian snapshot visibility", () => {
  const policyWithPrd = () => repoPolicy({
    atlassianSite: "acme.atlassian.net",
    atlassianProjectKey: "ACME",
    confluenceSpace: "ENG",
    prdPages: [PRD_URL],
  });

  it("emits Atlassian fields only when this machine has an Atlassian connection", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom<boolean | undefined>(true, false, undefined),
      async (atlassian) => {
        const { runtime } = createRuntime({ policy: policyWithPrd, ...(atlassian !== undefined ? { atlassian } : {}) });
        await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
        const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
        if (atlassian === true) {
          expect(snapshot.atlassianConnected).toBe(true);
          expect(snapshot.atlassianPrdScope).toEqual({ confluenceSpace: "ENG", prdPages: [PRD_URL] });
        } else {
          expect(snapshot).not.toHaveProperty("atlassianConnected");
          expect(snapshot).not.toHaveProperty("atlassianPrdScope");
          expect(snapshot).not.toHaveProperty("atlassianIssueCounts");
          expect(snapshot).not.toHaveProperty("atlassianReadFailed");
        }
      },
    ), { numRuns: 6 });
  });

  it("hides persisted Jira rows outside the configured Jira project", async () => {
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(fc.constantFrom("ACME-1", "ACME-2", "OPS-3", "ACMEX-4", "acme-5"), { minLength: 1 }),
      fc.constantFrom<string | null>("ACME", "OPS", null),
      async (keys, projectKey) => {
        const { runtime } = createRuntime({
          policy: () => repoPolicy({ atlassianSite: "acme.atlassian.net" }),
          atlassian: true,
          seed: keys.map((key) => jiraRow(key)),
        });
        await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
        await runtime.command({ action: "set_atlassian_scope", projectKey: PROJECT_KEY, atlassianProjectKey: projectKey });
        const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
        const shown = snapshot.issues.filter((issue) => issue.source === "atlassian").map((issue) => issue.key).sort();
        const expected = projectKey === null
          ? []
          : keys.filter((key) => key.toUpperCase().startsWith(`${projectKey}-`)).sort();
        expect(shown).toEqual(expected);
      },
    ), { numRuns: 30 });
  });

  it("hides persisted Jira rows and never dispatches them once the connection is gone", async () => {
    // Regression: rows saved while the connection existed kept rendering (and
    // stayed dispatchable) after the operator removed it.
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(fc.constantFrom("ACME-1", "ACME-2", "ACME-3"), { minLength: 1 }),
      fc.constantFrom<boolean | undefined>(true, false, undefined),
      async (keys, atlassian) => {
        const { runtime } = createRuntime({
          policy: () => repoPolicy({ atlassianSite: "acme.atlassian.net", atlassianProjectKey: "ACME" }),
          ...(atlassian !== undefined ? { atlassian } : {}),
          seed: keys.map((key) => jiraRow(key)),
        });
        await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
        const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
        const tick = await runtime.command({ action: "evaluate_tick", projectKey: PROJECT_KEY, dryRunOverride: true });
        const shown = snapshot.issues.filter((issue) => issue.source === "atlassian").map((issue) => issue.key);
        const ready = (snapshot.readyFrontIds ?? []).filter((id) => id.startsWith("atlassian:"));
        const planned = (tick.lastTick?.actions ?? []).filter((action) => action.issueId.startsWith("atlassian:"));
        if (atlassian === true) {
          // Control: the same rows show and plan work on a configured machine.
          expect(shown.sort()).toEqual([...keys].sort());
          expect(planned.length).toBeGreaterThan(0);
        } else {
          expect(shown).toEqual([]);
          expect(ready).toEqual([]);
          expect(planned).toEqual([]);
        }
      },
    ), { numRuns: 9 });
  });
});

describe("Jira dispatch scope after a sync", () => {
  const SITES = ["acme.atlassian.net", "old.atlassian.net"] as const;
  const row = fc.record({
    number: fc.integer({ min: 1, max: 9 }),
    site: fc.constantFrom(...SITES),
    fetched: fc.boolean(),
    unhydrated: fc.boolean(),
  });

  it("dispatches only Jira issues this read returned for the configured site, with every link read", async () => {
    // Regression: retained rows outside a JQL filter or from a previous site,
    // and fetched rows whose blockers were not fully read, stayed dispatchable.
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(row, { selector: (entry) => `${entry.site}:${entry.number}`, minLength: 1, maxLength: 8 }),
      fc.constantFrom<string | undefined>(undefined, "labels = factory"),
      async (rows, jql) => {
        const issues = rows.map((entry) => jiraRow(`ACME-${entry.number}`, entry.site));
        const fetched = rows.filter((entry) => entry.fetched && entry.site === "acme.atlassian.net");
        const fetchedIds = new Set(fetched.map((entry) => `atlassian:${entry.site}:ACME-${entry.number}`));
        const unhydratedIds = new Set(fetched
          .filter((entry) => entry.unhydrated)
          .map((entry) => `atlassian:${entry.site}:ACME-${entry.number}`));
        const { runtime } = createRuntime({
          policy: () => repoPolicy({
            atlassianSite: "acme.atlassian.net",
            atlassianProjectKey: "ACME",
            ...(jql ? { atlassianJql: jql } : {}),
          }),
          atlassian: true,
          seed: issues,
          syncProjectIssues: async () => ({
            issues,
            warnings: [],
            fetchedAtlassianIssueIds: fetchedIds,
            ...(unhydratedIds.size > 0 ? { unhydratedAtlassianIssueIds: unhydratedIds } : {}),
          }),
        });
        await enrollLive(runtime);
        await runtime.command({ action: "update_caps", projectKey: PROJECT_KEY, caps: { perTick: { implement: 20 }, wip: { implement: 20 } } });
        const tick = await runtime.command({ action: "evaluate_tick", projectKey: PROJECT_KEY, dryRunOverride: true });
        const jiraActions = (tick.lastTick?.actions ?? []).filter((action) => action.issueId.startsWith("atlassian:"));
        const planned = new Set(jiraActions.map((action) => action.issueId));
        const dispatched = jiraActions.filter((action) => action.action.startsWith("dispatch_"));
        for (const { issueId: id } of dispatched) {
          expect(fetchedIds.has(id)).toBe(true);
          expect(unhydratedIds.has(id)).toBe(false);
        }
        // Control: every fetched, fully linked issue is still planned.
        for (const id of fetchedIds) {
          if (!unhydratedIds.has(id)) expect(planned.has(id)).toBe(true);
        }
      },
    ), { numRuns: 40 });
  });
});

describe("Jira scope across ticks (model-based)", () => {
  // Every Jira row a tick may see: two projects on two sites.
  const ROWS = ["ACME-1", "ACME-2", "OPS-3"].flatMap((key) => (
    ["acme.atlassian.net", "lab.atlassian.net"].map((site) => ({ key, site, id: `atlassian:${site}:${key}` }))
  ));
  const REPO: RepoScope = { atlassianSite: "acme.atlassian.net", atlassianProjectKey: "ACME" };

  type Step =
    | { kind: "edit"; edit: ScopeEdit }
    | { kind: "connection"; connected: boolean }
    | { kind: "tick"; fetched: number[]; unhydrated: number[]; fails: boolean };

  const rowIndex = fc.integer({ min: 0, max: ROWS.length - 1 });
  const step: fc.Arbitrary<Step> = fc.oneof(
    scopeEdit
      .filter((edit) => edit.kind !== "unrelated")
      .map<Step>((edit) => ({ kind: "edit", edit })),
    fc.boolean().map<Step>((connected) => ({ kind: "connection", connected })),
    fc.record({
      fetched: fc.uniqueArray(rowIndex, { maxLength: ROWS.length }),
      unhydrated: fc.uniqueArray(rowIndex, { maxLength: 2 }),
      fails: fc.boolean(),
    }).map<Step>((read) => ({ kind: "tick", ...read })),
  );

  it("dispatches and shows a Jira row only while it is connected, read, fully linked, and in the current scope", async () => {
    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 10 }), async (steps) => {
      let connected = true;
      let read: Extract<Step, { kind: "tick" }> = { kind: "tick", fetched: [], unhydrated: [], fails: false };
      const store = createMemoryStore(ROWS.map((row) => jiraRow(row.key, row.site)));
      let clock = 1_790_000_000_000;
      const policy = repoPolicy(REPO);
      const runtime = createFactoryDeliveryLoopRuntime({
        store,
        leaseHeld: () => true,
        readRepoPolicy: async () => policy,
        now: () => ++clock,
        ports: { dispatchTask: async () => undefined },
        checkTrackerAvailability: async () => availability(connected),
        syncProjectIssues: async ({ persistedIssues }) => {
          if (read.fails) throw new Error("Jira read failed");
          const ids = (indexes: number[]) => new Set(indexes.map((index) => ROWS[index]!.id));
          return {
            issues: [...persistedIssues],
            warnings: [],
            fetchedAtlassianIssueIds: ids(read.fetched),
            ...(read.unhydrated.length > 0 ? { unhydratedAtlassianIssueIds: ids(read.unhydrated) } : {}),
          };
        },
      });
      await enrollLive(runtime);
      await runtime.command({ action: "update_caps", projectKey: PROJECT_KEY, caps: { perTick: { implement: 20 }, wip: { implement: 20 } } });
      // Model: the effective scope is the stored override, else the repository's.
      const stored = new Map<ScopeField, string | null>();
      const effective = (field: ScopeField) => (stored.has(field) ? stored.get(field) : REPO[field]) ?? null;
      const inScope = (row: (typeof ROWS)[number]) => {
        const project = effective("atlassianProjectKey");
        const site = effective("atlassianSite");
        return project !== null && row.key.startsWith(`${project}-`) && (site === null || row.site === site);
      };

      for (const current of steps) {
        if (current.kind === "edit") {
          const { edit } = current;
          if (edit.kind === "set") stored.set(edit.field, edit.value);
          if (edit.kind === "clear") stored.set(edit.field, null);
          if (edit.kind === "reset") stored.clear();
          await runtime.command(toCommand(edit));
          continue;
        }
        if (current.kind === "connection") {
          connected = current.connected;
          continue;
        }
        read = current;
        let planned: string[] = [];
        try {
          const tick = await runtime.command({ action: "evaluate_tick", projectKey: PROJECT_KEY, dryRunOverride: true });
          planned = (tick.lastTick?.actions ?? [])
            .filter((action) => action.issueId.startsWith("atlassian:") && action.action.startsWith("dispatch_"))
            .map((action) => action.issueId);
        } catch (error) {
          expect(read.fails, String(error)).toBe(true);
        }
        const fetched = new Set(read.fetched.map((index) => ROWS[index]!.id));
        const unhydrated = new Set(read.unhydrated.map((index) => ROWS[index]!.id));
        const allowed = new Set(ROWS
          .filter((row) => connected && !read.fails && fetched.has(row.id) && !unhydrated.has(row.id) && inScope(row))
          .map((row) => row.id));
        expect(planned.filter((id) => !allowed.has(id))).toEqual([]);
        // Control: every allowed row is planned, so the filter is not vacuous.
        expect([...allowed].filter((id) => !planned.includes(id))).toEqual([]);

        const snapshot = await runtime.command({ action: "snapshot", projectKey: PROJECT_KEY });
        const shown = snapshot.issues.filter((issue) => issue.source === "atlassian").map((issue) => issue.id).sort();
        const visible = ROWS.filter((row) => connected && inScope(row)).map((row) => row.id).sort();
        expect(shown).toEqual(visible);
      }
    }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });
});
