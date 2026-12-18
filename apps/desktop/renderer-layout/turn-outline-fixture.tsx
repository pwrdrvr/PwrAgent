import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadTurnFailure } from "@pwragent/shared/contracts/navigation";
import { TranscriptList } from "../src/renderer/src/features/thread-detail/TranscriptList";
import "../src/renderer/src/styles/app.css";

// A working session of twelve turns: one failed, the last still running, and
// a seen watermark between turns ten and eleven, so the "New" line and every
// outline state are on screen at once.

const prompts = [
  "Investigate why federation lease renewal drops peers after sleep",
  "Add jittered retry to renewLease and cover it with a property test",
  "Why does the Attention count flicker when a peer reconnects?",
  "Draft the PR body for the lease retry change",
  "Run pnpm lint:boundaries and fix anything new",
  "Rebase onto main and resolve the navigation conflict",
  "Profile the sidebar during a 200-thread federation snapshot",
  "Memoize ThreadRowStatus and re-measure render counts",
  "Open the PR and watch CI",
  "The macOS unit lane timed out, look at the log",
  "Split the slow property test into two smaller budgets",
  "Run the federation suite again and post the flaky ones",
];
const replies = [
  "The lease timer is a setTimeout that never fires during system sleep, so the peer misses two renewals and is dropped on wake.",
  "renewLease now retries three times with 250–750ms jitter. The property test drives random sleep gaps and checks the peer survives any gap under the lease TTL.",
  "The count re-derives from a partial snapshot during reconnect. Holding the previous count until the full snapshot lands removes the flicker.",
  "Drafted with a Summary, a Before/After note on sleep handling and a Verification section.",
  "Two new violations, both renderer imports of owner-core types. Moved the types to shared.",
  "Rebased. The conflict was in the retained unread thread; kept both changes.",
  "Snapshot apply costs 41ms, mostly ThreadRowStatus re-rendering for unchanged rows.",
  "Memoized. Re-render count on snapshot apply fell from 212 to 9.",
  "PR is open. CI is running on 9 lanes.",
  "",
  "Split into two suites with five runs each. Both finish in under 40s locally.",
  "",
];

const start = Date.UTC(2026, 11, 15, 14, 2);
const minute = 60_000;
const entries: AppServerThreadEntry[] = prompts.flatMap((text, turn): AppServerThreadEntry[] => {
  const at = start + turn * 4 * minute;
  const meta = { id: `turn-${turn}`, startedAt: at, completedAt: at + 3 * minute };
  const reply = replies[turn];
  return [
    { type: "message", role: "user", id: `prompt-${turn}`, text, createdAt: at, turn: meta },
    ...(reply
      ? [{ type: "message" as const, role: "assistant" as const, id: `reply-${turn}`, text: reply, phase: "final" as const, createdAt: at + 2 * minute, turn: meta }]
      : []),
  ];
});
const turnFailures: ThreadTurnFailure[] = [{
  id: "failure-9",
  turnId: "turn-9",
  error: "The model connection closed before the response finished.",
  occurredAt: start + 9 * 4 * minute + minute,
}];
// Seen through turn ten's reply, unless a render says where unread work starts.
const watermarkBefore = (turn: number) => start + (turn - 1) * 4 * minute + 2 * minute;

const root = createRoot(document.getElementById("root")!);

const turnOutline = {
  render(options: { width?: number; height?: number; unread?: boolean; running?: boolean; approval?: boolean; unreadFromTurn?: number } = {}) {
    flushSync(() => root.render(
      <section className="transcript-panel" style={{ display: "flex", width: options.width ?? 1100, height: options.height ?? 720 }}>
        <TranscriptList
          entries={entries}
          loading={false}
          loadingMore={false}
          threadId="codex:turn-outline"
          parentThreadBackend="codex"
          activeTurnId={options.running === false ? undefined : "turn-11"}
          pendingStatusText={options.running === false ? undefined : "Running the federation suite"}
          turnFailures={turnFailures}
          unreadWatermark={options.unread === false ? undefined : watermarkBefore(options.unreadFromTurn ?? 11)}
          pendingRequest={options.approval ? {
            method: "item/commandExecution/requestApproval",
            params: {
              threadId: "turn-outline",
              turnId: "turn-11",
              requestId: "approval-1",
              command: "pnpm test --project federation",
              justification: "Run the federation suite outside the sandbox.",
            },
          } : undefined}
          onLoadOlder={async () => undefined}
        />
      </section>,
    ));
  },
  setTheme(theme: "dark" | "light") {
    if (theme === "light") document.documentElement.setAttribute("data-theme", "light");
    else document.documentElement.removeAttribute("data-theme");
  },
};

Object.assign(window, { turnOutline });
declare global {
  interface Window {
    turnOutline: typeof turnOutline;
  }
}
