import fc from "fast-check";
import { expect, it } from "vitest";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { stackUnsettledReason } from "@pwragent/shared/stacks/stack-automation";
import { compactStackMembership, type StackLayerHealth, type StackSummary } from "@pwragent/shared/stacks/stack-status";
import { resolveLifecycleState } from "../../pr-status/pr-chip-state";
import { federationTargetsEqual } from "../../../lib/federated-thread-events";
import { createStackThreadFinder, describeStackLayerHealth, groupStackRollup, stackLayerReadiness, stackRepository, stackThreadKey } from "../stack-pr-data";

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

// Every layer of every stack drawn asks for its thread. The finder answers
// as a scan of the navigation's threads would (the first with the key on
// the owner's instance) and keys each thread once per snapshot, however
// many layers ask. A scan per layer cost layers x threads.
it("finds a stack layer's thread as a scan would, keying each thread once", () => {
  const instance = fc.constantFrom<"local" | "a" | "b">("local", "a", "b");
  const target = (where: "local" | "a" | "b") => where === "local"
    ? { scope: "local" as const } : { scope: "remote" as const, instanceId: where };
  const threadArb = fc.record({ id: fc.constantFrom("t1", "t2", "t3", "t4"), source: fc.constantFrom("codex", "claude"), where: instance });
  fc.assert(fc.property(
    fc.array(threadArb, { maxLength: 30 }),
    fc.array(fc.record({ id: fc.constantFrom("t1", "t2", "t3", "t5"), source: fc.constantFrom("codex", "claude"), where: instance }), { minLength: 1, maxLength: 20 }),
    (shapes, lookups) => {
      const threads = shapes.map(({ id, source, where }, index) => ({
        id, source, title: `Thread ${index}`, titleSource: "explicit", inbox: { inInbox: false }, linkedDirectories: [],
        ...(where === "local" ? {} : { federation: { ref: { target: target(where) } } }),
      }) as unknown as NavigationThreadSummary);
      let keyed = 0;
      const find = createStackThreadFinder(threads, (thread) => {
        keyed++;
        return stackThreadKey(thread);
      });
      for (const { id, source, where } of lookups) {
        const owner = { federation: where === "local" ? undefined : { ref: { target: target(where) } } } as unknown as NavigationThreadSummary;
        const key = stackThreadKey({ id, source } as NavigationThreadSummary);
        const scanned = threads.find((thread) => stackThreadKey(thread) === key
          && federationTargetsEqual(thread.federation?.ref.target, owner.federation?.ref.target));
        expect(find(owner, key)).toBe(scanned);
      }
      expect(keyed).toBe(threads.length);
    },
  ));
});
