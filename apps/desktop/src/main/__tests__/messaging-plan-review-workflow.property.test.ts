import { expect, it } from "vitest";
import fc from "fast-check";
import { pendingPlanProposal } from "@pwragent/shared/plan-review";
import { PLAN_APPROVAL_TEXT, readPlanReplyDecision } from "@pwragent/shared/plan-review-replies";
import type {
  AppServerThreadEntry,
  AppServerThreadPlanEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  MESSAGING_PLAN_REVIEW_APPROVE_ACTION_ID,
  MESSAGING_PLAN_REVIEW_BACK_ACTION_ID,
  MESSAGING_PLAN_REVIEW_REQUEST_CHANGES_ACTION_ID,
  type MessagingBindingRecord,
  type MessagingDeliveryResult,
  type MessagingInboundCallbackEvent,
  type MessagingInboundTextEvent,
  type MessagingPendingIntentRecord,
  type MessagingQuestionnaireIntent,
  type MessagingSurfaceIntent,
} from "@pwragent/messaging-interface";
import {
  MessagingPlanReviewWorkflow,
  type MessagingPlanReviewHost,
} from "../messaging/core/messaging-plan-review-workflow";

/**
 * Model of the plan review card (PWR-288) on two conversations bound to one
 * thread. Agent turns propose plans; desktop answers them or moves on; the
 * operators tap the cards, type notes, and the process restarts. Some steps
 * run two at once, as a double tap or two conversations do.
 *
 * Oracle, from the card's promises in docs/messaging-architecture.md:
 * - A decision reply is sent only while its plan is still pending, so no
 *   plan gets two answers and no answer lands on a newer plan.
 * - Once steps settle, a card that still takes a decision is for the
 *   pending plan, one per conversation, and the chat shows it open. Every
 *   other card the chat shows has its outcome.
 * - A proposed plan is offered on every conversation that could show it.
 */
type Action = "approve" | "request-changes" | "back";
type Interaction =
  | { kind: "agentTurn"; proposes: boolean }
  | { kind: "tap"; binding: 0 | 1; card: number; action: Action }
  | { kind: "text"; binding: 0 | 1 }
  | { kind: "desktopReply"; reply: "approve" | "revise" | "other" };
type Step =
  | Interaction
  | { kind: "together"; first: Interaction; second: Interaction }
  | { kind: "restart" }
  | { kind: "fail"; what: "present" | "read" | "start" };

const ACTION_IDS: Record<Action, string> = {
  approve: MESSAGING_PLAN_REVIEW_APPROVE_ACTION_ID,
  "request-changes": MESSAGING_PLAN_REVIEW_REQUEST_CHANGES_ACTION_ID,
  back: MESSAGING_PLAN_REVIEW_BACK_ACTION_ID,
};

const agentTurn = fc.record({ kind: fc.constant("agentTurn" as const), proposes: fc.boolean() });
const interaction: fc.Arbitrary<Interaction> = fc.oneof(
  agentTurn,
  fc.record({
    kind: fc.constant("tap" as const),
    binding: fc.constantFrom(0 as const, 1 as const),
    card: fc.nat({ max: 3 }),
    action: fc.constantFrom<Action>("approve", "request-changes", "back"),
  }),
  fc.record({ kind: fc.constant("text" as const), binding: fc.constantFrom(0 as const, 1 as const) }),
  fc.record({
    kind: fc.constant("desktopReply" as const),
    reply: fc.constantFrom("approve" as const, "revise" as const, "other" as const),
  }),
);
const step: fc.Arbitrary<Step> = fc.oneof(
  { arbitrary: agentTurn, weight: 3 },
  { arbitrary: interaction, weight: 4 },
  {
    // One thread runs one turn at a time.
    arbitrary: fc.record({ kind: fc.constant("together" as const), first: interaction, second: interaction })
      .filter(({ first, second }) => first.kind !== "agentTurn" || second.kind !== "agentTurn"),
    weight: 2,
  },
  { arbitrary: fc.constant({ kind: "restart" as const }), weight: 1 },
  {
    arbitrary: fc.record({
      kind: fc.constant("fail" as const),
      what: fc.constantFrom("present" as const, "read" as const, "start" as const),
    }),
    weight: 1,
  },
);
const scenario = fc.array(step, { minLength: 1, maxLength: 24, size: "max" });

