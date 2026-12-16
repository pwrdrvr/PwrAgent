import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
import { GrokExitPlanTracker } from "../acp/grok-exit-plan";

// Rule: Grok's plan card shows the plan Grok wrote to its session plan.md,
// and a live window and a reload draw the same card. Live, an edit arrives
// as a pending tool_call carrying its input and then a completion; replayed,
// as one completed tool_call. Grok's exit_plan_mode call carries no plan
// when replayed after an abandoned request (Grok 1.0.92 capture).

const PLAN_PATH = "/home/operator/.grok/sessions/%2Fwork%2Frepo/01a27f20/plan.md";
const GROK_TOOL = (name: string) => ({ "x.ai/tool": { version: 1, name, namespace: "grok_build" } });

type Edit =
  | { kind: "write"; text: string }
  | { kind: "replace"; pick: number; replacement: string }
  | { kind: "other" };

const lineArb = fc.constantFrom("## Context", "1. Add subtract", "2. Add a test", "Run node --test", "Keep add unchanged");
const editArb: fc.Arbitrary<Edit> = fc.oneof(
  fc.record({ kind: fc.constant("write" as const), text: fc.array(lineArb, { minLength: 1, maxLength: 5 }).map((l) => l.join("\n")) }),
  fc.record({ kind: fc.constant("replace" as const), pick: fc.nat(), replacement: lineArb }),
  fc.constant<Edit>({ kind: "other" }),
);

/** The input Grok's edit tool sends, chosen against the current text so a replace finds its target. */
function editInput(edit: Edit, current: string | undefined): Record<string, unknown> | undefined {
  if (edit.kind === "write") return { variant: "SearchReplace", file_path: PLAN_PATH, old_string: "", new_string: edit.text };
  if (edit.kind === "replace" && current) {
    const lines = current.split("\n");
    const target = lines[edit.pick % lines.length];
    return { variant: "SearchReplace", file_path: PLAN_PATH, old_string: target, new_string: edit.replacement };
  }
  return undefined;
}

/** Oracle: apply the edits in order, the way Grok's file ends up. */
function oracle(inputs: Array<Record<string, unknown> | undefined>): string | undefined {
  let text: string | undefined;
  for (const input of inputs) {
    if (!input) continue;
    const search = input.old_string as string;
    const replacement = input.new_string as string;
    text = search === "" ? replacement : text?.replace(search, () => replacement);
  }
  return text?.trim() || undefined;
}

