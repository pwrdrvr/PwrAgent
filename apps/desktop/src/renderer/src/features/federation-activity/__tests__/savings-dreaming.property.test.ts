import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { DreamingActor } from "@pwragent/shared/automation-savings";
import {
  DREAMING_EVALUATION_DAYS, dreamingActor, dreamingExitLabel, dreamingProposal, dreamingRunBlock,
  dreamingSchedule, evaluationChangePct, evaluationDaysLeft,
} from "../savings-dreaming";

/** The card text the Dreaming workflow writes (dreamingCards in main). */
function workflowCard(source: string, slug: string, name: string, runs: number, micros: number, tokens: number) {
  const detail = source + " · " + runs + " runs in 7 days · " + (micros / 1e6).toFixed(2)
    + " USD · " + tokens + " tokens. Test this draft with " + name + " " + JSON.stringify({ slug });
  return {
    id: "todo-" + slug, backend: "codex", threadId: "dreamer", kind: "handoff", status: "open",
    key: "dreaming-" + slug, title: "Review " + name.replaceAll("_", " ") + " for " + slug, detail,
  } as ThreadTodo;
}

/** The long form: detail keeps only the evidence, the draft rides the prompt's first line. */
function longCard(source: string, slug: string, name: string, runs: number, micros: number, tokens: number) {
  const short = workflowCard(source, slug, name, runs, micros, tokens);
  const evidence = short.detail!.slice(0, short.detail!.indexOf(" Test this draft with "));
  return {
    ...short,
    detail: evidence,
    action: {
      type: "send_message",
      prompt: short.detail + "\nReport the test result and assess fit. Do not publish or change any configuration.",
      target: { backend: "codex", threadId: "dreamer" },
    },
  } as unknown as ThreadTodo;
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
        for (const card of [workflowCard, longCard]) {
          const proposal = dreamingProposal(card(source, slug, name, runs, micros, tokens));
          expect(proposal).toMatchObject({ kind: names[name], slug });
          expect(proposal!.draft).toBe(name + " " + JSON.stringify({ slug }));
          expect(proposal!.evidence).toBe(source + " · " + runs + " runs in 7 days · "
            + (micros / 1e6).toFixed(2) + " USD · " + tokens + " tokens");
        }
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

  it("prefers a short detail's draft over the prompt, and ignores a prompt without one", () => {
    const long = longCard("Token Miser", "z", "script_test", 1, 1, 1);
    const both = { ...long, detail: "Factory · 9 runs in 7 days. Test this draft with script_test {\"slug\":\"short\"}" };
    expect(dreamingProposal(both as ThreadTodo)).toMatchObject({ evidence: "Factory · 9 runs in 7 days", draft: "script_test {\"slug\":\"short\"}" });
    const plain = { ...long, action: { type: "send_message", prompt: "Look deeper.", target: { backend: "codex", threadId: "dreamer" } } };
    expect(dreamingProposal(plain as unknown as ThreadTodo)).toMatchObject({ draft: undefined });
  });
});

const actor = fc.record({ backend: fc.constantFrom("codex", "claude"), threadId: fc.stringMatching(/^[a-z0-9-]{1,12}$/) }) as
  fc.Arbitrary<DreamingActor>;
const day = 86_400_000;

describe("Dreaming controls", () => {
  it("shows the exact saved project or explicit destination after a scheduling action and nothing private", () => {
    fc.assert(fc.property(fc.constantFrom("projectKey", "targetProjectKey"), fc.string({ minLength: 1 }), (field, name) => {
      const scope = { [field]: "directory:/work/" + name + "/repo" };
      const summary = { id: "one", threadId: "owner", backend: "codex", status: "enabled" } as const;
      const detail = { ...summary, taskPrompt: "Private", scriptInput: { ...scope, secretNote: "Private" } };
      expect(dreamingSchedule(detail)).toEqual({ ...summary, ...scope });
    }));
  });

  it("runs in the scheduled thread, else the chosen Agent, else the last run's", () => {
    fc.assert(fc.property(fc.option(actor, { nil: undefined }), fc.option(actor, { nil: undefined }),
      fc.option(actor, { nil: undefined }), (schedule, chosen, last) => {
        expect(dreamingActor({ schedule, chosen, last })).toEqual(schedule ?? chosen ?? last);
      }));
  });

  it("blocks Run now for exactly one reason, in order: Agent, active run, cooldown", () => {
    const statuses = ["pending", "queued", "running", "waiting", "approval", "completed", "failed", "cancelled", "skipped"];
    fc.assert(fc.property(
      fc.option(actor, { nil: undefined }), fc.option(fc.constantFrom(...statuses), { nil: undefined }),
      fc.integer({ min: 0, max: 10 * day }), fc.option(fc.integer({ min: 0, max: 10 * day }), { nil: undefined }),
      (who, status, now, nextAllowedAt) => {
        const last = status === undefined ? undefined : { status, at: 0, actor: { backend: "codex" as const, threadId: "t" } };
        const block = dreamingRunBlock({ now, actor: who, last, nextAllowedAt });
        const active = status !== undefined && statuses.indexOf(status) < 5;
        const cooling = nextAllowedAt !== undefined && now < nextAllowedAt;
        expect(block?.reason).toBe(!who ? "agent" : active ? "running" : cooling ? "cooldown" : undefined);
        if (block?.reason === "cooldown") expect(block.until).toBe(nextAllowedAt);
      },
    ));
  });

  it("counts down the evaluation window within 0 to 7 days, never rising", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 1e12 }), fc.integer({ min: -day, max: 20 * day }),
      fc.nat(5 * day), (startedAt, offset, later) => {
        const now = startedAt + offset;
        const left = evaluationDaysLeft({ startedAt }, now);
        expect(left).toBeGreaterThanOrEqual(0);
        expect(left).toBeLessThanOrEqual(DREAMING_EVALUATION_DAYS);
        expect(evaluationDaysLeft({ startedAt }, now + later)).toBeLessThanOrEqual(left);
        if (offset >= DREAMING_EVALUATION_DAYS * day) expect(left).toBe(0);
      }));
  });

  it("reports a change only against a positive before value", () => {
    fc.assert(fc.property(fc.double({ min: -1, max: 100, noNaN: true }), fc.option(fc.double({ min: 0, max: 100, noNaN: true }),
      { nil: undefined }), (before, after) => {
      const change = evaluationChangePct({ before, after });
      if (after === undefined || before <= 0) expect(change).toBeUndefined();
      else expect(change).toBeCloseTo((after - before) / before * 100);
    }));
  });

  it("humanizes every exit, and review_ready follows the open cards", () => {
    expect(dreamingExitLabel("review_ready", 2)).toBe("Proposals ready for review");
    expect(dreamingExitLabel("review_ready", 0)).toBe("No new proposals");
    expect(dreamingExitLabel("no_waste", 3)).toBe("No recurring spend worth replacing");
    fc.assert(fc.property(fc.stringMatching(/^[a-z]+(_[a-z]+){0,3}$/), fc.nat(5), (exit, cards) => {
      const label = dreamingExitLabel(exit, cards);
      expect(label).not.toContain("_");
      expect(label.charAt(0)).toBe(label.charAt(0).toUpperCase());
    }));
  });
});