const THREAD_ID = "fixture-thread";

function bindingFor(index: 0 | 1): MessagingBindingRecord {
  return {
    id: `binding-${index}`,
    channel: {
      channel: "telegram",
      conversation: { id: `chat-${index}`, kind: "dm", isDirectMessage: true, title: `Chat ${index}` },
    },
    backend: "codex",
    threadId: THREAD_ID,
    authorizedActorIds: ["operator"],
    createdAt: 1,
    updatedAt: 1,
  };
}

/**
 * How two steps run at once: in the order a property's scheduler picks, or
 * in lockstep, each yielding one macrotask at every await.
 */
type Interleaving = fc.Scheduler | "lockstep";
type Yield = () => Promise<void>;

async function replay(steps: Step[], interleaving: Interleaving): Promise<void> {
  const bindings = [bindingFor(0), bindingFor(1)] as const;
  const transcript: AppServerThreadEntry[] = [
    { type: "message", id: "prompt", role: "user", text: "Plan the fixture work." },
  ];
  const stored = new Map<string, MessagingPendingIntentRecord>();
  /** The chat: each card's latest drawing, by card id. */
  const shown = new Map<string, MessagingQuestionnaireIntent>();
  /** Cards each conversation has shown, oldest first, for taps on old cards. */
  const shownIds: [string[], string[]] = [[], []];
  /** Cards the running process stored; a restart forgets which it closes. */
  let storedThisProcess = new Set<string>();
  const sent: Array<{ text: string; pending?: string }> = [];
  const routerEvents: Array<() => Promise<void>> = [];
  const failures = new Set<"present" | "read" | "start">();
  let concurrent = false;
  /**
   * Cards live when a transcript read failed: one the read was to check may
   * stay open, stale, until the next turn closes it.
   */
  const unverified = new Set<string>();
  let entrySeq = 0;
  let planSeq = 0;
  let now = 10;

  const pause: Yield = async () => {
    if (!concurrent) return;
    if (interleaving === "lockstep") await new Promise<void>((resolve) => setImmediate(resolve));
    else await interleaving.schedule(Promise.resolve());
  };
  const pendingPlan = () => pendingPlanProposal(transcript);
  const newEntryId = (prefix: string) => `${prefix}-${++entrySeq}`;

  const host: MessagingPlanReviewHost = {
    deliver: async (intent: MessagingSurfaceIntent, binding?: MessagingBindingRecord) => {
      await pause();
      const result: MessagingDeliveryResult = { channel: "telegram", deliveredAt: now, outcome: "presented" };
      if (intent.kind !== "questionnaire" || !intent.planReview) return result;
      const updating = intent.targetSurface !== undefined;
      if (!updating && failures.delete("present")) return { ...result, outcome: "failed" };
      shown.set(intent.id, intent);
      const index = bindings.findIndex((candidate) => candidate.id === binding?.id);
      if (!updating && index >= 0 && !shownIds[index]!.includes(intent.id)) shownIds[index]!.push(intent.id);
      return { ...result, surface: { channel: "telegram", id: `surface:${intent.id}` } };
    },
    deliverArtifactForBinding: async () => {
      await pause();
    },
    storePendingIntent: async (intent, binding) => {
      await pause();
      const record: MessagingPendingIntentRecord = {
        id: intent.id,
        ...(binding ? { bindingId: binding.id, channel: binding.channel } : {}),
        intent,
        allowedActorIds: ["operator"],
        createdAt: now,
        expiresAt: now + 1_000_000,
      };
      stored.set(record.id, record);
      storedThisProcess.add(record.id);
      return record;
    },
    newIntentId: (prefix) => `${prefix}:${++entrySeq}`,
    requirePermission: async () => true,
    requireRemoteScopeForBinding: async () => true,
    startPreparedInput: async (params) => {
      await pause();
      if (failures.delete("start")) return "failed";
      const text = params.input.map((item) => item.type === "text" ? item.text : "").join("");
      sent.push({ text, pending: pendingPlan()?.id });
      transcript.push({ type: "message", id: newEntryId("reply"), role: "user", text });
      routerEvents.push(() => runTurn(false));
      return "started";
    },
  };

  let workflow = createWorkflow();
  function createWorkflow() {
    return new MessagingPlanReviewWorkflow({
      store: {
        getBinding: async (id) => {
          await pause();
          return bindings.find((binding) => binding.id === id);
        },
        getPendingIntent: async (id) => {
          await pause();
          return stored.get(id);
        },
        upsertPendingIntent: async (record) => {
          await pause();
          stored.set(record.id, record);
          storedThisProcess.add(record.id);
          return record;
        },
        deletePendingIntent: async (id) => {
          await pause();
          stored.delete(id);
        },
      },
      backend: {
        readThreadPendingPlan: async () => {
          await pause();
          if (failures.delete("read")) {
            for (const id of stored.keys()) unverified.add(id);
            throw new Error("Transcript read failed");
          }
          return pendingPlan();
        },
      },
      now: () => now,
      logger: {},
      host: () => host,
    });
  }

  /** The router: a turn start closes the cards, and its end offers its plan. */
  async function runTurn(proposes: boolean) {
    now += 1;
    for (const binding of bindings) await workflow.closeForThread(binding);
    unverified.clear();
    transcript.push({ type: "activity", id: newEntryId("work") } as AppServerThreadEntry);
    if (!proposes) return;
    const plan: AppServerThreadPlanEntry = {
      type: "plan",
      id: `plan-${++planSeq}`,
      createdAt: now,
      markdown: `## Plan ${planSeq}`,
      steps: [],
    };
    transcript.push(plan);
    const read = await workflow.readPendingPlan({ backend: "codex", threadId: THREAD_ID });
    if (!read) return;
    for (const binding of bindings) await workflow.present(read, binding);
  }

  async function drainRouter() {
    while (routerEvents.length) await routerEvents.shift()!();
  }

  /** The newest card a conversation still holds: where its text goes. */
  function newestStored(binding: MessagingBindingRecord) {
    return [...stored.values()]
      .filter((record) => record.bindingId === binding.id)
      .sort((left, right) => right.createdAt - left.createdAt)[0];
  }

  async function ordinaryMessage(text: string) {
    sent.push({ text, pending: undefined });
    transcript.push({ type: "message", id: newEntryId("message"), role: "user", text });
    routerEvents.push(() => runTurn(false));
  }

  async function interact(action: Interaction) {
    if (action.kind === "agentTurn") {
      await runTurn(action.proposes);
      return;
    }
    if (action.kind === "desktopReply") {
      const text = action.reply === "approve"
        ? PLAN_APPROVAL_TEXT
        : action.reply === "revise" ? "Revise the plan before implementing it:\n\nDesktop notes" : "Unrelated";
      transcript.push({ type: "message", id: newEntryId("desktop"), role: "user", text });
      routerEvents.push(() => runTurn(false));
      return;
    }
    const binding = bindings[action.binding];
    if (action.kind === "text") {
      const card = newestStored(binding);
      const event = {
        kind: "text",
        channel: binding.channel,
        actor: { platformUserId: "operator" },
        text: "Operator notes",
      } as unknown as MessagingInboundTextEvent;
      if (!card || !(await workflow.handleTextAnswer(card, event))) await ordinaryMessage("Operator notes");
      return;
    }
    const ids = shownIds[action.binding];
    if (ids.length === 0) return;
    const id = ids[ids.length - 1 - (action.card % ids.length)]!;
    // The callback finds the clicked card's record, as the store holds it now.
    const record = stored.get(id);
    if (!record) return;
    const actionId = ACTION_IDS[action.action];
    const event = {
      kind: "callback",
      channel: binding.channel,
      actor: { platformUserId: "operator" },
      interaction: { channel: "telegram", id: `surface:${id}` },
      actionId,
    } as unknown as MessagingInboundCallbackEvent;
    await workflow.handleAction(record, event, { id: actionId, label: action.action });
  }

  function check(label: string, scope: { raced: boolean }) {
    const pending = pendingPlan();
    // A decision reply answers the plan still pending when it is sent.
    for (const reply of sent) {
      if (readPlanReplyDecision(reply.text) && !scope.raced) {
        expect({ label, reply: reply.text, answered: reply.pending }).toEqual({
          label, reply: reply.text, answered: expect.any(String),
        });
      }
    }
    sent.length = 0;
    // Cards from before a restart wait for a tap or a new plan to close them.
    const live = [...stored.values()]
      .filter((record) => storedThisProcess.has(record.id) && !unverified.has(record.id));
    expect({
      label,
      live: live.map((record) => ({
        binding: record.bindingId,
        planId: questionnaire(record).planReview?.planId,
      })).sort((left, right) => String(left.binding).localeCompare(String(right.binding))),
    }).toEqual({
      label,
      live: live.length === 0 ? [] : bindings
        .filter((binding) => live.some((record) => record.bindingId === binding.id))
        .map((binding) => ({ binding: binding.id, planId: pending?.id })),
    });
    // The chat shows each card as the store holds it: open, or decided.
    for (const [id, card] of shown) {
      if (!storedThisProcess.has(id)) continue;
      const record = stored.get(id);
      expect({
        label,
        id,
        phase: card.phase,
        stage: card.planReview?.stage,
      }).toEqual({
        label,
        id,
        phase: record ? "answering" : "submitted",
        stage: record ? questionnaire(record).planReview?.stage : card.planReview?.stage,
      });
    }
  }

  for (const [index, current] of steps.entries()) {
    const label = `${index}: ${JSON.stringify(current)}`;
    if (current.kind === "restart") {
      workflow = createWorkflow();
      storedThisProcess = new Set();
      failures.clear();
      continue;
    }
    if (current.kind === "fail") {
      failures.add(current.what);
      continue;
    }
    if (current.kind === "agentTurn") {
      const failedPresent = failures.has("present") || failures.has("read");
      await runTurn(current.proposes);
      await drainRouter();
      check(label, { raced: false });
      // Every conversation shows a newly proposed plan's card.
      if (current.proposes && !failedPresent) {
        for (const binding of bindings) {
          expect({ label, binding: binding.id, card: questionnaire(newestStored(binding))?.planReview?.planId })
            .toEqual({ label, binding: binding.id, card: pendingPlan()?.id });
        }
      }
      continue;
    }
    if (current.kind === "together") {
      concurrent = true;
      try {
        const both = Promise.all([interact(current.first), interact(current.second)]);
        await (interleaving === "lockstep" ? both : interleaving.waitFor(both));
      } finally {
        concurrent = false;
      }
      await drainRouter();
      // A reply from desktop, or a turn starting, between the card's read and
      // its send lands first: the backend offers no check-and-send.
      const raced = (interaction: Interaction) =>
        interaction.kind === "desktopReply" || interaction.kind === "agentTurn";
      check(label, { raced: raced(current.first) || raced(current.second) });
      continue;
    }
    await interact(current);
    await drainRouter();
    check(label, { raced: false });
  }
}

