import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { DirectorVoiceTurn, retireLegacyVoiceManager } from "../native-voice/voice-manager-thread";

it("detaches only the exact saved manager identity after it goes idle", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), async (active, changed) => {
    const original = { backend: "codex", threadId: "renamed-legacy-manager" };
    const replacement = { backend: "codex", threadId: "newer-saved-identity" };
    let remembered: typeof original | undefined = original;
    const history = new Map([[original.threadId, ["Earlier voice", "User work"]], ["other", ["Voice manager"]]]);
    const clearVoiceManagerThread = vi.fn((identity: typeof original) => {
      if (identity.threadId === remembered?.threadId) remembered = undefined;
    });
    await retireLegacyVoiceManager({ getVoiceManagerThread: () => remembered, clearVoiceManagerThread }, async (identity) => {
      expect(identity).toEqual(original);
      if (changed) remembered = replacement;
      return !active;
    });
    expect(remembered).toEqual(changed ? replacement : active ? original : undefined);
    expect(history.get(original.threadId)).toEqual(["Earlier voice", "User work"]);
    expect(history.get("other")).toEqual(["Voice manager"]);
  }), { numRuns: 5 });
});

it("settles multiple pending requests and fences a replay of the completed worker turn", async () => {
  const emit = vi.fn();
  const turn = new DirectorVoiceTurn(emit);
  const threadId = "private-worker";
  const turnId = "voice-turn";
  const started = { method: "turn/started" as const, params: { threadId, turn: { id: turnId } } };
  turn.observe(started);
  const approval = (requestId: string) => ({
    method: "item/commandExecution/requestApproval" as const,
    params: { threadId, turnId, requestId, command: "pwd" },
  });
  const first = turn.request(approval("first"));
  const second = turn.request(approval("second"));
  expect(emit).toHaveBeenLastCalledWith({ type: "request", request: approval("first") });
  turn.respond({ sessionId: "director", requestId: "first", response: { decision: "accept" } });
  await expect(first).resolves.toEqual({ decision: "accept" });
  expect(emit).toHaveBeenLastCalledWith({ type: "request", request: approval("second") });
  turn.observe({ method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } } });
  await expect(second).resolves.toEqual({ decision: "cancel" });
  turn.observe(started);
  expect(turn.ownsTurn(turnId)).toBe(false);
  await expect(turn.request(approval("late"))).resolves.toEqual({ decision: "cancel" });
});

it("keeps nonblocking input answerable after the turn finishes and the worker reports idle", async () => {
  const emit = vi.fn();
  const turn = new DirectorVoiceTurn(emit);
  const threadId = "private-worker";
  const turnId = "voice-turn";
  turn.observe({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
  const request = {
    method: "item/tool/requestUserInput",
    params: { threadId, turnId, requestId: "async-input", isBlocking: false, questions: [] },
  };
  const pending = turn.request(request);
  turn.observe({ method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } } });
  turn.reconcileIdle();
  expect(turn.ownsTurn(turnId)).toBe(false);
  expect(emit).toHaveBeenCalledWith({ type: "request", request });
  const response = { answers: { sample: { answers: ["Yes"] } } };
  turn.respond({ sessionId: "director", requestId: "async-input", response });
  await expect(pending).resolves.toEqual(response);
});
