import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  SetThreadSnoozeRequest,
  SetThreadSnoozeResponse,
} from "@pwragent/shared/contracts/thread-snooze";
import {
  getDesktopBackendRegistry,
  getExistingDesktopBackendRegistry,
} from "./backend-registry";
import { getDesktopOverlayStore, type ThreadPlacementChange } from "../storage/desktop-overlay-store";
import { capturePlacementUndo } from "./thread-placement-undo";

type ThreadRef = { backend: AppServerBackendKind; threadId: string };

/**
 * Snooze or early-unsnooze a thread this desktop owns, for its own windows or
 * for a peer. Snooze hides the thread in its project's Snoozed section until
 * `snoozedUntil` while keeping `pinnedRank` intact so its pinned slot is
 * restored on wake. Waking itself writes nothing; only explicit Snooze,
 * Unsnooze, or an operator reply writes here.
 */
export async function setLocalThreadSnooze(
  request: Omit<SetThreadSnoozeRequest, "federationTarget">,
): Promise<SetThreadSnoozeResponse> {
  const backend = request.backend ?? "codex";
  const ref: ThreadRef = { backend, threadId: request.threadId };
  const snoozedUntil = request.snoozedUntil ?? undefined;
  const now = Date.now();
  if (snoozedUntil !== undefined) {
    if (!Number.isFinite(snoozedUntil) || snoozedUntil <= 0) {
      throw new Error("Snooze wake time must be a valid timestamp.");
    }
    if (snoozedUntil <= now) {
      const overlay = await getDesktopOverlayStore().getThreadOverlayState(ref);
      return {
        ...ref,
        ...(overlay?.snoozedUntil !== undefined ? { snoozedUntil: overlay.snoozedUntil } : {}),
        ...(overlay?.snoozedAt !== undefined ? { snoozedAt: overlay.snoozedAt } : {}),
        refusal: "in-past",
      };
    }
  }
  let changed: Array<ThreadRef & { snoozedUntil?: number; snoozedAt?: number; unsettled: boolean; undo?: ThreadPlacementChange }> = [];
  const write = async (): Promise<void> => {
    changed = getDesktopOverlayStore().setThreadsSnoozed({
      threads: [ref],
      snoozedUntil,
      at: now,
      captureUndo: true,
    });
  };
  const existing = getExistingDesktopBackendRegistry();
  if (existing) {
    await existing.withThreadLifecycleMutation(ref, write);
  } else {
    await write();
  }
  const undoToken = capturePlacementUndo(changed);
  await announceSnoozeChanges(changed);
  const overlay = await getDesktopOverlayStore().getThreadOverlayState(ref);
  return {
    ...ref,
    ...(overlay?.snoozedUntil !== undefined ? { snoozedUntil: overlay.snoozedUntil } : {}),
    ...(overlay?.snoozedAt !== undefined ? { snoozedAt: overlay.snoozedAt } : {}),
    ...(undoToken ? { undoToken } : {}),
  };
}

async function announceSnoozeChanges(
  changed: ReadonlyArray<ThreadRef & { snoozedUntil?: number; snoozedAt?: number; unsettled: boolean }>,
): Promise<void> {
  if (!changed.length) return;
  const registry = getDesktopBackendRegistry();
  for (const thread of changed) {
    const { backend, threadId } = thread;
    if (thread.unsettled) {
      await registry.publishLocalEvent({
        backend,
        notification: { method: "thread/settled/updated", params: { threadId } },
      });
    }
    await registry.publishLocalEvent({
      backend,
      notification: {
        method: "thread/snooze/updated",
        params: {
          threadId,
          ...(thread.snoozedUntil !== undefined ? { snoozedUntil: thread.snoozedUntil } : {}),
          ...(thread.snoozedAt !== undefined ? { snoozedAt: thread.snoozedAt } : {}),
        },
      },
    });
  }
}