function questionnaire(record: MessagingPendingIntentRecord | undefined): Partial<MessagingQuestionnaireIntent> {
  return record?.intent.kind === "questionnaire" ? record.intent : {};
}

const proposal: Step = { kind: "agentTurn", proposes: true };

// Two conversations' Approve read the plan as pending before either reply
// landed, and both sent "Implement the plan.": the in-flight guard was per card.
it("sends one approval when two conversations approve the same plan at once", async () => {
  await replay([
    proposal,
    {
      kind: "together",
      first: { kind: "tap", binding: 0, card: 0, action: "approve" },
      second: { kind: "tap", binding: 1, card: 0, action: "approve" },
    },
  ], "lockstep");
});

// Back, tapped while the notes went out, wrote back the card the reply had
// just retired: a card for an answered plan stayed open, taking text.
it("never reopens a card its notes reply retired", async () => {
  await replay([
    proposal,
    { kind: "tap", binding: 0, card: 0, action: "request-changes" },
    {
      kind: "together",
      first: { kind: "text", binding: 0 },
      second: { kind: "tap", binding: 0, card: 0, action: "back" },
    },
  ], "lockstep");
});

// After a restart, desktop answered the plan; Request changes on the old
// card still asked for notes on a plan nothing waits on.
it("closes a card from before a restart when its plan was answered since", async () => {
  await replay([
    proposal,
    { kind: "restart" },
    { kind: "desktopReply", reply: "approve" },
    { kind: "tap", binding: 1, card: 0, action: "request-changes" },
  ], "lockstep");
});

