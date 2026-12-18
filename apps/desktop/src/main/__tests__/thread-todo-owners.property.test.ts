import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { listThreadTodosForAvailableOwners, type TodoOwner } from "../thread-todos/thread-todo-owners";

function makeCard(
  backend: AppServerBackendKind,
  threadId: string,
  id: string,
): ThreadTodo {
  return {
    id,
    backend,
    threadId,
    kind: "reminder",
    status: "open",
    title: `Card ${id}`,
    createdAt: 100,
    updatedAt: 100,
  };
}

describe("To-do owner lookup differential property", () => {
  it("matches the full-inventory oracle with O(1) owner and managed lookups across arbitrary fleets", async () => {
    const backendArb = fc.constantFrom<AppServerBackendKind>("codex", "claude", "acp:grok");
    const ownerArb = fc.record({
      id: fc.constantFrom("t-1", "t-2", "t-3", "t-4", "t-5", "t-6"),
      source: backendArb,
      title: fc.string({ minLength: 1, maxLength: 20 }),
      archived: fc.boolean(),
      federated: fc.boolean(),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.array(ownerArb, { minLength: 0, maxLength: 30 }),
        backendArb,
        fc.constantFrom("t-1", "t-2", "t-7"),
        fc.integer({ min: 0, max: 6 }),
        fc.array(fc.tuple(backendArb, fc.constantFrom("t-1", "t-2", "t-3", "t-7")), { maxLength: 10 }),
        async (rawFleet, targetBackend, targetThreadId, cardCount, managedPairs) => {
          // Deduplicate fleet rows by (source, id), matching provider listings.
          const fleetMap = new Map<string, TodoOwner>();
          for (const entry of rawFleet) {
            const key = buildThreadIdentityKey(entry.source, entry.id);
            if (fleetMap.has(key)) continue;
            fleetMap.set(key, {
              id: entry.id,
              source: entry.source,
              title: entry.title,
              ...(entry.archived ? { archivedAt: 42 } : {}),
              ...(entry.federated ? { federation: { instanceLabel: "Peer" } } : {}),
            });
          }
          const fleet = [...fleetMap.values()];
          const managed = new Set(managedPairs.map(([b, id]) => buildThreadIdentityKey(b, id)));
          const cards = Array.from({ length: cardCount }, (_, index) =>
            makeCard(targetBackend, targetThreadId, `card-${index}`),
          );

          const oracle = cards.flatMap((card) => {
            const key = buildThreadIdentityKey(card.backend, card.threadId);
            if (managed.has(key)) return [];
            const owner = fleetMap.get(key);
            if (!owner || owner.federation || owner.archivedAt !== undefined) return [];
            return [{ ...card, threadTitle: owner.title }];
          });

          const loadOwners = vi.fn(async () => fleet);
          const resolveOwner = vi.fn(async (ref: { backend: AppServerBackendKind; threadId: string }) =>
            fleetMap.get(buildThreadIdentityKey(ref.backend, ref.threadId)));
          const readManagedKeys = vi.fn((keys?: readonly string[]) =>
            keys === undefined ? managed : new Set(keys.filter((key) => managed.has(key))));

          const actual = await listThreadTodosForAvailableOwners(cards, {
            loadOwners,
            resolveOwner,
            maxPointLookups: 1,
            readManagedKeys,
          });

          expect(actual).toEqual(oracle);
          expect(loadOwners).not.toHaveBeenCalled();

          const targetKey = buildThreadIdentityKey(targetBackend, targetThreadId);
          if (cards.length === 0) {
            expect(readManagedKeys).not.toHaveBeenCalled();
            expect(resolveOwner).not.toHaveBeenCalled();
          } else {
            expect(readManagedKeys).toHaveBeenCalledExactlyOnceWith([targetKey]);
            expect(resolveOwner).toHaveBeenCalledTimes(managed.has(targetKey) ? 0 : 1);
          }
        },
      ),
      { numRuns: 50 },
    );
  });
});
