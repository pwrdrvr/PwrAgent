import type { FactoryLaunchReservation } from "../factory-automatic-scheduler";
import { activeCodexOperation, type CodexThreadActivity } from "./codex-thread-activity";

/** Owner-only, ephemeral. Never serialize an authorization callback on a queue item. */
export interface FactoryTurnPin {
  model: string;
  factoryAccountId?: string;
  reasoningEffort?: string;
  worktreePath: string;
  authorize(reservation?: FactoryLaunchReservation): Promise<void>;
  submitting?(): void;
}

export function factoryReservation(
  kind: FactoryLaunchReservation["kind"], turnId: string, owner: object,
  read: () => CodexThreadActivity, competing: () => boolean,
): FactoryLaunchReservation {
  return {
    kind, turnId,
    ownsReservation() {
      const state = read();
      return state.reservation?.owner === owner && state.reservation.kind === kind
        && !state.liveReviews.length && !activeCodexOperation(state) && !competing()
        && (kind === "review"
          ? state.phase === "reserved" && state.turns.every((turn) => turn.phase === "prepared")
          : state.turns.some((turn) => turn.turnId === turnId)
            && state.turns.every((turn) => turn.turnId === turnId || turn.phase === "prepared"))
        && state.deliveries.every((delivery) => kind === "turn" && delivery.turnId === turnId);
    },
  };
}

export async function authorizeFactoryStart(
  pin: Pick<FactoryTurnPin, "authorize">, reservation?: FactoryLaunchReservation,
) {
  if (reservation && !reservation.ownsReservation()) throw new Error("Factory lost its start reservation.");
  await pin.authorize(reservation);
  if (reservation && !reservation.ownsReservation()) throw new Error("Factory lost its start reservation.");
}

/** The provider start boundary was never crossed. An ambiguous reply is not a refusal. */
export class FactoryDispatchRefused extends Error {
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : "Factory admission refused.", { cause: error });
  }
}

export function factoryReasoningEffort(model: string) {
  return /-terra$/i.test(model) ? "medium" : undefined;
}

export async function assertFactoryTurnPin(
  pin: FactoryTurnPin, settings: { model?: string; reasoningEffort?: string }, cwd: string | undefined,
  reservation?: FactoryLaunchReservation,
) {
  const effort = pin.reasoningEffort ?? factoryReasoningEffort(pin.model);
  if (!pin.model || settings.model !== pin.model || (effort && effort !== settings.reasoningEffort)
    || !pin.worktreePath || cwd !== pin.worktreePath) {
    throw new Error("Factory turn model, reasoning effort or worktree changed. Confirm the execution plan.");
  }
  await authorizeFactoryStart(pin, reservation);
  pin.submitting?.();
}
