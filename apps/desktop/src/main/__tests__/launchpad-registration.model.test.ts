import { expect, it } from "vitest";
import { resetLaunchpadAfterMaterialize } from "../app-server/thread-launchpad-helpers";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { openInMemoryStateDb } from "./sqlite-test-utils";

it.each(["register", "remove"] as const)("submit observes the last %s and preserves a replacement", async (decision) => {
  const db = openInMemoryStateDb();
  try {
    const overlayStore = new SqliteOverlayStore(db);
    for (const replace of [false, true]) {
      const submitted = {
        directoryKey: "directory:/repo", directoryLabel: "repo", directoryKind: "directory" as const,
        backend: "codex" as const, executionMode: "default" as const, workMode: "local" as const,
        registeredAt: decision === "remove" ? 1 : undefined, prompt: "submit", createdAt: 1, updatedAt: 1,
      };
      await overlayStore.upsertDirectoryLaunchpad(submitted);
      if (decision === "remove") await overlayStore.removeDirectoryRegistration(submitted);
      else await overlayStore.upsertDirectoryLaunchpad({ ...submitted, registeredAt: 2 });
      const registeredAt = decision === "register" ? 2 : undefined;
      if (replace) await overlayStore.upsertDirectoryLaunchpad({ ...submitted, registeredAt, prompt: "next", updatedAt: 3 });
      await resetLaunchpadAfterMaterialize({
        launchpad: submitted, overlayStore, defaultPrAutoDispatchEnabled: false, resolveDefaults: async () => submitted,
      });
      const stored = await overlayStore.getDirectoryLaunchpad(submitted);
      expect(stored?.registeredAt).toBe(registeredAt);
      expect(stored?.prompt).toBe(replace ? "next" : registeredAt ? "" : undefined);
    }
  } finally {
    db.close();
  }
});
