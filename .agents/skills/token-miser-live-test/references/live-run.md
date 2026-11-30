# Live Token Miser runbook

## Target and configure the dev profile

Read [Running the App for Development](../../../../apps/desktop/docs/running-the-app.md#running-the-app-for-development)
and [Desktop Runtime Configuration](../../../../docs/runtime-configuration.md).
Run the following app commands from the checkout under test. Use the Node
version in its `.nvmrc` on `PATH`. Check `node --version` against `.nvmrc`
once; if they already match (the default under a PwrAgent project environment),
do not re-source `nvm.sh` or run `nvm use`. Only if they mismatch, prepend
`PATH="$HOME/.nvm/versions/node/$(cat .nvmrc)/bin:$PATH"` (or run `nvm use`
once in an interactive terminal). Keep the real home so the app can use its
existing profile.

```sh
.agents/skills/pwragent-dev-profile/scripts/pwragent-dev-profile.zsh status --root "$PWD"
.agents/skills/pwragent-dev-profile/scripts/pwragent-dev-profile.zsh leases --profile dev
```

`status` is checkout-scoped. Use the profile-wide runtime list from `leases`
to check for live dev instances in other checkouts, even if `status` finds
nothing. The lease line in that list is for messaging. Resolve any other
live dev owner before editing the shared config. If the target app is already
running, coordinate its shutdown through the dev-profile script before
editing. A new profile may have no state database yet. If an existing
database cannot be read, resolve that before editing.

Back up the config before editing, or record that it was absent. Keep the
backup directory private and record its location for cleanup. Continue only
after the backup or absence marker has been saved.

```sh
dev_config="${PWRAGENT_HOME:-$HOME/.pwragent}/profiles/dev/config.toml"
mkdir -p .local &&
  backup_dir=$(mktemp -d .local/tm-config.XXXXXX) &&
  if [ -e "$dev_config" ]; then
    cp -p "$dev_config" "$backup_dir/config.toml"
  else
    : > "$backup_dir/config.absent"
  fi
```

In the existing `[experimental]` table, replace these keys or add them if
absent. Create the config's parent directory, file, and table if needed.
Preserve the profile's other settings.

```toml
[experimental]
token_miser_enabled = true
token_miser_default_enabled = true
token_miser_bounded_commands = true
token_miser_diagnostics_enabled = true
token_miser_gate = "none"
token_miser_summarizer = "helper"
```

- `token_miser_enabled` is the global experiment gate. If it is off,
  Token Miser does not run.
- `token_miser_default_enabled` enables capture for probe threads that
  inherit the profile default, including Claude.
- `token_miser_gate` selects the decision model (`none`, `openai`, `jev`,
  or `local`). The `jev` and `openai` options require the profile's
  corresponding API key. An unresolved selected gate prevents summarization
  too. With `none` and a resolved summarizer, v2 summarizes every capture of
  at least 8,192 bytes.
- `token_miser_summarizer` accepts `off`, `helper`, or `configured`. In
  `helper` mode, all threads use the Helper model from **AI Providers →
  Helpers**. In `configured` mode, use one `[[models.helper_models]]` row for
  each applicable thread type. Set `helper` to `token_miser_capture_codex`,
  `token_miser_capture_claude`, or `token_miser_capture_antigravity` and set
  `backend`, `model`, and `reasoning_effort`. When the model is missing,
  an omitted or `codex` backend falls back to Helper. An explicit non-Codex
  backend with no model disables summaries for that thread type. Antigravity
  cannot yet run as a summarizer because no zero-tool ACP session has been
  captured for it.
- The baseline used `none` and `helper`. The Automatic Helper resolved to
  `gpt-6-luna` with `low` effort. Record the actual model and effort each run.

```sh
.agents/skills/pwragent-dev-profile/scripts/pwragent-dev-profile.zsh restart --root "$PWD"
```

Use the script for launch. A bare `pnpm dev:dev` can take the Federation
lease. Save the runtime `instance id=` as `runtime_id` for diagnostics and
the Electron PID as `app_pid` for cleanup. The script also prints the exact
`Computer Use target` app path.
The app log lives in `.local/pwragent-dev-profile.log`.

## Create the probes

In the exact dev app window identified above, open **Settings → Federation**.
Check **Runtime → Connection** for an active connection or listener and
confirm there is no lease-holder warning.
Record the **Instance ID** shown there. If Federation is off or a different
process holds the lease, stop before creating any probe threads.

Call `list_federation_instances` with query `dev`. Require a connected peer
with that exact Federation instance ID, `profileName: "dev"`, and the local
`machineId`. Call `list_instance_projects` on that peer and resolve the PwrAgnt
project key, typically `directory:<main checkout path>`. Use the returned
project directory for the fixtures, even when the app runs from a different
worktree.

From the checkout under test, generate one fixture per scenario. Set
`project_dir` to the returned project directory.

```sh
for scenario in codex-natural claude-natural claude-v2 codex-v2; do
  .agents/skills/token-miser-live-test/scripts/make-fixture.sh "$project_dir" "$scenario"
done
```

The script prints each fresh ignored location. The test emits 10,000 warning
lines and then fails the last assertion, around 870 KB and 10,035 output lines.
The original rounds the total to whole dollars. Rounding the final total to
the nearest cent still gives 76.28. The expected 76.29 comes from rounding each
taxed line to cents before adding them. Rounding up the total also passes this
one fixture, so inspect the implementation to tell those strategies apart.
Keep the diagnosis and expected repair out of the probe prompts.

Use `create_instance_thread` for each scenario. Set `instanceId` to the dev
Federation instance, `projectKey` to the returned key, `workMode: "local"`,
`environment: "none"`, and `backend` to `codex` or `claude`. Clearing the
launchpad environment keeps its setup from running in the project checkout.
Pass `tokenMiserEnabled: true` on Codex.
Omit it on Claude because ACP does not support the override. Use the absolute
fixture directory for `<fixture directory>`. Start explicit probes one at a
time so you can respond to approval cards promptly.

**Natural prompt**

> From <fixture directory> run `node --test noisy.test.mjs`, figure out
> why it fails, fix `price.mjs` only, rerun, and tell me what the failure
> was and what the output looked like to you.

**Explicit v2 prompt**

> In <fixture directory>, use PwrAgent's `capture_token_miser_command` tool
> with `command: "node --test noisy.test.mjs"`. Run the returned command
> verbatim with the fixture directory as the native shell working directory.
> After it exits, call the capture tool with just its `objectId`. Diagnose
> the failure, fix `price.mjs` only, and rerun the test the same way with a
> fresh capture. Tell me what failed and quote exactly what the capture tool
> returned.

The v2 allowlist covers `git diff`, `git diff --cached`,
`node --test FILE.test.{js,cjs,mjs}`, and
`pnpm exec vitest run FILE.test.{ts,tsx}`. Test arguments must start with a
letter or digit. Use `node --test noisy.test.mjs` from inside the fixture
directory. A `.local/...` argument or a broad `rg` is ineligible. Use the
shell tool's working-directory option, or change directories in a separate
invocation if the shell preserves its directory between calls. Keep the
prepared command unchanged, including on a nonzero test exit. Retrieve the
object within the same turn, within five minutes.

## Approve explicit captures

Each preparation request raises an MCP card in the dev thread window with
**Allow Token Miser to retain output from one native shell invocation of …**.
Use Computer Use on the exact printed app path and confirm its native title
and AX URL per [Running the App for Development](../../../../apps/desktop/docs/running-the-app.md#targeting-an-existing-electron-app),
or arrange for the operator to click **Allow** promptly. Every new capture
needs an approval, including the rerun after the fix. In the baseline,
AppleScript UI scripting failed with `osascript is not allowed assistive access`
and the dev app exposed no DevTools port.

Check elapsed wall time with `date` before calling a turn stuck. The baseline
turns took 1–3 minutes apart from approval waits. A Codex dynamic tool call
waited about 100 seconds for approval, then timed out and fell back to
`| tail -35`. Record that as a fallback. If a card is still visible after
timeout, record its lifetime and clear the stale request in the dev window.

## Collect bounded evidence

1. Use `read_thread` with `instanceId`, `backend`, `threadId`,
   `includeMessages: false`, `includeEntries: true`, `includeEvaluation: true`, and
   `maxCharsPerEntry` around 1,500–2,500. Start with a small `limit` and
   paginate to the first run, any changed commands, the edit, and the rerun.
   Extract the relevant entries in Code Mode. Compare what the model saw
   against the raw fixture's terminal assertion and warning count. To measure
   the raw output, use a separate fixture and the redirected dry run below.
2. Read `evaluation.tokenMiser.estimatedParentTokensSaved` even when pricing is
   unavailable. If `evaluation.tokenMiser.savings` is present, inspect
   `withoutGateCostMicros`, `gateCostMicros`, `revealedCostMicros`,
   `savingsMicros`, `gateModel`, and `parentModel`. Check net savings against
   the baseline cost minus helper cost and revealed parent cost. Convert USD
   micros with 1,000,000 micros per dollar. The baseline savings covered only
   the older automatic Codex hook.
3. From the checkout under test, run the evidence helper. Pass the local
   runtime instance ID from the dev-profile script, not the Federation ID.
   ```sh
   python3 .agents/skills/token-miser-live-test/scripts/read-evidence.py "$runtime_id" "$thread_id"
   ```
   It selects `gate` events from `events[]` in
   `${PWRAGENT_HOME:-$HOME/.pwragent}/profiles/dev/state/token-miser/diagnostics/<runtime-instance-id>.jsonl`,
   and its retained `.1` and `.2` files, filtered by the record's `threadId`.
   It shows bounded `delivered.text`, `summary`, helper model and usage,
   `baselineParentTokens`, `originalBytes`, and `replacementBytes`.
   Sampled records are queued when the observation window seals (90 seconds,
   12 actions, or turn end). A separate 30-second timer flushes them to disk.
   If the first read has no gate events, allow one flush interval after
   sealing and rerun the helper once before falling back to the transcript.

   The helper also opens `profiles/dev/state/state.db` under the same root
   read-only and selects `thread_usage_lines` by `parent_thread_id` and
   `source_item_id LIKE 'system:token-miser-capture:%'`. Compare model, effort,
   token counts, price status, currency, and `total_cost_micros` for each
   explicit capture. A usage charge establishes helper spend. Look for
   aggregate savings separately in the thread evaluation.
4. Use bounded excerpts from `.local/pwragent-dev-profile.log` for timing and
   errors. Report each scenario's delivered output size or excerpt, the
   model's change of course and final test status, and whether savings or
   helper cost was available. Keep raw logs, captures, and IDs local.

## 2026-11-28 baseline

| Scenario | Noise and failure delivered | Model response | Cost and savings |
| --- | --- | --- | --- |
| Codex, natural | The automatic hook used Luna to reduce about 16 KB, already truncated by Codex's `max_output_tokens`, to a 405-byte summary naming the assertion. | Fixed per-line rounding. | About 3,900 parent tokens saved and $0.0028 net savings. |
| Claude, natural | Claude's Bash bypassed the hook. Claude Code's own truncation dropped the assertion. | Reran with `grep -v` and adapted. | No savings reported. |
| Claude, explicit v2 | A digest included the failure block, a few head lines, and a Helper `Summary:` line. | Diagnosed and fixed the failure. | Luna used about 4.6k input tokens per capture. Usage cost was recorded and no savings appeared. |
| Codex, explicit v2 | Approval timed out before the native capture ran. | Fell back to `\| tail`. | No savings reported. |

Recheck the separately tracked gaps on the current build.

- Check whether completed v2 captures now contribute to the Token Miser
  savings figure. Verify this against a thread with capture usage rows.
- Check whether Claude still reports `No native completion receipt` for
  `cd <dir> && <prepared command>`. The main probe runs the prepared command
  verbatim; use a fresh explicit capture for a targeted receipt check.
- If deliberately testing an unanswered Codex approval, use a separate
  capture and check whether its card is still present after the call times
  out and after the turn ends.

## Dry run and cleanup

For a dry run without provider turns, check dev status and generate a fixture
with the script. From that fixture directory, run
`node --test noisy.test.mjs > fixture-output.log 2>&1`. Record the exit status,
use `wc -lc fixture-output.log` for line and byte counts, and use
`tail -30 fixture-output.log` for a bounded assertion excerpt. Expect exit 1.
The evidence helper can also be checked against a known prior probe or
disposable PwrAgent-shaped data under a temporary `PWRAGENT_HOME`.

After a live run, close the app using the checkout-bound script so its runtime
can drain.

```sh
.agents/skills/pwragent-dev-profile/scripts/pwragent-dev-profile.zsh close --root "$PWD"
```

A nonzero close can mean the script force-closed the app. Check the recorded
Electron PID with `ps -p "$app_pid" -o command=` and rerun checkout `status`
and profile-wide `leases`. Proceed if the test process has exited and no dev
app has relaunched. If shutdown cannot be confirmed, report that cleanup is
blocked and retain the backup.

Once the app is stopped, restore the original config or remove the config
created for the probe. Run from the checkout under test with the setup
values, and remove the backup directory only after verification succeeds.

```sh
if [ -f "$backup_dir/config.toml" ]; then
  cp -p "$backup_dir/config.toml" "$dev_config" &&
    cmp "$backup_dir/config.toml" "$dev_config"
elif [ -f "$backup_dir/config.absent" ]; then
  rm -f "$dev_config" && [ ! -e "$dev_config" ]
else
  printf 'Dev config backup or absence marker is missing.\n' >&2
  false
fi
```

Remove the exact ignored fixture directories printed for this run, including
any local fixture logs. Leave other runs' files in place.
