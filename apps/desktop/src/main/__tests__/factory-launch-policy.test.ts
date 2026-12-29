import { expect, it } from "vitest";
import { normalizeFactoryPrLateSteps, type FactoryProjectWorkflowAssignment } from "@pwragent/shared/factory-workflow";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";
import { factoryProjectWorkflowEdits, readFactoryWorkflowLibrary } from "../settings/factory-workflow-config";
import { operatorSetup } from "../agent-tools/factory-project-setup-validation";
import { automaticFixture } from "./helpers/factory-automatic-fixture";

it("keeps operator-selected skills and UX policy across save and refuses agent exemptions", () => {
  const { projectKey } = automaticFixture();
  const steps = normalizeFactoryPrLateSteps([]);
  const audit = steps.find(step => step.id === "investigate")!;
  audit.auditSkills = ["model", "simulate", "scale"];
  audit.uxReview = "off";
  const assignment: FactoryProjectWorkflowAssignment = { workflowId: "pr-late", override: { basedOnRevision: 2, steps } };
  expect(operatorSetup.safeParse({ projectKey, action: "save", expectedRevision: "rev", tracked: true, assignment }).success).toBe(true);
  expect(() => factoryProjectWorkflowEdits(undefined, projectKey, assignment)).toThrow(/operator/);
  const edits = factoryProjectWorkflowEdits(undefined, projectKey, assignment, true);
  const table = parseTomlTables(applyTomlEdits("", edits), "config.toml").factory;
  const library = readFactoryWorkflowLibrary(table);
  const saved = library.assignments[projectKey]?.override?.steps ?? [];
  expect(normalizeFactoryPrLateSteps(saved).find(step => step.id === "investigate")).toMatchObject({
    auditSkills: audit.auditSkills, uxReview: "off",
  });
});

it("excluding a different thread keeps the existing evidence key", () => {
  const { item, setup } = automaticFixture();
  const before = item().policyKey;
  setup.automation.excludedThreadRefs.push("other");
  expect(item().policyKey).toBe(before);
});
