import fc from "fast-check";
import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { deliverFileChangeDeltaParts, MAX_DELTA_PARTS } from "@pwragent/shared/file-change-delta-parts";
import { StreamingDeltaCoalescer } from "../app-server/streaming-delta-coalescer";

const methods = [
  "item/agentMessage/delta", "item/commandExecution/outputDelta", "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta", "item/plan/delta", "item/fileChange/outputDelta",
] as const;
const thread = { threadId: "thread", turnId: "turn" };
const item = { id: "0", type: "commandExecution" };
const barriers: AgentEvent["notification"][] = [
  { method: "item/started", params: { ...thread, item } },
  { method: "item/completed", params: { ...thread, item } },
  { method: "turn/started", params: { ...thread, turn: { id: "turn" } } },
  { method: "turn/completed", params: { ...thread, turn: { id: "turn", status: "interrupted", output: [] } } },
  { method: "thread/archived", params: { threadId: "thread" } },
  { method: "item/tool/requestUserInput", params: { ...thread, requestId: "r", questions: [] } },
  { method: "mcpServer/elicitation/request", params: { ...thread, requestId: "r" } },
  { method: "error", params: { ...thread, willRetry: false, error: { message: "interrupted" } } },
];

function delta(method: typeof methods[number], text: string, item = 0, index = 0): AgentEvent {
  return { backend: "codex", notification: { method, params: {
    threadId: "thread", turnId: "turn", delta: text,
    ...(method === "item/plan/delta" ? { item: { id: String(item), type: "plan" } } : { itemId: String(item) }),
    ...(method === "item/reasoning/textDelta" ? { contentIndex: index } : {}),
    ...(method === "item/reasoning/summaryTextDelta" ? { summaryIndex: index } : {}),
  } } } as AgentEvent;
}

function clock() {
  let now = 0;
  const timers = new Map<() => void, number>();
  return {
    timers,
    schedule: (callback: () => void, ms: number) => {
      timers.set(callback, now + ms);
      return () => { timers.delete(callback); };
    },
    advance(ms: number) {
      now += ms;
      for (const [callback, deadline] of timers) {
        if (deadline <= now) callback();
      }
    },
  };
}

// Store the raw character stream for each recipient/owner/backend/thread.
// File changes are records, so compare each entire original payload there.
function record(streams: Map<string, string[]>, event: AgentEvent): void {
  const p = event.notification.params as Record<string, unknown>;
  const owner = event.federationTarget?.scope === "remote" ? event.federationTarget.instanceId : "";
  const key = JSON.stringify([owner, event.backend, p.threadId]);
  let stream = streams.get(key);
  if (!stream) streams.set(key, stream = []);
  if (event.notification.method === "item/fileChange/outputDelta") {
    stream.push(JSON.stringify([event.notification.method, p.itemId, p.turnId, p.delta]));
    return;
  }
  if (typeof p.delta !== "string") {
    stream.push(JSON.stringify(event.notification));
    return;
  }
  const { delta: text, ...identity } = p;
  const tag = JSON.stringify([event.notification.method, identity]);
  for (let i = 0; i < text.length; i++) stream.push(tag + text[i]);
}

const action = fc.record({
  method: fc.constantFrom(...methods),
  barrier: fc.constantFrom(...barriers),
  op: fc.integer({ min: 0, max: 9 }),
  lane: fc.integer({ min: 0, max: 7 }),
  item: fc.integer({ min: 0, max: 2 }),
  index: fc.integer({ min: 0, max: 1 }),
  parts: fc.integer({ min: 1, max: 4 }),
  text: fc.constantFrom("A path", "D file\n", "x", "\r\n", "🔥", "\ud83d", "\ude80"),
});

it("reconstructs raw streams and delivers every barrier synchronously across interleaved owners, threads and items", () => {
  fc.assert(fc.property(fc.array(action, { minLength: 4, maxLength: 44, size: "max" }), (actions) => {
    const expected = new Map<string, string[]>();
    const observed = new Map<string, string[]>();
    const time = clock();
    const subject = new StreamingDeltaCoalescer((event) =>
      deliverFileChangeDeltaParts(event, (part) => record(observed, part)), time.schedule);
    for (const a of actions) {
      if (a.op === 9) {
        time.advance(a.parts * 20);
        continue;
      }
      const source = a.op <= 6 ? delta(a.method, a.text, a.item, a.index) : {
        backend: "codex", notification: a.barrier,
      } as AgentEvent;
      const threadId = String(a.lane & 1);
      const backend = a.lane & 2 ? "claude" : "codex";
      const owner = a.lane & 4 ? "peer" : "";
      const event = { ...source, backend,
        ...(owner ? { federationTarget: { scope: "remote", instanceId: owner } } : {}),
        notification: { ...source.notification, params: { ...source.notification.params, threadId } },
      } as AgentEvent;
      for (let i = 0; i < a.parts; i++) {
        record(expected, event);
        subject.push(event);
      }
      if (a.op > 6) {
        const key = JSON.stringify([owner, backend, threadId]);
        expect(observed.get(key)).toEqual(expected.get(key));
      }
    }
    subject.flush();
    expect(observed).toEqual(expected);
    expect(time.timers.size).toBe(0);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 32) });
});

it.each(methods)("merges adjacent %s chunks until the first chunk's deadline", (method) => {
  const time = clock();
  const frames: AgentEvent[] = [];
  const subject = new StreamingDeltaCoalescer((event) => frames.push(event), time.schedule);
  subject.push(delta(method, "one"));
  time.advance(method === "item/agentMessage/delta" ? 49 : 54);
  subject.push(delta(method, "two"));
  expect(frames).toHaveLength(0);
  expect(time.timers.size).toBe(1);
  time.advance(1);
  expect(frames.map((e) => e.notification.params)).toEqual([expect.objectContaining({ delta: "onetwo" })]);
  expect(time.timers.size).toBe(0);
});

