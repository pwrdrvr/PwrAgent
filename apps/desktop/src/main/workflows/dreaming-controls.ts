import { defineScript } from "@pwragent/owner-core/script-registry";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { DreamingActor } from "@pwragent/shared/automation-savings";
import { workflowCheck, validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { TurnRoutingService } from "../turn-routing";
import { runScript } from "../scripts/script-runner";
import { dreamingDraft, proposalChoices, proposalKey } from "./dreaming-workflow";

type Draft = NonNullable<Awaited<ReturnType<typeof dreamingDraft>>>;

// Cards are editable, so never execute source or arguments read from a card.
// Rebuild the draft from its constrained identity and compare the whole payload.
export async function verifiedDraft(
  todo: ThreadTodo | undefined, actor: DreamingActor, env: Parameters<typeof dreamingDraft>[3],
) {
  workflowCheck(todo && todo.status === "open" && todo.backend === actor.backend && todo.threadId === actor.threadId,
    "Open this proposal in its original Agent");
  const source = todo.detail?.split(" · ", 1)[0];
  const slug = todo.title.match(/ for ([\w.-]{1,80})$/)?.[1];
  workflowCheck(todo.action?.type === "send_message" && todo.action.target.backend === actor.backend
    && todo.action.target.threadId === actor.threadId, "Unknown review destination");
  const firstLine = todo.action.prompt.split("\n", 1)[0]!;
  const [evidence, body] = firstLine.split(" Test this draft with ");
  workflowCheck(todo.detail === firstLine || todo.detail === evidence, "Draft evidence changed");
  const [name, json] = (body ?? "").split(/ (.*)/s);
  workflowCheck(source && ["workflow", "factory", "automation", "token_miser", "procedure"].includes(source)
    && slug && name && Object.hasOwn(proposalChoices, name), "Unknown proposal");
  const choice = proposalChoices[name as keyof typeof proposalChoices];
  workflowCheck(todo.key === proposalKey(source, slug, choice), "Proposal identity changed");
  const draft = await dreamingDraft(choice, source, slug, env);
  workflowCheck(draft && draft.name === name && JSON.stringify(draft.args) === json,
    "This draft changed. Run Dreaming again before testing.");
  return { draft, source, slug };
}

export async function testDraft(draft: Draft, routing?: TurnRoutingService) {
  switch (draft.name) {
    case "script_test": {
      const script = defineScript(draft.args, draft.args.source);
      const kv = new Map<string, string>();
      const deny = async () => { throw new Error("Unexpected external call in script control"); };
      const trial = (snapshot: string[]) => runScript(script, { snapshot }, {
        project: "dreaming-test", tool: deny, decision: deny, prompt: deny,
      }, {
        read: (_, key) => kv.get(key),
        finish: (_, record, changes) => {
          if (record.status === "succeeded") {
            for (const [key, value] of changes) if (value !== null) kv.set(key, value);
          }
        },
      });
      const first = await trial(["sample"]);
      const same = await trial(["sample"]);
      const changed = await trial(["changed"]);
      const passed = first.status === "succeeded" && same.status === "no_op" && changed.status === "succeeded";
      return { passed, detail: passed ? "Isolated test passed. New inputs ran, repeated inputs skipped, changed inputs ran."
        : "The script failed its repeated or changed input control." };
    }
    case "routing_rule_test": {
      workflowCheck(routing, "Routing unavailable");
      const { context, rule } = draft.args;
      const candidate = { ...rule, version: 0 };
      const hit = await routing.preview(context, candidate);
      const miss = await routing.preview({ ...context, callerKind: "thread" }, candidate);
      const passed = !hit.diagnostics.length && hit.matchedRuleIds.includes(rule.id)
        && hit.effective.reasoningEffort === "low" && !miss.matchedRuleIds.includes(rule.id);
      return { passed, detail: passed ? "The workflow role matched at low effort. A regular thread did not match."
        : "The rule did not isolate the target role or conflicts with current routing." };
    }
    case "workflow_validate": {
      const graph = validateWorkflowGraph(draft.args.graph);
      const passed = graph.nodes[0]?.type === "match" && graph.nodes[1]?.type === "sub_workflow"
        && graph.edges.some(e => e.port === "false" && e.exit === "unchanged")
        && graph.edges.some(e => e.port === "true" && e.to === "run");
      return { passed, detail: passed ? "Graph validated. Unchanged inputs exit before the referenced workflow. No steps ran."
        : "The graph did not guard both branches." };
    }
  }
}
