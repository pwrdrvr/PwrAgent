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

async function checkPlacement(roots: Root[], creationAlreadyListed: boolean, indexedRoots = roots) {
  const cwd = expectedDir(path.join(os.tmpdir(), "pwragent-empty-unpinned"));
  const directoryKey = `directory:${cwd}`;
  const newThreadId = "new-thread";
  const now = Date.now();
  const summary = (id: string): AppServerThreadSummary => ({
    id, source: "codex", title: id, titleSource: "explicit", updatedAt: now,
    linkedDirectories: [{ id: directoryKey, kind: "local", label: "Project", path: cwd }],
  });
  const threads = roots.map((_, index) => summary(`existing-${index}`));
  const overlaysFor = (placements: Root[]): Record<string, ThreadOverlayState> => Object.fromEntries(placements.map((root, index) => {
    const threadId = threads[index]!.id;
    return [`codex:${threadId}`, {
      backend: "codex", threadId, executionMode: "default", extraLinkedDirectories: [],
      ...(root === "pinned" ? { pinnedRank: String(1024 * (index + 1)) } : {}),
      ...(root === "settled" ? { settledAt: now - 1 } : {}),
      ...(root === "snoozed" ? { snoozedUntil: now + 60_000 } : {}),
      ...(root === "woken" ? { snoozedUntil: now - 1 } : {}),
    } satisfies ThreadOverlayState];
  }));
  const overlayStore = createOverlayStoreMock({ overlays: overlaysFor(roots) });
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads, startThreadResult: { threadId: newThreadId } }),
    overlayStore,
  });
  try {
    const indexedOverlays = overlaysFor(indexedRoots);
    registry.rememberCompleteNavigationSnapshot(buildNavigationSnapshot({
      backend: "all", fetchedAt: now - 2, firstSnapshot: false,
      directoryOverlayByKey: { [directoryKey]: { directoryKey, directoryThreadsCollapsed: false } },
      overlayByThreadKey: indexedOverlays, previousKnownThreadKeys: Object.keys(indexedOverlays), unchanged: false,
      threads: creationAlreadyListed ? [...threads, summary(newThreadId)] : threads,
    }));
    const { pinnedRank } = await registry.startThread({ backend: "codex", cwd });
    const saved = await overlayStore.getThreadOverlayState({ backend: "codex", threadId: newThreadId });
    const hasVisibleOverflow = roots.includes("unpinned") || roots.includes("woken");
    // With pins above an empty Unpinned section, a new root joins the pins.
    // Settled and Snoozed are their own sections, and a woken root is back in Unpinned.
    // Only a directory whose index has shown a pinned section can infer a fold.
    const expectPin = indexedRoots.includes("pinned") && roots.includes("pinned") && !hasVisibleOverflow;
    expect({ returnedPin: pinnedRank !== undefined, savedPin: saved?.pinnedRank !== undefined })
      .toEqual({ returnedPin: expectPin, savedPin: expectPin });
  } finally {
    await registry.close();
  }
}

it("pins a new root when only pins and Settled roots remain", () => checkPlacement(["pinned", "settled"], false));

it("pins a new root when only pins and Snoozed roots remain", () => checkPlacement(["pinned", "snoozed"], true));

it("keeps a new root in Unpinned when a snoozed root has since woken", () => checkPlacement(["pinned", "woken"], false));

it.each([
  { label: "unsettled child of settled root", childSettled: false, underPinned: false, expectPin: false },
  { label: "unsettled grandchild under settled child of pinned root", childSettled: false, underPinned: true, expectPin: false },
  { label: "settled child of settled root", childSettled: true, underPinned: false, expectPin: true },
])("matches Unpinned visibility for $label", async ({ childSettled, underPinned, expectPin }) => {
  const cwd = expectedDir(path.join(os.tmpdir(), "pwragent-empty-unpinned-child"));
  const directoryKey = `directory:${cwd}`;
  const newThreadId = "new-thread";
  const now = Date.now();
  const summary = (id: string): AppServerThreadSummary => ({
    id, source: "codex", title: id, titleSource: "explicit", updatedAt: now,
    linkedDirectories: [{ id: directoryKey, kind: "local", label: "Project", path: cwd }],
  });
  const threads = [summary("pin-root"), summary("settled-parent"), summary("child-thread")];
  const overlays: Record<string, ThreadOverlayState> = {
    "codex:pin-root": {
      backend: "codex", threadId: "pin-root", executionMode: "default", extraLinkedDirectories: [],
      pinnedRank: "1024",
    },
    "codex:settled-parent": {
      backend: "codex", threadId: "settled-parent", executionMode: "default", extraLinkedDirectories: [],
      settledAt: now - 10,
      ...(underPinned ? { parentThreadId: "pin-root", parentThreadBackend: "codex" as const } : {}),
    },
    "codex:child-thread": {
      backend: "codex", threadId: "child-thread", executionMode: "default", extraLinkedDirectories: [],
      parentThreadId: "settled-parent", parentThreadBackend: "codex",
      ...(childSettled ? { settledAt: now - 10 } : {}),
    },
  };
  const overlayStore = createOverlayStoreMock({ overlays });
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads, startThreadResult: { threadId: newThreadId } }),
    overlayStore,
  });
  try {
    const snapshot = buildNavigationSnapshot({
      backend: "all", fetchedAt: now - 2, firstSnapshot: false,
      directoryOverlayByKey: { [directoryKey]: { directoryKey, directoryThreadsCollapsed: false } },
      overlayByThreadKey: overlays, previousKnownThreadKeys: Object.keys(overlays), unchanged: false,
      threads,
    });
    // Retain immediate parent links just like `overlay-store-sqlite.ts` does for
    // live navigation query snapshots (legacy `buildNavigationSnapshot` flattens).
    registry.rememberCompleteNavigationSnapshot({
      ...snapshot,
      threads: snapshot.threads.map((thread) => {
        const overlay = overlays[`${thread.source}:${thread.id}`];
        return {
          ...thread,
          parentThreadId: overlay?.parentThreadId,
          parentThreadBackend: overlay?.parentThreadBackend,
        };
      }),
    });
    const { pinnedRank } = await registry.startThread({ backend: "codex", cwd });
    const saved = await overlayStore.getThreadOverlayState({ backend: "codex", threadId: newThreadId });
    expect({ returnedPin: pinnedRank !== undefined, savedPin: saved?.pinnedRank !== undefined })
      .toEqual({ returnedPin: expectPin, savedPin: expectPin });
  } finally {
    await registry.close();
  }
});

it("places new roots according to the sections that would show the existing roots", async () => {
  const placement = fc.constantFrom<Root>("pinned", "unpinned", "settled", "snoozed", "woken");
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({ indexed: placement, saved: placement }), { maxLength: 8 }),
    fc.boolean(),
    (roots, creationAlreadyListed) => checkPlacement(
      roots.map((root) => root.saved), creationAlreadyListed, roots.map((root) => root.indexed),
    ),
  ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