// After a restart, the operator moved an old card to notes, then desktop
// answered: the turn start did not know the card and left it asking.
it("closes a card from before a restart on the next turn once it is used", async () => {
  await replay([
    proposal,
    { kind: "restart" },
    { kind: "tap", binding: 0, card: 0, action: "request-changes" },
    { kind: "desktopReply", reply: "approve" },
  ], "lockstep");
});

// Request changes, tapped as another turn started, wrote back the card that
// turn's start had just closed, so it asked for notes on a plan work passed.
it("never reopens a card a starting turn closed", async () => {
  await replay([
    proposal,
    {
      kind: "together",
      first: { kind: "agentTurn", proposes: false },
      second: { kind: "tap", binding: 0, card: 0, action: "request-changes" },
    },
  ], "lockstep");
});

// Approve's send failed because another turn was starting; the card came
// back open for a plan that turn had already moved past.
it("closes a card whose failed reply raced a starting turn", async () => {
  await replay([
    { kind: "fail", what: "start" },
    proposal,
    {
      kind: "together",
      first: { kind: "agentTurn", proposes: false },
      second: { kind: "tap", binding: 1, card: 0, action: "approve" },
    },
  ], "lockstep");
});

it("keeps plan cards in step with the transcript across taps, replies and restarts", async () => {
  await fc.assert(
    fc.asyncProperty(scenario, fc.scheduler(), (steps, scheduler) => replay(steps, scheduler)),
    { numRuns: Number(process.env.MBT_RUNS ?? 5) },
  );
});

