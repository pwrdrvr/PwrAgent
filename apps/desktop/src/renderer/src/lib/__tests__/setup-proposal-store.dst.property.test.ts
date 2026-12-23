import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { SetupProposal } from "@pwragent/shared/setup-proposal";
import type { DesktopApi } from "../desktop-api";
import { setupStore } from "../useSetupProposals";

type Command =
  | { kind: "decide"; card: number }
  | { kind: "transition"; card: number }
  | { kind: "failRead" }
  | { kind: "remount" };

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("decide" as const), card: fc.nat(1) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("transition" as const), card: fc.nat(1) }) },
  fc.constant({ kind: "failRead" as const }),
  fc.constant({ kind: "remount" as const }),
);

const row = (id: string): SetupProposal => ({
  id, version: 1, origin: { backend: "codex", threadId: id }, agent: null, createdAt: 0,
  expiresAt: Number.MAX_SAFE_INTEGER, authority: "one-shot", approvedGrants: [], status: "pending",
  plan: { instanceId: "local", projectKey: "directory:/fixture", repositoryKey: "github.com/a/b", revision: "r", head: "abc",
    requiredGrants: ["pr_late"], prerequisites: [], changes: [] },
});

/**
 * The owner numbers every change. Reads, clicks and notices cross in any order.
 * A card must stay busy until it shows the result of its own click, never show
 * an older version again, and settle on what the owner holds.
 */
async function replay(s: fc.Scheduler, commands: Command[]) {
  const owner = [row("a"), row("b")];
  const listeners = new Set<() => void>();
  const sending = new Set<string>();
  let failing = false;
  const change = (id: string) => {
    const index = owner.findIndex((item) => item.id === id);
    owner[index] = { ...owner[index], version: owner[index].version + 1 };
    listeners.forEach((listener) => listener());
    return owner[index].version;
  };
  const results = new Map<string, number>();
  const store = setupStore({
    async listSetupProposals() {
      await s.schedule(Promise.resolve(), "read");
      if (failing) { failing = false; throw new Error("offline"); }
      const rows = structuredClone(owner);
      await s.schedule(Promise.resolve(), "read arrives");
      return rows;
    },
    async decideSetupProposal({ id, version }) {
      expect(sending.has(id), "one click in flight").toBe(false);
      sending.add(id);
      try {
        await s.schedule(Promise.resolve(), "decide");
        if (owner.find((item) => item.id === id)!.version !== version) throw new Error("Proposal version changed.");
        results.set(id, change(id));
        await s.schedule(Promise.resolve(), "decide arrives");
        return structuredClone(owner.find((item) => item.id === id)!);
      } finally {
        sending.delete(id);
      }
    },
    onSetupProposalsChanged(listener) {
      const notify = () => { void s.schedule(Promise.resolve(), "notice").then(() => { if (listeners.has(notify)) listener(); }); };
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
  } as Pick<DesktopApi, "listSetupProposals" | "decideSetupProposal" | "onSetupProposalsChanged"> as DesktopApi);
  const shown = new Map<string, number>();
  const observe = () => {
    const { proposals = [], busy, error } = store.snapshot();
    for (const { id, version } of proposals) {
      expect(version, "older version shown again").toBeGreaterThanOrEqual(shown.get(id) ?? 0);
      shown.set(id, version);
      if (!busy.has(id) && !sending.has(id) && !error) {
        expect(version, "actions returned before the result").toBeGreaterThanOrEqual(results.get(id) ?? 0);
      }
    }
  };
  let failure: unknown;
  const listener = vi.fn(() => { try { observe(); } catch (error) { failure ??= error; } });
  let unsubscribe = store.subscribe(listener);
  const clicks: Promise<void>[] = [];
  const settle = async () => {
    for (let quiet = 0; quiet < 3;) {
      if (s.count()) { quiet = 0; await s.waitOne(); } else quiet++;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  for (const c of commands) {
    if (s.count()) await s.waitOne();
    if (c.kind === "decide") {
      const item = store.snapshot().proposals?.[c.card];
      if (item) clicks.push(store.decide({ id: item.id, version: item.version, action: "deny" }));
    } else if (c.kind === "transition") change(owner[c.card].id);
    else if (c.kind === "failRead") failing = true;
    else { unsubscribe(); unsubscribe = store.subscribe(listener); }
  }
  await settle();
  await Promise.all(clicks);
  if (store.snapshot().error) { failing = false; void store.refresh(); await settle(); }
  if (failure) throw failure;
  expect(store.snapshot().proposals).toEqual(owner);
  expect([...store.snapshot().busy]).toEqual([]);
  unsubscribe();
}

// Shrunk from the property: a later notice replaced the read that followed the
// click, and the card offered its actions again on the version already decided.
it("keeps a card busy when a newer read replaces the one after its click", async () => {
  await replay(fc.schedulerFor([1, 2, 3, 5, 4, 7, 9, 11, 12, 8, 6, 10, 13, 16, 14, 17, 18, 15]), [
    { kind: "decide", card: 0 }, { kind: "transition", card: 0 }, { kind: "decide", card: 0 },
    { kind: "decide", card: 0 }, { kind: "transition", card: 0 }, { kind: "decide", card: 1 },
  ]);
});

it("keeps a card busy until its own result is shown and settles on the owner's state", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(command, { minLength: 1, maxLength: 20, size: "max" }), replay),
    { numRuns: Number(process.env.MBT_RUNS ?? 20) });
});
