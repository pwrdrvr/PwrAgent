# Clean-Install Activation Benchmark (PwrAgent vs T3 Code)

Reproducible local benchmark for `PWR-234` and `PWR-236` (PRD 01: First Two Threads). Measures clean-install desktop activation on macOS with zero product telemetry, keeping **UI / fixture / E2E timings strictly separate from live provider turn timings**.

## Harness and Isolation Rules

Script: [`apps/desktop/scripts/benchmark-clean-install-activation.mjs`](../apps/desktop/scripts/benchmark-clean-install-activation.mjs)

Run after building the desktop bundle (`pnpm --filter @pwragent/desktop build`):

```bash
node apps/desktop/scripts/benchmark-clean-install-activation.mjs --app all --scenario all
```

Flags:
- `--app all|pwragent|t3code` (default: `all`)
- `--scenario all|no-provider|ready-provider` (default: `all`)
- `--t3-model <model>` (default `gpt-6.1-terra`). The ready-provider run checks the T3 composer selection before each timed send.
- `--t3-app "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)"`

Isolation & privacy guarantees:
- **Zero product telemetry**: PwrAgent emits no usage analytics or crash telemetry. T3 Code is launched with `T3CODE_TELEMETRY_ENABLED=0`, `DO_NOT_TRACK=1`, `T3CODE_OTEL_SDK_DISABLED=true`, and `OTEL_SDK_DISABLED=true` (verified in T3 Code startup logs: `T3CODE_OTEL_SDK_DISABLED is set, so no telemetry is exported`).
- **No Keychain writes or prompts**: Both Electron apps receive `--use-mock-keychain` and isolated `--user-data-dir` directories. PwrAgent also sets `PWRAGENT_DEV_DISABLE_SECRET_STORAGE=1`, `PWRAGENT_DISABLE_MESSAGING=1`, and `PWRAGENT_E2E_DISABLE_UPDATER=1`.
- **Clean app state**: PwrAgent uses a fresh temp `PWRAGENT_HOME`; T3 Code uses a fresh temp `T3CODE_HOME`, temporary home for its CLI shim, and dedicated local port. Operator profiles and workspaces are never touched.
- **No-provider path**: Launches with an isolated empty temp `HOME` and `PATH=/usr/bin:/bin:/usr/sbin:/sbin` so neither app has an authorized provider.
- **One authorized provider path**: Uses the host `codex` CLI via the app's own protocol/CLI path (never reading, extracting, or spoofing harness credentials), narrows `PATH` to `codex` + `/usr/bin:/bin:/usr/sbin:/sbin`, and points `CLAUDE_CONFIG_DIR` / `GEMINI_CLI_HOME` at empty temp dirs so exactly one provider (`codex`) is ready.
- **Contrived local Git repository**: Each run creates a fresh temp Git repo (`bench-repo`, branch `main`, single initial commit) containing:
  - `README.md` (`Token: BENCH-ALPHA-742`)
  - `src/math.ts` (`export function sumPair(a: number, b: number): number { return a + b; }`)

---

## First two sends after #4836 and #4855 (2026-11-30)

The original comparison timed PwrAgent until its active Reply composer appeared and T3 Code until the submitted prompt appeared. On rebased PwrAgent the pending prompt already appears while the owner prepares the thread. The harness now times both apps from the renderer's Enter keydown to the first animation frame that observes the prompt in a visible message in the main pane. The editor and sidebar cannot satisfy this observation. The separate PwrAgent Reply metric includes Playwright input dispatch and the wait for the active composer.

### UI timings on the host Mac

Each cell gives Thread 1 (local checkout) / Thread 2 (isolated worktree) in milliseconds. Each column is one fresh install with two real Codex turns. Both apps finished with two Git worktrees.

| Observation | PwrAgent at `a6e9c1cc3` | PwrAgent with this change | T3 Code 0.1.13 baseline (Astra medium) | T3 Code 0.1.13 repeat (Terra low) |
| --- | ---: | ---: | ---: | ---: |
| Enter → visible prompt frame | 18 / 9 | 18 / 11 | 31 / 30 | 32 / 32 |
| Submit → Reply composer visible | 845 / 305 | 888 / 308 | — | — |