/**
 * Store reads a turn start costs: each conversation bound to the thread
 * closes its own card, reading it once. Reading every open card on the
 * thread for each conversation made it quadratic in conversations.
 */
async function closeReadsForBindings(count: number): Promise<number> {
  const bindings = Array.from({ length: count }, (_, index) => ({ ...bindingFor(0), id: `binding-${index}` }));
  const stored = new Map<string, MessagingPendingIntentRecord>();
  let reads = 0;
  const plan: AppServerThreadPlanEntry = { type: "plan", id: "plan-1", createdAt: 1, markdown: "## Plan", steps: [] };
  const host = {
    deliver: async (intent: MessagingSurfaceIntent) => ({
      channel: "telegram" as const,
      deliveredAt: 1,
      outcome: "presented" as const,
      surface: { channel: "telegram" as const, id: `surface:${intent.id}` },
    }),
    deliverArtifactForBinding: async () => {},
    storePendingIntent: async (intent: MessagingSurfaceIntent, binding?: MessagingBindingRecord) => {
      const record: MessagingPendingIntentRecord = {
        id: intent.id, bindingId: binding?.id, intent, allowedActorIds: ["operator"], createdAt: 1, expiresAt: 1_000_000,
      };
      stored.set(record.id, record);
      return record;
    },
    newIntentId: (prefix: string) => prefix,
    requirePermission: async () => true,
    requireRemoteScopeForBinding: async () => true,
    startPreparedInput: async () => "started" as const,
  } satisfies MessagingPlanReviewHost;
  const workflow = new MessagingPlanReviewWorkflow({
    store: {
      getBinding: async (id) => bindings.find((binding) => binding.id === id),
      getPendingIntent: async (id) => {
        reads += 1;
        return stored.get(id);
      },
      upsertPendingIntent: async (record) => {
        stored.set(record.id, record);
        return record;
      },
      deletePendingIntent: async (id) => {
        stored.delete(id);
      },
    },
    backend: { readThreadPendingPlan: async () => plan },
    now: () => 1,
    logger: {},
    host: () => host,
  });
  for (const binding of bindings) await workflow.present(plan, binding);
  reads = 0;
  for (const binding of bindings) await workflow.closeForThread(binding);
  expect(stored.size).toBe(0);
  return reads;
}

it.each([1, 2, 4, 8])("reads each of %i conversations' cards once when a turn starts", async (count) => {
  expect(await closeReadsForBindings(count)).toBe(count);
});
