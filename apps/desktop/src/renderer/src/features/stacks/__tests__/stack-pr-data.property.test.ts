import fc from "fast-check";
import { expect, it } from "vitest";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { stackUnsettledReason } from "@pwragent/shared/stacks/stack-automation";
import { compactStackMembership, type StackLayerHealth, type StackSummary } from "@pwragent/shared/stacks/stack-status";
import { resolveLifecycleState } from "../../pr-status/pr-chip-state";
import { describeStackLayerHealth, groupStackRollup, stackLayerReadiness, stackRepository } from "../stack-pr-data";

const open: PrSummary = {
  provider: "github.com", org: "example", repo: "ledger", number: 10,
  url: "https://github.com/example/ledger/pull/10", title: "Ledger change", state: "passing", lifecycleState: "open",
};

const health = fc.constantFrom<StackLayerHealth>(
  "in_sync", "needs_restack", "parent_merged", "needs_push", "drift", "remote_ahead", "held", "ambiguous", "unknown",
);

it("keeps merged status and shows a warning only while an operation can still block the stack", () => {
  fc.assert(fc.property(health, fc.boolean(), fc.boolean(), (health, legacy, heldByLowerLayer) => {
    const merged: PrSummary = legacy
      ? { ...open, lifecycleState: undefined, state: "merged" }
      : { ...open, lifecycleState: "merged" };
    const layer = {
      branch: "ledger",
      health,
      heldBy: heldByLowerLayer ? { branch: "base", number: 9, reason: "needs push" as const } : undefined,
    };
    const operationInProgress = stackUnsettledReason({ ...layer, merged: true }) === "stack operation in flight";
    const presentation = describeStackLayerHealth(layer, merged);
    expect({
      ...presentation,
      readiness: stackLayerReadiness(merged, "merged", presentation.label),
    }).toEqual({
      label: operationInProgress ? "stack operation in progress" : undefined,
      stale: false,
      warnOnTag: operationInProgress,
      readiness: "merged",
    });
  }));
});

it("takes merge evidence from the attachment or its matching stack detail", () => {
  fc.assert(fc.property(
    fc.boolean(), fc.boolean(), fc.constantFrom("matching", "other stack", "other repository"),
    (attachmentMerged, detailMerged, detailIdentity) => {
      const pr: PrSummary = attachmentMerged ? { ...open, lifecycleState: "merged" } : open;
      const stack: StackSummary = {
        key: "ledger", name: "ledger", repository: stackRepository(pr), trunk: "main", inferred: true,
        layers: [
          { branch: "ledger", parent: "main", health: "needs_push", role: "holder", pullRequest: { number: pr.number } },
          { branch: "ledger-next", parent: "ledger", health: "in_sync", role: "holder" },
        ],
      };
      const thread: NavigationThreadSummary = {
        id: "ledger", title: "Ledger", titleSource: "explicit", source: "codex", inbox: { inInbox: false },
        linkedDirectories: [], prs: [pr], stackMemberships: [compactStackMembership(stack, 1)!],
      };
      const snapshot: StackSummary = {
        ...stack,
        ...(detailIdentity === "other stack" ? { key: "other" } : {}),
        ...(detailIdentity === "other repository" ? { repository: "github.com:example/other" } : {}),
        layers: [
          { ...stack.layers[0]!, pullRequest: { number: pr.number, lifecycleState: detailMerged ? "merged" : "open" } },
          stack.layers[1]!,
        ],
      };
      const [group] = groupStackRollup([pr], thread, [snapshot]);
      expect(group && "rows" in group && group.rows.map(({ pr }) => ({
        url: pr.url,
        lifecycle: resolveLifecycleState(pr),
      }))).toEqual([{
        url: pr.url, lifecycle: attachmentMerged || (detailMerged && detailIdentity === "matching") ? "merged" : "open",
      }]);
    },
  ));
});
