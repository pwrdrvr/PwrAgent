import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { dreamingProposal } from "../savings-dreaming";

/** The card text the Dreaming workflow writes (dreamingCards in main). */
function workflowCard(source: string, slug: string, name: string, runs: number, micros: number, tokens: number) {
  const detail = source + " · " + runs + " runs in 7 days · " + (micros / 1e6).toFixed(2)
    + " USD · " + tokens + " tokens. Test this draft with " + name + " " + JSON.stringify({ slug });
  return {
    id: "todo-" + slug, backend: "codex", threadId: "dreamer", kind: "handoff", status: "open",
    key: "dreaming-" + slug, title: "Review " + name.replaceAll("_", " ") + " for " + slug, detail,
  } as ThreadTodo;
}

const names = { script_test: "Script", routing_rule_test: "Routing rule", workflow_validate: "Workflow change" };

describe("Dreaming proposal cards", () => {
  it("recovers the kind, slug and evidence of every card the workflow writes", () => {
    fc.assert(fc.property(
      fc.stringMatching(/^[A-Z][A-Za-z ]{0,20}$/),
      fc.stringMatching(/^[\w.-]{1,80}$/),
      fc.constantFrom(...Object.keys(names) as (keyof typeof names)[]),
      fc.nat(10_000), fc.nat(50_000_000), fc.nat(5_000_000),
      (source, slug, name, runs, micros, tokens) => {
        const proposal = dreamingProposal(workflowCard(source, slug, name, runs, micros, tokens));
        expect(proposal).toMatchObject({ kind: names[name], slug });
        expect(proposal!.draft).toBe(name + " " + JSON.stringify({ slug }));
        expect(proposal!.evidence).toBe(source + " · " + runs + " runs in 7 days · "
          + (micros / 1e6).toFixed(2) + " USD · " + tokens + " tokens");
      },
    ));
  });

  it("ignores cards that are not open Dreaming cards", () => {
    fc.assert(fc.property(
      fc.option(fc.string(), { nil: undefined }), fc.constantFrom("open", "done", "dismissed"),
      (key, status) => {
        const card = { ...workflowCard("Token Miser", "x", "script_test", 1, 1, 1), key, status } as ThreadTodo;
        expect(dreamingProposal(card) !== undefined).toBe(status === "open" && Boolean(key?.startsWith("dreaming-")));
      },
    ));
  });

  it("keeps a card with an unknown title as a plain proposal", () => {
    const card = { ...workflowCard("Factory", "y", "script_test", 2, 3, 4), title: "Check nightly spend" };
    expect(dreamingProposal(card)).toMatchObject({ kind: "Proposal", slug: "Check nightly spend" });
  });
});
