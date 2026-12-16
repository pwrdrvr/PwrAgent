import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
import { GrokExitPlanTracker } from "../acp/grok-exit-plan";

// Rule: Grok's plan card shows the plan Grok wrote to its session plan.md,
// or nothing, never other text; and a live window and a reload draw the same
// card. Live, an edit arrives as a pending tool_call carrying its input and
// then a completion; replayed, as one completed tool_call. Grok's
// exit_plan_mode call carries no plan when replayed after an abandoned
// request (Grok 1.0.92 capture), and an approved call reports the file.

const PLAN_PATH = "/home/operator/.grok/sessions/%2Fwork%2Frepo/01a27f20/plan.md";
// Repository files Grok may edit while working. Neither is the session plan.
const DECOY_PATHS = ["/work/repo/sessions/notes/plan.md", "/work/repo/plan.md"];
const GROK_TOOL = (name: string) => ({ "x.ai/tool": { version: 1, name, namespace: "grok_build" } });

type Op =
  | { kind: "create"; text: string }
  | { kind: "write"; text: string }
  | { kind: "replace"; pick: number; replacement: string; all: boolean }
  | { kind: "failed"; text: string }
  | { kind: "opaque"; text: string }
  | { kind: "decoy"; path: number; text: string }
  | { kind: "read" }
  | { kind: "exit"; approved: boolean };

// Few distinct lines, so a plan repeats lines and replace_all matters; one
// carries `$&`, which a pattern replacement would expand.
const lineArb = fc.constantFrom("## Context", "- [ ] Add a test", "1. Add subtract", "Cost: $& per run", "Keep add unchanged");
const textArb = fc.array(lineArb, { minLength: 1, maxLength: 5 }).map((lines) => lines.join("\n"));
const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("create" as const), text: textArb }),
  fc.record({ kind: fc.constant("write" as const), text: textArb }),
  fc.record({ kind: fc.constant("replace" as const), pick: fc.nat(), replacement: lineArb, all: fc.boolean() }),
  fc.record({ kind: fc.constant("failed" as const), text: textArb }),
  fc.record({ kind: fc.constant("opaque" as const), text: textArb }),
  fc.record({ kind: fc.constant("decoy" as const), path: fc.nat({ max: DECOY_PATHS.length - 1 }), text: textArb }),
  fc.constant<Op>({ kind: "read" }),
  fc.record({ kind: fc.constant("exit" as const), approved: fc.boolean() }),
);

/** One tool call, as the tracker sees it: its input and how it ended. */
type Call = { input: Record<string, unknown>; status: "completed" | "failed"; tool: string; output?: unknown };

/**
 * Oracle: Grok's own files. Each edit changes the true plan.md the way
 * Grok's tool does, whether or not the tracker can follow its input. Returns
 * the calls Grok makes and the plan each exit call must show, if any.
 */
function grokSession(ops: Op[]): { calls: Call[]; shown: string[] } {
  let truth: string | undefined;
  const calls: Call[] = [];
  const shown: string[] = [];
  const edit = (input: Record<string, unknown>, status: Call["status"] = "completed") =>
    calls.push({ input: { variant: "SearchReplace", file_path: PLAN_PATH, ...input }, status, tool: "search_replace" });
  for (const op of ops) {
    if (op.kind === "create") {
      truth = op.text;
      edit({ old_string: "", new_string: op.text, replace_all: false });
    } else if (op.kind === "write") {
      truth = op.text;
      calls.push({ input: { variant: "Write", file_path: PLAN_PATH, content: op.text }, status: "completed", tool: "write" });
    } else if (op.kind === "replace") {
      if (truth === undefined) continue;
      const lines = truth.split("\n");
      const target = lines[op.pick % lines.length];
      truth = op.all
        ? truth.replaceAll(target, () => op.replacement)
        : truth.replace(target, () => op.replacement);
      edit({ old_string: target, new_string: op.replacement, replace_all: op.all });
    } else if (op.kind === "failed") {
      edit({ old_string: "", new_string: op.text, replace_all: false }, "failed");
    } else if (op.kind === "opaque") {
      // An edit shape the tracker does not know still changes the file.
      truth = op.text;
      calls.push({ input: { variant: "MultiEdit", file_path: PLAN_PATH, edits: [{ text: op.text }] }, status: "completed", tool: "multi_edit" });
    } else if (op.kind === "decoy") {
      calls.push({
        input: { variant: "SearchReplace", file_path: DECOY_PATHS[op.path], old_string: "", new_string: op.text, replace_all: false },
        status: "completed",
        tool: "search_replace",
      });
    } else if (op.kind === "read") {
      // Grok's own reads of the plan, in the shapes the capture shows.
      calls.push({ input: { variant: "ReadFile", target_file: PLAN_PATH }, status: "completed", tool: "read_file" });
      calls.push({ input: { variant: "Grep", path: PLAN_PATH, pattern: "Context" }, status: "completed", tool: "grep" });
    } else {
      const plan = truth?.trim();
      calls.push({
        input: { variant: "ExitPlanMode" },
        status: "completed",
        tool: "exit_plan_mode",
        output: op.approved && plan ? { type: "ExitPlanMode", PlanReady: { plan_content: truth, plan_file_path: PLAN_PATH } } : null,
      });
      if (plan) shown.push(plan);
    }
  }
  return { calls, shown };
}

