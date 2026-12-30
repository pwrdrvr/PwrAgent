# Usage Activity

Usage Activity is its own window. Open it from **PwrAgent → Usage Activity**
(File → Usage Activity on Windows and Linux), **Usage Activity** in a thread's
Pricing panel, or by clicking
the context moon beside the composer. It shows PwrAgent's pricing ledger beside
the account limits Codex reports. It is not a billing report, and it never
converts spend into a share of a quota.

The window reads as soon as it opens, again whenever the period or the
selected instances change, and again when it regains focus with data more than
a minute old. **Refresh** rereads at any time. A custom range reads once typing
pauses. Offline peers are shown but not selectable, so a read never waits on
them.

## Periods

- **Since reset** starts where the focused account's longest limit last
  restarted: the weekly limit, or the individual credit limit on a
  pay-per-token account. **5-hour window** starts where the 5-hour limit
  restarted. **Today**, **24 h**, **7 days** and **Custom** are clock windows.
- A limit's start is the later of its scheduled start (`resetAt` minus the
  window length) and the last reset PwrAgent observed. An individual credit
  limit states no window length; its window is taken as the calendar month
  before its reset.
- Before limits are known, the limit presets read a provisional window (8
  days, or 5 hours). When the limit's start differs from what was read, the
  view reads once more over the limit's window, so helper rollups and bars
  fit it rather than straddling its start. A period is bounded to 90 days.
  Turns that finished before the start are outside
  the window and are dropped, not listed as not counted.

## Totals

- The total includes only attributed turns and monitor intervals with both
  their recorded start and completion inside the selected half-open window.
  Pending ledger status does not exclude an otherwise completed, attributed
  turn. Cumulative counters, fork baselines, historical summaries and
  superseded rows do not contribute.
