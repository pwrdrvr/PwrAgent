# Reviewing PWF3 profile changes

I recommend keeping the application profiles provisional until the proposed
merge passes the parent comparison and the mixed-version carrier tests. Recheck
after another protocol PR lands. CI tests the target at the time GitHub built
the merge. An earlier green run says nothing about a newer target. This check
does not change branch protection, grant policy or the carrier.

## Before publishing a revision

1. Choose the profile that owns the behavior. In
   [the shared history](../packages/shared/src/contracts/pwf3-profiles.ts),
   append the next number and name every new requirement. Several changes can
   share one unpublished revision. Once published, preserve its whole prefix.
   Add support to the implementing legs separately. A missing requirement
   limits that leg even if it implements a later feature. CONNECT 15 voice
   terminates at the verified gateway. A desktop forwarding CONNECT 16 Undo
   never acquires a voice route. A marked preview needs TCP 4, THREADS_CORE 5
   and the TCP grant. Mounted pins need THREADS_CORE 18. CONNECT 17 routes
   phone operations and 18 adds startup steps. The verified dashboard still
   needs the services opt-in to offer THREADS_CORE 2, WORKSPACE_GIT 2 and PTY 1.
2. Extend the shared operation registry and the conditional corpus. Preserve
   earlier requests and review the selected reply and stream schemas. Add
   [wire witnesses](../packages/federation/src/pwf3-transport/__tests__/pwf3-revisions.test.ts)
   for each new requirement. Include correlated fields, an ordinary control,
   exact encoded replies and any stream events. Check the floor, one below,
   missing grants and invalid inputs. Match each new conditional gate to the
   exact encoded request and revision. An ordinary control must repeat a
   published decision for the same operation. For output-only changes, keep
   the request fixed and record both encoded replies in `previousReply` and
   `reply`. Verify the older projection separately.
3. With a local CPU checkout, generate the candidate ledger and compare it
   with the local target used for integration.

   ```sh
   PWF3_WRITE_REVISIONS=1 pnpm exec vitest run --config vitest.workspace.mts --maxWorkers=4 pwf3-revisions.test.ts
   bash scripts/ci/check-pwf3-profiles.sh origin/main
   ```

4. Review [the diff](../packages/federation/test-vectors/pwf3-revisions.json).
   `id@version` identifies a revision. The witness rows contain base64 CBOR.
   Gate rows name the operation, request size and SHA-256, required profiles,
   caller and responder roles, features, grants and phone routing. Each
   conditional request that selects a specialized reply or stream pins that
   schema, even when a new revision changes the overall descriptor. Negotiated
   navigation and dashboard rows also pin both projections. Keep old
   route rules in order. Each inserted rule needs a CONNECT witness that
   selects it first and resolves to its advertised version. Shape rows
   pin the static and conditional fingerprints. An extended descriptor needs
   an explicit new witness for the affected operation. Check that the
   extension preserves older bytes. A digest cannot establish that by itself.

The Lint job reads only the tested merge's first parent and verifies its
second parent against the PR head. The first adoption checks the landed
PWR-1048 fixtures. Later merges compare the published ledger with results
computed from the merged registry, including earlier request identities.
The comparison consumes local Git objects. It never checks out or runs target
code. Production sessions exchange the same profile map as before.
