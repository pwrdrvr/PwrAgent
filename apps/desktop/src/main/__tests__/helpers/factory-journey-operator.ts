import { createSetupProposalService } from "@pwragent/owner-core/setup-proposal-service";
import {
  BUILTIN_PR_LATE_WORKFLOW_ID, FACTORY_PR_LATE_SKILLS, resolveFactoryProjectAutomation, type FactoryProjectAutomation,
} from "@pwragent/shared/factory-workflow";
import type {
  FactorySetupGrant, FactorySetupPreferences, FactorySpendingApproval, SetupProposal,
} from "@pwragent/shared/setup-proposal";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { operatorProjectSetup } from "../../factory/factory-project-setup";
import { createFactorySetupReconciler } from "../../factory/factory-setup-reconciliation";
import type { StateDb } from "../../state/state-db";
import { journeySetup } from "./factory-journey-project";
import { caller, fixture } from "./setup-proposal-fixture";

/** The reported machine: a named Jev account, no coding models, no confirmed costs and a $0 budget. */
export const reportedSettings = (projectKey: string) => `
[models.decision]
jev_api_key_id = "ak_jevfirst"
jev_model = "jev-1.14"

[[api_keys.keys]]
id = "ak_jevfirst"
provider = "typesafe"
name = "Fixture"
fingerprint = "fixture"
value_sha256_prefix = "abcdef12"
allowed_features = ["decision_jev"]
created_at = "2026-01-01"
updated_at = "2026-01-01"

[[factory.projects]]
project_key = ${JSON.stringify(projectKey)}
tracked = true
workflow = "pr-early"
automation_mode = "observe"
automation_paused = false
excluded_thread_refs = []
repair_authority = "ask"
merge_authority = "observe"
automation_spend_usd = 0
`;

/** Settings change only through the two operator paths: an approved proposal or Factory project setup. */
export function journeyOperator(
  root: string, projectKey: string, base: string, topics: string[], db: StateDb, toml = reportedSettings(projectKey),
) {
  const setup = journeySetup(root, projectKey, base, topics, db, toml);
  const { owner } = setup;
  const engine = createFactorySetupReconciler({
    readRegisteredPolicy: async key => ({
      ...await owner.readRegisteredPolicy(key), directory: projectKey.slice("directory:".length),
      origin: { host: "github.com", owner: "sample", repo: "orchard" },
    }),
    environment: async (key, origin) => ({
      ...await owner.environment(key, origin), githubEnabled: true, recoveryEnabled: true,
      repositoryKey: "github.com/sample/orchard", jevModel: setup.decision()?.model,
    }),
    head: async () => base,
    skills: async () => [...FACTORY_PR_LATE_SKILLS],
    async save({ assignment, revision, grants, decisionRevision, preserveTracking }) {
      await setup.settings().write({ factory: { projectWorkflow: { projectKey, assignment } } }, ["factory"], {
        expectedFactoryRevision: revision, operatorGrants: grants, expectedDecisionRevision: decisionRevision,
        operatorTracking: preserveTracking,
      });
    },
  });
  const connect = (database: StateDb) => createSetupProposalService({
    ...fixture(new SetupProposalStore(database)).ports, plan: engine.plan, apply: engine.apply,
    origin: (ref, key) => ref.threadId === caller.threadId && key === projectKey ? { title: "Origin" } : undefined,
  });
  let proposals = connect(db);
  let turn = 0;
  return {
    setup,
    reopen(database: StateDb) {
      setup.reopen(database);
      proposals = connect(database);
    },
    propose: (preferences?: FactorySetupPreferences) =>
      proposals.requester.request({ ...caller, turnId: "turn-" + ++turn }, projectKey, preferences),
    status: (id: string) => proposals.requester.status(caller, id),
    refresh: (p: SetupProposal) => proposals.operator.decide({ action: "refresh", id: p.id, version: p.version }),
    approve: (p: SetupProposal, grants: FactorySetupGrant[], spending?: FactorySpendingApproval) =>
      proposals.operator.decide({ action: "approve", id: p.id, version: p.version, grants, ...(spending ? { spending } : {}) }),
    /** Factory project setup: preview the verified plan, then save it with the operator's changes. */
    async configure(patch: Partial<FactoryProjectAutomation>, reattestCosts = false) {
      const current = await setup.read();
      const automation = { ...resolveFactoryProjectAutomation(current.assignment), ...patch };
      const request = {
        projectKey, expectedRevision: current.revision, assignment: { ...current.assignment, automation }, tracked: true, reattestCosts,
      };
      const preview = await operatorProjectSetup(owner, { ...request, action: "preview" });
      return operatorProjectSetup(owner, { ...request, expectedPlanDigest: preview.plan.digest, action: "save" });
    },
  };
}

/** The missing inputs, entered by the operator. This grants no automatic work. */
export const missingInputs = {
  spendUsd: 10, turnMaxUsd: 0.5, jevMaxUsd: 0.02,
  models: { investigation: "gpt-6.1-terra", review: "gpt-6.1-terra", repair: "gpt-6.1-terra", decision: "jev-1.14" },
} satisfies Partial<FactoryProjectAutomation>;

export const reportedApproval: FactorySetupGrant[] = ["pr_late", "route_jev", "open_ready_pr", "repair_push"];
export const prLate = BUILTIN_PR_LATE_WORKFLOW_ID;