- Boundary-crossing, unfinished and unattributed rows remain inspectable
  through the **not counted** link, each with its reason. Their whole-row
  prices are never added to the total. What they used inside the window is
  stated separately, under [Cost attribution](#cost-attribution).
- A row with no recorded completion is read only while its last ledger update
  falls inside the window. A turn whose end was never observed (an interrupted
  turn, or an ACP turn that never reported one) recorded nothing after that
  update, so it no longer matches every later window.
- Monitor lines are written already finalized and carry no completion time;
  their write time is their completion.
- Cached input remains separate from uncached input. Cache-write tokens are
  a subset of uncached input; reasoning tokens are a subset of output.
  Unpriced rows contribute tokens, but not a fabricated dollar estimate.
- Provider thread/turn identities deduplicate monitor/live representations
  and copies on multiple instances. An attributed live turn takes precedence
  over its monitor representation; otherwise the newest copy wins.
- A helper thread's turns roll up into the root thread present in the window,
  following `parentThreadId` transitively. The row states how many helpers it
  includes and what they cost; the inspector marks each helper turn.
- Background helpers (Token Miser, title generation) write one monitor line
  per run: thousands a week, each worth a fraction of a cent. The owner sums
  the ones contained in the window into one line per parent thread, helper
  kind, account, model and rollup step, so they count toward the thread they worked
  for and cannot spend the row bound. The rollup step is the chart's bar
  width capped at an hour, on epoch boundaries, so a rollup never straddles a
  bar in any whole-hour time zone. The line id is derived from the window,
  so two owners sharing one ledger return the same rollup and it counts once.
- Each owner reads its own PwrAgent SQLite ledger. A read returns at most
  5,000 recent candidate rows for a window of at most 31 days, and every
  owner, including older peers, rejects a longer one. The viewer therefore
  reads a longer period in pieces of at most 30 days, cut on whole hours so
  no helper rollup bucket is split, and rereads a piece that came back capped
  as two halves, within 64 reads per owner
  (`usage-activity-pieces.ts`). A helper that crosses a cut is returned as an
  ordinary row by both pieces and counted once. Only the first, newest read
  asks for account-wide token history. Four owners are read concurrently.
  Results still capped, unavailable peers and older peers lacking
  the RPC are reported as partial coverage. Remote reads use the existing
  `thread_detail` capability. Titles are fetched for the bounded result
  through the search-document identity index.

## Cost attribution

A turn's price lands whole where the turn ended. A seven-hour turn that ends
at 10:01 PM therefore puts all of its cost in the 10 PM bar, though most of it
was used earlier and perhaps before a reset. Turns still running are in no bar.
The page states both readings and never mixes them.

- The strip above the chart appears when any turn crosses the period's edge or
  has no end. **Used in this period** is the list price of everything reported
  in it, whichever turn it belongs to. Every other figure is the part of that
  one group of turns used, so they add up to it, with the turns' whole cost
  beside it where that is more. **Completed turns** is the page's total.
  **Carried in** is turns that began earlier and ended here. **Running now** is
  turns their owner is running. **No recorded end** is open turns that no owner
  says are running, including those of older peers. **Finished later** is turns
  that ended after a past period.
- **Place cost** switches the chart. **At completion**, the default, puts each
  completed turn in the bar where it ended, and hatches a bar when at least a
  tenth of it was used before the bar began. **When used** puts cost in the
  bars where it was reported, including turns outside the total, and hatches
  the estimated part.
  Threads, models and accounts then rank and take their chart colors by what
  they used in the period, so a carried-in or running turn is named.
  Selecting a bar lists the completed turns that used something in it, and links
  to the turns outside the total that did, each with its part of the bar.
- Selecting a turn that crossed its own account's reset shows its cost before
  and after it. A reset is one seen between two readings, or the start of the
  limit's current window.
- Every figure is list price. None is a share of a plan: a limit's percentage
  is account-wide and is never divided among threads.

**Measured or estimated.** The owner keeps a turn's running totals in
`thread_usage_checkpoints`. When an update falls in a later 5-minute step than
the line's previous update, the totals being replaced are kept, in the same
transaction. Usage is placed exactly at every 5-minute boundary, and so in
every hour. A reset that falls inside a step can split the usage reported
across it. That part, and every turn recorded before checkpoints existed or by
an older peer, is spread evenly over the time it is known to span. Such
figures are marked **est.** and the strip says how much of the total they are.
A checkpoint is priced at the turn's final average rate for each token type,
so the parts always add up to the turn. When a turn has only a
provider-reported price, the recorded running cost is used. A background
helper rollup is placed at its completion.

An owner thins the checkpoints it returns to one per hour or chart bar, plus
the first after each window edge. It sends them, and the running mark, only
when asked (`includeTimeline`). Over Federation both need `THREADS_CORE` v23.
An older owner is not asked, and its rows are estimated.

## Account limits

- When a Codex turn completes, its owner stamps the account's current limit
  reading on the turn's ledger row (`rate_limit_snapshot`) when its account
  matches the identity captured for that turn. It rides the same
  completion `UPDATE` and commit, so it adds no write; the
  `completed-turn-usage-limit-reading` budget pins that. A reading holds each
  limit's used percent, used and limit amounts when stated, reset time and
  window length, plus the plan type and a hashed account key. No email or
  account identity leaves the owner.
- A read returns the owner's current reading and the distinct readings stamped
  on the window's turns. Together they form an observed history. Readings are
  account-wide: they include usage outside PwrAgent and are never split among
  threads.
- Owners reporting the same account key are merged into one account. Different
  accounts are never blended. An owner without a key stays on its own.
- A drop of more than one point between readings is a reset. It is
  **scheduled** when the earlier reading's reset time had passed, and
  **unexpected** otherwise, as when the provider or the operator restarts a
  limit early. An unexpected reset is placed at the reading where it was first
  seen and restarts the window from there.
- Pace is the current percent divided by the hours since the window began.
  With no known start, it is the slope across readings at least 30 minutes
  apart. The projection states the percent expected at the next reset, or,
  as a warning, when the limit would reach 100% and how long before the reset
  that is.
- Pay-per-token accounts report an **Individual limit** of credits used out of
  a limit, resetting at month end, plus a **Credits** row. Both are shown as
  reported.

## Account selection

**All accounts** shows the combined pricing ledger for the selected instances.
The account selector sits beside the instance chips, because like them it
chooses which data the page shows. Selecting one account focuses totals,
tokens, chart, thread ranking and limit readings on it, and a scope line under
the toolbar names the account and links back to **All accounts**. When the
period holds more than one account, **Spend by → Account** segments the chart,
and each thread row names its account. Clicking an account in the chart legend
selects it, the same as the selector. **Provider** still groups all accounts'
spend for each provider.

One rule names an account on every surface: the selector, the legend, the
limits band, the scope line and the thread rows. An operator name comes first.
Otherwise the name is the provider and plan, such as **OpenAI Pro**. When two
accounts would share a name, they add their first machine and a count
(**OpenAI Pro · Studio Mac +1**), then the start of the opaque key.
**Rename** in the scope line stores a name in this profile's `config.toml`
(`[[models.usage_account_names]]`, keyed by provider and opaque key). Names
are local presentation only: they are never relayed through Federation, and
another machine shows its own name or the derived one. A blank name returns
to the derived one.

Account choices use an opaque key and the instances that reported it, without
relaying an email. The same recorded key merges across machines and profiles;
different providers keep separate accounts even if their keys match. Requests
capture identity when they start, independently of account limits. Codex uses
the provider's workspace/account ID when available; older App Servers fall
back to their reported email hash. The key is stored on the usage line, and
helpers carry their own request's key through title and Token Miser metadata.
Earlier usage stays with its recorded account after a profile changes login.
Since-reset and
5-hour periods follow the selected account's limit window when known. Clock
periods filter the loaded snapshot without another owner read.
A selected historical account stays selected when the next period has no
usage for it; its total is zero until usage is available in that scope.

For API-key accounts and providers without a stable protocol identity, set
**Settings → AI Providers → [provider] → Account group**. Use the same group
on profiles using the same provider account, and different groups for distinct
accounts. Blank uses automatic identity. A group is hashed before it enters
the ledger or Federation; changes apply to future requests. The provider
still scopes the group, so the same text cannot blend two providers.

Rows without a recorded key appear as **No account recorded · [machine]**,
separately for each provider and instance. They cannot be renamed. This includes historical rows without identity
and providers with neither a protocol identity nor an explicit group.
Legacy completion readings remain a fallback for old rows; historical keys
are never rewritten using today's login. They remain in the all-account total and can be selected
as their own group; they are never assigned to the instance's current login.
Duplicate ledger representations are resolved before account filtering.
Mixed-version copies retain recorded keys. For helper buckets, account-split
rollups replace an older peer's combined sum unless that sum is more recent,
so the same ledger is counted once while a peer is upgrading.

Attribution uses the existing ledger and helper metadata writes. The paired
`usage-line-account-attribution` and `usage-line-without-account-attribution`
SQLite budgets measure one commit each and no additional idle writes.

## Chart and ranking

The chart stacks each completed turn's API-equivalent cost at its completion
time, by **Thread**, **Model**, **Provider** (OpenAI, xAI, …), **Account** or, with more
than one instance read, **Instance**. Bars are clock steps (15 or 30 minutes, 1, 2, 3, 6 or 12 hours, or a
day), the finest that keeps the window within 40 bars, starting on local
quarter hours, hours or midnight; only the first and last bar can be partial,
and a bar's width is its span. The readout and time filter name a bar by its
hours ("3 PM–4 PM"), with the day when it is not today. The five costliest threads each keep one color across the
chart, the ranking's swatch and its **When** strip; everything else is
**Other**. A legend entry opens its thread in the main window, on the instance
that owns it, as does **Open thread** in the inspector. The focused account's observed limit is drawn over the bars on its
own percent axis, broken at each reset, and resets are marked. On **Since
reset** and **5-hour window** the chart continues past **Now** toward the
reset with the pace as a dashed line, marking 100% where it gets there first.
The future takes at most 40% of the width, so the bars stay selectable; an
outcome beyond that edge is labelled at the edge. Clock periods show history
only. Bars are not
estimates of spend rate within a bucket. Selecting a bar filters the ranking
while the totals keep the full window. With Model, Provider or Instance chosen,
a legend entry narrows the ranking to that model, provider or instance's spend
instead of opening a thread. The grip under the ranking drags it taller or
shorter; the height is kept in this machine's local storage, never synced, and
a double-click returns it to filling the window.

Rows carry signals when the ledger observed them: cold replays (a warning at
three or more), peak context share (noted at 75%, a warning at 90%), fast mode
and included helpers. Unavailable instances are summed up in one line: peers running a
PwrAgent from before usage activity, offline peers, and owners that hit the
row bound. The raw errors sit under **Details**. Dismissing the line hides it
until a different set of instances is missing. Search and cost/token/time sorting operate on the loaded
snapshot and do not request more data or invoke analysis.

## Analysis

Selecting a thread opens its turns in the window. Once a turn has been
analyzed, the inspector splits into **Details** (the turns) and **Analysis**
(the answer, then the settings to run it again), and moves to Analysis when
the answer lands. **Analyze turn** makes one
explicit model call on the turn's owner, defaulting to GPT-6-Luna. It pages
back through thread history for that turn, at most five pages of ten turns.
If the turn is out of reach it reads the recent entries instead, and the
result says so. **Recent entries** reads the newest page only. Entries are then
trimmed to the operator's 1–100 entry and 1,000–40,000 character bounds.

Remote analysis requires `turn_control`; transcript-read permission alone
cannot start this model call. The owner supplies its model choices, and each
names the agent that runs it. Codex models are always offered. Grok models are
offered when the owner has Grok available and lists `acp:grok` in its
`analysisModelBackends`; an older owner lists none, so it is offered Codex
only. The model need not match the thread's agent: a Codex thread can be
analyzed by Grok, and a Grok thread by Codex. The request names the runner in
`modelBackend`, which is absent for Codex, and the owner refuses a backend it
cannot run before it reads the transcript. Only text and activity descriptions
enter the prompt. Images, full-history walks, automatic analysis fanout and
Codex storage-file reads are excluded. While it runs, the inspector shows the
owner, the model and the elapsed time; the thread list stays usable, and only a
second analysis waits. The answer, or the failure, stays with the thread and
turn it read, and the inspector scrolls to it when it arrives.

Neither runner can act. Codex uses its ephemeral structured helper, which
disables execution, delegation, web search and configured MCP tools. Grok runs
on an agent process of its own, started for the call and stopped after it, in
a PwrAgent-owned directory (`state/acp-helper-workspace` in the profile), never
the thread's workspace. Its agent profile removes every tool, including the MCP
meta-tools that would otherwise reach the servers in the operator's Grok
config; Grok runs read-only tools without asking, so refusing permission
requests alone would not be enough. Every permission request is refused all the
same. The call is bounded to 90 seconds, agent start included, and to 32,000
answer characters. The answer must be the requested JSON object; prose is
reported as a failure. Afterwards Grok is asked to close and delete the
session, so it appears in no Grok or PwrAgent session list. Grok still keeps
each prompt in that directory's prompt history, which it caps itself.
Analysis consumes model usage from the owner's limit with the model's
provider, reports unavailable transcripts/providers, and does not persist its
answer.

Validation covers ledger reads with zero SQLite commits, the limit reading's
zero added commits, timing boundaries, cumulative and monitor deduplication,
token subsets, helper rollup, reset detection and pace, missing peers,
turn-scoped paging and its fallback, owner-routed analysis, and server-side
prompt limits. Browser rendering uses contrived data; automated tests do not
invoke a real model.
