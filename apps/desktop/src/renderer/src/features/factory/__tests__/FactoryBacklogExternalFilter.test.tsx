import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { FactoryBacklogView } from "../FactoryBacklogView";

afterEach(cleanup);

const NOW = 1_790_000_000_000;
const PROJECT: FactoryProjectOption = {
  key: "directory:/work/acme-app",
  label: "acme-app",
  path: "/work/acme-app",
  origin: { owner: "acme", repository: "acme-app" },
  tracked: true,
};

function snapshot(): FactoryDeliveryLoopSnapshot {
  return {
    projectKey: PROJECT.key,
    linearConnected: false,
    githubConnected: true,
    availableTrackers: { local: true, github: true, linear: false, atlassian: false },
    liveExecutionAvailable: true,
    config: { ...defaultFactoryDeliveryLoopConfig(PROJECT.key, { now: NOW }), enrolled: true },
    issues: [{
      id: "gh-1",
      key: "#1",
      title: "Ready GitHub issue",
      source: "github",
      state: "todo",
      labels: [],
      updatedAt: NOW,
      blockedBy: [],
      preflightStatus: "posted",
      attempts: createEmptyDeliveryLoopAttempts(),
    }],
    externalThreads: [{
      threadRef: "pwragent://thread/outside?backend=codex",
      title: "Coordinate the gateway rollout",
      hostLabel: "Studio Mac",
      status: "active",
      issueKeys: [],
      adoptableIssueKeys: [],
    }],
  };
}

/**
 * The Factory window's wiring: Review in Backlog switches to Backlog and files
 * a request that stays pending until the Backlog view reports it handled.
 */
function WindowHarness() {
  const [view, setView] = useState<"queue" | "backlog">("queue");
  const [request, setRequest] = useState(0);
  const [handled, setHandled] = useState(0);
  return (
    <>
      <button type="button" onClick={() => {
        setView("backlog");
        setRequest((value) => value + 1);
      }}>
        Review in Backlog
      </button>
      <button type="button" onClick={() => setView("queue")}>Queue</button>
      <button type="button" onClick={() => setView("backlog")}>Backlog</button>
      {view === "backlog" ? (
        <FactoryBacklogView
          scope={PROJECT.key}
          projects={[PROJECT]}
          todos={[]}
          startHostOptions={[]}
          deliveryLoopProject={PROJECT}
          deliveryLoopSnapshot={snapshot()}
          onDeliveryLoopCommand={vi.fn()}
          onOpenThread={() => undefined}
          externalFilterRequest={request > handled ? request : undefined}
          onExternalFilterRequestHandled={setHandled}
        />
      ) : null}
    </>
  );
}

function sourceTab(name: string) {
  return within(screen.getByRole("tablist", { name: "Backlog source" })).getByRole("tab", { name });
}

describe("Backlog External filter request", () => {
  it("opens the External filter when the request arrives with the switch to Backlog, and only once", () => {
    render(<WindowHarness />);
    // From another view: the Backlog mounts with the request already pending.
    fireEvent.click(screen.getByRole("button", { name: "Review in Backlog" }));
    expect(sourceTab("External")).toHaveAttribute("aria-selected", "true");
    const list = screen.getByRole("list", { name: "Held outside Factory" });
    const row = within(list).getByRole("listitem");
    expect(row).toHaveAttribute("data-external", "true");
    expect(within(row).getByText("External")).toBeVisible();
    expect(within(row).getByText("Coordinate the gateway rollout")).toBeVisible();

    // A plain return to Backlog does not apply the handled request again.
    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    fireEvent.click(screen.getByRole("button", { name: "Backlog" }));
    expect(sourceTab("All")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("list", { name: "Intake" })).not.toHaveTextContent("Coordinate the gateway rollout");

    // While the Backlog is open, a new request switches the filter in place.
    fireEvent.click(sourceTab("GitHub"));
    fireEvent.click(screen.getByRole("button", { name: "Review in Backlog" }));
    expect(sourceTab("External")).toHaveAttribute("aria-selected", "true");
  });
});
