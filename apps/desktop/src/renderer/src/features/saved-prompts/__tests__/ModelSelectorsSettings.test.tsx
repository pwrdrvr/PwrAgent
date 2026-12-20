import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  FactoryRoutingRequest,
  FactoryRoutingResult,
  StoredTurnRoutingRule,
  TurnRouteDecision,
} from "@pwragent/shared/turn-routing";
import { ModelSelectorsSettings, RouteDecisionView } from "../ModelSelectorsSettings";

// Only the fields the selector editor reads.
const codex = {
  kind: "codex",
  label: "Codex",
  available: true,
  launchpadOptions: {
    models: [
      { id: "gpt-5.5", label: "GPT-5.5", reasoningEfforts: ["low", "high"] },
      { id: "gpt-5.5-mini", label: "GPT-5.5 Mini", reasoningEfforts: ["low"] },
    ],
  },
} as unknown as BackendSummary;

function stored(id: string, fields: Partial<StoredTurnRoutingRule> = {}): StoredTurnRoutingRule {
  return {
    id,
    priority: 0,
    enabled: true,
    match: { selector: "merge-low", callerKind: "workflow", provenance: "forge" },
    set: { backend: "codex", model: "gpt-5.5-mini" },
    version: 1,
    ...fields,
  };
}

function renderSelectors(initial: StoredTurnRoutingRule[], decision?: TurnRouteDecision) {
  let rules = initial;
  const requests: FactoryRoutingRequest[] = [];
  const factoryRouting = vi.fn(async (request: FactoryRoutingRequest): Promise<FactoryRoutingResult> => {
    requests.push(request);
    if (request.action === "upsert") {
      const previous = rules.find((rule) => rule.id === request.rule.id);
      rules = [...rules.filter((rule) => rule.id !== request.rule.id), { ...request.rule, version: (previous?.version ?? 0) + 1 }];
    } else if (request.action === "delete") {
      rules = rules.filter((rule) => rule.id !== request.id);
    }
    // Main lists selector rules only.
    const listed = rules.filter((rule) => rule.match.selector);
    return request.action === "preview" ? { rules: listed, decision } : { rules: listed };
  });
  const { rerender } = render(<ModelSelectorsSettings backends={[codex]} factoryRouting={factoryRouting} />);
  return { rerender, factoryRouting, requests, current: () => rules };
}

function choose(scope: HTMLElement, combobox: string, option: string) {
  fireEvent.click(within(scope).getByRole("combobox", { name: combobox }));
  fireEvent.click(screen.getByRole("option", { name: option }));
}