it("batches equal directory scopes without crossing a scope change", () => {
  const frames: AgentEvent[] = [];
  const time = clock();
  const subject = new StreamingDeltaCoalescer(event => frames.push(event), time.schedule);
  for (const key of ["a", "a", "b"]) {
    subject.push({ ...delta(methods[0], key), navigationDirectoryScope: { version: 1, directoryKeys: [key] } });
  }
  time.advance(50);
  expect(frames).toEqual(["a", "b"].map(key => ({
    ...delta(methods[0], key === "a" ? "aa" : "b"), navigationDirectoryScope: { version: 1, directoryKeys: [key] },
  })));
});

it("keeps phase, output stream and request metadata and adds byte counts only for compatible chunks", () => {
  const frames: AgentEvent[] = [];
  const time = clock();
  const subject = new StreamingDeltaCoalescer((event) => frames.push(event), time.schedule);
  for (const fields of [{ bytes: 2 }, { bytes: 3 }, { bytes: 1, phase: "final" }, { stream: "stderr" }, { requestId: "r" }]) {
    const note = delta(methods[0], "x").notification;
    subject.push({ backend: "codex", notification: { ...note, params: { ...note.params, ...fields } } } as AgentEvent);
  }
  expect(frames.map((e) => e.notification.params)).toMatchObject([
    { delta: "xx", bytes: 5 }, { delta: "x", bytes: 1, phase: "final" },
    { delta: "x", stream: "stderr" }, { delta: "x", requestId: "r" },
  ]);
  expect(time.timers.size).toBe(0);
});

it("discards disconnected buffers and stale callbacks cannot drain a replacement stream", () => {
  const time = clock();
  const frames: AgentEvent[] = [];
  const subject = new StreamingDeltaCoalescer((event) => frames.push(event), time.schedule);
  subject.push(delta(methods[0], "old"));
  const [stale] = time.timers.keys();
  subject.clear();
  expect(time.timers.size).toBe(0);
  subject.push(delta(methods[0], "new"));
  stale!();
  expect(frames).toHaveLength(0);
  subject.flush();
  expect(frames).toEqual([delta(methods[0], "new")]);
  expect(time.timers.size).toBe(0);
});

it("caps the number of tiny chunks and the total text in a burst without losing the suffix", () => {
  for (const [count, chunk, expectedFrames] of [
    [MAX_DELTA_PARTS + 1, "x", 2], [33, "x".repeat(8192), 2],
  ] as const) {
    const time = clock();
    const frames: string[] = [];
    const subject = new StreamingDeltaCoalescer((event) =>
      frames.push((event.notification.params as { delta: string }).delta), time.schedule);
    for (let i = 0; i < count; i++) subject.push(delta(methods[1], chunk));
    subject.flush();
    expect(frames.length).toBe(expectedFrames);
    expect(frames.join("") === chunk.repeat(count)).toBe(true);
    expect(time.timers.size).toBe(0);
  }
});

it("drains a replacement item when its subscriber disconnects during delivery of the preceding item", () => {
  const time = clock();
  const frames: AgentEvent[] = [];
  const subject = new StreamingDeltaCoalescer((event) => {
    frames.push(event);
    subject.clear();
  }, time.schedule);
  subject.push(delta(methods[0], "old", 1));
  subject.push(delta(methods[0], "new", 2));
  expect(time.timers.size).toBe(0);
  subject.flush();
  expect(frames).toEqual([delta(methods[0], "old", 1)]);
});

it("keeps other owners' bursts pending across visible and filtered owner-wide barriers", () => {
  fc.assert(fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 32, size: "max" }), (visibility) => {
    const time = clock();
    const frames: AgentEvent[] = [];
    const subject = new StreamingDeltaCoalescer((frame) => frames.push(frame), time.schedule);
    const a = { scope: "remote", instanceId: "a" } as const;
    const b = { scope: "remote", instanceId: "b" } as const;
    for (const subscribed of visibility) {
      for (const owner of [undefined, a, b]) subject.push({ ...delta(methods[0], "x"), federationTarget: owner });
      subject.push({ backend: "codex", federationTarget: a,
        notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/started" } } }, subscribed);
      expect(frames.every((frame) => frame.federationTarget === a)).toBe(true);
      expect(time.timers.size).toBe(2);
    }
    subject.push({ backend: "codex", notification: { method: "federation/shutdown/changed", params: { notices: [] } } });
    expect(time.timers.size).toBe(0);
    for (const owner of [undefined, b]) {
      expect(frames.filter((frame) => frame.notification.method === methods[0] && frame.federationTarget === owner))
        .toEqual([{ ...delta(methods[0], "x".repeat(visibility.length)), federationTarget: owner }]);
    }
  }));
});

it("bounds one oversized assistant delta at UTF-8 scalar boundaries", () => {
  const time = clock();
  const frames: string[] = [];
  const stream = new StreamingDeltaCoalescer(event => {
    if (event.notification.method === "item/agentMessage/delta" && typeof event.notification.params.delta === "string") {
      frames.push(event.notification.params.delta);
    }
  }, time.schedule);
  const text = "a".repeat(32767) + "😀".repeat(16384);
  stream.push(delta(methods[0], text));
  stream.flush();
  expect(frames.map(part => Buffer.byteLength(part))).toEqual([32767, 32768, 32768]);
  expect(frames.join("") === text).toBe(true);
});
