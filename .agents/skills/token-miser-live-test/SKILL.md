---
name: token-miser-live-test
description: Run a live Token Miser test on the PwrAgent dev profile. Use to check what real Codex and Claude models receive from noisy commands, whether they recover and fix the failure, and whether automatic hooks and explicit v2 captures report cost and savings.
---

# Token Miser live test

Follow the [live runbook](references/live-run.md) for profile settings, exact
thread prompts, capture approvals, evidence collection, and the 2026-11-28
baseline. Run both the natural and explicit v2 scenarios for each backend,
using a fresh fixture for each thread.

1. Back up the dev profile's config, enable Token Miser and diagnostics, and
   launch the checkout under test with the
   [dev-profile skill](../pwragent-dev-profile/SKILL.md).
2. Start probe threads on the same-machine dev Federation instance. Keep the
   dev window available to approve each explicit capture as it arrives.
3. Compare what each model received with how it diagnosed, edited, and reran
   the test. Check parent savings and capture helper usage in the sources
   specified in the runbook. Record missing evidence and approval timeouts
   explicitly.
4. Close the test app with the dev-profile script, restore the original config,
   and remove this run's ignored fixture directories even if a probe fails.

For a dry run, check the dev target with `status`, generate a fixture, and
run it with both streams redirected to an ignored file. Keep captured text,
account identifiers, and machine-specific paths out of Git and PRs.
