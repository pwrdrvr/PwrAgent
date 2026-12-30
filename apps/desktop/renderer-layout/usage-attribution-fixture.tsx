import { createRoot } from "react-dom/client";
import type { ReadUsageActivityRequest, UsageActivityRow, UsageCheckpoint, UsageLimitObservation } from "@pwragent/shared/contracts/usage-activity";
import { UsageActivity } from "../src/renderer/src/features/federation-activity/UsageActivity";
import "../src/renderer/src/styles/app.css";

// Usage Activity at 11:20 PM on Dec 29 2026, after an early weekly reset at
// 8:40 PM: a seven-hour turn that crossed it, one recorded before usage times
// were kept, turns inside it, and one still running.
// `?theme=light` switches the theme. The spec sets the clock and time zone.

const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "light") document.documentElement.setAttribute("data-theme", "light");
document.documentElement.setAttribute("data-platform", "darwin");

const MINUTE = 60_000;
const at = (hour: number, minute = 0) => new Date(2026, 11, 29, hour, minute).getTime();
const now = at(23, 20);
const reset = at(20, 40);

function turn(id: string, title: string, startedAt: number, completedAt: number | undefined, dollars: number, extra: Partial<UsageActivityRow> = {}): UsageActivityRow {
  const micros = Math.round(dollars * 1_000_000);
  return { title, updatedAt: completedAt ?? now, accountKey: "acct", ...extra, line: {
    backend: "codex", provider: "openai", threadId: id, turnId: `${id}-turn`, usageLineId: `${id}-line`, scope: "turn", source: "live",
    status: "pending", turnUsageAttributed: true, createdAt: startedAt, startedAt, completedAt, currency: "USD", priceStatus: "priced",
    model: "gpt-5.5", modelLabel: "GPT-5.5", inputTokens: micros, uncachedInputTokens: micros, cachedInputTokens: 0, outputTokens: 0,
    reasoningOutputTokens: 0, totalTokens: micros, uncachedInputCostMicros: micros, cachedInputCostMicros: 0, outputCostMicros: 0,
    totalCostMicros: micros,
  } };
}

/** A checkpoint at each 15-minute bar and at the reset, growing evenly to `dollars` at the end. */
function reported(startedAt: number, endedAt: number, dollars: number): UsageCheckpoint[] {
  const marks = [reset, ...Array.from({ length: 96 }, (_, quarter) => at(0, quarter * 15))].filter((mark) => mark > startedAt && mark < endedAt).sort((a, b) => a - b);
  return marks.map((mark) => {
    const tokens = Math.round(dollars * 1_000_000 * (mark - startedAt) / (endedAt - startedAt));
    return { previousAt: mark - MINUTE, at: mark, uncachedInputTokens: tokens, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, totalCostMicros: tokens };
  });
}

const rows = [
  turn("orchard", "Survey the orchard", at(15, 5), at(22, 1), 255.42, { checkpoints: reported(at(15, 5), at(22, 1), 255.42) }),
  turn("legacy", "Import the archive", at(19), at(21, 10), 18.4),
  turn("probe", "Calibrate the north bed probes", at(21, 5), at(21, 40), 22.75),
  turn("docs", "Document the watering schedule", at(22, 10), at(22, 50), 9.6),
  turn("relay", "Relay sensor readings", at(21, 50), undefined, 41.3, { running: true, checkpoints: reported(at(21, 50), now, 41.3) }),
];
const limitObservation: UsageLimitObservation = { observedAt: now, accountKey: "acct", planType: "pro",
  limits: [{ name: "Weekly limit", windowKey: "secondary", usedPercent: 9, resetAt: reset + 7 * 24 * 60 * MINUTE, windowMinutes: 10_080 }] };

const desktopApi = {
  readUsageActivity: async ({ from, to }: ReadUsageActivityRequest) => ({
    rows: rows.filter(({ line, updatedAt }) => (line.startedAt ?? 0) < to && (line.completedAt ?? updatedAt) >= from),
    readAt: now, rateLimits: [], truncated: false, limitObservation,
  }),
};

createRoot(document.getElementById("root")!).render(<UsageActivity desktopApi={desktopApi} />);
