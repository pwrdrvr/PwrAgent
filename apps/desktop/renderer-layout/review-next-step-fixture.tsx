import { createRoot } from "react-dom/client";
import type { ReviewAutoFixStatus, ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import { threadReviewTodo } from "@pwragent/shared/contracts/thread-reviews";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import { ReviewAutoFixArmedRow } from "../src/renderer/src/features/thread-todos/review-tracking";
import { ThreadTodoCard } from "../src/renderer/src/features/thread-todos/ThreadTodoCard";

// A made-up review whose Auto-fix turn is followed by `?step=none|short|long|
// unbroken`, on the card in the transcript's corner and in the transcript's
// armed row. `?theme=light`, `?phase=queued|held`, `?place=rail` (the card in the
// To-dos rail), `?transcript=320` (its width),
// `?armed=step` (a next step with no Auto-fix).
const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "dark";
document.documentElement.dataset.platform = "darwin";
document.documentElement.dataset.density = "comfortable";

const sentence = "Settle every finding with evidence, run the checks at the final head, then merge and start the next branch from main. ";
const steps: Record<string, string | undefined> = {
  none: undefined,
  short: "Make a PR",
  long: Array.from({ length: 6 }, () => sentence.repeat(4).trim()).join("\n\n"),
  unbroken: "0123456789abcdef".repeat(160),
};
const nextStep = steps[params.get("step") ?? "long"];
const titles = ["Keep the retry budget per order", "Close the export when its owner closes", "Read the totals block once"];
const review: ThreadReview = {
  id: "review", backend: "codex", threadId: "owner", sourceKey: "artifact", title: "Review of PR #12", status: "open",
  createdAt: Date.now() - 23 * 60_000, updatedAt: Date.now(),
  items: titles.map((title, index) => ({ id: `f${index}`, title: `[P${index + 1}] ${title}`, status: "open", createdAt: 1, updatedAt: 1 })),
};
const phase = params.get("phase") ?? "running";
const status: ReviewAutoFixStatus = {
  armedTurnIds: [],
  runs: { review: phase === "running" ? { phase: "running", at: 1 }
    : { phase: "queued", at: 1, ...(phase === "held" ? { hold: "Held by #11: CI running" } : {}) } },
  ...(nextStep ? { nextSteps: { review: nextStep } } : {}),
};
Object.assign(window, { pwragent: {
  listThreadReviews: async () => ({ reviews: [review] }),
  readReviewAutoFix: async () => ({ status }),
  disarmReviewAutoFix: async () => ({ status }),
  onThreadTodosChanged: () => () => undefined,
} });

const noop = async () => undefined;
const card = (
  <ThreadTodoCard todo={threadReviewTodo(review)} running={false} onRun={noop} onStartReview={noop}
    onResolve={noop} onDoHere={async () => true} onSetItemChecked={noop} />
);

createRoot(document.getElementById("root")!).render(
  <div style={{ position: "relative", height: "100vh", padding: 24, boxSizing: "border-box" }}>
    <div className="transcript-review" style={{ width: params.has("transcript") ? Number(params.get("transcript")) : "calc(100% - 400px)" }} data-testid="transcript">
      <ReviewAutoFixArmedRow autoFix={params.get("armed") !== "step"} nextStep={nextStep} busy={false} onDisarm={() => undefined} />
    </div>
    {params.get("place") === "rail" ? (
      <div style={{ position: "absolute", top: 24, right: 24, width: 260 }}>{card}</div>
    ) : (
      <div className="thread-todo-stack" style={{ bottom: 24 }}>
        <div className="thread-todo-stack__deck">
          <div className="thread-todo-stack__card">{card}</div>
        </div>
      </div>
    )}
  </div>,
);
