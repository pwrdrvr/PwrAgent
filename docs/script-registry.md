# Local script registry

## Owner checks

`ScriptService` resolves the applied Agent designation, current access mode,
assigned role permissions and first approved workspace on the owner. An ordinary
thread has no script access, even with Full Access. An assigned role must allow
the requested operation. A restricted role cannot write profile definitions.
Copy also requires get and upsert rights, and restore requires upsert rights.
Workflow and scheduled entry points check `script_run`
again at dispatch. A script's declared capabilities cannot increase access.

| Scope | Read, test, run and copy from | Publish, edit, retire and restore |
| --- | --- | --- |
| `agent` | Owning Agent | Owning Agent |
| `profile` | Agent in the profile | Unrestricted Full Access Agent |
| `builtin` | Agent | Never through the registry |
| `repository` | Agent with the workspace | Never through the registry |

The private key uses the profile database and the same backend and thread ID
as `AutomationAgentAssignment`. Names and instructions may change. Removing the
Agent designation suspends access until that thread becomes an Agent again.
A matching name on another thread confers no rights. Copy creates an independent
publication under a fresh slug. The destination's write policy applies.

## Publication and recovery

The SQLite row selects immutable bytes under the active profile's
`script-revisions/<sha256>.mjs`. SQLite serializes writers with an immediate
transaction. A writer checks the expected head, installs and verifies the
source, then commits the new manifest and active pointer together. Readers
never discover managed scripts by scanning the blob directory. A crash before
commit can leave an unused file. Retrying can reuse an intact blob. Never
unlink on rollback, because another revision can reference the same bytes.

The previous flat `scripts/<slug>.mjs` under the PwrAgent root remains readable
with its original active profile manifest and digest. Before retiring or
replacing that head, the writer archives its verified bytes. Older metadata
cannot reconstruct overwritten source. Missing or changed bytes fail closed.
Repository discovery uses the workspace's `.pwragent/scripts/*.mjs` files.
Reads accept regular, single-link UTF-8 files up to 128 KiB. Discovery refuses
directories over 128 entries. The catalog returns 100 entries per page plus
ties at the last slug. Pass that slug as `after` to continue. History pages
contain up to 50 versions. Pass the oldest returned version as `beforeVersion`.

## Revision contract

- Pass `scope: "agent"` for private upsert and deletion. Old MCP declarations
  lack a scope field, so omitting scope for those operations still targets
  the profile and requires unrestricted Full Access. Copy and restore default
  to private. `expectedVersion` compares against
  the active version inside the write transaction. Zero means no active head.
  Version numbers keep increasing across retirement and restoration.
  Omission preserves unconditional upsert behavior for existing callers.
  Copies always require an unused target slug.
- When scopes collide, select one explicitly. A source hash verifies bytes.
  A revision verifies the manifest including version, capabilities and the
  source hash. Supply both scope and revision to bind an exact definition.
- `script_get`, `script_copy`, `script_test` and `script_run` verify every
  supplied pin. Scheduled bindings retain the selected `scriptScope`. Existing
  bindings without scope require an unambiguous slug. A stale binding needs
  an explicit rebind with `scriptSlug` or `scriptScope`.
  Historical executions keep the original digest even if a deadline shortens
  the effective timeout. Fixture execution has no live calls or durable writes.
- Delete retires the head. History remains available for inspection.
  Restore validates the selected historical source and publishes a new version.
  A managed head with missing or changed bytes can be recovered from a
  different intact revision. Run and fixture execution by slug require an
  active script. Script runs and KV are private to the same Agent and project
  for private publications. New profile definitions declaring `list_todos`
  also use a per-thread cursor, including copies of the built-in sweeper.

## Project cursor upgrades

Keep the original project and slug key for repository scripts unless a built-in
or legacy profile publication claimed that name. New profile publications have
their own namespace. Retiring a definition never transfers its cursor.
When a legacy profile and repository could both have used the same project
state, the owner refuses repository execution and history access. Reconcile
the previous effects and resume with a fresh slug and a known starting cursor
before rebinding. Use `script_runs` with `scope: "repository"` in the authorized
workspace to inspect receipts even when the current checkout lacks the file.