PwrAgent beat T3 Code on prompt visibility before the change. The repeat run used an explicit Electron executable for PwrAgent to bypass Playwright's startup loader. T3 Code reported GPT-6.1 Terra (Low · Standard) for both threads before Enter. In the ready-provider scenario, launch to Welcome / provider ready measured 1,410 / 2,688 ms for PwrAgent and 1,630 / 2,298 ms for T3 Code. Single clean-install runs support the observed ordering and do not establish a percentile or a consistent improvement in backend acceptance.

### PwrAgent owner phase durations

The trace starts when the owner handles the materialization request. Nested spans overlap their parent. A zero is a span below the millisecond resolution.

| Owner phase, ms (local / worktree) | Rebased | With change |
| --- | ---: | ---: |
| First send | 711 / 218 | 591 / 247 |
| Release launchpad draft | 1 / 0 | 0 / 0 |
| Prepare workspace | 0 / 72 | 0 / 80 |
| Environment setup | 0 / 0 | 1 / 0 |
| Start thread | 651 / 100 | 543 / 119 |
| ↳ Codex client startThread | 627 / 85 | 517 / 98 |
| Publish directory relationships | 0 / 0 | 0 / 0 |
| Submit first turn through backend acceptance | 58 / 33 | 45 / 32 |
| ↳ Provider turn start | 41 / 30 | 28 / 30 |

The rebased first-send span started just after draft release. The candidate includes release. Startup and in-process graduation already request provider prewarming, including Codex initialization and model discovery, and schedule Token Miser preparation when enabled. The clean default runs recorded no on-send Token Miser preparation span. The largest measured wait was the first Codex client thread start. The new code reuses hydrated launchpad configuration, skips duplicate validation on a plain checkout and removes a draft read. Workspace creation, owner recording and first-turn acknowledgement still complete before the active Reply transition.

### Live provider turn timings

Times are submit → expected answer in milliseconds. Model execution, tools and network contribute. The historical baseline detector allowed matching text elsewhere in the window. The candidate records the time when it observes the expected text in an assistant message, then reads the main-process phase diagnostics.

| Host Codex run | Thread 1 | Thread 2 |
| --- | ---: | ---: |
| PwrAgent at `a6e9c1cc3` | 5,412 | 4,626 |
| PwrAgent with this change | 4,197 | 4,362 |
| T3 Code baseline, GPT-6.2-Astra medium | 7,108 | 8,360 |
| T3 Code repeat, GPT-6.2-Astra medium | 9,621 | 9,611 |
| T3 Code, GPT-6.1 Terra (Low · Standard) | 4,830 | 6,352 |

---

## Measured Baseline (2026-11-30, Apple Silicon macOS)

Builds compared:
- **PwrAgent desktop**: commit `9c7aefd22` (production Electron bundle `apps/desktop`, with in-process bootstrap graduation)
- **T3 Code desktop**: signed macOS `/Applications/T3 Code (Beta).app` v`0.1.13`
- **Authorized provider (Path B)**: Codex CLI (host login), identical deterministic prompts across both apps.

### 1. Bootstrap Graduation Before vs After (`PWR-234`)

#### Dedicated macOS E2E VM (`pwrsnap-dev`, fixture-backed — no live provider turns)

| Test / Path | Baseline (`161ddde2f`, run `mcp-e2e-e364aacd1c9bb0fb82a8497d36a6a6f9`) | After in-process graduation (`9c7aefd22`, run `pwragent-e2e-20261130-002219-9c7aefd2-8b966683`) | Notes |
| --- | --- | --- | --- |
| Cold `Get started` open (`opens on a fresh PWRAGENT_HOME`) | `2.1s` | `2.7s` | Single-process cold Electron launch in VM |
| `requested-profile` graduation (`Start without an agent`) | `4.4s` (relaunch + `2,000ms` blind sleep) | `3.6s` (in-process, includes extra post-graduation `app.quit()` check) | Same Electron PID, `.bootstrap/` removed, `rendererReadyAt` stamped |
| Separate Codex login graduation + `onboarding-projects.json` seed | `4.6s` (relaunch + `2,000ms` blind sleep) | `7.5s` (in-process; now waits for live Codex probe + `Directories` sidebar verification of imported seed) | Verifies seed import and deletion in live sidebar |
| Detached cross-process launch (`opening another profile`) | — (covered only indirectly) | `5.5s` | Preserves PR `#4596` Windows launcher pipe hygiene (`launcherClosed === true`) + `waitForProfileAlive({ waitForRendererReady: true })` |
| Fallback when replacement never reports ready | `11.9s` | `12.1s` | Bounded 10s readiness timeout; keeps bootstrap open |
| `pnpm dev` (`import.meta.env.DEV`) onboarding completion | Exited Electron completely; required manual rerun of `pnpm dev` | **`1,718ms` in-process** (`dialogHiddenMs: 1,687ms`, Vite still serving, `devExited: false`) | Verified against isolated temp `PWRAGENT_HOME` |

