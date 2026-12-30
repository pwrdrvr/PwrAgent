import { checkRouteScope, checkRoutingVersion, factoryWindowProblem, FACTORY_USAGE_TTL_MS } from "@pwragent/owner-core/turn-routing-engine";
import {
  parseFactorySelection, parseTurnRouteContext, parseTurnRoutingRule, routeId, routeObject, type FactoryRoutingResult,
} from "@pwragent/shared/turn-routing";
import { BUILTIN_PR_LATE_WORKFLOW_ID } from "@pwragent/shared/factory-workflow";
import { factoryDispatchThread } from "./factory/factory-dispatch-backend";
import { FACTORY_THREAD_ACTIVE, factoryThreadDispatchHold } from "./factory/factory-dispatch-readiness";
import { factoryOwnershipHold } from "./factory/factory-ownership-hold";
import type { CodingOwner } from "./factory/factory-selection-policy";
import { factoryUsage } from "./factory/factory-selection-policy";
import { selectFactoryCoding } from "./factory-selection";
import type { FactoryLaunchOwner } from "./factory-automatic-scheduler";
import type { TurnRoutingService } from "./turn-routing";

// The settings editor manages named selectors only. Leave unrelated profile
// rules and credential routing to the existing full-access routing tools.
export async function factoryRouting(service: TurnRoutingService, request: unknown): Promise<FactoryRoutingResult> {
  const input = routeObject(request, ["action", "rule", "id", "context", "expectedVersion", "selection"]);
  const store = service.storage;
  const editableVersion = (id: string) => {
    const previous = store.get(id);
    if (previous && (!previous.match.selector || previous.set.apiKeyId || previous.set.authProfileId)) {
      throw new Error("This rule is managed outside the selector editor.");
    }
    // Protect the scope check against another owner replacing this selector
    // with a credential or non-selector rule before the write lock is held.
    return checkRoutingVersion(previous?.version, input.expectedVersion) ?? previous?.version ?? 0;
  };
  const candidate = () => {
    const rule = parseTurnRoutingRule(input.rule);
    if (!rule.match.selector || !checkRouteScope(rule) || rule.set.apiKeyId || rule.set.authProfileId) {
      throw new Error("Expected a named selector within the allowed routing scope.");
    }
    return rule;
  };
  let decision;
  let snapshot;
  switch (input.action) {
    case "list": break;
    case "delete": {
      const id = routeId(input.id);
      store.delete(id, editableVersion(id));
      break;
    }
    case "upsert": {
      const rule = candidate();
      store.upsert(rule, editableVersion(rule.id));
      break;
    }
    case "preview": {
      const proposed = input.rule === undefined ? undefined : { ...candidate(), version: 0 };
      if (proposed) editableVersion(proposed.id);
      snapshot = store.list();
      const selection = input.selection === undefined ? undefined : parseFactorySelection(input.selection);
      decision = await service.preview(parseTurnRouteContext(input.context), proposed, snapshot, selection);
      break;
    }
    default: throw new Error("Invalid selector action.");
  }
  const recent = input.action === "list" ? store.recentSelections?.() : undefined;
  return { ...(recent?.length ? { recent } : {}), rules: (snapshot ?? store.list()).filter(rule => rule.match.selector && !rule.set.apiKeyId && !rule.set.authProfileId), decision };
}

export type FactoryRoutingOwner = {
  registry: CodingOwner & Pick<import("./app-server/backend-registry").DesktopBackendRegistry, "hasActiveTurn" | "stackThreadActive">;
  readSetup: FactoryLaunchOwner["readSetup"];
  now?: () => number;
};

function preference(value: unknown, projectKey: string, now: number) {
  const input = routeObject(value, ["id", "enabled", "priority", "match", "set", "group", "factory"]);
  const { durationMs, ...factory } = routeObject(input.factory, ["startsAt", "expiresAt", "durationMs", "usage"]);
  const startsAt = factory.startsAt === undefined ? now : factory.startsAt;
  if (durationMs !== undefined) {
    if (typeof durationMs !== "number" || !Number.isSafeInteger(durationMs)
      || typeof startsAt !== "number" || factory.expiresAt !== undefined) throw Error();
    factory.expiresAt = startsAt + durationMs;
  }
  const rule = parseTurnRoutingRule({ ...input, factory: { ...factory, startsAt } });
  if (rule.match.projectKey !== projectKey) throw Error();
  return rule;
}

/** Scoped chat uses the same storage and compare-and-swap as profile tools.
 * It cannot inspect credentials, edit a selector or create dispatch authority. */
