import { expect, it } from "vitest";
import type { VoiceEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { PhoneVoiceCall, type PhoneComputer, type PhoneReach } from "../native-voice/phone-voice-call";

const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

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
