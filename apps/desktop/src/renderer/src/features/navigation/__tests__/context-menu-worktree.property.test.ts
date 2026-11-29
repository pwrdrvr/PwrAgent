import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { resolveContextMenuWorktreeState } from "../context-menu-worktree";

describe("resolveContextMenuWorktreeState", () => {
  it("never flips away from the synchronous estimate while the owner check is pending", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.boolean(),
        fc.option(
          fc.record({
            key: fc.string({ minLength: 1 }),
            available: fc.boolean(),
          }),
          { nil: undefined },
        ),
        (threadKey, localCanCreateWorktree, maybeStale) => {
          const stale = maybeStale && maybeStale.key !== threadKey
            ? maybeStale
            : undefined;
          const pending = resolveContextMenuWorktreeState({
            hasAsyncCheck: true,
            contextMenuThreadKey: threadKey,
            resolvedAvailability: stale,
            localCanCreateWorktree,
          });
          expect(pending.checking).toBe(true);
          expect(pending.canCreateWorktree).toBe(localCanCreateWorktree);

          // When the owner confirms the synchronous estimate, the label mode
          // stays invariant across pending -> resolved.
          const confirmed = resolveContextMenuWorktreeState({
            hasAsyncCheck: true,
            contextMenuThreadKey: threadKey,
            resolvedAvailability: { key: threadKey, available: localCanCreateWorktree },
            localCanCreateWorktree,
          });
          expect(confirmed.checking).toBe(false);
          expect(confirmed.canCreateWorktree).toBe(pending.canCreateWorktree);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("adopts the authoritative owner result once resolved for the current thread", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.boolean(),
        fc.boolean(),
        (threadKey, localCanCreateWorktree, ownerAvailable) => {
          const resolved = resolveContextMenuWorktreeState({
            hasAsyncCheck: true,
            contextMenuThreadKey: threadKey,
            resolvedAvailability: { key: threadKey, available: ownerAvailable },
            localCanCreateWorktree,
          });
          expect(resolved).toEqual({
            checking: false,
            canCreateWorktree: ownerAvailable,
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("uses the synchronous estimate without checking when no async check is provided", () => {
    fc.assert(
      fc.property(
        fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
        fc.boolean(),
        fc.option(
          fc.record({
            key: fc.string({ minLength: 1 }),
            available: fc.boolean(),
          }),
          { nil: undefined },
        ),
        (threadKey, localCanCreateWorktree, resolvedAvailability) => {
          const state = resolveContextMenuWorktreeState({
            hasAsyncCheck: false,
            contextMenuThreadKey: threadKey,
            resolvedAvailability,
            localCanCreateWorktree,
          });
          expect(state).toEqual({
            checking: false,
            canCreateWorktree: localCanCreateWorktree,
          });
        },
      ),
      { numRuns: 100 },
    );
  });
});
