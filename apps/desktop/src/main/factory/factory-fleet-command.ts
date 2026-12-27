import type { FactoryFleetOwner } from "@pwragent/owner-core/factory-fleet-owner";
import {
  MAX_FACTORY_FLEET_MANAGERS,
  type FactoryFleetCommand,
  type FactoryFleetCommandResult,
  type FactoryFleetEnrollment,
  type FactoryFleetEnrollmentInput,
  type FactoryFleetView,
} from "@pwragent/shared/factory-fleet";
import type { FactoryProjectSetupSnapshot, FactoryWorkflowLibrarySnapshot } from "@pwragent/shared/factory-workflow";
import {
  assertObject,
  readBoundedString,
  readBudgetUsd,
  readInstanceIds,
  readSetupGrants,
  validateFactoryFleetWorkflow,
  validateFactoryPeerConfigureRequest,
  validateFactoryPeerStatusRequest,
} from "./factory-federation-peer";

export interface FactoryFleetCommandDeps {
  fleet: Pick<FactoryFleetOwner, "configureHost" | "setEnrollment" | "setWorkflow" | "snapshot">;
  readFactory(): { enrollment?: FactoryFleetEnrollment; workflowLibrary?: FactoryWorkflowLibrarySnapshot };
  readSetup(projectKey: string): Promise<Pick<FactoryProjectSetupSnapshot, "assignment" | "automation" | "plan">>;
  /** The repositories of this machine's own Factory projects. */
  localRepositoryKeys(): Promise<string[]>;
  localInstanceId(): string | undefined;
  isContainedOutpost(instanceId: string): boolean;
}

export function validateFactoryFleetCommand(raw: unknown): FactoryFleetCommand {
  const record = assertObject(raw, "Factory fleet command");
  switch (record.action) {
    case "read":
      return { action: "read", repositoryKeys: validateFactoryPeerStatusRequest({ repositoryKeys: record.repositoryKeys }).repositoryKeys };
    case "set_workflow": {
      const input = assertObject(record.workflow, "Factory fleet workflow");
      const { repositoryKey, members, grants, dailyBudgetUsd } = validateFactoryFleetWorkflow({
        ...input, revision: 0, updatedAt: 0, updatedByInstanceId: "operator",
      });
      const expectedKey = readBoundedString(input.expectedKey, "expectedKey", 300, false);
      const forget = input.forget === undefined ? [] : readInstanceIds(input.forget, "forget");
      return {
        action: "set_workflow",
        workflow: {
          repositoryKey, members, grants, dailyBudgetUsd,
          ...(expectedKey ? { expectedKey } : {}),
          ...(forget.length ? { forget } : {}),
        },
      };
    }
    case "set_availability": {
      const request = validateFactoryPeerConfigureRequest({
        operation: "availability", expectedRevision: record.expectedRevision, plan: record.plan,
      });
      if (request.operation !== "availability") throw new Error("The availability plan is not valid.");
      return {
        action: "set_availability",
        instanceId: readBoundedString(record.instanceId, "instanceId", 200)!,
        expectedRevision: request.expectedRevision,
        plan: request.plan,
      };
    }
    case "enroll": {
      const input = assertObject(record.enrollment, "Factory enrollment");
      const costsFromProjectKey = readBoundedString(input.costsFromProjectKey, "costsFromProjectKey", 4096, false);
      return {
        action: "enroll",
        enrollment: {
          managers: readInstanceIds(input.managers, "managers", MAX_FACTORY_FLEET_MANAGERS),
          grants: readSetupGrants(input.grants),
          dailySpendUsd: readBudgetUsd(input.dailySpendUsd, "dailySpendUsd"),
          ...(costsFromProjectKey ? { costsFromProjectKey } : {}),
        },
      };
    }
    case "end_enrollment":
      return { action: "end_enrollment" };
    default:
      throw new Error("Unknown Factory fleet command.");
  }
}