describe("Settings › Saved Prompts › Model selectors", () => {
  afterEach(() => {
    cleanup();
  });

  it("lists the stock Forge selectors, with or without rules", async () => {
    renderSelectors([stored("selector.merge-low.1")]);
    const lists = await screen.findByRole("list", { name: "merge-low rules" });
    expect(within(lists).getByText("codex · gpt-5.5-mini")).toBeInTheDocument();
    for (const selector of ["merge-low", "merge-high", "merge-judge", "merge-verify", "ci-classifier", "review-safety", "merged-plan"]) {
      expect(screen.getByRole("button", { name: `Add rule to ${selector}` })).toBeInTheDocument();
    }
    expect(screen.getAllByText("No selector rules.")).toHaveLength(6);
  });

  it("orders a group, saves the member preferences and previews a declared role", async () => {
    const { requests } = renderSelectors([], {
      original: { backend: "codex" }, effective: { backend: "codex", model: "gpt-5.5" },
      auditReason: "no_match", changed: false, matchedRuleIds: [], matchedRules: [], diagnostics: [],
      trace: {
        worker: { kind: "role", role: "reviewer" }, source: "rule", phase: "preview",
        requested: { model: { kind: "profile", name: "merge-low" } }, defaults: {}, chosenIndex: 1,
        skipped: [{ index: 0, target: { backend: "codex", model: "gpt-5.5-mini" }, reason: "Unavailable" }],
        hops: [0, 1],
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Add rule to merge-low" }));
    const dialog = screen.getByRole("dialog");
    choose(dialog, "Route to", "Ordered group");
    fireEvent.click(within(dialog).getByRole("button", { name: "Add model" }));
    choose(dialog, "Effort 2", "low");
    fireEvent.click(within(dialog).getByRole("button", { name: "Move gpt-5.5-mini up" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add rule" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(requests.at(-1)).toMatchObject({ action: "upsert", rule: { set: {}, group: [
      { model: "gpt-5.5-mini", reasoningEffort: "low" }, { model: "gpt-5.5" },
    ] } });
    choose(document.body, "Selection", "Profile or group");
    choose(document.body, "Dry run selector", "merge-low");
    choose(document.body, "Runs as", "Assigned role");
    fireEvent.change(screen.getByLabelText("Role slug"), { target: { value: "reviewer" } });
    fireEvent.click(screen.getByRole("button", { name: "Dry run" }));
    expect(await screen.findByText(/Skipped · Unavailable/)).toBeInTheDocument();
    expect(screen.getByText("Profile merge-low")).toBeInTheDocument();
    expect(requests.at(-1)).toMatchObject({ action: "preview", selection: {
      model: { kind: "profile", name: "merge-low" }, worker: { kind: "role", role: "reviewer" },
    } });
  });

  it("keeps focus in the group editor when a model is removed", async () => {
    renderSelectors([]);
    fireEvent.click(await screen.findByRole("button", { name: "Add rule to merge-low" }));
    const dialog = screen.getByRole("dialog");
    choose(dialog, "Route to", "Ordered group");
    const add = within(dialog).getByRole("button", { name: "Add model" });
    fireEvent.click(add);
    const remove = within(dialog).getByRole("button", { name: "Remove gpt-5.5-mini" });
    remove.focus();
    fireEvent.click(remove);
    expect(add).toHaveFocus();
  });

  it("adds a rule to a merge selector that matches Forge workflows only", async () => {
    const { requests } = renderSelectors([]);
    const opener = await screen.findByRole("button", { name: "Add rule to merge-high" });
    await act(async () => {
      fireEvent.click(opener);
    });
    const dialog = screen.getByRole("dialog", { name: "Add rule to merge-high" });
    expect(within(dialog).getByRole("button", { name: "Add rule" })).toBeDisabled();
    choose(dialog, "Model", "Codex · GPT-5.5");
    choose(dialog, "Reasoning effort", "high");
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Priority" }), { target: { value: "10" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Add rule" }));
    });
    expect(requests.at(-1)).toEqual({
      action: "upsert",
      expectedVersion: 0,
      rule: {
        id: "selector.merge-high.1",
        priority: 10,
        enabled: true,
        match: { selector: "merge-high", callerKind: "workflow", provenance: "forge" },
        set: { backend: "codex", model: "gpt-5.5", reasoningEffort: "high" },
      },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const list = screen.getByRole("list", { name: "merge-high rules" });
    expect(within(list).getByText("codex · gpt-5.5 · high")).toBeInTheDocument();
  });

  it("creates a script selector, never a rule without a selector", async () => {
    const { requests } = renderSelectors([]);
    const opener = await screen.findByRole("button", { name: "New selector" });
    await act(async () => {
      fireEvent.click(opener);
    });
    const dialog = screen.getByRole("dialog", { name: "New selector" });
    choose(dialog, "Model", "Codex · GPT-5.5 Mini");
    expect(within(dialog).getByText("Choose a selector.")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Add rule" })).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Selector" }), { target: { value: "lint-fix" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Add rule" }));
    });
    expect(requests.at(-1)).toEqual({
      action: "upsert",
      expectedVersion: 0,
      rule: {
        id: "selector.lint-fix.1",
        priority: 0,
        enabled: true,
        match: { selector: "lint-fix", callerKind: "script" },
        set: { backend: "codex", model: "gpt-5.5-mini" },
      },
    });
    expect(await screen.findByRole("list", { name: "lint-fix rules" })).toBeInTheDocument();
    for (const request of requests) {
      if (request.action === "upsert") expect(request.rule.match.selector).toBeTruthy();
    }
  });

  it("keeps a rule's other conditions and its id when editing", async () => {
    const rule = stored("team.merge-low", { match: { selector: "merge-low", callerKind: "workflow", role: "resolver" }, priority: 3 });
    const { requests } = renderSelectors([rule]);
    const opener = await screen.findByRole("button", { name: "Edit rule team.merge-low" });
    await act(async () => {
      fireEvent.click(opener);
    });
    const dialog = screen.getByRole("dialog", { name: "Edit rule team.merge-low" });
    expect(within(dialog).getByLabelText("Role")).toHaveValue("resolver");
    fireEvent.click(within(dialog).getByRole("switch", { name: "Enabled" }));
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save rule" }));
    });
    expect(requests.at(-1)).toEqual({
      action: "upsert",
      expectedVersion: 1,
      rule: {
        id: "team.merge-low",
        priority: 3,
        enabled: false,
        match: { role: "resolver", selector: "merge-low", callerKind: "workflow" },
        set: { backend: "codex", model: "gpt-5.5-mini" },
      },
    });
  });

  it("keeps an edited target visible and blocks saving if discovery drops it", async () => {
    const { rerender, factoryRouting, requests } = renderSelectors([stored("team.merge-low")]);
    fireEvent.click(await screen.findByRole("button", { name: "Edit rule team.merge-low" }));
    const dialog = screen.getByRole("dialog");
    choose(dialog, "Model", "Codex · GPT-5.5");
    choose(dialog, "Reasoning effort", "high");
    const save = within(dialog).getByRole("button", { name: "Save rule" });
    expect(save).toBeEnabled();
    const refreshed = { ...codex, launchpadOptions: { models: codex.launchpadOptions!.models!.slice(1) } };
    rerender(<ModelSelectorsSettings backends={[refreshed]} factoryRouting={factoryRouting} />);
    expect(save).toBeDisabled();
    expect(within(dialog).getByRole("combobox", { name: "Model" })).toHaveTextContent("GPT-5.5 (unavailable)");
    fireEvent.submit(save.closest("form")!);
    expect(requests.some(request => request.action === "upsert")).toBe(false);
    choose(dialog, "Model", "Codex · GPT-5.5 Mini");
    await act(async () => { fireEvent.click(save); });
    expect(requests.at(-1)).toMatchObject({ action: "upsert", rule: { set: { backend: "codex", model: "gpt-5.5-mini" } } });
  });

  it("deletes one rule after confirming", async () => {
    const { requests } = renderSelectors([stored("selector.merge-low.1"), stored("selector.merge-low.2", { priority: 5 })]);
    fireEvent.click(await screen.findByRole("button", { name: "Delete rule selector.merge-low.2" }));
    const dialog = screen.getByRole("dialog", { name: "Delete rule selector.merge-low.2?" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete Rule" }));
    });
    expect(requests.at(-1)).toEqual({ action: "delete", id: "selector.merge-low.2", expectedVersion: 1 });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Delete rule selector.merge-low.2" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Delete rule selector.merge-low.1" })).toBeInTheDocument();
  });

  it("dry-runs a workflow request and shows where it would run", async () => {
    const decision: TurnRouteDecision = {
      original: { backend: "codex", model: "gpt-5.5" },
      effective: { backend: "codex", model: "gpt-5.5-mini" },
      matchedRuleIds: ["selector.merge-low.1"],
      matchedRules: [{ id: "selector.merge-low.1", version: 1 }],
      changed: true,
      auditReason: "routed",
      diagnostics: [],
    };
    const { requests } = renderSelectors([stored("selector.merge-low.1")], decision);
    const button = await screen.findByRole("button", { name: "Dry run" });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(requests.at(-1)).toEqual({
      action: "preview",
      context: { backend: "codex", model: "gpt-5.5", role: "low-risk-resolver", stepKind: "low-risk-resolver", selector: "merge-low", callerKind: "workflow", provenance: "forge" },
    });
    const result = (await screen.findByText("Routed")).closest<HTMLElement>(".model-selectors__decision")!;
    expect(within(result).getByText("codex · gpt-5.5")).toBeInTheDocument();
    expect(within(result).getByText("codex · gpt-5.5-mini")).toBeInTheDocument();
    expect(within(result).getByText("selector.merge-low.1 (v1)")).toBeInTheDocument();
  });

  it("submits only efforts offered by the current preview model after catalog changes", async () => {
    const { rerender, factoryRouting, requests } = renderSelectors([]);
    const run = await screen.findByRole("button", { name: "Dry run" });
    choose(document.body, "Caller's effort", "high");
    const mini = codex.launchpadOptions!.models![1]!;
    const refresh = (model: typeof mini) => rerender(<ModelSelectorsSettings
      backends={[{ ...codex, launchpadOptions: { models: [model] } }]} factoryRouting={factoryRouting} />);
    refresh(mini);
    await act(async () => { fireEvent.click(run); });
    expect(requests.at(-1)).toMatchObject({ action: "preview", context: { model: mini.id } });
    expect(requests.at(-1)).not.toHaveProperty("context.reasoningEffort");
    choose(document.body, "Selection", "One model");
    choose(document.body, "Caller's effort", "low");
    refresh({ ...mini, supportsReasoning: false });
    expect(screen.getByRole("combobox", { name: "Caller's effort" })).toHaveTextContent("Model default");
    await act(async () => { fireEvent.click(run); });
    expect(requests.at(-1)).toMatchObject({ selection: { model: { kind: "concrete", target: { model: mini.id } } } });
    expect(requests.at(-1)).not.toHaveProperty("selection.model.target.reasoningEffort");
  });

  it("dry-runs an unsaved rule from its dialog", async () => {
    const decision: TurnRouteDecision = {
      original: { backend: "codex", model: "gpt-5.5" },
      effective: { backend: "codex", model: "gpt-5.5", reasoningEffort: "low" },
      matchedRuleIds: ["selector.merge-judge.1"],
      matchedRules: [{ id: "selector.merge-judge.1", version: 0 }],
      changed: true,
      auditReason: "routed",
      diagnostics: [],
    };
    const { requests, current } = renderSelectors([], decision);
    const opener = await screen.findByRole("button", { name: "Add rule to merge-judge" });
    await act(async () => {
      fireEvent.click(opener);
    });
    const dialog = screen.getByRole("dialog", { name: "Add rule to merge-judge" });
    choose(dialog, "Reasoning effort", "low");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Dry run" }));
    });
    const preview = requests.at(-1);
    expect(preview).toMatchObject({
      action: "preview",
      context: { selector: "merge-judge", callerKind: "workflow", provenance: "forge", backend: "codex" },
      rule: { id: "selector.merge-judge.1", set: { reasoningEffort: "low" } },
    });
    expect(within(dialog).getByText("selector.merge-judge.1 (draft)")).toBeInTheDocument();
    expect(current()).toEqual([]);
  });

  it("keeps an Agent rule's unrestricted caller when editing its role", async () => {
    const { requests } = renderSelectors([stored("common", { match: { selector: "review", role: "writer" } })]);
    fireEvent.click(await screen.findByRole("button", { name: "Edit rule common" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByRole("textbox", { name: "Role" }), { target: { value: "reader" } });
    await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Save rule" })); });
    const last = requests.at(-1);
    expect(last).toMatchObject({ action: "upsert", expectedVersion: 1 });
    expect(last?.action === "upsert" && last.rule.match).toEqual({ selector: "review", role: "reader" });
  });

  it("samples stock context without narrowing an unrestricted selector rule", async () => {
    const { requests } = renderSelectors([stored("common", { match: { selector: "ci-classifier" } })]);
    fireEvent.click(await screen.findByRole("button", { name: "Edit rule common" }));
    const dialog = within(screen.getByRole("dialog"));
    await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Dry run" })); });
    const request = requests.at(-1);
    expect(request?.action === "preview" && request.rule?.match).toEqual({ selector: "ci-classifier" });
    expect(request?.action === "preview" && request.context).toEqual({
      backend: "codex", selector: "ci-classifier", callerKind: "script", provenance: "workflow",
      role: "classifier", stepKind: "prompt",
    });
  });

  it("tests an effort with the automatic model and no explicit model", async () => {
    const { requests } = renderSelectors([]);
    const run = await screen.findByRole("button", { name: "Dry run" });
    choose(document.body, "Dry run selector", "merged-plan");
    choose(document.body, "Caller's effort", "low");
    await act(async () => { fireEvent.click(run); });
    const request = requests.at(-1);
    expect(request?.action === "preview" && request.context).toEqual({
      backend: "codex", selector: "merged-plan", callerKind: "script", provenance: "workflow",
      role: "continuation", stepKind: "prompt", reasoningEffort: "low",
    });
  });

  it("discards an automatic result if the catalog changes during preview", async () => {
    const { rerender, factoryRouting } = renderSelectors([]);
    const run = await screen.findByRole("button", { name: "Dry run" });
    choose(document.body, "Dry run selector", "ci-classifier");
    const pending = Promise.withResolvers<FactoryRoutingResult>();
    factoryRouting.mockReturnValueOnce(pending.promise);
    fireEvent.click(run);
    const refreshed = { ...codex, launchpadOptions: { models: [...codex.launchpadOptions!.models!].reverse() } };
    rerender(<ModelSelectorsSettings backends={[refreshed]} factoryRouting={factoryRouting} />);
    await act(async () => {
      pending.resolve({ rules: [], decision: {
        original: { backend: "codex" }, effective: { backend: "codex", model: "gpt-5.5-mini" },
        matchedRuleIds: [], matchedRules: [], changed: true, diagnostics: [], auditReason: "fallback",
      } });
    });
    expect(run).toBeEnabled();
    expect(screen.queryByText(/first compatible lightweight/)).not.toBeInTheDocument();
  });

  it("previews a workflow script with no model and clears the explanation on input change", async () => {
    const { requests } = renderSelectors([], {
      original: { backend: "codex" }, effective: { backend: "codex", model: "gpt-5.5-mini" },
      matchedRuleIds: [], matchedRules: [], diagnostics: [], changed: true, auditReason: "fallback",
      fallback: { chosen: "gpt-5.5-mini", skipped: [{ model: "gpt-5.5", reason: "Not a lightweight model." }], omitted: 0 },
      selection: {
        selector: "merged-plan", modelSource: "catalog", chosen: [],
        skipped: [{ id: "other", version: 3, fields: ["role"], reason: "mismatch" }],
      },
    });
    const run = await screen.findByRole("button", { name: "Dry run" });
    choose(document.body, "Dry run selector", "merged-plan");
    await act(async () => { fireEvent.click(run); });
    expect(requests.at(-1)).toEqual({
      action: "preview",
      context: {
        selector: "merged-plan", backend: "codex", callerKind: "script", provenance: "workflow",
        role: "continuation", stepKind: "prompt",
      },
    });
    expect(screen.getByText("Lightweight catalog fallback")).toBeInTheDocument();
    expect(screen.getByText(/gpt-5.5 .*Not a lightweight model/)).toBeInTheDocument();
    expect(screen.getByText(/other .*role/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Dry run role"), { target: { value: "classifier" } });
    expect(screen.queryByText("Lightweight catalog fallback")).not.toBeInTheDocument();
  });

  it("is absent without the routing API", () => {
    const { container } = render(<ModelSelectorsSettings backends={[codex]} />);
    expect(container).toBeEmptyDOMElement();
  });
});

it("explains pre-start fallback and never labels an unclear attempt as chosen", () => {
  const first = { backend: "codex", model: "first" } as const;
  const second = { backend: "codex", model: "second" } as const;
  const decision: TurnRouteDecision = {
    original: first, effective: second, changed: true, matchedRuleIds: [], matchedRules: [], diagnostics: [], auditReason: "routed",
    trace: { requested: { model: { kind: "profile", name: "review" } }, worker: { kind: "unassigned" },
      source: "rule", defaults: {}, phase: "preview", candidates: [first, second], chosenIndex: 0, skipped: [], hops: [0] },
  };
  const view = render(<RouteDecisionView decision={{ ...decision, effective: first }} />);
  expect(screen.getByText(/An unclear outcome stops the group/)).toBeInTheDocument();
  const trace = { ...decision.trace!, phase: "dispatch" as const, chosenIndex: 1, hops: [1],
    failures: [{ index: 0, target: first, reason: "overloaded" as const }] };
  view.rerender(<RouteDecisionView decision={{ ...decision, trace }} />);
  expect(screen.getByText(/Provider overloaded before start/)).toBeInTheDocument();
  expect(screen.getByText(/Fallback · codex · second/)).toBeInTheDocument();
  view.rerender(<RouteDecisionView decision={{ ...decision, trace: { ...trace, stopped: "unconfirmed",
    failures: [...trace.failures, { index: 1, target: second, reason: "unconfirmed" }] } }} />);
  expect(screen.getByText(/Work may have started/)).toBeInTheDocument();
  expect(screen.queryByText(/Chosen/)).toBeNull();
});
