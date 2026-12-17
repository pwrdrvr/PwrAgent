import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  parseTurnRoutingRule,
  type StoredTurnRoutingRule,
  type TurnRouteTarget,
  type TurnRoutingRule,
} from "@pwragent/shared/turn-routing";

/** Who asks for a model by selector: a Forge workflow step or a script's helper call. */
export type SelectorCaller = "workflow" | "script";

export type StockSelector = {
  selector: string;
  role: string;
  description: string;
  callerKind: SelectorCaller;
  provenance: string;
};

/** The selectors the stock Forge workflows ask for. */
export const stockSelectors: readonly StockSelector[] = [
  { selector: "merge-low", role: "low-risk-resolver", description: "Resolves low-risk, mechanical conflicts.", callerKind: "workflow", provenance: "forge" },
  { selector: "merge-high", role: "high-risk-resolver", description: "Resolves high-risk or semantic conflicts.", callerKind: "workflow", provenance: "forge" },
  { selector: "merge-judge", role: "judge", description: "Checks the result for dropped changes.", callerKind: "workflow", provenance: "forge" },
  { selector: "merge-verify", role: "verify", description: "Runs targeted checks and repairs fallout.", callerKind: "workflow", provenance: "forge" },
  { selector: "ci-classifier", role: "classifier", description: "Compares failed CI with recent base builds.", callerKind: "script", provenance: "workflow" },
  { selector: "review-safety", role: "classifier", description: "Screens review feedback before sharing a category.", callerKind: "script", provenance: "workflow" },
  { selector: "merged-plan", role: "continuation", description: "Drafts a next step after a confirmed merge.", callerKind: "script", provenance: "workflow" },
];

export type SelectorGroup = {
  selector: string;
  stock?: StockSelector;
  /** Highest priority first, the order the router tries them. */
  rules: StoredTurnRoutingRule[];
};

function byPriority(a: StoredTurnRoutingRule, b: StoredTurnRoutingRule) {
  return b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Rules grouped by the selector they answer. Stock selectors come first in
 * shipped order, even with no rules yet; others follow by name. A rule
 * without a selector is not the editor's and is left out.
 */
export function groupSelectorRules(rules: readonly StoredTurnRoutingRule[]): SelectorGroup[] {
  const bySelector = new Map<string, StoredTurnRoutingRule[]>();
  for (const rule of rules) {
    const selector = rule.match.selector;
    if (!selector) continue;
    bySelector.set(selector, [...bySelector.get(selector) ?? [], rule]);
  }
  const stock = stockSelectors.map((each) => ({
    selector: each.selector,
    stock: each,
    rules: (bySelector.get(each.selector) ?? []).sort(byPriority),
  }));
  const named = [...bySelector.keys()]
    .filter((selector) => !stockSelectors.some((each) => each.selector === selector))
    .sort()
    .map((selector) => ({ selector, rules: bySelector.get(selector)!.sort(byPriority) }));
  return [...stock, ...named];
}

/** What a new rule for `selector` matches besides the selector itself. */
export function selectorMatchDefaults(selector: string): { callerKind: SelectorCaller; provenance?: string } {
  const stock = stockSelectors.find((each) => each.selector === selector);
  return stock ? { callerKind: stock.callerKind, provenance: stock.provenance } : { callerKind: "script" };
}

/**
 * An id for a new rule of `selector` that no rule has: `selector.<name>.<n>`
 * with the name reduced to the characters an id may hold.
 */
export function nextSelectorRuleId(selector: string, rules: readonly { id: string }[]): string {
  const base = `selector.${selector.replace(/[^a-zA-Z0-9_.-]+/g, "-").slice(0, 60)}`;
  const taken = new Set(rules.map((rule) => rule.id));
  for (let n = 1; ; n += 1) {
    const id = `${base}.${n}`;
    if (!taken.has(id)) return id;
  }
}

/** Selector names follow the routing value rule; this mirrors it for the editor's hint. */
export function isSelectorName(value: string): boolean {
  return /^[a-zA-Z0-9@][a-zA-Z0-9@._:/[\]-]{0,159}$/.test(value);
}

/**
 * Checks a rule the way saving will. The editor only writes rules that name
 * a selector, so no rule it saves applies to every turn.
 */
export function checkSelectorRule(rule: TurnRoutingRule): string | undefined {
  if (!rule.match.selector) return "Choose a selector.";
  if (!isSelectorName(rule.match.selector)) return "Use letters, digits and - . _ : / @ in the selector.";
  if (!Object.keys(rule.set).length) return "Choose a model or a reasoning effort.";
  if (rule.match.projectKey && Object.keys(rule.set).some(field => field !== "reasoningEffort")) {
    return "Project rules can only lower reasoning effort.";
  }
  if (rule.set.apiKeyId || rule.set.authProfileId) return "Credentials are routed in the routing tools, not here.";
  try {
    parseTurnRoutingRule(rule);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return undefined;
}

export type SelectorModelOption = {
  value: string;
  label: string;
  backend: AppServerBackendKind;
  model: string;
  efforts: string[];
};

export function modelOptionKey(backend: string, model: string): string {
  return JSON.stringify([backend, model]);
}

/**
 * Every model an available backend offers, from the launchpad catalog that
 * also feeds the merge workflow's tier pickers.
 */
export function selectorModelOptions(backends: readonly BackendSummary[] | undefined): SelectorModelOption[] {
  return (backends ?? []).filter((backend) => backend.available && !backend.discoveryPending)
    .flatMap((backend) => (backend.launchpadOptions?.models ?? []).map((model) => ({
      value: modelOptionKey(backend.kind, model.id),
      label: `${backend.label} · ${model.label || model.id}`,
      backend: backend.kind,
      model: model.id,
      efforts: model.supportsReasoning === false
        ? []
        : [...model.reasoningEfforts ?? backend.launchpadOptions?.reasoningEfforts ?? []],
    })));
}

/** Efforts any listed model accepts, for a rule that changes only effort. */
export function anyModelEfforts(options: readonly SelectorModelOption[]): string[] {
  return [...new Set(options.flatMap((option) => option.efforts))];
}

/** `codex · gpt-5.5 · high`, the way a target reads in a row. */
export function describeTarget(target: Partial<TurnRouteTarget>): string {
  return [target.backend, target.model, target.reasoningEffort, target.serviceTier].filter(Boolean).join(" · ");
}

const matchLabels: Record<string, string> = {
  callerKind: "caller",
  provenance: "from",
  role: "role",
  stepKind: "step",
  backend: "asks for",
  model: "model",
  reasoningEffort: "effort",
  serviceTier: "tier",
  projectKey: "project",
};

/** The rule's conditions other than its selector, as `caller workflow · from forge`. */
export function describeMatch(rule: TurnRoutingRule): string {
  return Object.entries(rule.match)
    .filter(([key, value]) => key !== "selector" && value !== undefined)
    .map(([key, value]) => `${matchLabels[key] ?? key} ${String(value)}`)
    .join(" · ");
}
