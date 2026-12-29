import fc from "fast-check";
import { expect, it } from "vitest";
import { StateDb } from "../state/state-db";
import {
  createStorageArchiveGraceReader,
  eligibleStorageThreads,
  observeStorageArchive,
  STORAGE_GRACE_MS,
  storageDetailSlices,
} from "../state/storage-maintenance";
import { createSimulatedClock, drainSchedulerUntil } from "./helpers/dst-kit";

const threadId = "shared";
const backends = ["codex", "claude", "acp:antigravity"] as const;
const gates = [
  ["legacy", "codex", {}],
  ["claude", "claude", { captureBackend: "claude" }],
  ["acp", "acp:antigravity", { backend: "acp:antigravity", captureBackend: "claude" }],
  ["unsettled", "claude", { backend: "claude", helperUsage: { tokenUsage: {} } }],
  ["reassigned", "other", { threadId: "new-owner" }],
] as const;

function seed(state: StateDb, backend: string) {
  state.raw.exec("DELETE FROM thread_storage_retention; DELETE FROM token_miser_objects");
  observeStorageArchive(state.raw, backend, threadId, true, 0);
  const insert = state.raw.prepare("INSERT INTO token_miser_objects VALUES (?, ?, 0, ?)");
  for (const [id, , payload] of gates) insert.run(id, threadId, JSON.stringify({ threadId, ...payload }));
}

function check(state: StateDb, removed?: string) {
  expect(state.raw.prepare("SELECT object_id FROM token_miser_objects ORDER BY object_id").pluck().all())
    .toEqual(gates.filter(([id, owner]) => owner !== removed || id === "unsettled").map(([id]) => id).sort());
}

it.each(backends)("only removes settled gates owned by the archived %s identity", (backend) => {
  const state = StateDb.open(":memory:");
  try {
    seed(state, backend);
    const identity = { backend, threadId };
    expect(eligibleStorageThreads(state.raw, [identity], STORAGE_GRACE_MS)).toEqual([identity]);
    for (const slice of storageDetailSlices(state.raw, identity)) slice.run();
    check(state, backend);
    expect(eligibleStorageThreads(state.raw, [identity], STORAGE_GRACE_MS)).toEqual([]);
  } finally { state.close(); }
});

it("rechecks archive age after restore, rearchive and clock changes between discovery and deletion", async () => {
  const state = StateDb.open(":memory:");
  const clock = createSimulatedClock();
  try {
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom(...backends),
      fc.array(fc.constantFrom("restore", "archive", "advance", "rewind"), { maxLength: 8, size: "max" }),
      async (scheduler, backend, events) => {
        clock.set(STORAGE_GRACE_MS);
        seed(state, backend);
        const identity = { backend, threadId };
        const ready = createStorageArchiveGraceReader(state.raw, identity);
        let archivedAt: number | undefined = 0;
        let removed: string | undefined;
        const actions = [...events, "slice"].map((event) => scheduler.schedule(Promise.resolve(), event).then(() => {
          if (event === "slice") {
            if (archivedAt !== undefined && clock.now() - archivedAt >= STORAGE_GRACE_MS) removed = backend;
            if (ready(clock.now())) for (const slice of storageDetailSlices(state.raw, identity)) slice.run();
          } else if (event === "advance") clock.advance(STORAGE_GRACE_MS);
          else if (event === "rewind") clock.jump(-1);
          else {
            archivedAt = event === "restore" ? undefined : archivedAt ?? clock.now();
            observeStorageArchive(state.raw, backend, threadId, event === "archive", clock.now());
          }
        }));
        await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
        await Promise.all(actions);
        check(state, removed);
      }), { numRuns: 5 });
  } finally { clock.restore(); state.close(); }
});
