import fc from "fast-check";
import { expect, it } from "vitest";
import type {
  AppServerThreadMessageOrigin,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { SteerTurnRequest } from "@pwragent/shared/contracts/agent";
import { ThreadSteerSubmissionLifecycle, type ThreadSteerSubmissionHost } from "../thread-steer-submission-lifecycle";
import { ThreadSteeringLifecycle } from "../thread-steering-lifecycle";

const scenario = fc.record({
  backend: fc.constantFrom<SteerTurnRequest["backend"]>("codex", "claude", "acp:kimi", "acp:claude"),
  threadId: fc.constantFrom("same", "other", "same\u0000turn"),
  turnId: fc.constantFrom("turn", "other"),
  deliveryNow: fc.boolean(), locked: fc.boolean(), gate: fc.boolean(),
  origin: fc.constantFrom("operator", "messaging", "agent", "restart"),
  review: fc.constantFrom("none", "native", "managed"),
  nextTurn: fc.boolean(), fails: fc.constantFrom("none", "queue", "input", "prepare", "provider", "retain", "bind"),
});

it.each(["restart", "review auto-fix"] as const)("holds an auto-compaction steer during %s without queuing it", async (gate) => {
  const trace: string[] = [];
  const request: SteerTurnRequest = { backend: "acp:antigravity", threadId: "garden", expectedTurnId: "pending:garden:1",
    requestId: "compact", input: [{ type: "text", text: "/compact" }] };
  const submission = new ThreadSteerSubmissionLifecycle({
    assertUnlocked: async () => undefined,
    isRestartGateClosed: () => gate === "restart",
    isReviewAutoFixActive: () => gate === "review auto-fix",
    queue: async () => { trace.push("queue"); return { id: "queue-entry", createdAt: 1 }; },
    prepareInput: async () => { trace.push("prepare"); return request.input; },
  });
  const result = await submission.submit(request, { kind: "pwragent", systemReason: "auto-compaction" });
  expect(result.response.disposition).toBe("held");
  expect(trace).toEqual([]);
});

it.each(["restart", "review auto-fix", "quota", "compaction"] as const)("drops a Job Monitor suggestion held by %s, and never a queued entry", async (gate) => {
  const queued: unknown[] = [];
  let dispatching = false;
  const submission = new ThreadSteerSubmissionLifecycle({
    assertUnlocked: async () => undefined,
    isQueueDispatch: () => dispatching,
    isRestartGateClosed: () => gate === "restart",
    isReviewAutoFixActive: () => gate === "review auto-fix",
    canDeferForQuota: () => true,
    isQuotaHeld: () => gate === "quota",
    isSteerTargetCompacting: () => gate === "compaction",
    queue: async (_request, origin) => { queued.push(origin); return { id: "queue-entry", createdAt: 1 }; },
    prepareInput: async () => { throw new Error("The provider must not be reached"); },
  });
  const request: SteerTurnRequest = { backend: "codex", threadId: "builder", expectedTurnId: "live", requestId: "suggestion", input: [] };
  const suggestion: AppServerThreadMessageOrigin = { kind: "pwragent", systemReason: "monitor-job-suggestion" };
  expect((await submission.submit(request, suggestion)).response.disposition).toBe("held");
  expect(queued).toEqual([]);
  // Real traffic still waits in the queue.
  const wake: AppServerThreadMessageOrigin = { kind: "pwragent", dependencyId: "checkout" };
  expect((await submission.submit(request, wake)).response.disposition).toBe("queued");
  expect(queued).toEqual([wake]);
  // A suggestion an earlier version queued keeps its place; the queue owns it.
  dispatching = true;
  await expect(submission.submit(request, suggestion)).rejects.toThrow();
});

it.each(["restart", "review"] as const)("a %s gate racing a claimed steer must restore the original, never enqueue a copy", async gate => {
  const submission = new ThreadSteerSubmissionLifecycle({
    assertUnlocked: async () => undefined,
    isQueueDispatch: () => true,
    isRestartGateClosed: () => gate === "restart",
    isReviewAutoFixActive: () => gate === "review",
    queue: async () => { throw new Error("duplicate"); },
    prepareInput: async () => [],
  });
  await expect(submission.submit({
    backend: "codex", threadId: "receiver", expectedTurnId: "live", requestId: "queued", input: [],
  }, { kind: "agent" })).rejects.toThrow("Dispatch suspended");
});

// Oracle: gates admit no provider work; the selected provider owns the result.
// A rejected send forgets its prepared context. An accepted send keeps it and
// runs retention before causal completion, with no inference of active turns.
it("matches the submission decision and ordered-effect oracle across generated owner commands", async () => {
  await fc.assert(fc.asyncProperty(fc.array(scenario, { minLength: 1, maxLength: 30 }), async (commands) => {
    for (const command of commands) {
      const trace: string[] = [];
      const effect = (name: string, failure = name) => {
        trace.push(name);
        if (command.fails === failure) throw new Error(failure);
      };
      const request: SteerTurnRequest = { backend: command.backend, threadId: command.threadId,
        expectedTurnId: command.turnId, requestId: "request", input: [{ type: "text", text: "Original" }],
        ...(command.deliveryNow ? { delivery: "now" } : {}) };
      const origin: AppServerThreadMessageOrigin | undefined = command.origin === "operator" ? undefined
        : command.origin === "restart" ? { kind: "pwragent", systemReason: "app-restart" }
          : { kind: command.origin === "messaging" ? "messaging" : "agent" };
      const preparedInput = [{ type: "text" as const, text: "Prepared" }];
      const providerResult = { threadId: `provider:${command.threadId}`, turnId: `provider:${command.turnId}` };
      const assertPayload = (params: SteerTurnRequest, input: AppServerTurnInputItem[], messageOrigin?: AppServerThreadMessageOrigin) => {
        expect(params).toEqual(request);
        expect(input).toBe(preparedInput);
        expect(messageOrigin).toBe(origin);
      };
      const host: ThreadSteerSubmissionHost = {
        assertUnlocked: async (params) => {
          expect(params).toBe(request);
          trace.push("lock");
          if (command.locked) throw new Error("locked");
        },
        isRestartGateClosed: () => { trace.push("gate"); return command.gate; },
        queue: async (params, messageOrigin, queueOrigin) => {
          expect(params).toBe(request); expect(messageOrigin).toBe(origin);
          expect(queueOrigin).toBe(command.origin === "messaging" ? "messaging" : "manual");
          effect("queue"); return { id: "entry", createdAt: 123 };
        },
        reviewMode: (params) => {
          expect(params).toBe(request); trace.push("review");
          return command.review === "none" ? undefined : command.review;
        },
        prepareInput: async (params) => {
          expect(params).toBe(request); effect("input"); return preparedInput;
        },
        steerClaude: async (params, input, messageOrigin) => {
          assertPayload(params, input, messageOrigin);
          effect("claude", "provider"); return { ...providerResult, messageId: "message" };
        },
        retainClaude: async (params, messageId, messageOrigin) => {
          expect(params).toBe(request); expect(messageId).toBe("message"); expect(messageOrigin).toBe(origin);
          effect("retain");
        },
        prepareAcp: async (params, input, messageOrigin) => {
          assertPayload(params, input, messageOrigin); effect("prepare");
          return { submit: async () => { effect("acp", "provider"); return { delivery: command.nextTurn ? "nextTurn" : "currentTurn" }; },
            bindCurrentTurn: () => { effect("bind"); }, forget: () => { trace.push("forget"); } };
        },
        prepareCodex: async (params, input, messageOrigin) => {
          assertPayload(params, input, messageOrigin); effect("prepare");
          return { submit: async () => { effect("codex", "provider"); return providerResult; },
            retain: async (result) => { expect(result).toBe(providerResult); effect("retain"); },
            forget: () => { trace.push("forget"); } };
        },
      };
      const submission = new ThreadSteerSubmissionLifecycle(host);
      const lifecycle = new ThreadSteeringLifecycle({ submit: (params, origin) => submission.submit(params, origin),
        complete: async () => { trace.push("causal"); } });
      const expected: string[] = [];
      let error: string | undefined;
      let response = { backend: request.backend, ...providerResult, disposition: "steered" as "steered" | "queued" };
      if (command.deliveryNow && command.backend !== "claude") error = "cannot interrupt";
      else {
        expected.push("lock");
        if (command.locked) error = "locked";
        else {
          expected.push("gate");
          if (command.gate && origin && command.origin !== "restart") {
            expected.push("queue");
            if (command.fails === "queue") error = "queue";
            else response = { backend: request.backend, threadId: request.threadId, turnId: request.expectedTurnId,
              disposition: "queued", ...{ queueEntryId: "entry", queueEntryCreatedAt: 123 } };
          } else {
            expected.push("review");
            if (command.review === "native") error = "Native review steering is unsupported";
            else {
              expected.push("input");
              if (command.fails === "input") error = "input";
              else {
                const acp = command.backend.startsWith("acp:");
                if (command.backend !== "claude") expected.push("prepare");
                if (command.backend !== "claude" && command.fails === "prepare") error = "prepare";
                else {
                  expected.push(acp ? "acp" : command.backend);
                  if (command.fails === "provider") {
                    if (command.backend !== "claude") expected.push("forget");
                    error = "provider";
                  } else if (acp) {
                    if (!command.nextTurn) {
                      expected.push("bind");
                      if (command.fails === "bind") error = "bind";
                    }
                    response = { backend: request.backend, threadId: request.threadId, turnId: request.expectedTurnId,
                      disposition: command.nextTurn ? "queued" : "steered" };
                  } else {
                    expected.push("retain");
                    if (command.fails === "retain") error = "retain";
                  }
                }
              }
            }
          }
        }
      }
      if (error) await expect(lifecycle.steerTurn(request, origin)).rejects.toThrow(error);
      else {
        expected.push("causal");
        expect(await lifecycle.steerTurn(request, origin)).toEqual(response);
      }
      expect(trace).toEqual(expected);
    }
  }));
});
