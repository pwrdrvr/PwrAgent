import { expect, it, vi } from "vitest";
import type { AppServerThreadEntry, AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadGoalView } from "@pwragent/shared/contracts/thread-goal";
import type { ThreadHandoffPackageV3 } from "@pwragent/shared/contracts/thread-instance-handoff";
import {
  downstreamCausalMessagingContext, mergeCausalMessagingContext, receivedCausalMessagingContext, type CausalMessagingContext,
} from "@pwragent/shared/messaging-causal-context";
import { validateContinuationManifest } from "@pwragent/federation/thread-continuation-package";
import { latestRequestedTurnId } from "../app-server/causal-messaging-context";
import { SelfStartedTurnAuthority, withSteers } from "../app-server/self-started-turn-authority";

const ann = { ownerId: "telegram", requestId: "ann", connectionId: "bot", surfaceSelector: "topic" };
const annAgain = { ...ann, requestId: "ann-again" };
const bob = { ownerId: "slack", requestId: "bob" };
const ambiguous = { causalMessagingAmbiguous: true as const };

it("gives work a turn causes its contact, the ambiguous mark or nobody, for every kind of origin", () => {
  for (const kind of ["messaging", "agent", "pwragent"] as const) {
    for (const messaging of [undefined, { platform: "telegram" } as unknown as AppServerThreadMessageOrigin["messaging"]]) {
      for (const source of [undefined, ann]) {
        for (const mark of [undefined, true as const]) {
          for (const live of [false, true]) {
            const origin = { kind, messaging, causalMessagingSource: source, causalMessagingAmbiguous: mark };
            const fromMessaging = kind === "messaging" || messaging !== undefined || live;
            expect(downstreamCausalMessagingContext(origin, live), JSON.stringify({ origin, live }))
              .toEqual(mark ? ambiguous : source ? { causalMessagingSource: source } : fromMessaging ? ambiguous : {});
          }
        }
      }
    }
  }
  expect(downstreamCausalMessagingContext(undefined)).toEqual({});
  expect(downstreamCausalMessagingContext(undefined, true)).toEqual(ambiguous);
});

it("merges requesters into one contact only when every one of them is that contact", () => {
  const parties: (CausalMessagingContext | undefined)[] = [
    undefined, {}, { causalMessagingSource: ann }, { causalMessagingSource: annAgain }, { causalMessagingSource: bob }, ambiguous,
  ];
  const people = [0, 0, 1, 1, 2, 3];
  const indexes = parties.keys().toArray();
  const lists = [[], ...indexes.map((a) => [a]), ...indexes.flatMap((a) => indexes.map((b) => [a, b])),
    ...indexes.flatMap((a) => indexes.flatMap((b) => indexes.map((c) => [a, b, c])))];
  for (const list of lists) {
    const merged = mergeCausalMessagingContext(list.map((index) => parties[index]));
    const who = new Set(list.map((index) => people[index]));
    const expected = who.size === 0 || (who.size === 1 && who.has(0)) ? {}
      : who.size === 1 && !who.has(3) ? { causalMessagingSource: parties[list.at(-1)!]!.causalMessagingSource } : ambiguous;
    expect(merged, JSON.stringify(list)).toEqual(expected);
  }
});