#### Direct host click-to-graduated-ready measurement (no live provider turns)

| Transition | Pre-fix relaunch + 2s sleep tax | Post-fix in-process graduation (`9c7aefd22`) |
| --- | --- | --- |
| `Start without an agent` → `active-profile` (`default`) | ~`2,600–2,800ms` overhead (second Electron launch + `2,000ms` sleep) | **`259ms`** (`samePid: true`, `bootstrapRemoved: true`) |
| `Start` (with ready Codex) → `active-profile` (`default`) | ~`2,600–2,800ms` overhead | **`283ms`** (`samePid: true`, `bootstrapRemoved: true`) |

---

### 2. Clean-Install Path A: No Ready Provider (UI / Fixture Timings Only)

| Metric | PwrAgent (`9c7aefd22`) | T3 Code (`0.1.13`) |
| --- | --- | --- |
| Launch → Welcome / Get started visible | **`1,748ms`** | `2,933ms` |
| Provider check settled (`0 ready`) | `3,613ms` | `3,342ms` |
| Click `Start without an agent` → active workspace | **`259ms`** (in-process graduation) | `455ms` (`#/welcome` → `#/`) |
| Deliberate actions to enter workspace | `1` click | `1` click |
| Purchase / login wall to open app | None | None |
| Visible provider recovery actions on Welcome | `Sign in with ChatGPT`, `Sign in`, `Turn on`, `More agents (2)`, `Check again` | `Set up an agent`, `Install`, `Set up`, `Turn on`, `Phone` pairing, `Add to PATH` |
| Post-entry empty state | Opens directly into main-pane `New thread` + `AI providers` setup guide | Empty hero (`Add project`, `Start without a project`) |
| Filesystem / privacy side effects (telemetry disabled) | None outside `PWRAGENT_HOME` | Created `T3CODE_HOME/usage-host-id`, `userdata/anonymous-id`, `userdata/clerk`, `bin/t3`, and `~/.local/bin/t3` |

---

### 3. Clean-Install Path B: One Authorized Provider (`codex`) + Contrived Git Repo

#### 3a. App / UI / Fixture Timings (Strictly Separate from Live Provider Turns)

| Step | PwrAgent (`9c7aefd22`) | T3 Code (`0.1.13`) |
| --- | --- | --- |
| Launch → Welcome / Get started visible | `1,917ms` | `1,688ms` |
| Launch → `Start` enabled (Codex ready) | `3,528ms` | `3,174ms` |
| `Start` click → active profile / route transition | `283ms` (boot info `active-profile`); `1,588ms` to composer visible | `80ms` (`#/welcome` → `#/`) |
| Add contrived Git repo (`bench-repo`) | `417ms` (IPC registration; native folder picker in manual flow) | `650ms` (`Add project` → `Local folder` → path → `Enter`) |
| Thread 1 UI send acceptance (local checkout) | `1,372ms` (includes cold Codex thread creation before Reply composer mounts) | `42ms` (optimistic prompt render before server turn starts) |
| Thread 2 UI send acceptance (isolated Git worktree) | `337ms` (creates isolated worktree, `worktreeCount: 2`) | `33ms` (optimistic prompt render; creates isolated worktree, `worktreeCount: 2`) |
| Reopen Thread 1 (`BENCH-ALPHA-742` visible) | **`36ms`** | `58ms` |
| Reopen Thread 2 (`sumPair` visible) | `65ms` | `28ms` |

#### 3b. Live Provider Turn Timings (Real Codex Turns — Variable Network/Model Latency)

| Live Turn (identical prompts, host Codex) | PwrAgent (`9c7aefd22`) | T3 Code (`0.1.13`) |
| --- | --- | --- |
| Thread 1 (`README.md` → `BENCH-ALPHA-742`) end-to-end | `6,178ms` (`4,806ms` after UI accept) | `9,382ms` (`9,340ms` after UI accept) |
| Thread 2 (`src/math.ts` → `sumPair`, isolated worktree) end-to-end | `4,382ms` (`4,045ms` after UI accept) | `9,366ms` (`9,333ms` after UI accept) |
| Approval prompts required for read-only repo inspection | `0` | `0` (note: T3 Code defaulted to `Permissions: Full access`) |

