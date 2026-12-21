import fc from "fast-check";
import { expect, it } from "vitest";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import { OwnerTranscripts } from "@pwragent/owner-core/owner-transcripts";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { historySegments } from "../app-server/pwf3-history-projection";
import { createDesktopEventPublisher } from "../federation/pwf3-desktop-event-publisher";
import { createSimulatedClock } from "./helpers/dst-kit";

const thread = { backend: "codex", threadId: "t" } as const;
const operations = fc.array(fc.constantFrom("a", "λ", "😀", "tick", "jump", "read", "cancel"), {
  minLength: 5, maxLength: 35, size: "max",
});

async function replay(commands: string[], scheduler: fc.Scheduler) {
  const clock = createSimulatedClock();
  const timers = new Map<() => void, number>();
  let emit!: (event: AgentEvent) => void;
  let elapsed = 0;
  const transcripts = new OwnerTranscripts({
    onEvent(listener) { emit = listener; return () => {}; },
  }, (run, delay) => {
    timers.set(run, elapsed + delay);
    return () => { timers.delete(run); };
  });
  const publisher = createDesktopEventPublisher({
    owner: "owner", transcripts, authorized: () => true,
    server: new NativeSubscriptionServer({ localId: "owner", authorize: () => undefined }),
  });
  const life = new AbortController();
  const feed = publisher.thread("viewer", thread, life.signal);
  const { backend, threadId } = thread;
  emit({ backend, notification: { method: "turn/started", params: { threadId, turn: { id: "u" } } } });
  // Model the provider's raw answer independently of its possibly lagging
  // page. A snapshot must expose exactly the committed prefix at its cursor.
  let raw = "", committed = "", deadline = Infinity, seq = 1n;
  const issue = () => {
    const page = raw;
    return scheduler.schedule(Promise.resolve(), "history").then(() => {
      if (life.signal.aborted) return;
      const result = feed.capture({
        length: 1, snapshotId: "page", snapshot: { epoch: 0n, seq: 0n }, indexOf: () => 0,
        at: () => ({ turnId: "u", items: historySegments([{
          itemId: "i", role: "assistant", origin: "message", offset: 0, content: page,
        }]) }),
      });
      expect(result.at(0).items.map(item => item.content).join("")).toBe(committed);
      expect(result.snapshot.seq).toBe(seq);
    });
  };
  const pending: Promise<void>[] = [];
  try {
    for (const op of commands) {
      if (op === "cancel") {
        life.abort();
        break;
      } else if (op === "read") pending.push(issue());
      else if (op === "jump") clock.jump(-100);
      else if (op === "tick") {
        elapsed += 25;
        clock.advance(25);
        if (deadline <= elapsed) {
          committed = raw;
          deadline = Infinity;
          seq++;
        }
        for (const [run, due] of timers) if (due <= elapsed) run();
      } else {
        raw += op;
        deadline = Math.min(deadline, elapsed + 50);
        emit({ backend, notification: { method: "item/agentMessage/delta", params: { threadId, turnId: "u", itemId: "i", delta: op } } });
      }
      expect(feed.cursor().seq).toBe(seq);
      expect(timers.size).toBe(Number(deadline !== Infinity));
      if (scheduler.count() && op === "tick") await scheduler.waitOne();
    }
    if (!life.signal.aborted) pending.push(issue());
    await scheduler.waitAll();
    await Promise.all(pending);
    life.abort();
    expect(timers.size).toBe(0);
  } finally {
    publisher.dispose();
    clock.restore();
  }
}

it("keeps lagging and reordered provider reads at the committed byte boundary", async () => {
  await fc.assert(fc.asyncProperty(operations, fc.scheduler(), replay), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
});