function events(inputs: Array<Record<string, unknown> | undefined>, live: boolean, exitOutput: unknown) {
  const updates: Array<Record<string, unknown>> = [];
  inputs.forEach((input, index) => {
    const toolCallId = `call-${index}`;
    const rawInput = input ?? { variant: "Read", file_path: "/work/repo/math.js" };
    const meta = GROK_TOOL(input ? "search_replace" : "read_file");
    if (live) {
      updates.push({ sessionUpdate: "tool_call", toolCallId, status: "in_progress", rawInput, _meta: meta });
      updates.push({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", _meta: meta });
    } else {
      updates.push({ sessionUpdate: "tool_call", toolCallId, status: "completed", rawInput, _meta: meta });
    }
  });
  const exit = { toolCallId: "call-exit", _meta: GROK_TOOL("exit_plan_mode") };
  if (live) {
    updates.push({ sessionUpdate: "tool_call", ...exit, title: "exit_plan_mode", rawInput: {} });
    updates.push({ sessionUpdate: "tool_call_update", ...exit, status: "completed", rawInput: { variant: "ExitPlanMode" }, rawOutput: exitOutput });
  } else {
    updates.push({ sessionUpdate: "tool_call", ...exit, status: "completed", title: "Plan: Exit", rawInput: { variant: "ExitPlanMode" }, rawOutput: exitOutput });
  }
  return updates;
}

function trackedPlans(updates: Array<Record<string, unknown>>): string[] {
  const tracker = new GrokExitPlanTracker();
  return updates.flatMap((update) => {
    const plan = tracker.observe(update, update.toolCallId as string);
    return plan ? [plan] : [];
  });
}

const scenarioArb = fc.array(editArb, { maxLength: 8, size: "max" }).map((edits) => {
  let current: string | undefined;
  return edits.map((edit) => {
    const input = editInput(edit, current);
    if (input) current = oracle([...(current === undefined ? [] : [{ old_string: "", new_string: current }]), input]);
    return input;
  });
});

describe("GrokExitPlanTracker", () => {
  it("shows the plan Grok wrote, once, the same live and replayed", () => {
    fc.assert(fc.property(scenarioArb, fc.boolean(), (inputs, approved) => {
      const expected = oracle(inputs);
      // An approved call reports the plan too; an abandoned one reports nothing.
      const exitOutput = approved && expected
        ? { type: "ExitPlanMode", PlanReady: { plan_content: expected, plan_file_path: PLAN_PATH } }
        : null;
      const live = trackedPlans(events(inputs, true, exitOutput));
      const replay = trackedPlans(events(inputs, false, exitOutput));
      expect(live).toEqual(replay);
      expect(live).toEqual(expected ? [expected] : []);
    }));
  });

  it("falls back to an approved call's report when the plan file was never seen", () => {
    const tracker = new GrokExitPlanTracker();
    expect(tracker.observe({
      sessionUpdate: "tool_call", toolCallId: "x", status: "completed",
      rawInput: { variant: "ExitPlanMode" }, rawOutput: { PlanReady: { plan_content: "# Plan\n" } },
    }, "x")).toBe("# Plan");
  });

  it("shows nothing when an edit cannot be followed and no report names the plan", () => {
    const tracker = new GrokExitPlanTracker();
    tracker.observe({ sessionUpdate: "tool_call", toolCallId: "e", status: "completed",
      rawInput: { file_path: PLAN_PATH, old_string: "missing", new_string: "x" } }, "e");
    expect(tracker.observe({ sessionUpdate: "tool_call", toolCallId: "x", status: "completed",
      _meta: GROK_TOOL("exit_plan_mode") }, "x")).toBeUndefined();
  });

  it("ignores edits to other files and edits that did not complete", () => {
    const tracker = new GrokExitPlanTracker();
    tracker.observe({ sessionUpdate: "tool_call", toolCallId: "a", status: "completed",
      rawInput: { file_path: "/work/repo/plan.md", old_string: "", new_string: "not the session plan" } }, "a");
    tracker.observe({ sessionUpdate: "tool_call", toolCallId: "b", status: "failed",
      rawInput: { file_path: PLAN_PATH, old_string: "", new_string: "# Failed" } }, "b");
    expect(tracker.observe({ sessionUpdate: "tool_call", toolCallId: "x", _meta: GROK_TOOL("exit_plan_mode") }, "x"))
      .toBeUndefined();
  });
});

describe("normalizer: Grok exit_plan_mode as a proposed plan", () => {
  // From the Grok 1.0.92 capture: the plan file edit, then the exit call.
  const capture = (live: boolean) => events([
    { variant: "SearchReplace", file_path: PLAN_PATH, old_string: "", new_string: "# Add subtract(a, b)\n\n1. Add it\n2. Test it\n" },
  ], live, null);

  function plansAndOrder(updates: Array<Record<string, unknown>>) {
    const normalizer = new AcpSessionReplayNormalizer();
    let replay = normalizer.replay();
    updates.forEach((update, index) => {
      replay = normalizer.apply({ sessionId: "s-1", update, receivedAt: 1_700_000_000_000 + index });
    });
    return {
      plans: replay.entries.filter((entry) => entry.type === "plan"),
      order: replay.entries.map((entry) => entry.type),
    };
  }

  it("draws the same proposed plan after the exit call, live and on reload", () => {
    const live = plansAndOrder(capture(true));
    const reload = plansAndOrder(capture(false));
    expect(live.plans).toEqual([expect.objectContaining({ markdown: "# Add subtract(a, b)\n\n1. Add it\n2. Test it", steps: [] })]);
    expect(reload.plans.map((plan) => [plan.id, plan.markdown])).toEqual(live.plans.map((plan) => [plan.id, plan.markdown]));
    expect(reload.order).toEqual(live.order);
    // The plan follows the exit call's own row, so it is the turn's last word.
    expect(live.order.at(-1)).toBe("plan");
  });
});
