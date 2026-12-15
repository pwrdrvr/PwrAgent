import fc from "fast-check";
import { expect, it } from "vitest";
import { appNoticeReducer, INITIAL_APP_NOTICE_STATE, type AppNoticeState } from "../app-notice-state";
import type { BackendErrorSignal } from "../backend-error-notice";

const refusal = "This content was flagged for possible cybersecurity risk. Some requests are still limited, even when Daybreak is on.";

function send(state: AppNoticeState, signal: BackendErrorSignal) {
  return appNoticeReducer(state, { type: "backend-error", signal });
}

const thread = { backend: "codex", threadId: "a", threadLabel: "Build" } as const;
const generic = { ...thread, kind: "system-error" } as const;
const failure = { ...thread, kind: "turn-failed", turnId: "t1", errorMessage: refusal } as const;

it("looks up duplicate statuses and progress without scanning unrelated notices per event", () => {
  let reads = 0;
  const unrelated = Array.from({ length: 16 }, (_, i) => ({
    get id() { reads += 1; return `other-${i}`; },
    title: "Other", message: "Unrelated notice", autoDismiss: false as const,
  }));
  const state = { ...send(INITIAL_APP_NOTICE_STATE, failure) };
  state.durable = [...state.durable, ...unrelated];
  for (let i = 0; i < 16; i++) {
    expect(send(state, generic)).toBe(state);
    expect(send(state, { ...generic, turnId: "t1" })).toBe(state);
    expect(appNoticeReducer(state, {
      type: "codex-stream-event", threadLabel: "Other", notification: {
        method: "item/agentMessage/delta", params: { threadId: "b", turnId: "t2", delta: "." },
      },
    })).toBe(state);
  }
  expect(reads).toBeLessThanOrEqual(unrelated.length * 2);
});

it("upgrades an already visible system error in place and dismisses the whole incident", () => {
  let state = send(INITIAL_APP_NOTICE_STATE, generic);
  const other = send(INITIAL_APP_NOTICE_STATE, { ...generic, threadId: "b" }).durable[0]!;
  state = appNoticeReducer(state, { type: "show", notice: other });
  state = send(state, failure);
  expect(state.durable.map((notice) => notice.id)).toEqual(["turn-failed:codex:a:t1", other.id]);
  expect(state.durable[1]).toBe(other);
  state = appNoticeReducer(state, { type: "dismiss", id: state.durable[0]!.id });
  expect(state.durable).toEqual([other]);
});

it("keeps independent system errors with the same thread id on different owners", () => {
  let state = send(INITIAL_APP_NOTICE_STATE, generic);
  state = send(state, { ...generic, instanceId: "peer" });
  expect(state.durable).toHaveLength(2);
  state = send(state, { ...failure, instanceId: "peer" });
  expect(state.durable.map((notice) => notice.id)).toEqual([
    "system-error:codex:a", "turn-failed:codex:a:t1:instance:peer",
  ]);
});

it.each(["before", "after"])("keeps a newer fallback when an old detail arrives %s it", (order) => {
  const newer = { ...generic, turnId: "t2" };
  let state = send(INITIAL_APP_NOTICE_STATE, order === "before" ? failure : newer);
  state = send(state, order === "before" ? newer : failure);
  expect(state.durable.map((notice) => notice.id).sort()).toEqual([
    "system-error:codex:a:turn:t2", "turn-failed:codex:a:t1",
  ]);
  state = send(state, { ...failure, turnId: "t2" });
  expect(state.durable.map((notice) => notice.id).sort()).toEqual([
    "turn-failed:codex:a:t1", "turn-failed:codex:a:t2",
  ]);
});

it("names the Codex refusal and preserves the exact provider text", () => {
  const notice = send(INITIAL_APP_NOTICE_STATE, failure).durable[0];
  expect(notice).toMatchObject({
    title: "Codex refused this turn", message: refusal, copyText: refusal,
  });
  expect(send(INITIAL_APP_NOTICE_STATE, { ...failure, backend: "claude" }).durable[0]?.title).toBe("Turn failed");
});

it("recognizes the structured policy code without relabeling hardware-key requests or unrelated text", () => {
  const tagged = { ...failure, codexErrorInfo: "cyberPolicy", errorMessage: "This request violates the cyber policy." };
  const notice = send(INITIAL_APP_NOTICE_STATE, tagged).durable[0];
  expect(notice?.title).toBe("Codex refused this turn");
  expect(notice?.message).toBe(tagged.errorMessage);
  expect(send(INITIAL_APP_NOTICE_STATE, {
    ...tagged, recovery: "codexHardwareKeySignIn",
  }).durable[0]?.title).toBe("Codex sign-in required");
  expect(send(INITIAL_APP_NOTICE_STATE, {
    ...tagged, errorMessage: "Please re-authenticate with your hardware key.",
  }).durable[0]?.title).toBe("Turn failed");
  expect(send(INITIAL_APP_NOTICE_STATE, {
    ...failure, errorMessage: `Command failed: ${refusal}`,
  }).durable[0]?.title).toBe("Turn failed");
});

// Each owner/thread has either a fallback or one notice per distinct failed turn.
// Redelivery and ordering cannot change that set.
it("agrees with the per-owner failure model after every delivery", () => {
  fc.assert(fc.property(fc.array(fc.record({
    instanceId: fc.constantFrom(undefined, "peer"),
    threadId: fc.constantFrom("a", "b"),
    turnId: fc.constantFrom(undefined, "t1", "t2"),
  }), { minLength: 1, maxLength: 22, size: "max" }), (events) => {
    const scopes = new Map<string, Set<string>>();
    let state = INITIAL_APP_NOTICE_STATE;
    for (const { instanceId, threadId, turnId } of events) {
      const scope = [instanceId, threadId].join("/");
      const turns = scopes.get(scope) ?? new Set<string>();
      if (turnId) turns.add(turnId);
      scopes.set(scope, turns);
      state = send(state, turnId
        ? { ...failure, instanceId, threadId, turnId }
        : { ...generic, instanceId, threadId });
      const actual = state.durable.map(({ threadLink, id }) => [
        threadLink?.instanceId, threadLink?.threadId, id.startsWith("turn-failed:") ? id.split(":")[3] : "fallback",
      ].join("/"));
      const expected = [...scopes].flatMap(([key, failed]) =>
        (failed.size ? [...failed] : ["fallback"]).map((name) => `${key}/${name}`));
      expect(actual.sort()).toEqual(expected.sort());
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 40) });
});
