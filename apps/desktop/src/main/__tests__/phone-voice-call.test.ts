import { expect, it, vi } from "vitest";
import type { VoiceEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { PhoneVoiceCall, type PhoneComputer, type PhoneReach } from "../native-voice/phone-voice-call";

const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

it("keeps ordinary locked speech and spoken hang-up available after reconnect", async () => {
  const speak = vi.fn(async () => {}), events: VoiceEvent[] = [];
  const call = new PhoneVoiceCall({
    local: () => id(0), computers: () => [{ label: "Studio" }], access: () => 15,
    shares: async () => true, todo: async () => {}, inbox: async () => { throw new Error("No approval"); },
  }, { acts: true, approvals: false, canEnd: true, device: "fixture", emit: event => events.push(event), speak });
  try {
    call.reconnect();
    call.phone({ visible: false });
    call.person("How is the work going?", 1);
    expect(speak).not.toHaveBeenCalled();
    call.person("End the call", 2);
    const result = await call.director().call({ own: true, tool: "end_call", arguments: { summary: "The work continues." } }, vi.fn());
    expect(result).toMatchObject({ success: true });
    expect(events.some(event => event.kind === "closing")).toBe(true);
  } finally { call.end(); }
});

it("fences an older open whose owner discovery returns after a newer destination", async () => {
  const discovery = Promise.withResolvers<boolean>(), events: VoiceEvent[] = [];
  const call = new PhoneVoiceCall({
    local: () => id(0), computers: () => [{ label: "Studio" }, { owner: id(1), label: "Mini" }],
    access: () => 15, shares: async () => true, discover: () => discovery.promise,
    todo: async () => {}, inbox: async () => { throw new Error("No approval expected"); },
  }, { acts: true, approvals: false, device: "fixture", emit: event => events.push(event), speak: async () => {} });
  const forward = vi.fn(), director = call.director();
  try {
    call.phone({ visible: true });
    const older = director.call({ own: false, tool: "open_thread", arguments: { instanceId: id(1), backend: "codex", threadId: "A" } }, forward);
    const newer = director.call({ own: false, tool: "open_thread", arguments: { backend: "claude", threadId: "B" } }, forward);
    call.view({ backend: "claude", threadId: "B" });
    expect(await newer).toMatchObject({ success: true });
    discovery.resolve(true);
    expect(await older).toMatchObject({ success: false });
    expect(events.flatMap(event => event.kind === "open" ? [event.thread.threadId] : [])).toEqual(["B"]);
    expect(forward).not.toHaveBeenCalled();
  } finally { call.end(); }
});

it("reports a changed or unconfirmed view instead of substituting another 'this thread'", async () => {
  const call = new PhoneVoiceCall({
    local: () => id(0), computers: () => [{ label: "Studio" }], access: () => 15,
    shares: async () => true, todo: async () => {}, inbox: async () => { throw new Error("No approval expected"); },
  }, { acts: true, approvals: false, device: "fixture", emit: () => {}, speak: async () => {} });
  const focus = async () => {
    const result = await call.director().call({ own: false, tool: "read_operator_focus", arguments: {} }, vi.fn()) as { contentItems: { text: string }[] };
    return JSON.parse(result.contentItems[0]!.text);
  };
  try {
    call.phone({ visible: true });
    call.view({ backend: "codex", threadId: "A" });
    call.phone({ hearing: true });
    call.view({ backend: "claude", threadId: "B" });
    call.person("Look at this thread");
    call.phone({ hearing: false });
    expect(await focus()).toMatchObject({ view: "changed" });
    call.reconnect();
    expect(await focus()).toMatchObject({ visible: false });
    call.phone({ visible: true });
    call.view({ backend: "claude", threadId: "B" });
    call.person("Look at this thread now");
    expect(await focus()).toMatchObject({ thread: { backend: "claude", threadId: "B", instanceId: id(0) } });
  } finally { call.end(); }
});

/** One tool answer about `rows` threads on each computer, and the lookups that it took. */
async function answer(tool: "list_waiting" | "list_attention_threads", computers: number, rows: number) {
  const count = { computers: 0, access: 0, shares: 0, inbox: 0 }, events: VoiceEvent[] = [];
  const all: PhoneComputer[] = [{ label: "Studio" }, ...Array.from({ length: computers - 1 }, (_, at) => ({ owner: id(at + 1), label: "Computer " + (at + 1) }))];
  const reach: PhoneReach = {
    local: () => id(0), todo: async () => {},
    computers: () => { count.computers++; return all; }, access: () => { count.access++; return 15; }, shares: async () => { count.shares++; return true; },
    inbox: (async (owner: string | undefined) => {
      count.inbox++;
      return { total: rows, withheld: false, items: Array.from({ length: rows }, (_, at) => ({ key: `k${at}`, kind: "approval", label: "Approval", title: "Run", openedAtMs: at, backend: "codex", threadId: `${owner}-${at}`, threadTitle: "Thread " + at })) };
    }) as unknown as PhoneReach["inbox"],
  };
  const call = new PhoneVoiceCall(reach, { emit: event => { events.push(event); }, speak: async () => {}, acts: true, approvals: true, device: "phone" });
  const threads = all.flatMap((_, at) => Array.from({ length: rows }, (_, row) => ({ instanceId: id(at), backend: "codex", threadId: `${at}-${row}`, title: "Thread " + row })));
  const result = await call.director().call({ own: tool === "list_waiting", tool, arguments: {} },
    async () => ({ success: true, contentItems: [{ type: "inputText", text: JSON.stringify({ threads }) }] })) as { success: boolean };
  expect(result.success).toBe(true);
  const shown = events.find(event => event.kind === "threads");
  expect(shown?.threads.every(({ owner, computer }) => computer === all.find(entry => entry.owner === owner)!.label)).toBe(true);
  call.end();
  return count;
}

it.each(["list_waiting", "list_attention_threads"] as const)("looks up each computer a fixed number of times for %s, however many threads there are", async tool => {
  const few = await answer(tool, 4, 5);
  expect(await answer(tool, 4, 20)).toEqual(few);
  // All computers are listed at once, and each is asked about on its own.
  const many = await answer(tool, 16, 20);
  expect(many.computers).toBe(few.computers);
  expect(many.access).toBeLessThanOrEqual(few.access * 4);
});

it.each([1, 16, 64])("keeps one expiring launch prompt across %i competing requests", async size => {
  vi.useFakeTimers();
  const close = vi.fn(), forward = vi.fn();
  const local = id(0);
  const call = new PhoneVoiceCall({
    local: () => local, computers: () => [{ label: "Studio" }], access: () => 15, shares: async () => true,
    todo: async () => {}, inbox: async () => { throw new Error("unexpected inbox read"); },
    prepareStart: (_, __, operation, check) => ({
      start: { mode: "full-access", check, admit: async () => {},
        ref: { gateway: local, destination: local, source: local, device: "phone", token: "fixture", operation } },
      close,
    }),
  }, { acts: true, fullLaunch: true, approvals: true, device: "phone", emit: () => {}, speak: async () => {} });
  try {
    call.phone({ visible: true });
    const start = () => call.director().call({ own: false, tool: "create_instance_thread",
      arguments: { instanceId: local, projectKey: "p", executionMode: "full-access" } }, forward);
    const first = start(), prompt = call.launchPrompt!;
    expect(prompt.computer).toBe("Studio");
    await Promise.all(Array.from({ length: size }, start));
    call.person("Yes, always allow");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(call.launchPrompt).toBe(prompt);
    expect(close).toHaveBeenCalledTimes(size);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toMatchObject({ success: false });
    expect(call.decideLaunch(prompt.request, true)).toBe(false);
    expect(close).toHaveBeenCalledTimes(size + 1);
    expect(forward).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    call.end();
    vi.useRealTimers();
  }
});
