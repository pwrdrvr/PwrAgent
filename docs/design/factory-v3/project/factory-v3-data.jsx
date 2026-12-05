/* Factory v3 fixture. Repositories are the operator's own product names;
 * every PR number, title, OID, host run and timing is invented. */

const FX_PROJECTS = [
  { key: "pwragent", label: "PwrAgent", repo: "pwrdrvr/PwrAgnt", pinned: true },
  { key: "pwrgit", label: "PwrGit", repo: "pwrdrvr/PwrGit", pinned: true },
  { key: "pwrsnap", label: "PwrSnap", repo: "pwrdrvr/PwrSnap", pinned: true },
  { key: "pwrdisk", label: "PwrDisk", repo: "pwrdrvr/PwrDisk", pinned: false },
];

const FX_HOSTS = { local: "MacBook Pro", m5: "M5-Max", studio: "Mac Studio" };

function files(list) {
  return list.map(([path, group, add, del]) => ({ path, group, add, del }));
}

/* section: ready | needs | background
 * reason (needs only): cant_undo | blocked | needs_review
 * kind: the decision card state (see HANDOFF.md § Decision card states) */
const FX_ITEMS = [
  {
    id: "pwragent#5022", project: "pwragent", number: 5022, state: "green", section: "ready", kind: "ready", column: "ready",
    title: "Factory: squash-merge pinned to head from the drawer", headOid: "3359c1a", branch: "factory/merge-pinned-head", base: "main",
    reasonLine: "CI 34/34 · review covers 3359c1a", age: "18m", host: "local",
    summary: "Operators can land a ready pull request from Factory without opening GitHub. The merge refuses if the head moved after review.",
    files: files([
      ["apps/desktop/src/renderer/src/features/factory/FactoryDecisionDrawer.tsx", "Logic", 96, 12],
      ["apps/desktop/src/main/shell/ipc/factory-ipc.ts", "Logic", 22, 2],
      ["packages/shared/src/factory-queue/merge-plan.ts", "Logic", 14, 0],
      ["apps/desktop/src/renderer/src/features/factory/__tests__/merge-pinned.test.tsx", "Tests", 8, 2],
      ["apps/desktop/e2e/factory-merge.spec.ts", "Tests", 2, 2],
    ]),
    ci: { passed: 34, total: 34, failing: [] },
    review: { tone: "ok", value: "Covered · exact head", detail: "Managed review on 3359c1a · 0 open" },
    blast: { area: "desktop/renderer", flags: [] },
    rollback: { careful: false, value: "Clean revert", detail: "No schema, config or release files" },
    thread: { title: "Merge from Factory drawer", host: "local" },
  },
  {
    id: "pwrgit#812", project: "pwrgit", number: 812, state: "green", section: "ready", kind: "ready", column: "ready",
    title: "Sparse checkout: keep cone when switching profiles", headOid: "a90be42", branch: "sparse/keep-cone", base: "main",
    reasonLine: "CI 21/21 · review covers a90be42", age: "42m", host: "studio",
    summary: "Switching PwrGit profiles no longer resets a worktree's sparse-checkout cone to the full tree.",
    files: files([
      ["src/main/sparse/cone-store.ts", "Logic", 41, 9],
      ["src/main/sparse/__tests__/cone-store.test.ts", "Tests", 38, 0],
    ]),
    ci: { passed: 21, total: 21, failing: [] },
    review: { tone: "ok", value: "Covered · exact head", detail: "Managed review on a90be42 · 0 open" },
    blast: { area: "main/sparse", flags: [] },
    rollback: { careful: false, value: "Clean revert", detail: "No persisted format change" },
    thread: { title: "Keep sparse cone across profiles", host: "studio" },
  },
  {
    id: "pwragent#5031", project: "pwragent", number: 5031, state: "green", section: "ready", kind: "ready", column: "ready",
    title: "Messaging: Slack replies keep their thread anchor after an edit", headOid: "c41e07d", branch: "slack/edit-anchor", base: "main",
    reasonLine: "CI 34/34 · review covers c41e07d", age: "1h", host: "m5",
    summary: "Editing a Slack message that PwrAgent already answered keeps later replies in the same Slack thread.",
    files: files([
      ["packages/messaging/providers/slack/src/thread-anchor.ts", "Logic", 27, 6],
      ["packages/messaging/providers/slack/src/__tests__/thread-anchor.test.ts", "Tests", 44, 0],
      ["docs/messaging-architecture.md", "Docs", 3, 1],
    ]),
    ci: { passed: 34, total: 34, failing: [] },
    review: { tone: "ok", value: "Covered · exact head", detail: "Managed review on c41e07d · 1 resolved" },
    blast: { area: "messaging/slack", flags: [] },
    rollback: { careful: false, value: "Clean revert", detail: "Provider-local change" },
    thread: { title: "Slack edit keeps anchor", host: "m5" },
  },
  {
    id: "pwrsnap#377", project: "pwrsnap", number: 377, state: "green", section: "ready", kind: "ready", column: "ready",
    title: "Sizzle: align narration to cut boundaries", headOid: "7d2f9b0", branch: "sizzle/narration-cuts", base: "main",
    reasonLine: "CI 12/12 · scaling fixes inside reviewed files", age: "2h", host: "local",
    summary: "Narration lines now start on the nearest cut instead of mid-shot, so rendered reels stop clipping first words.",
    files: files([
      ["src/sizzle/align.ts", "Logic", 58, 21],
      ["src/sizzle/__tests__/align.property.test.ts", "Tests", 63, 0],
    ]),
    ci: { passed: 12, total: 12, failing: [] },
    review: { tone: "ok", value: "Covered", detail: "Scaling fixes landed inside reviewed files" },
    blast: { area: "sizzle", flags: [] },
    rollback: { careful: false, value: "Clean revert", detail: "No stored project format change" },
    thread: { title: "Narration cut alignment", host: "local" },
  },

  /* ---- Needs you ---- */
  {
    id: "pwragent#4991", project: "pwragent", number: 4991, state: "green", section: "needs", reason: "cant_undo", kind: "cant_undo", column: "needs",
    title: "State DB: add thread_reviews.coverage column", headOid: "e0c55a1", branch: "state/review-coverage-col", base: "main",
    reasonLine: "Migration · always-human path", age: "3h", host: "local",
    summary: "Review coverage survives restarts. Adds one column to every profile's state.db on first launch.",
    files: files([
      ["packages/sqlite-storage/src/migrations/0047-review-coverage.sql", "Logic", 9, 0],
      ["packages/sqlite-storage/src/thread-reviews.ts", "Logic", 31, 7],
      ["packages/sqlite-storage/src/__tests__/migration-0047.test.ts", "Tests", 52, 0],
      ["apps/desktop/docs/sqlite-write-volume.md", "Docs", 4, 0],
    ]),
    ci: { passed: 34, total: 34, failing: [] },
    review: { tone: "ok", value: "Covered · exact head", detail: "Managed review on e0c55a1 · 0 open" },
    blast: { area: "sqlite-storage", flags: [["migration", "bad"], ["always-human", "warn"]] },
    rollback: { careful: true, value: "Schema migration — careful", detail: "Reverting leaves the column; needs a down-migration" },
    thread: { title: "Persist review coverage", host: "local" },
  },
  {
    id: "pwragent#spec-outpost", project: "pwragent", number: null, state: "draft", section: "needs", reason: "cant_undo", kind: "spec", column: "needs",
    title: "Approve spec: Outpost runtime leases v2", headOid: null, branch: "—", base: "main",
    reasonLine: "Spec approval · agent waiting 47m", age: "47m", host: "m5",
    summary: "Outpost hands a runtime lease back when its owner goes quiet for 90 s, instead of holding it until restart.",
    files: [],
    ci: null, review: null, blast: { area: "owner-core/leases", flags: [["always-human", "warn"]] },
    rollback: { careful: true, value: "Design decision", detail: "Approving starts implementation on M5-Max" },
    thread: { title: "Outpost lease handback", host: "m5" },
  },
  {
    id: "pwragent#4255", project: "pwragent", number: 4255, state: "red", section: "needs", reason: "blocked", kind: "ci_failed", column: "needs",
    title: "Desktop: lazy-load the Star Map shader", headOid: "51ab8e3", branch: "starmap/lazy-shader", base: "main",
    reasonLine: "CI failed · desktop-unit", age: "26m", host: "m5",
    summary: "The main window opens about 80 ms faster because the Star Map shader loads on first use.",
    files: files([
      ["apps/desktop/src/renderer/src/features/star-map/shader-loader.ts", "Logic", 33, 4],
      ["apps/desktop/src/renderer/src/features/star-map/StarMap.tsx", "Logic", 6, 11],
      ["apps/desktop/src/renderer/src/features/star-map/__tests__/shader-loader.test.ts", "Tests", 29, 0],
    ]),
    ci: { passed: 31, total: 34, failing: ["desktop-unit", "desktop-unit (windows)", "a11y"] },
    review: { tone: "info", value: "Not reviewed yet", detail: "Starts after checks pass" },
    blast: { area: "desktop/star-map", flags: [] },
    rollback: { careful: false, value: "Clean revert", detail: "Renderer-only" },
    thread: { title: "Lazy Star Map shader", host: "m5" },
  },
  {
    id: "pwragent#4206", project: "pwragent", number: 4206, state: "red", section: "needs", reason: "blocked", kind: "conflicts", column: "needs",
    title: "Federation: dedupe peer thread snapshots", headOid: "9e3d120", branch: "fed/dedupe-snapshots", base: "main",
    reasonLine: "Conflicts with main · 2 files", age: "5h", host: "studio",
    summary: "Peers stop sending the same thread snapshot twice after a reconnect, which halves reconnect traffic.",
    files: files([
      ["packages/federation/src/snapshot-cache.ts", "Logic", 48, 30],
      ["packages/federation/src/__tests__/snapshot-cache.model.test.ts", "Tests", 71, 3],
    ]),
    ci: { passed: 34, total: 34, failing: [] },
    review: { tone: "ok", value: "Covered · 9e3d120", detail: "Rebase will need a fresh review" },
    blast: { area: "federation", flags: [] },
    rollback: { careful: false, value: "Clean revert", detail: "Protocol-compatible" },
    thread: { title: "Dedupe snapshots", host: "studio" },
  },
  {
    id: "pwrgit#820", project: "pwrgit", number: 820, state: "green", section: "needs", reason: "blocked", kind: "findings", column: "needs",
    title: "Stack view: reorder layers by drag", headOid: "f7a1c3e", branch: "stack/drag-reorder", base: "main",
    reasonLine: "2 open review findings", age: "1h", host: "studio",
    summary: "Drag a layer in the stack view to change merge order; PwrGit rebases the layers above it.",
    files: files([
      ["src/renderer/stack/StackView.tsx", "Logic", 88, 14],
      ["src/main/stack/reorder.ts", "Logic", 52, 0],
      ["src/main/stack/__tests__/reorder.test.ts", "Tests", 40, 0],
    ]),
    ci: { passed: 21, total: 21, failing: [] },
    review: { tone: "warn", value: "2 open findings", detail: "1 correctness · 1 test gap" },
    blast: { area: "stack", flags: [] },
    rollback: { careful: false, value: "Clean revert", detail: "No persisted state" },
    thread: { title: "Drag reorder stack", host: "studio" },
  },
  {
    id: "pwrsnap#381", project: "pwrsnap", number: 381, state: "green", section: "needs", reason: "needs_review", kind: "needs_review", column: "needs",
    title: "Library: faster capture family grouping", headOid: "2b8e6d4", branch: "library/family-index", base: "main",
    reasonLine: "CI green · no review on 2b8e6d4", age: "35m", host: "local",
    summary: "Opening a large capture library groups families in one pass instead of per capture.",
    files: files([
      ["src/library/families.ts", "Logic", 64, 40],
      ["src/library/__tests__/families.scaling.test.ts", "Tests", 37, 0],
    ]),
    ci: { passed: 12, total: 12, failing: [] },
    review: { tone: "info", value: "Needs review", detail: "No managed review covers 2b8e6d4" },
    blast: { area: "library", flags: [] },
    rollback: { careful: false, value: "Clean revert", detail: "Index rebuilt on read" },
    thread: { title: "Family grouping speedup", host: "local" },
  },
  {
    id: "pwragent#5047", project: "pwragent", number: 5047, state: "draft", section: "needs", reason: "needs_review", kind: "draft", column: "needs",
    title: "Voice: read the decision queue aloud", headOid: "64c0f19", branch: "voice/read-queue", base: "main",
    reasonLine: "Draft · CI green · agent finished", age: "12m", host: "m5",
    summary: "Director Voice can read the top three queue items and their proof strip on request.",
    files: files([
      ["apps/desktop/src/main/native-voice/queue-reader.ts", "Logic", 45, 0],
      ["apps/desktop/src/main/native-voice/__tests__/queue-reader.test.ts", "Tests", 30, 0],
    ]),
    ci: { passed: 34, total: 34, failing: [] },
    review: { tone: "info", value: "Not reviewed yet", detail: "Review runs once it is ready" },
    blast: { area: "native-voice", flags: [] },
    rollback: { careful: false, value: "Clean revert", detail: "New module only" },
    thread: { title: "Voice reads queue", host: "m5" },
  },

  /* ---- Background (Board only) ---- */
  {
    id: "pwragent#5050", project: "pwragent", number: 5050, state: "red", section: "background", kind: "running_fix", column: "building",
    title: "Factory: backlog dispatch shows stop condition", headOid: "aa07c21", branch: "factory/backlog-stop", base: "main",
    reasonLine: "Fixing desktop-unit on M5-Max…", age: "4m", host: "m5", live: true,
    summary: "Every Backlog dispatch names where the agent stops before you start it.",
    files: files([["apps/desktop/src/renderer/src/features/factory/FactoryBacklogLane.tsx", "Logic", 40, 12]]),
    ci: { passed: 33, total: 34, failing: ["desktop-unit"] },
    review: { tone: "info", value: "Not reviewed yet", detail: "Starts after checks pass" },
    blast: { area: "desktop/renderer", flags: [] }, rollback: { careful: false, value: "Clean revert", detail: "Renderer-only" },
    thread: { title: "Backlog stop condition", host: "m5" },
  },
  {
    id: "pwragent#5044", project: "pwragent", number: 5044, state: "pending", section: "background", kind: "autopilot", column: "checks",
    title: "Factory: state-driven native actions for remote hosts", headOid: "0f19e44", branch: "factory/remote-actions", base: "main",
    reasonLine: "Autopilot is fixing review findings", age: "9m", host: "studio", live: true,
    summary: "PR actions run on the host that owns the thread, including remote Macs.",
    files: files([["apps/desktop/src/renderer/src/features/factory/factory-pr-next-action.ts", "Logic", 22, 8]]),
    ci: { passed: 20, total: 34, failing: [] },
    review: { tone: "warn", value: "1 open finding", detail: "Autopilot is fixing it" },
    blast: { area: "desktop/renderer", flags: [] }, rollback: { careful: false, value: "Clean revert", detail: "Renderer-only" },
    thread: { title: "Remote native actions", host: "studio" },
  },
  {
    id: "pwrgit#824", project: "pwrgit", number: 824, state: "pending", section: "background", kind: "review_running", column: "checks",
    title: "Status: watch resource honours subscriptions", headOid: "33aa910", branch: "status/subscribe", base: "main",
    reasonLine: "Managed review running…", age: "6m", host: "local", live: true,
    summary: "MCP clients that subscribe get live status without polling.",
    files: files([["src/mcp/watch-resource.ts", "Logic", 30, 4]]),
    ci: { passed: 21, total: 21, failing: [] },
    review: { tone: "info", value: "Review running", detail: "Started 6m ago on 33aa910" },
    blast: { area: "mcp", flags: [] }, rollback: { careful: false, value: "Clean revert", detail: "Additive" },
    thread: { title: "Watch subscriptions", host: "local" },
  },
  ...[
    ["pwragent", 5052, "Settings: theme preview follows density", "building"],
    ["pwragent", 5053, "Composer: keep draft when switching harness", "building"],
    ["pwrsnap", 384, "Export: honour per-capture crop", "building"],
    ["pwragent", 5055, "Review: coverage counts renamed files", "checks"],
    ["pwrdisk", 141, "Scan: skip APFS clones in totals", "checks"],
    ["pwragent", 5056, "Timeline: dwell for queued sends", "building"],
  ].map(([project, number, title, column], i) => ({
    id: `${project}#${number}`, project, number, state: column === "building" ? "draft" : "pending", section: "background", kind: "building", column,
    title, headOid: ["b13c0de", "c0ffee1", "d15ea5e", "e1e10a7", "f00d123", "0b5e55e"][i], branch: "work/" + number, base: "main",
    reasonLine: column === "building" ? "Agent working" : "Checks running", age: `${8 + i * 7}m`, host: i % 2 ? "m5" : "studio", live: column === "building",
    summary: title + ".", files: [], ci: { passed: 10 + i, total: 34, failing: [] },
    review: { tone: "info", value: "Not reviewed yet", detail: "" }, blast: { area: "—", flags: [] },
    rollback: { careful: false, value: "Clean revert", detail: "" }, thread: { title, host: "m5" },
  })),
];

