# Scripts workbench acceptance checks

Use the integration build with a disposable local profile. Keep captures, receipts and private data under the ignored `.local/` directory. Use a local Full Access Agent with no assigned role for endpoint checks. Keep another local Agent available to test isolation. Use a fresh slug for each run.

## Author and verify in both directions

1. Open Automations → Scripts. In the Scripts dialog choose the test Agent under Owner. Use Agent scope. Search the page, change scopes and verify that the Built-in and Repository sources have Copy and no Edit button.
2. Choose New script. Set Slug to `echo-example` and Name to `Echo Example`. Keep the default source. In Input schema enter `{"type":"object","properties":{"answer":{"type":"integer"}},"required":["answer"]}`. Choose Validate. Open Test, enter `{"answer":"bad"}` under Input JSON and choose Test fixture. Verify a type error. Change the input to `{"answer":42}`. Verify a successful fixture and returned answer.
3. Choose Review publish, inspect source, grants and test status, and choose Publish. In the same Agent use MCP `script_get` with `{"scope":"agent","slug":"echo-example"}`. Compare the full revision and source hash with Manifest and immutable revision. Switch owners in the workbench and verify that the private script disappears.
4. Switch back, open Echo Example and choose Test → Review live run with the same valid input. Check the owner, adapter, version, revision, hash, effects and runtime cost notice. Cancel once and verify no new receipt. Review again and choose Run once. Compare Runs with MCP `script_runs` for the same slug and scope. Open the receipt’s Source v1 link and verify the digest. Check measured and estimated amounts separately.
5. In the workflow editor pin the script to v1. Open the script from the step and use Back to workflow. Verify focus returns and workflow edits are intact. Repeat from a run attachment.
6. Edit the script. In Permissions, find a callable tool and add it to the draft. For a selected test connector choose Find tools, then Stage grant. Verify both the qualified name and the revision. Do not publish these grants. Discard the draft.
7. Edit again. With the draft open, have the same Agent use `script_upsert` with the same scope and slug, `expectedVersion: 1` and a different source. Try publishing the draft. Verify a stale-save refusal, the comparison and the original draft. Discard and Refresh. Choose View current version and publish a small edit. Verify the result through MCP `script_history`.
8. Open Versions, compare v1, then Open v1 → Versions → Restore v1 → Restore. Verify the new head, the unchanged workflow pin and the same v1 source hash. Retire the disposable script from Versions. Under Agent scope enter its slug in Retired script slug and choose Open history. Pick an intact revision. Restore and reopen after a profile restart.
9. Revoke access to `script_get` on a test role and reopen the pin. Verify no source appears. Check a pre-quarantined fixture revision for a quarantine warning and a disabled live run. A fixture test must remain isolated.

## API and keyed objects

1. With the unrestricted test Agent choose New script, enter `counter-example` as Slug and choose Use counter service example. Choose Validate → Review publish → Publish.
2. Open Services. Choose increment, enter `sample` under Object key and keep Action arguments at `{}`. Choose Review action → Run. Inspect the object. The first value of `n` is 1. Repeat for 2, then exercise a second key to verify independent state.
3. Choose Create endpoint → Confirm create. **Pause capture before confirmation.** Dismiss the one-time token before capturing the endpoint list. Leave and return to Services to verify that the secret does not reappear. Repeat for Rotate token. Disable and delete the test endpoint. Destroy each disposable object after checking its key in the confirmation.
4. Copy the counter to Profile scope under a new slug. Switch to an assigned test Agent provisioned with `script_get`, `script_list` and `script_run`, without `script_sdk` or `script_delete`. Open the shared copy, run increment once on a fresh key and verify Inspect works and Destroy object is disabled. Revoke `script_run` on its role and verify that reopening the original worker reveals no object state. Use disposable data here because changing a role can detach its worker.

## Keyboard and themes

Run the critical paths in light and dark. Check narrow and wide windows, Tab focus, arrow navigation between detail tabs, Escape on an open select and confirmation, focus restoration to the launcher, and the keep-editing prompt for dirty drafts. For the bounded catalog and accessibility audit use `pnpm --filter @pwragent/desktop test:renderer-layout script-workbench.spec.ts --workers=1` with a CPU checkout.
