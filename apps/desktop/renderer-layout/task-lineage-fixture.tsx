import { createRoot } from "react-dom/client";
import type { TaskLineageNode } from "@pwragent/shared/assigned-agents";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import { ThreadFamilyPricingCard } from "../src/renderer/src/features/thread-detail/context-panels/ThreadFamilyPricingCard";
import { ThreadLinkProvider } from "../src/renderer/src/lib/thread-links";
import { checkInteractiveHitTests, checkNoHorizontalOverflow } from "./ui-invariants";

const root = document.getElementById("root")!;
const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "dark";
function task(nodeId: string, roleName: string, title: string, costUsd: number, children: TaskLineageNode[] = []): TaskLineageNode {
  return {
    nodeId, threadRef: { threadId: nodeId, backend: "codex" }, backend: "codex", roleName, title, costUsd,
    model: roleName === "Lead" ? "GPT-5.5" : "GPT-5.4 mini", status: "completed", durationMs: 94000, children,
  };
}
const lineage = {
  tasks: 4, agents: 4, totalCostMicros: 3150000, partial: false,
  root: task("root", "Lead", "Ship the new activity report", 1.04, [
    task("build", "Builder", "Group activity by project", 1.17, [
      task("review", "Reviewer", "Check day boundaries and totals", 0.53),
    ]),
    task("docs", "Writer", "Document the CSV export", 0.41),
  ]),
};
Object.assign(window, {
  checkLineage: () => [
    ...checkNoHorizontalOverflow(root, { surface: "Pricing" }).violations,
    ...checkInteractiveHitTests(root, { surface: "Pricing" }).violations,
  ],
});
createRoot(root).render(
  <ThreadLinkProvider threads={[]} onShowThread={({ threadId }) => { root.dataset.open = threadId; }}>
    <ThreadFamilyPricingCard backend="codex" threadId="root" subThreadCount={0} includeLineage
      desktopApi={{ readThreadFamilyPricing: async () => ({ readAt: 0, members: [], lineage }) }} />
  </ThreadLinkProvider>,
);
