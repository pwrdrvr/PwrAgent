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
import { ModelSelectorsSettings } from "../ModelSelectorsSettings";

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
  render(<ModelSelectorsSettings backends={[codex]} factoryRouting={factoryRouting} />);
  return { factoryRouting, requests, current: () => rules };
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
    expect(screen.getAllByText("No rule. The caller's own model runs.")).toHaveLength(6);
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
    expect(within(dialog).getByText("This rule still matches role resolver.")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("switch", { name: "Enabled" }));
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save rule" }));
    });
    expect(requests.at(-1)).toEqual({
      action: "upsert",
      rule: {
        id: "team.merge-low",
        priority: 3,
        enabled: false,
        match: { role: "resolver", selector: "merge-low", callerKind: "workflow" },
        set: { backend: "codex", model: "gpt-5.5-mini" },
      },
    });
  });

  it("deletes one rule after confirming", async () => {
    const { requests } = renderSelectors([stored("selector.merge-low.1"), stored("selector.merge-low.2", { priority: 5 })]);
    fireEvent.click(await screen.findByRole("button", { name: "Delete rule selector.merge-low.2" }));
    const dialog = screen.getByRole("dialog", { name: "Delete rule selector.merge-low.2?" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete Rule" }));
    });
    expect(requests.at(-1)).toEqual({ action: "delete", id: "selector.merge-low.2" });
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
      context: { backend: "codex", model: "gpt-5.5", selector: "merge-low", callerKind: "workflow", provenance: "forge" },
    });
    const result = (await screen.findByText("Routed")).closest<HTMLElement>(".model-selectors__decision")!;
    expect(within(result).getByText("codex · gpt-5.5")).toBeInTheDocument();
    expect(within(result).getByText("codex · gpt-5.5-mini")).toBeInTheDocument();
    expect(within(result).getByText("selector.merge-low.1 (v1)")).toBeInTheDocument();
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
    expect(within(dialog).getByText("selector.merge-judge.1 (v0)")).toBeInTheDocument();
    expect(current()).toEqual([]);
  });

  it("is absent without the routing API", () => {
    const { container } = render(<ModelSelectorsSettings backends={[codex]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