function costSources(library: FactoryWorkflowLibrarySnapshot | undefined): FactoryFleetView["costSources"] {
  return Object.entries(library?.assignments ?? {})
    .filter(([, assignment]) => assignment.attestedPlanDigest)
    .map(([projectKey]) => ({ projectKey, label: projectKey.split(/[\\/]/).filter(Boolean).at(-1) ?? projectKey }));
}

/** Commands for the machines of a Factory project, from this machine's own operator only. */
export function createFactoryFleetCommands(deps: FactoryFleetCommandDeps) {
  async function read(repositoryKeys: readonly string[]): Promise<FactoryFleetView> {
    const snapshot = await deps.fleet.snapshot(repositoryKeys);
    const { enrollment, workflowLibrary } = deps.readFactory();
    return {
      ...snapshot,
      ...(enrollment
        ? {
          enrollment: {
            managers: enrollment.managers, grants: enrollment.grants, dailySpendUsd: enrollment.dailySpendUsd,
            ...(enrollment.costs ? { turnMaxUsd: enrollment.costs.turnMaxUsd } : {}),
          },
        }
        : {}),
      costSources: costSources(workflowLibrary),
    };
  }

  /** Copies what the operator already confirmed. A digest that no longer matches is not a confirmation. */
  async function confirmedCosts(projectKey: string): Promise<NonNullable<FactoryFleetEnrollment["costs"]>> {
    const { assignment, automation, plan } = await deps.readSetup(projectKey);
    const { turnMaxUsd, jevMaxUsd } = automation;
    if (!assignment.attestedPlanDigest || assignment.attestedPlanDigest !== plan.digest || turnMaxUsd === undefined) {
      throw new Error("The model costs of that project are not confirmed. Confirm them in its Factory setup first.");
    }
    return {
      planDigest: plan.digest, models: automation.models, turnMaxUsd,
      ...(automation.modelOptions ? { modelOptions: automation.modelOptions } : {}),
      ...(jevMaxUsd === undefined ? {} : { jevMaxUsd }),
    };
  }

  async function enroll(input: FactoryFleetEnrollmentInput): Promise<FactoryFleetCommandResult> {
    const localId = deps.localInstanceId();
    if (!localId) return { ok: false, detail: "This instance has no Federation identity yet." };
    if (deps.isContainedOutpost(localId)) return { ok: false, detail: "An isolated Outpost cannot join Factory projects." };
    if (input.managers.some((id) => deps.isContainedOutpost(id))) {
      return { ok: false, detail: "An isolated Outpost cannot manage Factory projects." };
    }
    const costs = input.costsFromProjectKey
      ? await confirmedCosts(input.costsFromProjectKey)
      : deps.readFactory().enrollment?.costs;
    if (costs && input.dailySpendUsd > 0 && input.dailySpendUsd < costs.turnMaxUsd) {
      return { ok: false, detail: `The daily limit must cover one automatic turn, which can cost $${costs.turnMaxUsd}.` };
    }
    await deps.fleet.setEnrollment({
      // This machine always manages itself.
      managers: input.managers.filter((id) => id !== localId),
      grants: input.grants,
      dailySpendUsd: input.dailySpendUsd,
      ...(costs ? { costs } : {}),
    }, await deps.localRepositoryKeys());
    return { ok: true };
  }

  return {
    read,
    async command(raw: unknown): Promise<FactoryFleetCommandResult> {
      const command = validateFactoryFleetCommand(raw);
      switch (command.action) {
        case "read":
          return { ok: true, fleet: await read(command.repositoryKeys) };
        case "set_workflow": {
          const { ok, detail, hosts } = await deps.fleet.setWorkflow(command.workflow);
          return { ok, hosts, ...(detail ? { detail } : {}) };
        }
        case "set_availability": {
          const answer = await deps.fleet.configureHost(command.instanceId, {
            operation: "availability", expectedRevision: command.expectedRevision, plan: command.plan,
          });
          return answer.ok ? { ok: true } : { ok: false, detail: answer.detail };
        }
        case "enroll":
          return await enroll(command.enrollment);
        case "end_enrollment":
          await deps.fleet.setEnrollment(null);
          return { ok: true };
      }
    },
  };
}
