import fc from "fast-check";
import { expect, it } from "vitest";
import type { SetupProposal } from "@pwragent/shared/setup-proposal";
import { setupReceiptKey, setupSettled, threadSetupRows } from "../setup-receipts";

const proposal: SetupProposal = {
  id: "setup", version: 1, origin: { backend: "codex", threadId: "origin" }, agent: null, createdAt: 0, expiresAt: 900_000,
  authority: "one-shot", approvedGrants: [], status: "blocked",
  plan: { instanceId: "local", projectKey: "directory:/fixture", repositoryKey: "github.com/a/b", revision: "r", head: "abc",
    requiredGrants: [], prerequisites: [], changes: [] },
};

it("never collapses or hides a request that still needs the operator", () => {
  const statuses: SetupProposal["status"][] = [
    "pending", "applying", "applied", "partial", "denied", "stale", "expired", "failed", "blocked",
  ];
  const item = fc.record({
    version: fc.integer({ min: 1, max: 3 }), status: fc.constantFrom(...statuses), closed: fc.boolean(),
    deliveryFailed: fc.boolean(), bootstrapUncertain: fc.boolean(),
  }).map(({ closed, ...rest }): SetupProposal => ({ ...proposal, ...rest, ...(closed ? { closedAt: 200 } : {}) }));
  fc.assert(fc.property(item, item, (first, next) => {
    // Oracle: finished means nothing is left to decide, retry or refresh into effect.
    const finished = ["denied", "applied", "expired"].includes(first.status)
      || first.status === "partial" && first.closedAt !== undefined;
    expect(setupSettled(first)).toBe(finished);
    const shown = (p: SetupProposal) => [p.version, p.status, p.closedAt, p.deliveryFailed, p.bootstrapUncertain].join();
    expect(setupReceiptKey(first) === setupReceiptKey(next)).toBe(shown(first) === shown(next));
  }), { numRuns: 100 });
});

it("hides only dismissed results and refusals that a newer request replaced", () => {
  const item = fc.record({
    // Weighted so that most runs hold a plain refusal with a newer request for the same project.
    thread: fc.constantFrom(0, 0, 0, 1), project: fc.constantFrom(0, 0, 0, 1),
    closed: fc.boolean(), applied: fc.constantFrom(false, false, true), dismissed: fc.constantFrom(false, false, true),
    // An approved attempt may have saved something even when it ended as a refusal.
    attempt: fc.constantFrom(undefined, "approved" as const, "readback" as const),
    warning: fc.constantFrom(undefined, undefined, undefined, "deliveryFailed" as const, "deliveryUncertain" as const, "bootstrapUncertain" as const),
    status: fc.constantFrom<SetupProposal["status"]>("pending", "blocked", "applying", "applied", "partial", "denied", "stale", "expired", "failed"),
  });
  fc.assert(fc.property(fc.array(item, { maxLength: 8, size: "max" }), (items) => {
    const rows = items.map(({ thread, project, closed, applied, attempt, warning, status }, i): SetupProposal => ({
      ...proposal, id: String(i), status, createdAt: i, origin: { backend: "codex", threadId: String(thread) },
      plan: { ...proposal.plan, projectKey: String(project) },
      ...(closed ? { closedAt: 200 } : {}), ...(warning ? { [warning]: true } : {}),
      ...(applied ? { applied: { version: 1, grants: ["pr_late"], readback: [] } } : {}),
      ...(attempt === "approved" ? { approvedGrants: ["pr_late" as const] } : {}),
      ...(attempt === "readback" ? { outcome: { status: "failed", readback: [{ setting: "pr_late", value: true }], remaining: [] } } : {}),
    }));
    const dismissed = new Set(rows.filter((_, i) => items[i].dismissed).map(setupReceiptKey));
    const expected = items.flatMap((entry, i) => {
      if (entry.thread !== 0) return [];
      const newer = items.some((other, j) => j > i && other.thread === 0 && other.project === entry.project);
      const changedNothing = ["denied", "expired"].includes(entry.status)
        && !entry.applied && !entry.attempt && !entry.warning;
      const finished = ["denied", "expired", "applied"].includes(entry.status) || entry.status === "partial" && entry.closed;
      return newer && changedNothing || finished && entry.dismissed ? [] : [String(i)];
    }).reverse();
    expect(threadSetupRows(rows, { backend: "codex", threadId: "0" }, dismissed).map((p) => p.id)).toEqual(expected);
  }), { numRuns: 100 });
});