*(Live turn wall-clock varies with upstream model load and default model/reasoning effort per app; always compare Section 3a and Section 3b separately.)*

---

### 4. Deliberate Actions, Boundaries, and Observed Friction

| Dimension | PwrAgent (`9c7aefd22`) | T3 Code (`0.1.13`) |
| --- | --- | --- |
| Actions: Welcome → Workspace (1 ready provider) | `1` click (`Start`) | `1` click (`Start`), or `2` clicks (`Select none` + `Start`) when recent projects are auto-preselected |
| Actions: Add local Git repo + open composer in repo | `4` actions (`Add Project Folder` → native OS folder picker confirm → `Directories` tab → `New thread` icon on `bench-repo`) | `4` actions (`Add project` → `Local folder` → paste/pick path → `Enter`) |
| Actions: Thread 1 send | `2` actions (type prompt + click `Start thread` / press `Enter`) | `2` actions (type prompt + press `Enter`) |
| Actions: Thread 2 isolated worktree send | `6` actions (`New thread` on `bench-repo` → `Where:` popover → `Workspace mode` dropdown → `Worktree` → type prompt → send) | `5` actions (`New thread` → `Workspace` dropdown → `New worktree` → type prompt → send) |
| Actions: Reopen Thread 1 then Thread 2 | `2` clicks | `2` clicks |
| Total deliberate actions (Launch → 2 threads + reopen both) | **`15`** | **`14`** (or `15` with `Select none`) |
| Login / purchase boundaries | None for local app shell; only provider CLI login (`Sign in with ChatGPT` / Claude `Sign in`) when no provider is ready | None for local app shell; optional T3 Connect / Phone pairing on Welcome (`Set up`), provider login when none ready |
| Default execution permissions on first thread | Safe sandboxed / default mode | **`Permissions: Full access`** observed by default in `0.1.13` |
| Observed friction / rough edges | 1. Clicking a directory name in `Directories` expands the tree rather than retargeting an open scratch `New thread` composer — newcomers must click the directory's small `New thread` icon or pick the folder in `Where:`.<br>2. When reusing an existing host Codex login, Codex App Server immediately populates the `Directories` sidebar with historical Codex directories even on a brand-new profile.<br>3. Switching to `Worktree` sits one layer deeper inside the `Where:` popover (`3` clicks vs `2` in T3 Code). | 1. Silently installs `~/.local/bin/t3` and creates `usage-host-id` / `anonymous-id` / `clerk` metadata even with telemetry disabled.<br>2. Auto-preselects discovered projects on Welcome when recent conversation history matches the scan heuristic.<br>3. Defaults fresh threads to `Full access` permissions instead of supervised/sandboxed defaults. |

---

## Agreed Beta Targets (`PWR-236` Exit Criteria)

Separate UI/app budgets from variable live provider turn latency:

| Metric | Current PwrAgent (`9c7aefd22`) | Beta Target |
| --- | --- | --- |
| Cold launch → `Get started` visible (macOS Apple Silicon) | `1.5–1.9s` | `<= 2.0s` |
| Provider readiness probe settled (1 local provider) | `2.9–3.5s` | `<= 3.0s` |
| Bootstrap graduation (`Start` → `active-profile` boot) | **`259–283ms`** | `<= 500ms` (same-process, zero relaunch) |
| `Start` click → interactive `New thread` composer visible | `1.59s` | `<= 1.0s` |
| Thread 1 UI send acceptance (local checkout) | `1.37s` | `<= 300ms` (optimistic/immediate transition) |
| Thread 2 UI send acceptance (isolated Git worktree) | `337ms` | `<= 500ms` |
| Reopen Thread 1 / Thread 2 from sidebar | `36–65ms` | `<= 100ms` |
| Total deliberate actions (Launch → Thread 1 + Worktree Thread 2 + Reopen) | `15` | `<= 12` (direct project-picker-to-composer + 2-click worktree toggle) |
| Login walls / product telemetry / unrequested CLI shims | `0` | `0` (hard invariant) |
