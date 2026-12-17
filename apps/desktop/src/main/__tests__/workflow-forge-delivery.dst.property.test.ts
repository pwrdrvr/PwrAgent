import fc from "fast-check";
import { expect, it } from "vitest";
import { parseTurnRouteContext } from "@pwragent/shared/turn-routing";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowForgeMatch } from "@pwragent/shared/workflow-setup";
import { deliverForge, forgeFingerprint, type ForgeDelivery } from "../workflows/forge-delivery";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

function selection(revision: number): WorkflowForgeMatch {
  return {
    actor: { backend: "codex", threadId: "agent" }, slug: "ci-check", version: 1, revision, since: 100, values: {},
    binding: { kind: "forge", enabled: true, event: "ci-failure", scope: "all", projects: [], input: {} },
  };
}

function sample(match: WorkflowForgeMatch, head: string): ForgeDelivery {
  return {
    match, canAdmit: async () => true,
    pr: {
      provider: "github.com", org: "Org", repo: "Repo", number: 5, title: "example", state: "failing",
      url: "https://github.com/org/repo/pull/5", headSha: head.repeat(40), checkState: "failing",
      lifecycleState: "open", mergeState: "mergeable", reviewState: "ready_for_review", commitShas: [],
    },
    context: {
      event: "ci-failure", prKey: "github.com/org/repo#5", project: "/a/repo",
      repository: { host: "github.com", provider: "github", owner: "org", repo: "repo" },
      owner: { backend: "claude", threadId: "owner" },
    },
  };
}

it("accepts named route selectors with saved prompts exactly as the routing contract does", () => {
  const graph = (selector: string, template = "team.review") => validateWorkflowGraph({
    slug: "review", id: "review", version: 1, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
    nodes: [{ id: "review", type: "agent_turn", template, role: "review", selector, backend: "codex",
      model: "example", reasoningEffort: "low", costUsd: 1, timeoutMs: 5000 }],
    edges: [{ from: "review", port: "ok", exit: "done" }],
  });
  for (const selector of ["team.review", "@project/review:fast", "group[2]", "", "bad value", "x".repeat(161)]) {
    const context = { backend: "codex", role: "review", selector };
    const valid = (() => {
      try { return parseTurnRouteContext(context).selector === selector; } catch { return false; }
    })();
    if (valid) expect(graph(selector).nodes[0]).toMatchObject({ selector, template: "team.review" });
    else expect(() => graph(selector)).toThrow();
  }
  expect(() => graph("team", "../private")).toThrow();
});

it("keeps immutable workflow versions readable with pre-selector role labels", () => {
  for (const role of ["code reviewer", "Café / QA", "x".repeat(512)]) {
    const graph = validateWorkflowGraph({
      slug: "legacy", id: "legacy", version: 1, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
      nodes: [{ id: "check", type: "agent_turn", role, template: "review", backend: "codex",
        model: "example", reasoningEffort: "low", costUsd: 1, timeoutMs: 5000 }],
      edges: [{ from: "check", port: "ok", exit: "done" }],
    });
    expect(graph.nodes[0]).toMatchObject({ role });
  }
});

it("keeps comment edits distinct from duplicates, regardless of selected workflow or head", () => {
  const event = sample(selection(1), "a");
  event.context.event = "pr-review";
  event.feedback = { kind: "inline", commentId: 2, revision: "original" };
  const key = forgeFingerprint(event);
  event.pr.headSha = "c".repeat(40);
  event.match = { ...selection(2), slug: "copy", version: 2 };
  expect(forgeFingerprint(event)).toBe(key);
  event.feedback.revision = "edited";
  expect(forgeFingerprint(event)).not.toBe(key);
});

it("admits each head once across a rebind, overlapping observers and restart", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom("revision", "actor", "pause"), async (s, change) => {
    const clock = createSimulatedClock(1000);
    const initial = selection(1);
    let live: WorkflowForgeMatch | undefined = initial;
    const journal = new Set<string>();
    const accepted: string[] = [];
    const deliver = (match: WorkflowForgeMatch, head: string, race = true) => {
      const event = sample(match, head);
      if (race) event.canAdmit = () => s.schedule(Promise.resolve(true), "lease");
      return deliverForge(event, {
        select: () => live,
        authorize: () => race ? s.schedule(Promise.resolve(), "authorize") : Promise.resolve(),
        prior: key => journal.has(key) ? "previous" : undefined,
        claim: (key, current) => {
          if (!current() || journal.has(key)) return;
          expect(live).toEqual(match);
          journal.add(key);
          accepted.push(head.toLowerCase());
          return "new";
        },
      });
    };
    try {
      let done = false;
      const work = Promise.all([
        deliver(initial, "a"), deliver(initial, "A"), deliver(initial, "b"),
        s.schedule(Promise.resolve(), "edit").then(() => {
          clock.jump(-500);
          live = change === "pause" ? undefined : change === "actor"
            ? { ...initial, actor: { ...initial.actor, threadId: "replacement" } } : selection(2);
        }),
      ]).finally(() => { done = true; });
      await drainSchedulerUntil(s, () => done);
      await work;
      expect(await deliver(initial, "d", false)).toBeUndefined();
      live = { ...selection(3), slug: "copy", version: 2 };
      for (const head of ["b", "A", "a", "c"]) await deliver(live, head, false);
      expect(accepted.sort()).toEqual(["a", "b", "c"]);
    } finally {
      clock.restore();
    }
  }), { numRuns: dstRunCount(20) });
});
