import { expect, it } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { FACTORY_PEER_LOCAL_ITEMS_LIMIT, resolveFactoryProjectAutomation } from "@pwragent/shared/factory-workflow";
import { checkedPeerInventory } from "../factory/factory-setup-inventory";
import { projectSetupSnapshot } from "../factory/factory-project-setup";
import { raisesProjectAutomation, readProjectAutomation } from "../settings/factory-project-automation";
import { setupOwner } from "./helpers/factory-setup";

const repo = "github.com/fixture/project";
const thread = {
  threadRef: "pwragent://thread/fixture?backend=codex", status: "idle" as const, hostLabel: "dev",
  title: "Fixture", branches: [], issueReferences: [], pullRequests: [],
};

it("accepts a complete empty inventory but rejects missing, truncated, oversized and malformed replies", () => {
  expect(checkedPeerInventory({ items: [], deliveryOwnership: { [repo]: [] } }, repo, "dev")).toEqual([]);
  const rows = Array.from({ length: FACTORY_PEER_LOCAL_ITEMS_LIMIT }, (_, i) => ({
    ...thread, threadRef: `pwragent://thread/t-${i}?backend=codex`,
  }));
  expect(checkedPeerInventory({ items: [], deliveryOwnership: { [repo]: rows } }, repo, "dev")).toHaveLength(rows.length);
  const invalidReplies: Parameters<typeof checkedPeerInventory>[0][] = [
    undefined, { items: [] }, { items: [], deliveryOwnership: {} },
    { items: [], deliveryOwnership: { [repo]: [] }, truncated: true },
    { items: [], deliveryOwnership: { [repo]: [...rows, thread] } },
    { items: [], deliveryOwnership: { [repo]: [{ ...thread, threadRef: "" }] } },
  ];
  for (const invalid of invalidReplies) expect(() => checkedPeerInventory(invalid, repo, "dev")).toThrow(/dev/);
});

it("an Agent can narrow each grant independently but cannot resume, remove exclusions or attest", () => {
  const state = (mask: number) => ({
    workflowId: "pr-late",
    automation: {
      ...resolveFactoryProjectAutomation(),
      mode: mask & 1 ? "live" as const : "observe" as const,
      paused: !(mask & 2),
      excludedThreadRefs: mask & 4 ? [] : ["excluded"],
      repairAuthority: mask & 8 ? "auto_push" as const : "ask" as const,
      mergeAuthority: mask & 16 ? "auto_low" as const : "observe" as const,
      spendUsd: mask & 32 ? 4 : 0,
    },
  });
  for (let prior = 0; prior < 64; prior++) {
    for (let next = 0; next < 64; next++) {
      if (raisesProjectAutomation(state(prior), state(next)) !== Boolean(next & ~prior)) {
        throw new Error(`Incorrect grant transition ${prior} to ${next}`);
      }
    }
  }
  const approved = state(63);
  expect(raisesProjectAutomation(approved, { ...approved, attestedPlanDigest: "a".repeat(64) })).toBe(true);
  expect(raisesProjectAutomation(approved, { ...approved, automation: { ...approved.automation, turnMaxUsd: 0 } })).toBe(true);
  const decisionCalls = { planDigest: "b".repeat(64), maxUsd: 1 };
  const calling = { ...approved, decisionCalls };
  expect(raisesProjectAutomation(approved, calling)).toBe(true);
  expect(raisesProjectAutomation(calling, { ...calling, decisionCalls: { ...decisionCalls, maxUsd: 0.5 } })).toBe(true);
  expect(raisesProjectAutomation(calling, { ...calling, decisionCalls: { ...decisionCalls, planDigest: "c".repeat(64) } })).toBe(true);
  expect(raisesProjectAutomation(calling, calling)).toBe(false);
  expect(raisesProjectAutomation(calling, approved)).toBe(false);
  const accountRef = "d".repeat(64);
  const withOptions = (review: { accountRef: string; reasoningEffort: string }) => ({
    ...approved, attestedPlanDigest: "a".repeat(64),
    automation: { ...approved.automation, models: { review: "code" }, modelOptions: { review } },
  });
  const saved = withOptions({ accountRef, reasoningEffort: "high" });
  expect(raisesProjectAutomation(saved, withOptions({ reasoningEffort: "high", accountRef }))).toBe(false);
  expect(raisesProjectAutomation(saved, withOptions({ reasoningEffort: "low", accountRef }))).toBe(true);
  expect(raisesProjectAutomation(saved, withOptions({ reasoningEffort: "high", accountRef: "e".repeat(64) }))).toBe(true);
  expect(readProjectAutomation({ automation_mode: "live", automation_paused: "false" }).automation)
    .toMatchObject({ mode: "observe", paused: true, spendUsd: 0 });
});

it("visits each thread and exclusion once even for overlapping worktrees", async () => {
  const key = "directory:/fixture";
  const parsed = parseFactoryPolicy(undefined, { ref: "refs/heads/main", commitOid: "a".repeat(40), found: false });
  const environment = await setupOwner().environment(key);
  for (const size of [128, 256, 512]) {
    let visits = 0;
    const list = (length: number) => new Proxy(Array.from({ length }, (_, i) => String(i)), {
      get: (target, prop, receiver) => {
        if (typeof prop === "string" && /^\d+$/.test(prop)) visits++;
        return Reflect.get(target, prop, receiver);
      },
    });
    const snapshot = projectSetupSnapshot(key, { ...environment, localThreadRefs: list(size) }, parsed, {
      tracked: true, assignment: { workflowId: "pr-late", automation: {
        ...resolveFactoryProjectAutomation(), excludedThreadRefs: list(size / 2),
      } },
    });
    expect(snapshot.eligibleThreadRefs).toHaveLength(size / 2);
    expect(visits).toBe(size + size / 2);
  }
});
