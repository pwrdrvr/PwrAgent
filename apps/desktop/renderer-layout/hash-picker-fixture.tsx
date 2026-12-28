import { createRoot } from "react-dom/client";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { Composer } from "../src/renderer/src/features/composer/Composer";
import { CompactComposer } from "../src/renderer/src/features/composer/CompactComposer";
import { navigationQueryFixture } from "../src/renderer/src/test/navigation-query-fixture";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";

// The `#` picker in both composers, with thread ages of every width, an Agent
// thread, a peer's threads, and a PR for the numeric query. `?surface=compact`
// picks the Star Map card's composer; `?theme=light` switches the theme.

const params = new URLSearchParams(window.location.search);
document.documentElement.dataset.theme = params.get("theme") === "light" ? "light" : "dark";
document.documentElement.setAttribute("data-platform", "darwin");

const now = Date.now();
const MINUTE = 60_000;

function pr(number: number): PrSummary {
  return {
    provider: "github.com", org: "example", repo: "greenhouse", number,
    url: `https://github.com/example/greenhouse/pull/${number}`,
    title: "Relay sensor readings", state: "passing",
  };
}

function thread(
  id: string,
  title: string,
  minutesAgo: number,
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id, title, titleSource: "explicit", source: "codex", threadStatus: "idle",
    createdAt: now - (minutesAgo + 60) * MINUTE,
    updatedAt: now - minutesAgo * MINUTE,
    inbox: { inInbox: false },
    linkedDirectories: [{ id: "dir", label: "greenhouse", path: "/projects/example/greenhouse", kind: "local" }],
    gitBranch: `agent/${id}`,
    ...overrides,
  };
}

function peer(id: string, title: string, minutesAgo: number): NavigationThreadSummary {
  return thread(id, title, minutesAgo, {
    federation: {
      instanceLabel: "Potting Shed",
      celestialIcon: "sun",
      ref: { backend: "codex", threadId: id, target: { scope: "remote", instanceId: "shed" } },
    },
  });
}

const threads = [
  thread("probe-audit", "Audit probe calibration", 60 * 24 * 40),
  thread("audit", "Audit", 60 * 24 * 3),
  thread("relay", "Relay sensor readings and audit every bed the north greenhouse reports on", 4, { prs: [pr(42)] }),
  thread("keeper", "Greenhouse audit keeper", 0, { agent: { name: "Keeper" } as NavigationThreadSummary["agent"] }),
  thread("valves", "Irrigation valve audit", 60 * 11),
];
const remote = [
  peer("shed-old", "Audit the seed inventory", 60 * 24 * 2),
  peer("shed-new", "Humidity alarm audit", 7),
];
const matching = (query: string) => remote.filter((row) => row.title.toLowerCase().includes(query.toLowerCase()));
const jumpSearchRemoteThreads = async (request: { query: string }) => ({ results: matching(request.query) });

function Fixture() {
  if (params.get("surface") === "compact") {
    return (
      <div style={{ width: 340, paddingTop: 420, marginLeft: 40 }}>
        <CompactComposer
          onSend={() => undefined}
          threadTitle="Current"
          mentionSources={{ threads, searchRemoteThreads: jumpSearchRemoteThreads as never }}
        />
      </div>
    );
  }
  return (
    <div style={{ width: 760, paddingTop: 560, marginLeft: 40 }}>
      <Composer
        desktopApi={{
          onAgentEvent: () => () => undefined,
          readFederationHealth: async () => ({ health: {
            enabled: true, role: "gateway", status: "connected", instanceId: "here", localLabel: "Here", peers: [],
          } }),
          getNavigationQueryPage: async (request: Parameters<typeof navigationQueryFixture>[0]) =>
            navigationQueryFixture(request, { threads }),
          jumpSearchRemoteThreads,
        } as never}
        skills={[]}
        thread={thread("current", "Current", 1)}
        threads={threads}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
