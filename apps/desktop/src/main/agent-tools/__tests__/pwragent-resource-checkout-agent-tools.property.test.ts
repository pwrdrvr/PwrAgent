import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { DesktopResourceCheckoutService } from "../../resource-checkouts/resource-checkout-service";
import type { AgentToolCallContext } from "../agent-tool-definition";
import {
  ADVERTISED_RESOURCE_CHECKOUT_TOOL_NAMES,
  AUTO_REGISTERED_CONTINUATION_NEXT_STEP,
  buildResourceCheckoutToolDefinitions,
  createResourceCheckoutToolHandler,
  defaultCheckoutContinuation,
  queuedCheckoutNextStep,
  REGISTERED_CONTINUATION_NEXT_STEP,
  repeatedWaitNextStep,
  SHORT_HOLD_QUEUED_NEXT_STEP,
} from "../pwragent-resource-checkout-agent-tools";

/**
 * Agents read a queued checkout as "poll until granted" and slept in shells,
 * waking before the grant or long after it. The rule:
 *
 * - Every tool result that leaves this thread's request queued names the
 *   one way to wait: resource_checkout_wait with a continuation, then end
 *   the turn. No result that is not queued carries that step.
 * - No tool description tells an agent to poll status for a grant.
 */

const RESOURCE = "machine:mach_1:cpu";
const context = { backend: "claude", threadId: "t1" } as unknown as AgentToolCallContext;

const statusArb = fc.oneof(
  fc.constant(null),
  fc.record({
    receipt: fc.constantFrom({ outcome: "queued", queueEntryId: "q1", position: 2 }, { outcome: "granted", allocationId: "a1", generation: 3 }),
    state: fc.constantFrom("queued", "granted", "ended"),
    position: fc.integer({ min: 1, max: 9 }),
    durationMs: fc.integer({ min: 1, max: 3_600_000 }),
  }),
);

const actionResultArb = fc.oneof(
  fc.record({ outcome: fc.constant("queued"), queueEntryId: fc.constant("q1"), position: fc.integer({ min: 1, max: 9 }) }),
  fc.record({ outcome: fc.constant("granted"), allocationId: fc.constant("a1"), generation: fc.integer({ min: 1, max: 9 }) }),
  fc.record({ outcome: fc.constant("rejected"), reason: fc.constant("policy"), message: fc.constant("no") }),
  fc.record({ outcome: fc.constant("unknown"), message: fc.constant("?") }),
);

/** Keys the tools accept; a blank key is refused before any of this runs. */
const keyArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/);
/** The same key as an agent may send it: the authority trims it. */
const paddingArb = fc.constantFrom("", " ", "  ");

function handlerFor(status: unknown, result: unknown) {
  const service = {
    threadActor: () => ({ key: "thread:claude:t1" }),
    status: async () => status,
    perform: async () => result,
  } as unknown as DesktopResourceCheckoutService;
  return createResourceCheckoutToolHandler(service);
}

const isQueued = (value: unknown): boolean => {
  if (!value || typeof value !== "object") return false;
  const record = value as { state?: unknown; outcome?: unknown };
  return "state" in record ? record.state === "queued" : record.outcome === "queued";
};

describe("resource checkout tools: machine CPU scope", () => {
  it("describes machine CPU reservations as advisory during discovery", () => {
    const tools = buildResourceCheckoutToolDefinitions(async () => null);
    const tool = tools.find((definition) => definition.name === "resource_checkout_discover");
    expect(tool?.description).toMatch(/machine CPU reservations are advisory/i);
  });

  it.each(["resource_checkout_action", "resource_checkout_acquire"])("advertises the machine CPU policy in %s", (name) => {
    const tools = buildResourceCheckoutToolDefinitions(async () => null);
    const tool = tools.find((definition) => definition.name === name);
    expect(tool?.description).toMatch(/substantial workloads or when the operator explicitly requests a reservation/i);
    expect(tool?.description).toMatch(/start routine dev launches, short debugger or profiler sessions, and lightweight inspection without requesting or waiting for a checkout/i);
    expect(tool?.description).toMatch(/explicit units on counted resources/i);
    expect(tool?.description).toMatch(/resource_checkout_discover.*sharing\.capacity.*cap command parallelism at that capacity.*set units to the capped parallel worker count/i);
  });
});

