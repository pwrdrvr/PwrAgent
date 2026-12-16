import { createHash } from "node:crypto";
import {
  PLAN_APPROVAL_TEXT,
  PLAN_COLLABORATION_MODE,
  PLAN_MODE_BACKENDS,
  planRevisionText,
} from "@pwragent/shared/plan-review-replies";
import type {
  AppServerBackendKind,
  AppServerThreadPlanEntry,
  ThreadIdentifier,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import {
  MESSAGING_PLAN_REVIEW_APPROVE_ACTION_ID,
  MESSAGING_PLAN_REVIEW_BACK_ACTION_ID,
  MESSAGING_PLAN_REVIEW_REQUEST_CHANGES_ACTION_ID,
  type MessagingBindingRecord,
  type MessagingDeliveryResult,
  type MessagingInboundCallbackEvent,
  type MessagingInboundEvent,
  type MessagingInboundTextEvent,
  type MessagingPendingIntentRecord,
  type MessagingPlanReview,
  type MessagingQuestionnaireIntent,
  type MessagingSurfaceAction,
  type MessagingSurfaceIntent,
} from "@pwragent/messaging-interface";
import type { MessagingAccessControl } from "./messaging-access-control";
import type { MessagingBackendBridge } from "./messaging-adapter.js";
import { artifactFromPlanEntry, type MessagingArtifact } from "./messaging-artifact-renderer.js";
import { buildMessagingAuditContext } from "./messaging-audit.js";
import {
  federationTargetForBinding,
  rememberBoundedKey,
  type MessagingControllerLogger,
} from "./messaging-backend-event-helpers";
import type { MessagingInboundTurns } from "./messaging-inbound-turns";
import { buildErrorIntent } from "./messaging-renderer.js";
import type { MessagingStoreLike } from "./messaging-storage";
import { threadKeyForBinding } from "./messaging-turn-admission.js";

const MAX_PRESENTED_PLAN_KEYS = 512;

export interface MessagingPlanReviewHost {
  readonly deliver: (intent: MessagingSurfaceIntent, binding?: MessagingBindingRecord, event?: MessagingInboundEvent) => Promise<MessagingDeliveryResult>;
  readonly deliverArtifactForBinding: (params: { artifact: MessagingArtifact; binding: MessagingBindingRecord; intentId: string; }) => Promise<void>;
  readonly storePendingIntent: (intent: MessagingSurfaceIntent, binding?: MessagingBindingRecord) => Promise<MessagingPendingIntentRecord>;
  readonly newIntentId: (prefix: string) => string;
  readonly requirePermission: MessagingAccessControl["requirePermission"];
  readonly requireRemoteScopeForBinding: MessagingAccessControl["requireRemoteScopeForBinding"];
  readonly startPreparedInput: MessagingInboundTurns["startPreparedInput"];
}

export interface MessagingPlanReviewContext {
  readonly store: Pick<MessagingStoreLike, "deletePendingIntent" | "getBinding" | "getPendingIntent" | "upsertPendingIntent">;
  readonly backend: Pick<MessagingBackendBridge, "readThreadPendingPlan">;
  readonly now: () => number;
  readonly logger: MessagingControllerLogger;
  readonly host: () => MessagingPlanReviewHost;
}

type PlanReviewDecision = "approved" | "changes-requested";
type OpenPlanCard = { readonly bindingId: string; readonly planKey: string };

/** The card that reviews a proposed plan, as a questionnaire every provider draws. */
export function buildPlanReviewIntent(params: {
  bindingId?: string;
  createdAt: number;
  id: string;
  review: MessagingPlanReview;
}): MessagingQuestionnaireIntent {
  return {
    id: params.id,
    kind: "questionnaire",
    createdAt: params.createdAt,
    ...(params.bindingId ? { bindingId: params.bindingId } : {}),
    answers: [null],
    currentIndex: 0,
    phase: params.review.outcome ? "submitted" : "answering",
    fallbackText: params.review.stage === "notes"
      ? "Reply with what should change in the plan, or Back."
      : "Reply approve or request changes.",
    planReview: params.review,
    questions: [{
      id: `${params.id}:plan`,
      header: "Plan review",
      question: "Approve the plan, or request changes.",
      options: [],
      allowFreeform: params.review.stage === "notes",
    }],
  };
}

/**
 * One card per binding and plan. The id is derived so a repeated turn end,
 * here or after a restart, finds the card it already presented.
 */
export function planReviewIntentId(bindingId: string, planId: string): string {
  const digest = createHash("sha256").update(`${bindingId}\0${planId}`).digest("hex").slice(0, 24);
  return `plan-review:${digest}`;
}

/**
 * Offers a proposed plan's decisions on a bound conversation. The decisions
 * are the replies desktop's plan card sends, sent the way any reply from the
 * conversation is, so the transcript records the same answer on every surface.
 */
export class MessagingPlanReviewWorkflow {
  private readonly presentedKeys = new Set<string>();
  /**
   * Cards this process presented and has not closed, by thread: each card's
   * conversation and plan, so a turn start reads only the cards it closes.
   */
  private readonly openCardIdsByThreadKey = new Map<string, Map<string, OpenPlanCard>>();
  /**
   * One change at a time to a plan's cards: a stage change, a decision's
   * retirement or restoration, a close. None is held across sending the
   * reply, whose own turn start closes the plan's other cards.
   */
  private readonly planLocks = new Map<string, Promise<void>>();
  /**
   * Plans whose decision is being sent, by thread. A second answer meanwhile,
   * from the same card or another conversation's, is not sent.
   */
  private readonly answeringPlanKeys = new Set<string>();

  constructor(private readonly context: MessagingPlanReviewContext) {}

  async readPendingPlan(params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: ThreadIdentifier;
  }): Promise<AppServerThreadPlanEntry | undefined> {
    const result = await this.tryReadPendingPlan(params);
    return result.ok ? result.plan : undefined;
  }

  private async tryReadPendingPlan(params: {
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    threadId: ThreadIdentifier;
  }): Promise<{ ok: true; plan?: AppServerThreadPlanEntry } | { ok: false; error: string }> {
    const read = this.context.backend.readThreadPendingPlan;
    if (!read) return { ok: true };
    try {
      return { ok: true, plan: await read.call(this.context.backend, params) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.context.logger.warn?.("messaging could not read the proposed plan", {
        backend: params.backend,
        threadId: params.threadId,
        error: message,
      });
      return { ok: false, error: message };
    }
  }

  /** Shows the plan, then the card that approves it or asks for changes. */
  async present(plan: AppServerThreadPlanEntry, binding: MessagingBindingRecord): Promise<void> {
    const id = planReviewIntentId(binding.id, plan.id);
    if (this.presentedKeys.has(id)) return;
    rememberBoundedKey(this.presentedKeys, id, MAX_PRESENTED_PLAN_KEYS);
    if (await this.context.store.getPendingIntent(id, { now: this.context.now() })) {
      // Presented before a restart: a new turn still closes it.
      this.rememberOpenCard(binding, id, planKeyFor(binding.backend, binding.threadId, plan.id));
      return;
    }
    const threadKey = threadKeyForBinding(binding);
    // A newer proposal replaces any card still open for this binding.
    await this.closeOpenCards(threadKey, binding.id);

    await this.context.host().deliverArtifactForBinding({
      artifact: artifactFromPlanEntry(plan),
      binding,
      intentId: `artifact:plan:${plan.id}:${binding.id}`,
    });
    const intent = buildPlanReviewIntent({
      bindingId: binding.id,
      createdAt: this.context.now(),
      id,
      review: {
        backend: binding.backend,
        threadId: binding.threadId,
        planId: plan.id,
        stage: "decide",
      },
    });
    intent.audit = buildMessagingAuditContext({
      action: "plan_review.presented",
      actor: { platformUserId: binding.authorizedActorIds[0] ?? "unknown" },
      backend: binding.backend,
      bindingId: binding.id,
      channel: binding.channel,
      now: this.context.now(),
      threadId: binding.threadId,
    });
    const pendingIntent = await this.context.host().storePendingIntent(intent, binding);
    const delivery = await this.context.host().deliver(intent, binding);
    if (delivery.outcome === "failed") {
      // A card nobody can see must not take the next message as notes, and
      // a repeated turn end may offer it again.
      await this.context.store.deletePendingIntent(pendingIntent.id);
      this.presentedKeys.delete(id);
      return;
    }
    if (delivery.surface) {
      await this.context.store.upsertPendingIntent({ ...pendingIntent, surface: delivery.surface });
    }
    this.rememberOpenCard(binding, pendingIntent.id, planKeyFor(binding.backend, binding.threadId, plan.id));
  }

  /**
   * A turn started on the thread: the plan was answered, or work moved past
   * it. Either way it no longer waits, as desktop's card shows.
   */
  async closeForThread(binding: MessagingBindingRecord): Promise<void> {
    await this.closeOpenCards(threadKeyForBinding(binding), binding.id);
  }

  async handleAction(
    pendingIntent: MessagingPendingIntentRecord,
    event: MessagingInboundCallbackEvent,
    action: MessagingSurfaceAction,
  ): Promise<void> {
    const review = planReviewOf(pendingIntent);
    if (!review || review.outcome) return;
    if (!(await this.context.host().requirePermission(event, "message.reply", "plan-review:reply"))) return;
    if (action.id === MESSAGING_PLAN_REVIEW_APPROVE_ACTION_ID) {
      await this.answer(pendingIntent, review, event, "approved");
      return;
    }
    const stage = action.id === MESSAGING_PLAN_REVIEW_REQUEST_CHANGES_ACTION_ID
      ? "notes"
      : action.id === MESSAGING_PLAN_REVIEW_BACK_ACTION_ID ? "decide" : undefined;
    if (!stage || stage === review.stage) return;
    await this.withPlanLock(planKeyOf(review), async () => {
      // The card as it is now: a reply or a new turn may have retired it.
      const card = await this.readCard(pendingIntent.id);
      const current = card && planReviewOf(card);
      if (!card || !current || current.outcome || stage === current.stage) return;
      // A card presented before a restart missed the turns since: the plan
      // must still be waiting, or the card closes.
      const binding = card.bindingId ? await this.context.store.getBinding(card.bindingId) : undefined;
      if (binding && !binding.revokedAt) {
        const pending = await this.tryReadPendingPlan({
          backend: binding.backend,
          federationTarget: federationTargetForBinding(binding),
          threadId: binding.threadId,
        });
        if (pending.ok && pending.plan?.id !== current.planId) {
          await this.close(card, binding, event);
          return;
        }
      }
      const updated = { ...current, stage } satisfies MessagingPlanReview;
      const result = await this.deliverCard(card, updated, event);
      await this.context.store.upsertPendingIntent({
        ...card,
        intent: { ...card.intent, ...cardFields(card, updated) },
        surface: result.surface ?? card.surface,
      });
      // The next turn closes it, though this process did not present it.
      if (binding) this.rememberOpenCard(binding, card.id, planKeyOf(current));
    });
  }

  /**
   * After Request changes, the operator's next reply is the notes. Returns
   * false when the card takes no text, so the reply goes to the thread as
   * an ordinary message.
   */
  async handleTextAnswer(
    pendingIntent: MessagingPendingIntentRecord,
    event: MessagingInboundTextEvent,
  ): Promise<boolean> {
    const review = planReviewOf(pendingIntent);
    const notes = event.text.trim();
    if (!review || review.outcome || review.stage !== "notes" || !notes) return false;
    if (!(await this.context.host().requirePermission(event, "message.reply", "plan-review:reply"))) return true;
    return await this.answer(pendingIntent, review, event, "changes-requested", notes);
  }

  /**
   * Sends the decision's reply. The plan must still be the one waiting, read
   * from the transcript as desktop reads it, so an old card never answers a
   * plan someone already answered elsewhere. Returns false when it did not
   * take the reply.
   */
  private async answer(
    pendingIntent: MessagingPendingIntentRecord,
    review: MessagingPlanReview,
    event: MessagingInboundCallbackEvent | MessagingInboundTextEvent,
    decision: PlanReviewDecision,
    notes?: string,
  ): Promise<boolean> {
    // Both answers read the plan as still waiting before either reply lands,
    // from one card or two conversations' cards. A typed reply meanwhile goes
    // to the thread as an ordinary message.
    const planKey = planKeyOf(review);
    if (this.answeringPlanKeys.has(planKey)) return false;
    this.answeringPlanKeys.add(planKey);
    try {
      const retired = await this.withPlanLock(planKey, () => this.retireForDecision(pendingIntent.id, event, decision));
      if (!("card" in retired)) return retired.handled;
      const { binding, card } = retired;
      const text = decision === "approved" ? PLAN_APPROVAL_TEXT : planRevisionText(notes ?? "");
      const started = await this.context.host().startPreparedInput({
        binding,
        event,
        input: [{ type: "text", text }],
        preview: decision === "approved" ? "Approved the plan" : "Requested changes to the plan",
        threadKey: threadKeyForBinding(binding),
        ...(decision === "changes-requested" && PLAN_MODE_BACKENDS.has(binding.backend)
          ? { collaborationMode: PLAN_COLLABORATION_MODE }
          : {}),
      });
      await this.withPlanLock(planKey, async () => {
        if (started === "failed") {
          // The card returns for another try, unless a turn that started
          // meanwhile moved past the plan.
          const pending = await this.tryReadPendingPlan({
            backend: binding.backend,
            federationTarget: federationTargetForBinding(binding),
            threadId: binding.threadId,
          });
          if (pending.ok && pending.plan?.id !== retired.review.planId) {
            await this.close(card, binding, event);
            return;
          }
          await this.context.store.upsertPendingIntent(card);
          this.rememberOpenCard(binding, card.id, planKey);
          return;
        }
        await this.deliverCard(card, { ...retired.review, outcome: decision }, event);
      });
      return true;
    } finally {
      this.answeringPlanKeys.delete(planKey);
    }
  }

  /**
   * Retires the card before its reply is sent, so the reply's own turn start
   * does not close it a second time. Returns what to send, or whether the
   * card handled the answer without a reply.
   */
  private async retireForDecision(
    id: string,
    event: MessagingInboundCallbackEvent | MessagingInboundTextEvent,
    decision: PlanReviewDecision,
  ): Promise<
    | { binding: MessagingBindingRecord; card: MessagingPendingIntentRecord; review: MessagingPlanReview }
    | { handled: boolean }
  > {
    // The card as it is now: another answer or a new turn may have retired it.
    const card = await this.readCard(id);
    const review = card && planReviewOf(card);
    if (!card || !review || review.outcome) return { handled: false };
    // Notes answer only a card that asked for them.
    if (decision === "changes-requested" && review.stage !== "notes") return { handled: false };
    const binding = card.bindingId
      ? await this.context.store.getBinding(card.bindingId)
      : undefined;
    if (!binding || binding.revokedAt) {
      await this.context.store.deletePendingIntent(card.id);
      await this.context.host().deliver(
        buildErrorIntent({
          id: this.context.host().newIntentId("plan-review-unavailable"),
          createdAt: this.context.now(),
          title: "Plan unavailable",
          body: "This conversation is no longer bound to the thread that proposed the plan.",
          recoverable: true,
        }),
        undefined,
        event,
      );
      return { handled: true };
    }
    if (!(await this.context.host().requireRemoteScopeForBinding(event, binding, "plan-review:reply:remote-instance"))) {
      return { handled: true };
    }
    const pending = await this.tryReadPendingPlan({
      backend: binding.backend,
      federationTarget: federationTargetForBinding(binding),
      threadId: binding.threadId,
    });
    if (!pending.ok) {
      // The card stays, so the operator can try again.
      await this.context.host().deliver(
        buildErrorIntent({
          id: this.context.host().newIntentId("plan-review-failed"),
          createdAt: this.context.now(),
          title: "Plan reply could not be sent",
          body: pending.error,
          recoverable: true,
        }),
        binding,
        event,
      );
      return { handled: true };
    }
    if (pending.plan?.id !== review.planId) {
      await this.close(card, binding, event);
      return { handled: false };
    }
    await this.context.store.deletePendingIntent(card.id);
    this.forgetOpenCard(binding, card.id);
    return { binding, card, review };
  }

  private async closeOpenCards(threadKey: string, bindingId: string): Promise<void> {
    const open = this.openCardIdsByThreadKey.get(threadKey);
    if (!open) return;
    for (const [id, card] of [...open]) {
      if (card.bindingId !== bindingId) continue;
      await this.withPlanLock(card.planKey, async () => {
        open.delete(id);
        const record = await this.readCard(id);
        if (record) await this.close(record);
      });
    }
    if (open.size === 0 && this.openCardIdsByThreadKey.get(threadKey) === open) {
      this.openCardIdsByThreadKey.delete(threadKey);
    }
  }

  private async close(
    pendingIntent: MessagingPendingIntentRecord,
    binding?: MessagingBindingRecord,
    event?: MessagingInboundCallbackEvent | MessagingInboundTextEvent,
  ): Promise<void> {
    const review = planReviewOf(pendingIntent);
    await this.context.store.deletePendingIntent(pendingIntent.id);
    if (binding) this.forgetOpenCard(binding, pendingIntent.id);
    if (review && !review.outcome) await this.deliverCard(pendingIntent, { ...review, outcome: "closed" }, event);
  }

  private async deliverCard(
    pendingIntent: MessagingPendingIntentRecord,
    review: MessagingPlanReview,
    event?: MessagingInboundCallbackEvent | MessagingInboundTextEvent,
  ): Promise<MessagingDeliveryResult> {
    const binding = pendingIntent.bindingId
      ? await this.context.store.getBinding(pendingIntent.bindingId)
      : undefined;
    const targetSurface = pendingIntent.surface ?? (event?.kind === "callback" ? event.interaction : undefined);
    const intent: MessagingQuestionnaireIntent = {
      ...(pendingIntent.intent as MessagingQuestionnaireIntent),
      ...cardFields(pendingIntent, review),
      ...(targetSurface
        ? {
            delivery: { mode: "update", replaceMarkup: true, fallback: "present_new" },
            targetSurface,
          }
        : {}),
    };
    return await this.context.host().deliver(intent, binding, event);
  }

  private async readCard(id: string): Promise<MessagingPendingIntentRecord | undefined> {
    return await this.context.store.getPendingIntent(id, { now: this.context.now() });
  }

  private async withPlanLock<T>(planKey: string, run: () => Promise<T>): Promise<T> {
    const previous = this.planLocks.get(planKey) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => held);
    this.planLocks.set(planKey, tail);
    try {
      await previous;
      return await run();
    } finally {
      release();
      if (this.planLocks.get(planKey) === tail) this.planLocks.delete(planKey);
    }
  }

  private rememberOpenCard(binding: MessagingBindingRecord, id: string, planKey: string): void {
    const threadKey = threadKeyForBinding(binding);
    const open = this.openCardIdsByThreadKey.get(threadKey) ?? new Map<string, OpenPlanCard>();
    open.set(id, { bindingId: binding.id, planKey });
    this.openCardIdsByThreadKey.set(threadKey, open);
  }

  private forgetOpenCard(binding: MessagingBindingRecord, id: string): void {
    const threadKey = threadKeyForBinding(binding);
    const open = this.openCardIdsByThreadKey.get(threadKey);
    open?.delete(id);
    if (open?.size === 0) this.openCardIdsByThreadKey.delete(threadKey);
  }
}

/** Identifies a plan across the conversations bound to its thread. */
function planKeyFor(backend: AppServerBackendKind, threadId: ThreadIdentifier, planId: string): string {
  return `${buildThreadIdentityKey(backend, threadId)}\0${planId}`;
}

function planKeyOf(review: MessagingPlanReview): string {
  return planKeyFor(review.backend, review.threadId, review.planId);
}

function planReviewOf(pendingIntent: MessagingPendingIntentRecord): MessagingPlanReview | undefined {
  return pendingIntent.intent.kind === "questionnaire" ? pendingIntent.intent.planReview : undefined;
}

/** The fields of a card that follow its review: its stage, outcome and prompt. */
function cardFields(
  pendingIntent: MessagingPendingIntentRecord,
  review: MessagingPlanReview,
): Pick<MessagingQuestionnaireIntent, "fallbackText" | "phase" | "planReview" | "questions"> {
  const { fallbackText, phase, planReview, questions } = buildPlanReviewIntent({
    createdAt: pendingIntent.createdAt,
    id: pendingIntent.intent.id,
    review,
  });
  return { fallbackText, phase, planReview, questions };
}
