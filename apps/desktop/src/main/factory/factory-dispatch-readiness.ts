import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  FactoryDispatchAlternative, FactoryDispatchHold, FactoryProjectDispatchHold, FactoryProjectSetupSnapshot,
} from "@pwragent/shared/factory-workflow";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { factoryDispatchThread } from "./factory-dispatch-backend";
import type { LaunchRole } from "./factory-launch-review-ports";
import { codingResolver, type CodingOwner } from "./factory-selection-policy";

export type DispatchReadinessOwner = CodingOwner & Pick<DesktopBackendRegistry, "stackThreadActivity">;
type Setup = Pick<FactoryProjectSetupSnapshot, "automation" | "plan" | "assignment" | "eligibleThreadRefs" | "codingBudget">;
type Thread = { backend: BackendSummary["kind"]; threadId: string };

export const FACTORY_THREAD_ACTIVE = "This thread has an active or queued turn, a pending request or background work.";
const ALTERNATIVE_LIMIT = 8;
const roles: LaunchRole[] = ["investigation", "review", "repair"];

/** Reads the same checks dispatch uses. It opens no session, selects nothing and reserves nothing. */
function dispatchInspector(setup: Setup, owner: CodingOwner, backends: readonly BackendSummary[], now: number) {
  const { automation, plan, assignment } = setup;
  const { models, resolve, ordered } = codingResolver(owner, backends, now);
  const confirmed = !plan.holds.length && plan.digest === assignment.attestedPlanDigest;
  return (thread: Thread, role: LaunchRole): FactoryDispatchHold | undefined => {
    const model = automation.models[role];
    if (!model) return;
    // Alternatives for a held subscription must also qualify before they can be offered.
    const request = { ...thread, role, automation, planDigest: plan.digest, unlimitedCoding: setup.codingBudget?.mode === "unlimited" };
    const { selected } = ordered(request);
    if (typeof selected !== "string") return;
    const eligible: FactoryDispatchAlternative[] = [];
    for (const id of models) {
      if (id === model) continue;
      const fallback = confirmed && id === automation.models.fallback ? resolve(request, "fallback") : undefined;
      const approved = fallback !== undefined && typeof fallback !== "string";
      const target = approved ? fallback : resolve(request, "fallback", { model: id });
      if (typeof target === "string") continue;
      eligible.push({ backend: target.backend, model: id, approval: approved ? "approved_fallback" : "operator" });
    }
    eligible.sort((a, b) => Number(b.approval === "approved_fallback") - Number(a.approval === "approved_fallback"));
    return { model, reason: selected, alternatives: eligible.slice(0, ALTERNATIVE_LIMIT), alternativeCount: eligible.length };
  };
}

export function factoryThreadDispatchHold(
  setup: Setup, owner: CodingOwner, backends: readonly BackendSummary[], now: number, thread: Thread, role: LaunchRole,
) {
  return dispatchInspector(setup, owner, backends, now)(thread, role);
}

/** The catalog is inspected once per distinct cause, not once per thread. */
export function factoryProjectDispatchHolds(
  setup: Setup, owner: DispatchReadinessOwner, backends: readonly BackendSummary[], now: number,
): FactoryProjectDispatchHold[] {
  const threadActive = owner.stackThreadActivity();
  const claudeModels = [...new Set(backends.filter((entry) => entry.kind === "claude")
    .flatMap((entry) => entry.launchpadOptions?.models?.map((model) => model.id) ?? []))];
  const scopes = new Map<string, { thread: Thread; threads: number; active: boolean }>();
  for (const ref of setup.eligibleThreadRefs) {
    const parsed = factoryDispatchThread([ref]);
    if (!parsed) continue;
    const thread = { backend: parsed.backend, threadId: parsed.threadId };
    // Dispatch refuses a busy thread before it reads any session. Among idle threads of one
    // backend, only the provider pin and the identity a live Claude session gives each model vary.
    const active = threadActive(thread);
    const account = !active && thread.backend === "claude" ? owner.factoryClaudeAccount(thread.threadId) : undefined;
    const key = JSON.stringify([thread.backend, active,
      account !== undefined && [account, ...claudeModels.map((model) => owner.factoryClaudeAccount(thread.threadId, model))],
      !active && thread.backend === "codex" && Boolean(owner.codexThreadProvider(thread.threadId))]);
    const scope = scopes.get(key);
    if (scope) scope.threads++;
    else scopes.set(key, { thread, threads: 1, active });
  }
  const inspect = dispatchInspector(setup, owner, backends, now);
  const rows = new Map<string, FactoryProjectDispatchHold>();
  for (const { thread, threads, active } of scopes.values()) {
    const causes = new Map<string, FactoryProjectDispatchHold>();
    for (const role of roles) {
      const model = setup.automation.models[role];
      const hold = active && model
        ? { model, reason: FACTORY_THREAD_ACTIVE, alternatives: [], alternativeCount: 0 } : inspect(thread, role);
      if (!hold) continue;
      const key = JSON.stringify(hold);
      const cause = causes.get(key);
      if (cause) cause.roles.push(role);
      else causes.set(key, { ...hold, roles: [role], threadBackend: thread.backend, threads });
    }
    for (const cause of causes.values()) {
      const key = JSON.stringify({ ...cause, threads: 0 });
      const row = rows.get(key);
      if (row) row.threads += threads;
      else rows.set(key, cause);
    }
  }
  return [...rows.values()];
}