it("accepts exactly the contacts a handoff package can name, and takes nothing else from them", () => {
  const accepts = (requestedBy: unknown) => {
    const manifest = {
      version: 3, handoffId: "0f0e9a5c-6c55-4c2c-9d2a-0d6f1b2b3c4d", sourceThreadId: "thread", sourceBackend: "codex", sourceMachine: "Laptop",
      continuation: { backend: "codex", summary: "Done", summarySource: "agent", prompt: "Go on", requestedBy },
    } as unknown as ThreadHandoffPackageV3;
    try {
      validateContinuationManifest(manifest, {});
      return true;
    } catch {
      return false;
    }
  };
  const values = { missing: undefined, empty: "", ok: "id", longest: "x".repeat(1024), long: "x".repeat(1025), wrong: 7, none: null };
  const required = new Set(["ok", "longest"]);
  const optional = new Set(["missing", "empty", "ok", "longest"]);
  for (const [field, allowed] of [
    ["ownerId", required], ["requestId", required], ["instanceId", optional], ["connectionId", optional], ["surfaceSelector", optional],
  ] as const) {
    for (const [label, value] of Object.entries(values)) {
      expect({ field, label, ok: accepts({ causalMessagingSource: { ...ann, [field]: value } }) }).toEqual({ field, label, ok: allowed.has(label) });
    }
  }
  for (const malformed of [{}, null, "ann", 7, [], { causalMessagingSource: "ann" }, { causalMessagingSource: null },
    { causalMessagingAmbiguous: false }, { causalMessagingAmbiguous: "true" }, { causalMessagingAmbiguous: true, causalMessagingSource: ann }]) {
    expect({ malformed, ok: accepts(malformed) }).toEqual({ malformed, ok: false });
  }
  expect(accepts(ambiguous)).toBe(true);
  expect(accepts(undefined)).toBe(true);

  const everyField: Required<NonNullable<CausalMessagingContext["causalMessagingSource"]>> = { ...ann, instanceId: "peer" };
  expect(receivedCausalMessagingContext({ causalMessagingSource: everyField })).toEqual({ causalMessagingSource: everyField });
  expect(receivedCausalMessagingContext({ causalMessagingSource: { ...ann, extra: 1 }, kind: "messaging", fullAccessCleared: true } as never))
    .toEqual({ causalMessagingSource: ann });
  expect(receivedCausalMessagingContext(ambiguous)).toEqual(ambiguous);
  expect(receivedCausalMessagingContext({ causalMessagingAmbiguous: true, causalMessagingSource: ann })).toEqual(ambiguous);
});

it("names the newest turn that did requested work", () => {
  const entry = (id: string, turnId?: string) => ({ id, ...(turnId ? { turn: { id: turnId } } : {}) }) as AppServerThreadEntry;
  expect(latestRequestedTurnId([])).toBeUndefined();
  expect(latestRequestedTurnId([entry("notice")])).toBeUndefined();
  expect(latestRequestedTurnId([entry("a", "one"), entry("b", "two")])).toBe("two");
  expect(latestRequestedTurnId([entry("a", "one"), entry("context-compaction-9", "compact"), entry("notice")])).toBe("one");
  expect(latestRequestedTurnId([entry("context-compaction-9", "compact")])).toBeUndefined();
});

function authority(contexts: Record<string, CausalMessagingContext>) {
  const rows = new Map<string, AppServerThreadMessageOrigin>();
  const ports = {
    readTurn: vi.fn(async ({ turnId }: { turnId: string }) => {
      const context = contexts[turnId];
      if (!context) throw new Error("storage failed");
      return context;
    }),
    read: vi.fn(async (thread: { threadId: string }, id: string) => rows.get(`${thread.threadId}:${id}`)),
    persist: vi.fn(async (thread: { threadId: string }, id: string, origin: AppServerThreadMessageOrigin) => { rows.set(`${thread.threadId}:${id}`, origin); }),
    turnRecordId: (turnId: string) => `turn:${turnId}`,
  };
  return { rows, ports, open: () => new SelfStartedTurnAuthority(ports) };
}
const goal = (changes: Partial<ThreadGoalView> = {}): ThreadGoalView => ({
  threadId: "t", objective: "Ship it", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1, ...changes,
});
const byAnn = { causalMessagingSource: ann };
const byBob = { causalMessagingSource: bob };

it("tells two goals apart by when they were set and by what they ask", async () => {
  const { open, rows } = authority({ ann: byAnn, bob: byBob });
  const goals = open();
  goals.observeGoal("t", goal(), "ann");
  goals.observeGoal("t", goal({ createdAt: 2 }), "bob");
  await expect(goals.goalContext("t", goal({ createdAt: 2 }))).resolves.toEqual(byBob);
  // An earlier goal is still on record, and is not the one in memory.
  await expect(goals.goalContext("t", goal())).resolves.toEqual(byAnn);
  await expect(goals.goalContext("t", goal({ objective: "Ship that" }))).resolves.toBeUndefined();
  await expect(goals.goalContext("other")).resolves.toBeUndefined();
  await expect(goals.goalContext("other", goal())).resolves.toBeUndefined();
  await goals.operatorSetGoal("t", goal());
  await expect(goals.goalContext("t", goal())).resolves.toEqual({});
  await expect(goals.goalContext("t")).resolves.toEqual({});
  await expect(open().goalContext("t", goal())).resolves.toEqual({});
  expect(rows.size).toBe(2);
});

