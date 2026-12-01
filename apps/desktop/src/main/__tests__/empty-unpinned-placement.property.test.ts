import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import type { ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { buildNavigationSnapshot } from "@pwragent/shared/navigation-state";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock, expectedDir, MockBackendClient } from "./helpers/backend-registry-fixture";

type Root = "pinned" | "unpinned" | "settled" | "snoozed" | "woken";

async function checkPlacement(roots: Root[], creationAlreadyListed: boolean) {
  const cwd = expectedDir(path.join(os.tmpdir(), "pwragent-empty-unpinned"));
  const directoryKey = `directory:${cwd}`;
  const newThreadId = "new-thread";
  const now = Date.now();
  const summary = (id: string): AppServerThreadSummary => ({
    id, source: "codex", title: id, titleSource: "explicit", updatedAt: now,
    linkedDirectories: [{ id: directoryKey, kind: "local", label: "Project", path: cwd }],
  });
  const threads = roots.map((_, index) => summary(`existing-${index}`));
  const overlays: Record<string, ThreadOverlayState> = {};
  for (const [index, root] of roots.entries()) {
    const threadId = threads[index]!.id;
    overlays[`codex:${threadId}`] = {
      backend: "codex", threadId, executionMode: "default", extraLinkedDirectories: [],
      ...(root === "pinned" ? { pinnedRank: String(1024 * (index + 1)) } : {}),
      ...(root === "settled" ? { settledAt: now - 1 } : {}),
      ...(root === "snoozed" ? { snoozedUntil: now + 60_000 } : {}),
      ...(root === "woken" ? { snoozedUntil: now - 1 } : {}),
    };
  }
  const overlayStore = createOverlayStoreMock({ overlays });
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads, startThreadResult: { threadId: newThreadId } }),
    overlayStore,
  });
  try {
    registry.rememberCompleteNavigationSnapshot(buildNavigationSnapshot({
      backend: "all", fetchedAt: now - 2, firstSnapshot: false,
      directoryOverlayByKey: { [directoryKey]: { directoryKey, directoryThreadsCollapsed: false } },
      overlayByThreadKey: overlays, previousKnownThreadKeys: Object.keys(overlays), unchanged: false,
      threads: creationAlreadyListed ? [...threads, summary(newThreadId)] : threads,
    }));
    const { pinnedRank } = await registry.startThread({ backend: "codex", cwd });
    const saved = await overlayStore.getThreadOverlayState({ backend: "codex", threadId: newThreadId });
    const hasVisibleOverflow = roots.includes("unpinned") || roots.includes("woken");
    // With pins above an empty Unpinned section, a new root joins the pins.
    // Settled and Snoozed are their own sections, and a woken root is back in Unpinned.
    const expectPin = roots.includes("pinned") && !hasVisibleOverflow;
    expect({ returnedPin: pinnedRank !== undefined, savedPin: saved?.pinnedRank !== undefined })
      .toEqual({ returnedPin: expectPin, savedPin: expectPin });
  } finally {
    await registry.close();
  }
}

it("pins a new root when only pins and Settled roots remain", () => checkPlacement(["pinned", "settled"], false));

it("pins a new root when only pins and Snoozed roots remain", () => checkPlacement(["pinned", "snoozed"], true));

it("keeps a new root in Unpinned when a snoozed root has since woken", () => checkPlacement(["pinned", "woken"], false));

it("places new roots according to the sections that would show the existing roots", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom<Root>("pinned", "unpinned", "settled", "snoozed", "woken"), { maxLength: 8 }),
    fc.boolean(),
    checkPlacement,
  ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