describe("resource checkout tools: waiting for a grant", () => {
  it("names wait-with-continuation on exactly the results that leave the request queued", async () => {
    await fc.assert(fc.asyncProperty(statusArb, actionResultArb, keyArb, paddingArb, async (status, result, key, pad) => {
      const handler = handlerFor(status, result);
      const sent = `${pad}${key}${pad}`;
      const read = await handler("resource_checkout_status", { resourceId: RESOURCE, idempotencyKey: sent }, context);
      const waited = await handler("resource_checkout_wait", { resourceId: RESOURCE, idempotencyKey: sent, timeoutMs: 1 }, context);
      const requested = await handler("resource_checkout_action", {
        action: { kind: "request", resourceId: RESOURCE, idempotencyKey: sent, purpose: "tests", expectedDurationMs: 60_000, units: 4 },
      }, context);
      for (const [answer, source] of [[read, status], [waited, status], [requested, result]] as const) {
        const next = (answer as { next?: string } | null)?.next;
        if (isQueued(source)) {
          expect(next).toBe(queuedCheckoutNextStep(RESOURCE, key));
          expect(next).toMatch(/resource_checkout_wait .*continuation.*continue other work or end the turn/);
        } else {
          expect(next).toBeUndefined();
        }
      }
    }));
  });

  /**
   * Agents waited for CPUs in 45-second rounds, a turn each, instead of
   * registering a continuation. Each queued request gets one bounded wait;
   * a repeat answers at once with the continuation step, and a continuation
   * sent with a timeoutMs is registered rather than refused.
   */
  it("gives each queued request one bounded wait", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("a", "b", "c"), { minLength: 1, maxLength: 8 }), async (keys) => {
      const reads: string[] = [];
      const registered: string[] = [];
      const service = {
        threadActor: () => ({ key: "thread:claude:t1" }),
        status: async (_actor: unknown, _resource: string, key: string) => {
          reads.push(key);
          return { receipt: { outcome: "queued", queueEntryId: key, position: 2 }, state: "queued", position: 2, durationMs: 60_000 };
        },
      } as unknown as DesktopResourceCheckoutService;
      const handler = createResourceCheckoutToolHandler(service, async (_context, _resource, key) => { registered.push(key); });
      const waited = new Set<string>();
      for (const key of keys) {
        reads.length = 0;
        const answer = await handler("resource_checkout_wait", { resourceId: RESOURCE, idempotencyKey: key, timeoutMs: 1 }, context);
        const repeat = waited.has(key);
        waited.add(key);
        expect({ key, repeat, blocked: reads.length > 1, next: (answer as { next?: string }).next }).toEqual({
          key, repeat,
          // The first wait reads, waits, and reads again; a repeat reads once.
          blocked: !repeat,
          next: repeat ? repeatedWaitNextStep(RESOURCE, key) : queuedCheckoutNextStep(RESOURCE, key),
        });
      }
      await handler("resource_checkout_wait", { resourceId: RESOURCE, idempotencyKey: "a", timeoutMs: 45_000, continuation: "Run it." }, context);
      expect(registered).toEqual(["a"]);
      // An interrupted wait does not use up the request's bounded wait.
      const stopped = new AbortController();
      stopped.abort(new Error("Stopped"));
      await expect(handler("resource_checkout_wait", { resourceId: RESOURCE, idempotencyKey: "fresh", timeoutMs: 1 },
        { ...context, signal: stopped.signal } as AgentToolCallContext)).rejects.toThrow("Stopped");
      reads.length = 0;
      await handler("resource_checkout_wait", { resourceId: RESOURCE, idempotencyKey: "fresh", timeoutMs: 1 }, context);
      expect(reads.length).toBeGreaterThan(1);
    }), { numRuns: 20 });
  });

  /**
   * Threads that had registered a continuation kept calling status (one, 44
   * times) for a grant that would arrive on its own. Once a continuation is
   * registered, status and the bounded wait answer at once that the grant
   * arrives as a turn start or steer. They do not say to end the turn: the
   * thread may have other work to finish first.
   */
  it("answers checks on a request with a registered continuation without blocking or ending the turn", async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.constantFrom("queued", "granted", "ended"), async (registered, state) => {
      let reads = 0;
      const status = { receipt: { outcome: "queued", queueEntryId: "q1", position: 2 }, state, position: 2, durationMs: 60_000 };
      const service = {
        threadActor: () => ({ key: "thread:claude:t1" }),
        status: async () => { reads++; return status; },
      } as unknown as DesktopResourceCheckoutService;
      const handler = createResourceCheckoutToolHandler(service, undefined, undefined, {
        registered: (_context, resourceId, key) => registered && resourceId === RESOURCE && key === "k",
      });
      for (const op of ["resource_checkout_status", "resource_checkout_wait"] as const) {
        reads = 0;
        const answer = await handler(op, { resourceId: RESOURCE, idempotencyKey: "k", timeoutMs: 1 }, context) as { next?: string };
        const expected = state !== "queued" ? undefined
          : registered ? REGISTERED_CONTINUATION_NEXT_STEP : queuedCheckoutNextStep(RESOURCE, "k");
        expect({ op, next: answer.next, blocked: reads > 1 }).toEqual({
          op, next: expected,
          // Only an unregistered queued request gets the bounded wait.
          blocked: op === "resource_checkout_wait" && state === "queued" && !registered,
        });
      }
    }), { numRuns: 12 });
    expect(REGISTERED_CONTINUATION_NEXT_STEP).not.toMatch(/end the turn/i);
  });

  it("auto-registers a wake continuation whenever a request with hold >= 5s queues, without needing resource_checkout_wait", async () => {
    const durationArb = fc.oneof(
      fc.integer({ min: 1, max: 4_999 }),
      fc.integer({ min: 5_000, max: 600_000 }),
    );
    const continuationArb = fc.option(fc.stringMatching(/^[A-Za-z0-9 .,_-]{1,40}$/).filter((s) => s.trim().length > 0), { nil: undefined });
    await fc.assert(fc.asyncProperty(
      actionResultArb, keyArb, paddingArb, durationArb, continuationArb,
      async (result, key, pad, expectedDurationMs, continuation) => {
        const registered = new Map<string, string>();
        let calls = 0;
        const service = {
          threadActor: () => ({ key: "thread:claude:t1" }),
          perform: async () => result,
        } as unknown as DesktopResourceCheckoutService;
        const handler = createResourceCheckoutToolHandler(
          service,
          async (_ctx, resourceId, requestKey, text) => {
            calls++;
            registered.set(`${resourceId}:${requestKey}`, text);
          },
          undefined,
          { registered: (_ctx, resourceId, requestKey) => registered.has(`${resourceId}:${requestKey}`) },
        );
        const sent = `${pad}${key}${pad}`;
        const requestArgs = {
          action: {
            kind: "request", resourceId: RESOURCE, idempotencyKey: sent,
            purpose: "focused tests", expectedDurationMs, units: 4,
            ...(continuation !== undefined ? { continuation } : {}),
          },
        };
        const answer = await handler("resource_checkout_action", requestArgs, context) as {
          next?: string; continuationRegistered?: boolean;
        };
        if (result.outcome !== "queued") {
          expect(calls).toBe(0);
          expect(answer.continuationRegistered).toBeUndefined();
          expect(answer.next).toBeUndefined();
          return;
        }
        if (expectedDurationMs < 5_000) {
          expect(calls).toBe(0);
          expect(answer.continuationRegistered).toBeUndefined();
          expect(answer.next).toBe(SHORT_HOLD_QUEUED_NEXT_STEP);
          return;
        }
        expect(calls).toBe(1);
        expect(answer.continuationRegistered).toBe(true);
        expect(answer.next).toBe(AUTO_REGISTERED_CONTINUATION_NEXT_STEP);
        expect(registered.get(`${RESOURCE}:${key}`)).toBe(
          continuation?.trim() ?? defaultCheckoutContinuation(RESOURCE, "focused tests"),
        );

        // Retrying the same queued request without a new continuation must not re-write the continuation.
        const retry = await handler("resource_checkout_action", {
          action: { kind: "request", resourceId: RESOURCE, idempotencyKey: sent, purpose: "focused tests", expectedDurationMs, units: 4 },
        }, context) as { next?: string; continuationRegistered?: boolean };
        expect(calls).toBe(1);
        expect(retry.continuationRegistered).toBe(true);
        expect(retry.next).toBe(AUTO_REGISTERED_CONTINUATION_NEXT_STEP);
      },
    ), { numRuns: 30 });
  });

  it("hides legacy resource_checkout_wait from advertisement while keeping it callable", () => {
    const tools = buildResourceCheckoutToolDefinitions(async () => null, "enabled");
    const wait = tools.find((tool) => tool.name === "resource_checkout_wait");
    expect(wait).toBeDefined();
    expect(wait?.advertise).toBe(false);
    expect(tools.filter((tool) => tool.advertise !== false).map((tool) => tool.name)).toEqual(
      ADVERTISED_RESOURCE_CHECKOUT_TOOL_NAMES,
    );
  });

  it("never tells an agent to poll for a grant", () => {
    const tools = buildResourceCheckoutToolDefinitions(async () => null);
    const description = (name: string) => tools.find((tool) => tool.name === name)!.description;
    for (const tool of tools) {
      expect(tool.description).not.toMatch(/inspect status .* to see a queued request/i);
    }
    expect(description("resource_checkout_action")).toMatch(/automatically registers a wake continuation/i);
    expect(description("resource_checkout_action")).not.toMatch(/omit units to reserve the full machine pool/i);
    expect(description("resource_checkout_acquire")).toMatch(/try\/finally/i);
    expect(description("resource_checkout_acquire")).toMatch(/automatically registers a wake continuation/i);
    expect(description("resource_checkout_wait")).toMatch(/legacy compatibility tool/i);
    expect(description("resource_checkout_status")).toMatch(/Do not call it repeatedly to wait for a grant/);
  });
});
