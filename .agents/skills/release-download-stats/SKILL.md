---
name: release-download-stats
description: Check and summarize PwrAgent GitHub Release asset download statistics. Use when the user asks for download counts, bytes served, DMG, ZIP, Windows Setup.exe, or updater traffic, per-release stats, or whether GitHub Releases show any traffic.
---

# Release Download Stats

Use this skill to inspect GitHub Release asset metadata for
`pwrdrvr/PwrAgent`. It reports cumulative GitHub `download_count` values for
release assets; it does not identify users and it does not count update-check
polls.

## Workflow

1. Run the bundled script from the repo root:

   ```bash
   python3 .agents/skills/release-download-stats/scripts/release_download_stats.py
   ```

2. For specific releases, pass exact tags or PwrAgent shorthand:

   ```bash
   python3 .agents/skills/release-download-stats/scripts/release_download_stats.py beta.22 beta.21 beta.20
   ```

3. For the latest N releases:

   ```bash
   python3 .agents/skills/release-download-stats/scripts/release_download_stats.py --latest 5
   ```

4. Summarize the results in the response. Prefer:
   - ZIP updater downloads separately from DMG downloads.
   - Unversioned DMG aliases (`PwrAgent.dmg` and `PwrAgent-arm64.dmg`) separately from versioned DMG assets.
   - Total DMG as `aliases + versioned DMGs` only when useful.
   - `PwrAgent.Setup.exe` and unversioned `PwrAgent-windows-*-setup.exe` aliases separately from versioned `PwrAgent-*-windows-*-setup.exe` assets.
   - Total Windows setup traffic as `stable alias + versioned setup` only when useful.
   - GiB totals for approximate transfer volume.

## Interpretation Rules

- Treat GitHub values as cumulative per asset, not per day.
- State that GitHub does not distinguish manual downloads, bots, CI, or
  auto-updater downloads.
- State that update-check polls against `latest-mac.yml` or `latest.yml` are
  not represented by these installer-asset counts.
- Older reports included `PwrAgent-arm64.dmg` in the versioned bucket. Reclassify
  both endpoints from saved asset details before comparing bucket deltas.
  Aggregate-only reports cannot recover the corrected delta unless the alias
  counts were also saved at both endpoints. All-DMG counts are comparable
  when the release scope matches.
- Apply the same separation to a stable `Setup.exe` alias and versioned setup
  executables.
- Use UTC timestamps unless the user asks for a local timezone conversion.

## Common Commands

Inspect the script's terminal report:

```bash
python3 .agents/skills/release-download-stats/scripts/release_download_stats.py beta.22 beta.21 beta.20
```

Save a timestamped JSON snapshot of ZIP assets, DMG aliases and versioned DMGs,
and Windows setup EXE aliases and versioned installers. For Linux package
counts, inspect their individual Release asset metadata.

```bash
mkdir -p .local/release-download-stats
snapshot=".local/release-download-stats/$(date -u +%Y%m%dT%H%M%SZ).json"
python3 .agents/skills/release-download-stats/scripts/release_download_stats.py --json > "$snapshot.tmp" &&
  mv "$snapshot.tmp" "$snapshot"
```

For recurring comparisons, keep the same repository and collection scope.
Join observations by repository and `asset_id`, using names and sizes to
interpret the reported counts and `fetched_at` as the UTC collection time.
An asset re-uploaded under the same name can have a new ID. Report new and
missing IDs separately, and flag any counter decrease on a matched ID.
An asset already present at the start of an interval needs a baseline to
calculate its delta. Snapshots measure counter changes and cannot identify
who made the requests.

## Telegram Responses

For Telegram, summarize asset groups as a short stacked list with a heading,
total downloads and GiB, then one bullet per group. Include deltas only when a
previous snapshot is available. For example:

```text
Since September 29
+43 downloads · +8.36 GiB

Asset groups
• mac updater ZIP — 177 (+12)
• DMG aliases — 96 (+3)
• versioned DMG — 116 (+22)
• stable Windows setup — 10 (+1)
• versioned Windows setup — 72 (+5)
```

Keep the interpretation caveats as a normal paragraph. Do not paste the
script's Markdown pipe tables or use a fixed-width alignment grid in a Telegram
response. Native rich tables may be used for structured detail. The adapter
attempts rich delivery first and generates readable regular content if the API
rejects the payload. Do not send a duplicate list alongside the native table.
Older clients can display an update placeholder for rich messages.
