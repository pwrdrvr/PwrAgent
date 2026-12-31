import { describe, expect, it, vi } from "vitest";
import { antigravityTranscriptId, parseAntigravityTranscriptId } from "@pwragent/shared/subagent-kind";
import {
  AntigravityPeerSnapshots,
  AntigravityTranscriptView,
  loadAntigravitySnapshot,
  readAntigravityWorker,
} from "../acp/antigravity-subagent-transcript";
import { AcpSessionReplayNormalizer, acpSessionReplayNormalizerOptions } from "../acp/acp-session-normalizer";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";

const parent = "10000000-aaaa-4bbb-8ccc-dddddddddddd";
const child = "20000000-aaaa-4bbb-8ccc-dddddddddddd";
const other = "30000000-aaaa-4bbb-8ccc-dddddddddddd";
const launch = "call_42";
const role = "Sample Reader";
const message = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const link = (id: string) => `[${role}](conversation://${id})`;
const start = { sessionUpdate: "tool_call", name: "invoke_subagent", toolCallId: launch, rawInput: { Role: role } };

function fixture(history = [start, message(link(child))]) {
  const load = vi.fn(async (id: string, observe: (update: Record<string, unknown>) => void) => {
    expect(id).toBe(child);
    observe(message("Maple"));
  });
  const ownerLink = async () => {
    const normalizer = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions("acp:antigravity", "/fixture"));
    for (const update of history) normalizer.apply({ sessionId: parent, update, receivedAt: 1 });
    return normalizer.antigravityLaunchLink(launch, role);
  };
  return { parent, ownerLink, role, cwd: "/fixture", load, registered: () => false };
}

