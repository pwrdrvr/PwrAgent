import { AsyncLocalStorage } from "node:async_hooks";
import type { DreamingActor } from "@pwragent/shared/automation-savings";

// The workflow still passes through the normal add_todo permission check
// and parser. Only this in-process call carries owner evidence. Neither an
// MCP argument nor a copied card can manufacture that context.
export const dreamingOffer = new AsyncLocalStorage<{
  actor: DreamingActor;
  card: Record<string, unknown>;
  evidence: unknown;
}>();

// Only the workflow can attach a generation check to an inert review.
// Execute it inside the same transaction that inserts the native card.
export const correctionOffer = new AsyncLocalStorage<{
  actor: DreamingActor;
  key: string;
  claim: (id: string) => void;
}>();