export async function factoryRuleOperation(
  service: TurnRoutingService, name: string, args: Record<string, unknown>, authorized: () => Promise<boolean>,
) {
  const { factory, storage } = service;
  const { projectKey } = parseTurnRouteContext({ backend: "codex", projectKey: args.projectKey });
  if (!factory || !projectKey) throw Error();
  const { readSetup, registry, now = Date.now } = factory;
  if (name === "routing_rule_delete") {
    const id = routeId(args.id);
    if (!await authorized()) throw new Error("Routing access denied.");
    const current = storage.get(id);
    if (current && (!current.factory || current.match.projectKey !== projectKey)) throw Error();
    return { deleted: storage.delete(id, checkRoutingVersion(current?.version, args.expectedVersion) ?? current?.version ?? 0) };
  }
  const setup = await readSetup(projectKey);
  if (setup.projectKey !== projectKey || !setup.tracked) {
    throw new Error("Factory routing requires a tracked project with verified ownership.");
  }
  const ownershipHold = factoryOwnershipHold(setup);
  if (ownershipHold) {
    if (!await authorized()) throw new Error("Routing access denied.");
    throw new Error(`Factory routing requires verified ownership. ${ownershipHold}`);
  }
  const list = () => storage.list().filter(rule => rule.factory && rule.match.projectKey === projectKey);
  const windows = async () => factoryUsage(registry, (await registry.listBackends({ includeUnavailable: true })).backends);
  if (name === "routing_rule_list") {
    const usage = [...(await windows()).values()];
    const at = now();
    return { projectKey, rules: list(), now: at, usageTtlMs: FACTORY_USAGE_TTL_MS,
      usage: usage.map(row => ({ ...row, problem: factoryWindowProblem(row, at) })),
      usageStatus: usage.length ? "observed" : "unavailable", models: setup.automation.models, holds: setup.plan.holds };
  }
  const rule = args.rule === undefined ? undefined : preference(args.rule, projectKey, now());
  const id = rule?.id ?? (name === "routing_rule_test" ? undefined : routeId(args.id));
  const previous = id ? storage.get(id) : undefined;
  if (previous && (!previous.factory || previous.match.projectKey !== projectKey)) throw Error();
  if (name === "routing_rule_get") return { rule: previous ?? null };
  const usage = rule?.factory?.usage;
  const prior = previous?.factory?.usage;
  if (usage && (usage.window !== prior?.window || usage.resetAt !== prior.resetAt)) {
    const current = (await windows()).get(usage.window);
    if (!current || factoryWindowProblem(current, now()) || current.resetAt !== usage.resetAt) {
      throw new Error("Factory usage unavailable, stale or changed. List current windows before setting a condition.");
    }
  }
  if (name === "routing_rule_upsert" && rule) {
    if (!await authorized()) throw new Error("Routing access denied.");
    return { rule: storage.upsert(rule, checkRoutingVersion(previous?.version, args.expectedVersion) ?? previous?.version ?? 0) };
  }
  if (name !== "routing_rule_test" || args.selection !== undefined) throw Error();
  const { backend, role, stepKind } = parseTurnRouteContext(routeObject(args.context, ["backend", "role", "stepKind"]));
  if ((role !== "review" && role !== "repair" && role !== "investigation")
    || (stepKind !== "review" && stepKind !== "prompt" && stepKind !== "recovery")) throw Error();
  const threadRef = args.threadRef;
  const thread = typeof threadRef === "string" && factoryDispatchThread([threadRef], backend);
  const held = (reason: string) => ({ source: "held", diagnostics: [reason] });
  if (!thread || typeof threadRef !== "string" || !setup.eligibleThreadRefs.includes(threadRef)
    || setup.automation.excludedThreadRefs.includes(threadRef)) {
    const heldThreads = setup.ownership.heldThreads;
    const offlineHold = thread && typeof threadRef === "string"
      && !setup.automation.excludedThreadRefs.includes(threadRef)
      && heldThreads && Object.hasOwn(heldThreads, threadRef)
      ? heldThreads[threadRef]
      : undefined;
    return held(offlineHold ?? "Thread excluded or unavailable on this owner.");
  }
  if (registry.hasActiveTurn(thread.threadId, backend)) return held("Thread already running.");
  // The same activity gate as dispatch. A background task can keep a verified session that still cannot run.
  if (registry.stackThreadActive({ backend, threadId: thread.threadId })) return held(FACTORY_THREAD_ACTIVE);
  const explain = async () => {
    const { backends } = await registry.listBackends({ includeUnavailable: true });
    const dispatchHold = factoryThreadDispatchHold(setup, registry, backends, now(), { backend, threadId: thread.threadId }, role);
    return dispatchHold && { dispatchHold };
  };
  if (setup.plan.holds.length || setup.plan.digest !== setup.assignment.attestedPlanDigest
    || setup.localPolicy?.autopilotMode !== "semi_auto" || !["semi_auto", "enforce"].includes(setup.effectiveMode)) {
    return { ...held(setup.plan.holds[0] ?? "Confirm Factory project policy and model plan."), ...await explain() };
  }
  if (stepKind !== "recovery" && (setup.workflow.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || setup.workflow.prMode !== "late"
    || !setup.workflow.steps.some(step => step.kind === stepKind))) return held("Step unavailable in this workflow.");
  if (setup.codingBudget?.mode === "unlimited" && !setup.codingBudget.effectiveUnlimited) {
    return { ...held(setup.codingBudget.holdReason ?? "Subscription unlimited coding is unavailable."), ...await explain() };
  }
  const decision = await selectFactoryCoding({
    projectKey, backend, role, stepKind, threadRef, threadId: thread.threadId,
    automation: setup.automation, planDigest: setup.plan.digest, unlimitedCoding: setup.codingBudget?.effectiveUnlimited === true,
  }, registry, () => rule ? [...list().filter(item => item.id !== id), { ...rule, version: 0 }] : list(), now);
  if (decision.effective) {
    // A role may have no explicit accountRef. Its actual workspace still
    // contributes to the approved digest. Recheck after the async catalog read.
    const live = await readSetup(projectKey);
    if (live.projectKey !== projectKey || live.owner.instanceId !== setup.owner.instanceId || factoryOwnershipHold(live)
      || live.revision !== setup.revision || live.plan.digest !== setup.plan.digest || live.plan.holds.length
      || live.assignment.attestedPlanDigest !== setup.plan.digest || !live.eligibleThreadRefs.includes(threadRef)
      || live.codingBudget?.effectiveUnlimited !== setup.codingBudget?.effectiveUnlimited) {
      return held(live.codingBudget?.holdReason ?? "Factory ownership, model plan or account changed. Refresh the project.");
    }
    delete decision.effective.factoryAccountId;
  }
  return decision.effective ? decision : { ...decision, ...await explain() };
}