describe("Antigravity transcript reads", () => {
  it("addresses the launch, never an arbitrary child or another provider", () => {
    const monitorId = "acp-native:" + launch;
    const address = antigravityTranscriptId("acp:antigravity", parent, monitorId)!;
    expect(parseAntigravityTranscriptId(address)).toEqual({ parentThreadId: parent, launch, monitorId });
    expect(antigravityTranscriptId("acp:grok", parent, monitorId)).toBeUndefined();
    expect(antigravityTranscriptId("acp:antigravity", parent, "acp-native:" + child)).toBeUndefined();
    expect(parseAntigravityTranscriptId(address + "/../bad")).toBeUndefined();
  });

  it("loads one snapshot for the initial and older pages, then reloads on Refresh", async () => {
    const view = new AntigravityTranscriptView(async () => false);
    const load = vi.fn(() => readAntigravityWorker({ ...fixture(), conversationId: child }));
    const first = await view.read(false, load);
    expect(await view.read(true, load)).toBe(first);
    expect(await view.read(true, load)).toBe(first);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await view.read(false, load)).not.toBe(first);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps the displayed snapshot for older pages when Refresh fails", async () => {
    const view = new AntigravityTranscriptView(async () => false);
    const load = vi.fn(() => readAntigravityWorker({ ...fixture(), conversationId: child }));
    const first = await view.read(false, load);
    await expect(view.read(false, async () => { throw new Error("offline"); })).rejects.toThrow("offline");
    expect(await view.read(true, load)).toBe(first);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("bounds peer snapshots and shares a cold read without crossing addresses", async () => {
    vi.useFakeTimers();
    try {
      const cache = new AntigravityPeerSnapshots();
      const load = vi.fn(() => readAntigravityWorker({ ...fixture(), conversationId: child }));
      const first = cache.read("one", false, load);
      expect(cache.read("one", false, load)).toBe(first);
      expect(await cache.read("one", true, load)).toBe(await first);
      expect(load).toHaveBeenCalledTimes(1);
      for (const key of ["two", "three", "four", "five"]) await cache.read(key, false, load);
      expect(await cache.read("one", true, load)).not.toBe(await first);
      vi.advanceTimersByTime(60_001);
      await cache.read("five", true, load);
      expect(load).toHaveBeenCalledTimes(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a known child directly without consulting the parent or asking about a link", async () => {
    const input = fixture();
    const replay = await readAntigravityWorker({ ...input, conversationId: child });
    expect(input.load.mock.calls.map(([id]) => id)).toEqual([child]);
    expect(replay.lastAssistantMessage).toBe("Maple");
    expect(replay.entries[0]?.createdAt).toBeUndefined();
  });

  it.each([undefined, 1_798_675_200_000])("never measures an untimed thought from the epoch when the next step is at %s", async (createdAt) => {
    const load = async (_id: string, observe: (update: Record<string, unknown>) => void) => {
      observe({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Consider" } });
      observe({ ...message("Maple"), ...(createdAt ? { createdAt } : {}) });
    };
    const replay = await readAntigravityWorker({ ...fixture(), load, conversationId: child });
    const thought = replay.entries.find(entry => entry.type === "reasoning");
    expect(thought).toMatchObject({ status: "completed" });
    expect(thought).not.toHaveProperty("createdAt");
    expect(thought).not.toHaveProperty("durationMs");
    expect(thought?.completedAt).toBe(createdAt);
  });

  it("allows a repeated, split link only after local confirmation", async () => {
    const input = fixture([start, message(link(child).slice(0, 15)), message(link(child).slice(15)), message(link(child))]);
    const confirmLink = vi.fn(async () => true);
    await readAntigravityWorker({ ...input, confirmLink });
    expect(confirmLink).toHaveBeenCalledWith(child, role, parent);
    expect(input.load.mock.calls.map(([id]) => id)).toEqual([child]);
  });

  it.each([
    [message(link(child)), start],
    [start, { ...message(link(child)), sessionUpdate: "user_message_chunk" }],
    [start, message(link(child)), message(link(other))],
    [start, message(link(child)), { ...start, toolCallId: "call_7" }],
    [start, message(link(parent))],
    [start, message(link(parent.toUpperCase()))],
    [start, message(link(child).replace(role, "Someone else"))],
  ].map(history => ({ history })))("rejects ambiguous or unrelated parent history %#", async ({ history }) => {
    const input = fixture(history);
    const confirmLink = vi.fn(async () => true);
    await expect(readAntigravityWorker({ ...input, confirmLink })).rejects.toThrow(/unique/);
    expect(confirmLink).not.toHaveBeenCalled();
    expect(input.load.mock.calls.map(([id]) => id)).toEqual([]);
  });

  it("keeps each launch's evidence across later prompts, and drops it on rewind", () => {
    const normalizer = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions("acp:antigravity", "/fixture"));
    const apply = (update: Record<string, unknown>) => normalizer.apply({ sessionId: parent, update, receivedAt: 1 });
    const prompt = (turnId: string) => normalizer.recordUserPrompt({ sessionId: parent, prompt: turnId, turnId, receivedAt: 1 });
    prompt("first");
    apply(start);
    apply(message(link(child)));
    prompt("second");
    expect(normalizer.antigravityLaunchLink(launch, role)).toBe(child);
    apply({ ...start, toolCallId: "call_7" });
    apply(message(link(child)));
    // The second launch's only link names the first worker.
    expect(normalizer.antigravityLaunchLink("call_7", role)).toBeUndefined();
    expect(normalizer.antigravityLaunchLink(launch, role)).toBeUndefined();
    normalizer.rewindToPromptIndex(1);
    expect(normalizer.antigravityLaunchLink(launch, role)).toBe(child);
  });

  it("rechecks registration when a thread appears before confirmation returns", async () => {
    const input = fixture();
    let registered = false;
    await expect(readAntigravityWorker({
      ...input,
      registered: () => registered,
      confirmLink: async () => { registered = true; return true; },
    })).rejects.toThrow(/separate thread/);
    expect(input.load.mock.calls.map(([id]) => id)).toEqual([]);
  });

  it("never follows a link for a peer, a cancelled prompt or a registered thread", async () => {
    const input = fixture();
    await expect(readAntigravityWorker(input)).rejects.toThrow(/unique/);
    await expect(readAntigravityWorker({ ...input, registered: () => true, conversationId: child })).rejects.toThrow(/unique/);
    expect(input.load).not.toHaveBeenCalled();
    await expect(readAntigravityWorker({ ...input, confirmLink: async () => false })).rejects.toThrow(/wasn’t opened/);
    expect(input.load.mock.calls.map(([id]) => id)).toEqual([]);
  });

  it("requests only initialization and history, filters foreign updates and detaches even on failure", async () => {
    const transport = new FakeAcpAgentTransport();
    const original = transport.request.bind(transport);
    transport.request = async (method, params) => {
      await original(method, params);
      if (method === "session/load") {
        transport.emitSessionUpdate(parent, message("parent"));
        transport.emitSessionUpdate(child, message("worker"));
        throw new Error("closed");
      }
    };
    const observe = vi.fn();
    await expect(loadAntigravitySnapshot(transport, "/fixture", child, observe, async () => {})).rejects.toThrow("closed");
    transport.emitSessionUpdate(child, message("late"));
    expect(observe.mock.calls).toEqual([[message("worker")]]);
    expect(transport.requests.map(request => request.method)).toEqual(["initialize", "session/load"]);
    expect(transport.requests[1]?.params).toEqual({ sessionId: child, cwd: "/fixture", mcpServers: [] });
  });
});
