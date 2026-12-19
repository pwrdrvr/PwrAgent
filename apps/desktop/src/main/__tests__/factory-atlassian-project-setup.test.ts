import { setupOwner } from "./helpers/factory-setup";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";
import { parseFactoryPolicy, type ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import {
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopConfig,
} from "@pwragent/shared/factory-delivery-loop";
import { configureFactoryProjectWorkflowSchema } from "../agent-tools/factory-project-setup-validation";
import {
  handleFactoryProjectSetup,
  type FactoryProjectSetupPorts,
} from "../factory/factory-agent-tools-service";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";
import { findJiraSearchTool } from "../factory/factory-tracker-atlassian";

const PROJECT_KEY = "directory:/example/acme";
const SOURCE = { ref: "refs/remotes/origin/main", commitOid: "c".repeat(40), found: true };
type Discovery = ReturnType<FactoryProjectSetupPorts["linearDiscovery"]>;

function policy(lines: string[] = []): ParsedFactoryPolicy {
  return parseFactoryPolicy(["---", "intake:", ...lines, "---", ""].join("\n"), SOURCE);
}

const ATLASSIAN_POLICY = ["  atlassian_site: acme.atlassian.net", "  atlassian_project: ACME", "  atlassian_jql: labels = factory"];

function ports(input: {
  policy?: ParsedFactoryPolicy;
  config?: FactoryDeliveryLoopConfig;
  atlassianDiscovery?: Discovery;
  setAtlassianScope?: FactoryProjectSetupPorts["setAtlassianScope"];
} = {}): FactoryProjectSetupPorts {
  return {
    ...setupOwner(),
    readRegisteredPolicy: async () => input.policy ?? policy(),
    readLibrary: () => ({ workflows: [], snippets: [], assignments: {} }),
    saveAssignment: async () => ({ workflows: [], snippets: [], assignments: {} }),
    listSkills: async () => [],
    readLoopConfig: () => input.config,
    enroll: async ({ projectKey }) => defaultFactoryDeliveryLoopConfig(projectKey),
    linearDiscovery: () => "missing",
    ...(input.atlassianDiscovery ? { atlassianDiscovery: () => input.atlassianDiscovery! } : {}),
    ...(input.setAtlassianScope ? { setAtlassianScope: input.setAtlassianScope } : {}),
  };
}

async function readSetup(setupPorts: FactoryProjectSetupPorts) {
  const response = await handleFactoryProjectSetup(setupPorts, {
    operation: "read_factory_project_setup",
    context: {},
    args: { projectKey: PROJECT_KEY },
  });
  if (!response.ok) throw new Error(response.error.message);
  return response.data as {
    deliveryLoop: { enabledTrackers: string[] };
    tracker: { providers: string[]; readySources: string[]; provider: string };
    trackers: {
      enabled: string[];
      readySources: string[];
      atlassian?: { enabled: boolean; discovery: string; site?: string; projectKey?: string; jql?: string; ready: boolean };
    };
  };
}

async function configure(setupPorts: FactoryProjectSetupPorts, args: Record<string, unknown>) {
  return await handleFactoryProjectSetup(setupPorts, {
    operation: "configure_factory_project_workflow",
    context: {},
    args: { projectKey: PROJECT_KEY, action: "set_atlassian_scope", ...args } as never,
  });
}

describe("read_factory_project_setup Atlassian tracker", () => {
  it.each([undefined, "missing"] as const)(
    "leaves Jira out of every tracker field when the connection is %s",
    async (discovery) => {
      // The repository names a Jira scope, but this machine has no Atlassian
      // connection: the agent sees the repo policy and no Jira tracker.
      const data = await readSetup(ports({
        policy: policy(ATLASSIAN_POLICY),
        ...(discovery ? { atlassianDiscovery: discovery } : {}),
      }));
      expect(data.trackers.atlassian).toBeUndefined();
      expect(data.trackers.enabled).not.toContain("atlassian");
      expect(data.tracker.providers).not.toContain("atlassian");
      expect(data.deliveryLoop.enabledTrackers).not.toContain("atlassian");
      expect(JSON.stringify({ tracker: data.tracker, trackers: data.trackers })).not.toContain("atlassian");
    },
  );

  it("reports a ready Jira scope from the repository policy", async () => {
    const data = await readSetup(ports({ policy: policy(ATLASSIAN_POLICY), atlassianDiscovery: "ready" }));
    expect(data.trackers.atlassian).toEqual({
      enabled: true,
      discovery: "ready",
      site: "acme.atlassian.net",
      projectKey: "ACME",
      jql: "labels = factory",
      ready: true,
    });
    expect(data.trackers.readySources).toContain("atlassian");
  });

  it("is not ready until the connection is verified and a site and project are set", async () => {
    const untested = await readSetup(ports({ policy: policy(ATLASSIAN_POLICY), atlassianDiscovery: "untested" }));
    expect(untested.trackers.atlassian).toMatchObject({ enabled: true, discovery: "untested", ready: false });
    expect(untested.trackers.readySources).not.toContain("atlassian");

    const cleared = await readSetup(ports({
      policy: policy(ATLASSIAN_POLICY),
      config: { ...defaultFactoryDeliveryLoopConfig(PROJECT_KEY), atlassianProjectKey: null },
      atlassianDiscovery: "ready",
    }));
    expect(cleared.trackers.atlassian).toMatchObject({ site: "acme.atlassian.net", ready: false });
    expect(cleared.trackers.atlassian?.projectKey).toBeUndefined();
  });

  it("prefers the local scope over the repository's", async () => {
    const data = await readSetup(ports({
      policy: policy(ATLASSIAN_POLICY),
      config: { ...defaultFactoryDeliveryLoopConfig(PROJECT_KEY), atlassianProjectKey: "OPS", atlassianJql: null },
      atlassianDiscovery: "ready",
    }));
    expect(data.trackers.atlassian).toMatchObject({ projectKey: "OPS", ready: true });
    expect(data.trackers.atlassian?.jql).toBeUndefined();
  });
});

describe("configure_factory_project_workflow set_atlassian_scope", () => {
  it("refuses without an Atlassian connection, before touching the loop", async () => {
    const setAtlassianScope = vi.fn(async () => defaultFactoryDeliveryLoopConfig(PROJECT_KEY));
    for (const setupPorts of [
      ports({ setAtlassianScope }),
      ports({ setAtlassianScope, atlassianDiscovery: "missing" }),
      ports({ atlassianDiscovery: "ready" }),
    ]) {
      const result = await configure(setupPorts, { atlassianProjectKey: "ACME" });
      expect(result).toMatchObject({ ok: false, error: { code: "provider_unavailable" } });
    }
    expect(setAtlassianScope).not.toHaveBeenCalled();
  });

  it.each([
    [{}],
    [{ atlassianSite: "evil.example.com" }],
    [{ atlassianProjectKey: "acme project" }],
    [{ atlassianJql: "project = X ORDER BY created" }],
    [{ atlassianJql: "labels = factory) OR (1 = 1" }],
  ])("rejects %j before the loop", async (args) => {
    const setAtlassianScope = vi.fn(async () => defaultFactoryDeliveryLoopConfig(PROJECT_KEY));
    const result = await configure(ports({ setAtlassianScope, atlassianDiscovery: "ready" }), args);
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    expect(setAtlassianScope).not.toHaveBeenCalled();
  });

  it("keeps a live loop live and enrolled through the real runtime", async () => {
    const { runtime } = createRuntime();
    await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
    await runtime.command({ action: "set_mode", projectKey: PROJECT_KEY, mode: "live" });
    const setupPorts = ports({
      atlassianDiscovery: "ready",
      setAtlassianScope: async (args) => (await runtime.command(args)).config,
    });
    const result = await configure(setupPorts, { atlassianSite: "https://acme.atlassian.net/", atlassianProjectKey: "acme" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const deliveryLoop = (result.data as { deliveryLoop: FactoryDeliveryLoopConfig }).deliveryLoop;
    expect(deliveryLoop).toMatchObject({
      mode: "live",
      enrolled: true,
      atlassianSite: "acme.atlassian.net",
      atlassianProjectKey: "ACME",
    });
  });

  it("accepts exactly the scope edits the runtime accepts", async () => {
    // Oracle: the delivery-loop runtime's own command parser. The agent-tool
    // schema must neither reject an edit the runtime takes nor pass one the
    // runtime refuses (which would surface as an internal error).
    const text = fc.oneof(
      fc.constantFrom(
        "acme.atlassian.net", "https://acme.atlassian.net/", "http://acme.atlassian.net", "ACME.jira.com",
        "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b", "evil.example.com", "ACME", "acme", "A1_B", "1ACME",
        "labels = factory", "  ", "", "project = X order by created", "(labels = a", "summary ~ \"x\\\"\"",
        "x".repeat(1_001), ` ${"y".repeat(999)} `,
      ),
      fc.string({ maxLength: 40 }),
    );
    const field = fc.option(fc.option(text, { nil: null }), { nil: undefined });
    const { runtime } = createRuntime();
    await runtime.command({ action: "enroll", projectKey: PROJECT_KEY });
    const agree = async (fields: Record<string, string | null | undefined>) => {
      const args = {
        projectKey: PROJECT_KEY,
        action: "set_atlassian_scope" as const,
        ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
      };
      const schemaAccepts = configureFactoryProjectWorkflowSchema.safeParse(args).success;
      const runtimeAccepts = await runtime.command(args).then(() => true, () => false);
      expect({ fields, schemaAccepts }).toEqual({ fields, schemaAccepts: runtimeAccepts });
    };
    // Counterexamples kept as examples: lengths are measured after trimming.
    await agree({ atlassianJql: ` ${"y".repeat(999)} ` });
    await agree({ atlassianJql: "x".repeat(1_001) });
    await agree({ atlassianSite: ` ${"a".repeat(60)}.atlassian.net${" ".repeat(200)}` });
    await agree({ atlassianProjectKey: ` ACME${" ".repeat(80)}` });
    await agree({ atlassianJql: "  " });
    await fc.assert(
      fc.asyncProperty(field, field, field, async (atlassianSite, atlassianProjectKey, atlassianJql) => {
        await agree({ atlassianSite, atlassianProjectKey, atlassianJql });
      }),
      { numRuns: 100 },
    );
  });
});

describe("Atlassian discovery tool match", () => {
  it("finds Jira search under a gateway prefix and nothing else", () => {
    expect(findJiraSearchTool(["getJiraIssue", "searchJiraIssuesUsingJql"])).toBe("searchJiraIssuesUsingJql");
    expect(findJiraSearchTool(["atlassian_searchjiraissuesusingjql"])).toBe("atlassian_searchjiraissuesusingjql");
    expect(findJiraSearchTool(["getJiraIssue", "searchConfluenceUsingCql"])).toBeUndefined();
    expect(findJiraSearchTool(["xsearchJiraIssuesUsingJql"])).toBeUndefined();
  });
});

function createRuntime() {
  const configs = new Map<string, FactoryDeliveryLoopConfig>();
  const store: FactoryDeliveryLoopStore = {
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
    listIssues: () => [],
    saveIssuesBatch: (_projectKey, next) => next.length,
  };
  let clock = 1_790_000_000_000;
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    readRepoPolicy: async () => policy(),
    now: () => ++clock,
    ports: { dispatchTask: async () => undefined },
    checkTrackerAvailability: async () => ({ local: true, github: false, linear: false, atlassian: true }),
  });
  return { runtime };
}