/** The updates Grok sends for its calls: live, or replayed by session/load. */
function events(calls: Call[], live: boolean, echoInput = false): Array<Record<string, unknown>> {
  return calls.flatMap((call, index) => {
    const toolCallId = `call-${index}`;
    const _meta = GROK_TOOL(call.tool);
    const output = call.output === undefined ? {} : { rawOutput: call.output };
    if (!live) return [{ sessionUpdate: "tool_call", toolCallId, status: call.status, rawInput: call.input, _meta, ...output }];
    return [
      { sessionUpdate: "tool_call", toolCallId, status: "in_progress", rawInput: call.input, _meta },
      { sessionUpdate: "tool_call_update", toolCallId, status: call.status, _meta, ...(echoInput ? { rawInput: call.input } : {}), ...output },
    ];
  });
}

function trackedPlans(updates: Array<Record<string, unknown>>): string[] {
  const tracker = new GrokExitPlanTracker();
  return updates.flatMap((update) => {
    const plan = tracker.observe(update, update.toolCallId as string);
    return plan ? [plan] : [];
  });
}

/** Checks one Grok session against the oracle, live (both completion shapes) and replayed. */
function checkSession(ops: Op[]): void {
  const { calls, shown } = grokSession(ops);
  const replay = trackedPlans(events(calls, false));
  expect(trackedPlans(events(calls, true))).toEqual(replay);
  expect(trackedPlans(events(calls, true, true))).toEqual(replay);
  // Every card is the true plan at its exit call, in order; one the tracker
  // could not follow is left out rather than drawn from stale text.
  let next = 0;
  for (const plan of replay) {
    while (next < shown.length && shown[next] !== plan) next += 1;
    expect(next, `shown ${JSON.stringify(plan)}, expected one of ${JSON.stringify(shown)}`).toBeLessThan(shown.length);
    next += 1;
  }
}

const sessionArb = fc.array(opArb, { minLength: 1, maxLength: 12, size: "max" });

describe("GrokExitPlanTracker", () => {
  it("shows the plan Grok wrote or nothing, once, the same live and replayed", () => {
    fc.assert(fc.property(sessionArb, checkSession));
  });

  it("shows every plan a followed session wrote", () => {
    // Without opaque edits the tracker follows every edit, so it shows them all.
    fc.assert(fc.property(sessionArb.map((ops) => ops.filter((op) => op.kind !== "opaque")), (ops) => {
      const { calls, shown } = grokSession(ops);
      expect(trackedPlans(events(calls, false))).toEqual(shown);
    }));
  });

  // Shrunk counterexamples against the first tracker.
  it("applies a replace_all edit to every occurrence", () => {
    checkSession([
      { kind: "create", text: "- [ ] Add a test\n- [ ] Add a test" },
      { kind: "replace", pick: 0, replacement: "1. Add subtract", all: true },
      { kind: "exit", approved: false },
    ]);
  });

  it("never takes a repository sessions/notes/plan.md for the plan", () => {
    checkSession([
      { kind: "create", text: "## Context" },
      { kind: "decoy", path: 0, text: "Keep add unchanged" },
      { kind: "exit", approved: false },
    ]);
  });

  it("drops a plan it could not follow instead of showing the text before the edit", () => {
    checkSession([
      { kind: "create", text: "## Context" },
      { kind: "opaque", text: "1. Add subtract" },
      { kind: "exit", approved: false },
    ]);
  });

  it("keeps the plan through Grok's own reads of it", () => {
    // Shrunk while making the tracker drop edits it cannot follow: a Grep
    // names plan.md in `path` and carries no edit fields.
    checkSession([
      { kind: "create", text: "## Context" },
      { kind: "read" },
      { kind: "exit", approved: false },
    ]);
    const { calls } = grokSession([{ kind: "create", text: "## Context" }, { kind: "read" }, { kind: "exit", approved: false }]);
    expect(trackedPlans(events(calls, false))).toEqual(["## Context"]);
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
});

describe("normalizer: Grok exit_plan_mode as a proposed plan", () => {
  // From the Grok 1.0.92 capture: the plan file edit, then the exit call.
  const capture = (live: boolean) => events(grokSession([
    { kind: "create", text: "# Add subtract(a, b)\n\n1. Add it\n2. Test it\n" },
    { kind: "exit", approved: false },
  ]).calls, live);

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
