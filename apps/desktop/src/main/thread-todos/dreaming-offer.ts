import { AsyncLocalStorage } from "node:async_hooks";
import type { DreamingReviewDelivery } from "@pwragent/owner-core/thread-todo-storage";
import type { DreamingActor } from "@pwragent/shared/automation-savings";

// The workflow still passes through the normal add_todo permission check
// and parser. Only this in-process call carries owner evidence. Neither an
// MCP argument nor a copied card can manufacture that context.
export const dreamingOffer = new AsyncLocalStorage<{
  actor: DreamingActor;
  card: Record<string, unknown>;
  evidence: unknown;
}>();

// Only the workflow can attach source evidence to an inert review. A
// repeat also claims its generation inside the native insert transaction.
export const correctionOffer = new AsyncLocalStorage<{
  actor: DreamingActor;
  key: string;
  delivery?: DreamingReviewDelivery;
  claim?: (id: string) => void;
}>();
