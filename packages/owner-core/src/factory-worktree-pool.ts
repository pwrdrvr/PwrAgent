import type { FactoryWorktreePoolSlotState } from "@pwragent/shared/factory-delivery-loop";

export interface FactoryWorktreePoolSlot {
  projectKey: string;
  path: string;
  state: FactoryWorktreePoolSlotState;
  revision: number;
  issueId?: string;
  threadId?: string;
  branch?: string;
  checkoutIdentity?: string;
  rootIdentity?: string;
  leasedAt?: number;
  discard?: true;
}

export interface FactoryWorktreePoolClaim {
  projectKey: string;
  path: string;
  issueId: string;
  branch: string;
  capacity: number;
  rootIdentity?: string;
}

export type FactoryWorktreePoolChange =
  | { state: "leased"; checkoutIdentity: string; threadId?: string }
  | { state: "resetting"; discard?: true }
  | { state: "idle" | "dirty_quarantined" };

export interface FactoryWorktreePoolStore {
  list(projectKey: string): FactoryWorktreePoolSlot[];
  recoveryCandidates(): FactoryWorktreePoolSlot[];
  read(path: string): FactoryWorktreePoolSlot | undefined;
  readLeaseForThread(threadId: string): FactoryWorktreePoolSlot | undefined;
  claim(request: FactoryWorktreePoolClaim): FactoryWorktreePoolSlot | undefined;
  change(current: FactoryWorktreePoolSlot, next: FactoryWorktreePoolChange): FactoryWorktreePoolSlot | undefined;
  evict(current: FactoryWorktreePoolSlot): boolean;
}

export function changeFactoryWorktreePoolSlot(
  current: FactoryWorktreePoolSlot,
  change: FactoryWorktreePoolChange,
): FactoryWorktreePoolSlot | undefined {
  const next = { ...current, revision: current.revision + 1, state: change.state };
  switch (change.state) {
    case "leased":
      if (current.state !== "leased" || current.threadId
        || (current.checkoutIdentity && current.checkoutIdentity !== change.checkoutIdentity)) return;
      return { ...next, checkoutIdentity: change.checkoutIdentity, threadId: change.threadId };
    case "resetting":
      if (current.state !== "leased" && current.state !== "idle" && current.state !== "dirty_quarantined") return;
      return { ...next, discard: change.discard };
    case "idle":
      if (current.state !== "resetting") return;
      return { ...next, issueId: undefined, threadId: undefined, branch: undefined, leasedAt: undefined, discard: undefined };
    case "dirty_quarantined":
      return current.state === "idle" || current.state === "dirty_quarantined" ? undefined : next;
  }
}
