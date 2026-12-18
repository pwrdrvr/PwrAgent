import { createRoot } from "react-dom/client";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { compactStackMembership, type StackSummary } from "@pwragent/shared/stacks/stack-status";
import { PrChip } from "../src/renderer/src/features/pr-status/PrChip";
import { PrRollupChip } from "../src/renderer/src/features/pr-status/PrRollupChip";
import "../src/renderer/src/styles/app.css";

// A thread holding the second layer of a four-layer stack whose base merged,
// with the stacked PR chip and the `+N PRs` chip a Mission Control row draws.
// `?titles=long` gives every layer a title far wider than the popover.

const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "light") document.documentElement.setAttribute("data-theme", "light");
document.documentElement.setAttribute("data-platform", "darwin");
const long = params.get("titles") === "long";

const now = Date.now();
const layers = [
  { number: 4368, title: "feat: greenhouse sensor tools service", lifecycleState: "merged" as const },
  { number: 4371, title: "feat(greenhouse): relay sensor readings to the calibration service over the shared bus" },
  { number: 4372, title: "test(greenhouse): prototype concurrent probe calibration on the north bed" },
  { number: 4375, title: "feat(greenhouse): serve concurrent calibration sessions from one service" },
];
const prs: PrSummary[] = layers.map((layer, index) => ({
  provider: "github.com",
  org: "example",
  repo: "greenhouse",
  number: layer.number,
  url: `https://github.com/example/greenhouse/pull/${layer.number}`,
  title: long ? layer.title : layer.title.split(" ").slice(0, 3).join(" "),
  state: "passing",
  lifecycleState: layer.lifecycleState ?? "open",
  reviewState: layer.lifecycleState ? "ready_for_review" : "draft",
  baseRefName: index ? `sensor-${index}` : "main",
  headRefName: `sensor-${index + 1}`,
  createdAt: now - (layers.length - index) * 60_000,
  ...(layer.lifecycleState ? { mergedAt: now - 3_600_000 } : {}),
}));
const stack: StackSummary = {
  key: "greenhouse-stack",
  name: "sensor-1",
  repository: "github.com:example/greenhouse",
  trunk: "main",
  inferred: false,
  layers: prs.map((pr, index) => ({
    branch: pr.headRefName!,
    parent: pr.baseRefName!,
    health: index > 1 ? "held" : "in_sync",
    role: "holder",
    pullRequest: { number: pr.number, lifecycleState: pr.lifecycleState },
    thread: { key: "codex:greenhouse", title: "Relay sensor readings" },
    ...(index > 1 ? { heldBy: { number: 4371, branch: "sensor-2", reason: "needs sync" as const } } : {}),
  })),
};
const attached = prs.slice(1);
const thread: NavigationThreadSummary = {
  id: "greenhouse",
  title: "Relay sensor readings",
  titleSource: "explicit",
  source: "codex",
  inbox: { inInbox: false },
  linkedDirectories: [],
  prs: attached,
  stacks: [2, 3, 4].map((position) => ({ stack, position })),
  stackMemberships: [2, 3, 4].map((position) => compactStackMembership(stack, position)!),
};
const lead = attached[0]!;

function Row() {
  return (
    <div className="stack-popover-fixture" style={{ width: 300, padding: "24px 16px" }}>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <PrChip pr={lead} stackThread={thread} showRepoPrefix={false} showStackTag onOpen={() => undefined}
          onDetach={() => undefined} cardActions />
        <PrRollupChip variant="overflow" prs={attached} leadPrUrl={lead.url} stackThread={thread}
          threadTitle={thread.title} repoPrefixedUrls="" onOpen={() => undefined} onDetach={() => undefined} />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Row />);