it("refuses rather than frees a turn or goal whose contact cannot be read", async () => {
  const { open } = authority({ ann: byAnn });
  const turns = open();
  const thread = { backend: "claude" as const, threadId: "t" };
  await expect(turns.scheduled(thread, ["ann", "lost"])).resolves.toEqual(ambiguous);
  turns.bind({ ...thread, turnId: "woken" }, async () => { throw new Error("Codex is gone"); });
  await expect(turns.bound({ ...thread, turnId: "woken" })).resolves.toEqual({ kind: "pwragent", ...ambiguous });
  turns.observeGoal("t", goal(), "lost");
  await expect(turns.goalContext("t", goal())).resolves.toEqual(ambiguous);
});

it("marks a turn messaging only when a contact nobody can verify steered it", () => {
  const steers: AppServerThreadMessageOrigin[] = [
    { kind: "agent" }, { kind: "pwragent", ...byAnn }, { kind: "messaging", ...byAnn }, { kind: "messaging" }, { kind: "messaging", ...ambiguous },
  ];
  for (const scheduled of [{}, byAnn, ambiguous]) {
    expect(withSteers(scheduled, [])).toEqual({ kind: "pwragent", ...scheduled });
    for (const steer of steers) {
      const merged = mergeCausalMessagingContext([scheduled, steer]);
      expect(withSteers(scheduled, [steer], "agent"), JSON.stringify({ scheduled, steer })).toEqual({
        kind: steer.kind === "messaging" && !steer.causalMessagingSource ? "messaging" : "agent", ...merged,
      });
    }
  }
});

it("replaces a contact's record when the operator proves to have scheduled the turn", async () => {
  const { open, rows } = authority({});
  const turns = open();
  const turn = { backend: "claude" as const, threadId: "t", turnId: "woken" };
  turns.bind(turn, async () => byAnn);
  await turns.bound(turn);
  expect(rows.get("t:turn:woken")).toEqual({ kind: "pwragent", ...byAnn });
  turns.bind(turn, async () => ({}));
  await expect(turns.bound(turn)).resolves.toEqual({ kind: "pwragent" });
  expect(rows.get("t:turn:woken")).toEqual({ kind: "pwragent" });
  turns.bind({ ...turn, turnId: "operators" }, async () => ({}));
  await turns.bound({ ...turn, turnId: "operators" });
  expect([...rows.keys()]).toEqual(["t:turn:woken"]);
});

it("keeps a turn in memory only while it is the newest or still being saved", async () => {
  const { open } = authority({});
  const turns = open();
  const turn = (turnId: string) => ({ backend: "claude" as const, threadId: "t", turnId });
  const kept = () => ["one", "two", "three"].filter((turnId) => turns.bound(turn(turnId)));
  turns.bind(turn("one"), async () => byAnn);
  await turns.bound(turn("one"));
  let finish = (_context: CausalMessagingContext) => {};
  turns.bind(turn("two"), () => new Promise((resolve) => { finish = resolve; }));
  await vi.waitFor(() => expect(kept()).toEqual(["two"]));
  turns.bind(turn("three"), async () => byAnn);
  await turns.bound(turn("three"));
  expect(kept()).toEqual(["two", "three"]);
  finish(byAnn);
  await vi.waitFor(() => expect(kept()).toEqual(["three"]));
});

it("keeps threads and providers apart", async () => {
  const { open } = authority({ ann: byAnn });
  const turns = open();
  turns.noteRequest({ backend: "claude", threadId: "t" }, byAnn);
  await expect(turns.scheduled({ backend: "claude", threadId: "t" }, [])).resolves.toEqual(byAnn);
  await expect(turns.scheduled({ backend: "acp:grok", threadId: "t" }, undefined)).resolves.toEqual({});
  await expect(turns.scheduled({ backend: "claude", threadId: "u" }, undefined)).resolves.toEqual({});
  expect(turns.join({ backend: "claude", threadId: "t", turnId: "requested" }, { kind: "messaging", ...byAnn })).toBeUndefined();
});