/* Held back from Merge all ready, with the one reason each is held. */
const FX_HELD = [
  { id: "pwragent#4206", why: "conflicts" },
  { id: "pwragent#4255", why: "CI failed" },
  { id: "pwragent#4991", why: "migration (always-human)" },
];

const FX_BACKLOG = [
  { id: "todo-1", origin: "todo", host: "m5", title: "Add dwell metrics to the messaging summary", project: "pwragent", deps: null,
    stop: "New worktree · PwrAgent · Stops at Human Review", age: "2h" },
  { id: "PWR-301", origin: "linear", title: "Record batch-merge outcome per PR in the ledger", project: "pwragent", deps: { pr: 5022, ready: false },
    stop: "New worktree · PwrAgent · Stops at Human Review", age: "5h" },
  { id: "gh-455", origin: "github", title: "Crash when opening a repository with a nested submodule", project: "pwrgit", deps: null,
    stop: "New worktree · PwrGit · Stops at Human Review", age: "1d" },
  { id: "todo-2", origin: "todo", host: "studio", title: "Follow-up: retire Prepare wording in contributor docs", project: "pwragent", deps: { pr: 5022, ready: false },
    stop: "Message to thread “Merge from Factory drawer” · Stops at its reply", age: "40m" },
  { id: "PWR-305", origin: "linear", title: "Director Voice: summarise overnight merges at 7:00", project: "pwragent", deps: null,
    stop: "New worktree · PwrAgent · Stops at Human Review", age: "1d" },
  { id: "todo-3", origin: "todo", host: "local", title: "PwrSnap: sizzle preset for 9:16 shorts", project: "pwrsnap", deps: null,
    stop: "New worktree · PwrSnap · Stops at Human Review", age: "3h" },
];

Object.assign(window, { FX_PROJECTS, FX_HOSTS, FX_ITEMS, FX_HELD, FX_BACKLOG });
