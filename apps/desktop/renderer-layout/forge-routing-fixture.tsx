import { createRoot } from "react-dom/client";
import type { ForgeRoutingSummary as Summary } from "@pwragent/shared/forge-routing";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { ForgeRoutingSummary } from "../src/renderer/src/features/forge-automation/ForgeRoutingSummary";
import { WorkflowNavigation } from "../src/renderer/src/features/workflows/workflow-navigation";
import { checkInteractiveHitTests, checkNoHorizontalOverflow } from "./ui-invariants";
import "../src/renderer/src/styles/app.css";

const project = "/work/" + "a".repeat(100) + "/api";
const prKey = "github.com/example/project#56";
const summary: Summary = {
  project, prKey, pullRequests: [prKey, "github.com/example/project#72"],
  polling: true, autoFix: true, budgetPaused: false, paused: false, eventsEnabled: true,
  routes: [
    {
      event: "merge-conflict", action: "workflow", overridesDefault: true,
      workflow: { slug: "team-resolver", revision: 1, version: 2, name: "Release", scope: "only", since: 1,
        actor: { backend: "codex", threadId: "b".repeat(128) } },
      migration: { installed: false, previous: { status: "failed" } },
    },
    { event: "ci-failure", action: "thread", thread: { backend: "claude", threadId: "repair" } },
    { event: "pr-review", action: "none", excluded: true },
    { event: "pr-merged", action: "unavailable" },
  ],
};
const next = Promise.withResolvers<void>();
const desktopApi = { workflow: async ({ args }: { args: { prKey?: string } }) => {
  if (!args.prKey) return summary;
  await next.promise;
  return { ...summary, prKey: args.prKey };
} } as unknown as DesktopApi;
const root = document.getElementById("root")!;
createRoot(root).render(<WorkflowNavigation.Provider value={() => {}}>
  <ForgeRoutingSummary project={project} desktopApi={desktopApi} />
</WorkflowNavigation.Provider>);
Object.assign(window, { finishRoutingRead: next.resolve, measureRoutes() {
  const surface = "Forge routing";
  return { bounds: checkNoHorizontalOverflow(root, { surface }), hits: checkInteractiveHitTests(root, { surface }) };
} });
