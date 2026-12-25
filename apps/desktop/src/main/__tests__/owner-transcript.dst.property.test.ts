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

it("hides the first text of a turn whose start is not reported yet until that text is sent", () => {
  let emit!: (event: AgentEvent) => void;
  let flush!: () => void;
  const transcripts = new OwnerTranscripts({
    onEvent(listener) { emit = listener; return () => {}; },
  }, run => { flush = run; return () => {}; });
  const publisher = createDesktopEventPublisher({
    owner: "owner", transcripts, authorized: () => true,
    server: new NativeSubscriptionServer({ localId: "owner", authorize: () => undefined }),
  });
  const feed = publisher.thread("viewer", thread, new AbortController().signal);
  const { backend, threadId } = thread;
  const read = () => {
    const page = feed.capture({
      length: 1, snapshotId: "page", snapshot: { epoch: 0n, seq: 0n }, indexOf: id => id === "u" ? 0 : -1,
      at: () => ({ turnId: "u", items: historySegments([{ itemId: "i", role: "assistant", origin: "message", offset: 0, content: "λ" }]) }),
    });
    expect(page.snapshot).toEqual(feed.cursor());
    return page.at(0).items.map(item => item.content).join("");
  };
  try {
    emit({ backend, notification: { method: "turn/started", params: { threadId, turn: { id: "pending:" + threadId } } } });
    emit({ backend, notification: { method: "item/agentMessage/delta", params: { threadId, turnId: "u", itemId: "i", delta: "λ" } } });
    expect(read()).toBe("");
    flush();
    expect(read()).toBe("λ");
  } finally {
    publisher.dispose();
  }
});

// Completions through the real coalescer: each answer streams, then
// completes with exactly its streamed text or an extension. A completion is
// an ordering barrier that flushes pending deltas first. No completion may
// rotate the feed, and every read shows exactly the committed text of each
// answer at the cursor it reports, whatever the provider page already holds.
const completions = fc.array(fc.constantFrom("a", "λ", "😀", "tick", "jump", "read", "done", "more"), {
  minLength: 5, maxLength: 35, size: "max",
});

async function replayCompletions(commands: string[], scheduler: fc.Scheduler) {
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
  const epoch = feed.cursor().epoch;
  const items: { id: string; raw: string; committed: string }[] = [];
  let current: { id: string; raw: string; committed: string } | undefined;
  let deadline = Infinity, seq = 1n;
  const flush = () => {
    if (current && current.committed !== current.raw) {
      current.committed = current.raw;
      seq++;
    }
    deadline = Infinity;
  };
  const issue = () => {
    const page = items.map(item => ({ itemId: item.id, raw: item.raw }));
    return scheduler.schedule(Promise.resolve(), "history").then(() => {
      const result = feed.capture({
        length: 1, snapshotId: "page", snapshot: { epoch: 0n, seq: 0n }, indexOf: () => 0,
        at: () => ({ turnId: "u", items: historySegments(page.map(({ itemId, raw }) => ({
          itemId, role: "assistant" as const, origin: "message" as const, offset: 0, content: raw,
        }))) }),
      });
      const shown = new Map<string, string>();
      for (const item of result.at(0).items) {
        if (typeof item.content === "string") shown.set(item.itemId, (shown.get(item.itemId) ?? "") + item.content);
      }
      const expected = new Map(items.filter(item => item.committed).map(item => [item.id, item.committed]));
      expect({ seq: result.snapshot.seq, shown }).toEqual({ seq, shown: expected });
    });
  };
  const pending: Promise<void>[] = [];
  try {
    for (const op of commands) {
      if (op === "read") pending.push(issue());
      else if (op === "jump") clock.jump(-100);
      else if (op === "tick") {
        elapsed += 25;
        clock.advance(25);
        if (deadline <= elapsed) flush();
        for (const [run, due] of timers) if (due <= elapsed) run();
      } else if (op === "done" || op === "more") {
        // Nothing streamed has nothing to extend; the next delta starts it.
        if (!current?.raw) continue;
        flush();
        const text = current.raw + (op === "more" ? "!" : "");
        if (text !== current.raw) {
          current.raw = current.committed = text;
          seq++;
        }
        emit({ backend, notification: { method: "item/completed", params: {
          threadId, turnId: "u", item: { type: "agentMessage", id: current.id, text },
        } } } as unknown as AgentEvent);
        current = undefined;
      } else {
        if (!current) {
          current = { id: "i" + items.length, raw: "", committed: "" };
          items.push(current);
        }
        current.raw += op;
        deadline = Math.min(deadline, elapsed + 50);
        emit({ backend, notification: { method: "item/agentMessage/delta", params: { threadId, turnId: "u", itemId: current.id, delta: op } } });
      }
      expect({ op, epoch: feed.cursor().epoch, seq: feed.cursor().seq }).toEqual({ op, epoch, seq });
      if (scheduler.count() && op === "tick") await scheduler.waitOne();
    }
    pending.push(issue());
    await scheduler.waitAll();
    await Promise.all(pending);
  } finally {
    life.abort();
    publisher.dispose();
    clock.restore();
  }
}

it("completes coalesced answers without rotating the feed and keeps reads at the committed text", async () => {
  await fc.assert(fc.asyncProperty(completions, fc.scheduler(), replayCompletions), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});
