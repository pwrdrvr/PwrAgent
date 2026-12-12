import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { FactoryDeliveryLoopExternalThread } from "@pwragent/shared/factory-delivery-loop";
import {
  deriveFactoryFleetHealthAndProblems,
  type FactoryFleetWorkerInput,
  type FactoryHostRef,
} from "@pwragent/shared/factory-guided-setup";
import { FactoryFleetHealthStrip } from "../FactoryFleetHealthStrip";

afterEach(cleanup);

const NOW = 1_790_000_000_000;
const MINUTE = 60_000;
const LOCAL_HOST: FactoryHostRef = { hostId: "local", label: "This Mac", local: true, online: true };

function worker(index: number, ageMinutes: number): FactoryFleetWorkerInput {
  return {
    id: `w-${index}`,
    itemTitle: `Worker ${index}`,
    itemRef: `PR #${100 + index}`,
    step: "Running",
    host: LOCAL_HOST,
    lastProgressAt: NOW - ageMinutes * MINUTE,
    subjectItemId: `item-${index}`,
  };
}

function outside(index: number, status: FactoryDeliveryLoopExternalThread["status"], adoptable: string[] = []) {
  return {
    threadRef: `thread-${index}`,
    title: `Outside thread ${index}`,
    hostLabel: "Lab Outpost",
    status,
    issueKeys: adoptable,
    adoptableIssueKeys: adoptable,
  } satisfies FactoryDeliveryLoopExternalThread;
}

describe("FactoryFleetHealthStrip pill", () => {
  it("names both headline counts, and external threads and held issues never change them", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 40 }), { maxLength: 6 }),
        fc.array(fc.constantFrom<FactoryDeliveryLoopExternalThread["status"]>("active", "idle", "offline"), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.integer({ min: 0, max: 4 }),
        (ages, outsideStatuses, heldCount) => {
          const { fleetHealth, problems } = deriveFactoryFleetHealthAndProblems({
            workers: ages.map((age, index) => worker(index, age)),
            refinery: { state: "none" },
            now: NOW,
          });
          const working = fleetHealth.workers.filter((row) => row.state === "working").length;
          const threads = outsideStatuses.map((status, index) => outside(index, status, index === 0 ? ["PWR-1"] : []));
          const { unmount } = render(
            <FactoryFleetHealthStrip fleet={fleetHealth} outsideThreads={threads} heldCount={heldCount} />,
          );
          try {
            const pill = screen.getByTestId("factory-fleet-health");
            expect(pill).toHaveAccessibleName(`${working} working ${problems.length} needs you`);
            expect(pill.querySelector('[data-count="working"]')).toHaveTextContent(String(working));
            expect(pill.querySelector('[data-count="needs-you"]')).toHaveTextContent(String(problems.length));
          } finally {
            unmount();
          }
        },
      ),
      { numRuns: 5 },
    );
  });

  it("lists stale workers, outside threads and held issues as labelled rows not counted in the headline", () => {
    const { fleetHealth } = deriveFactoryFleetHealthAndProblems({
      workers: [worker(0, 1), worker(1, 2), worker(2, 8), worker(3, 25)],
      refinery: { state: "none" },
      now: NOW,
    });
    render(
      <FactoryFleetHealthStrip
        fleet={fleetHealth}
        outsideThreads={[outside(0, "active", ["PWR-9"]), outside(1, "active"), outside(2, "idle")]}
        heldCount={2}
        onShowInStuck={() => undefined}
        onReviewOutside={() => undefined}
      />,
    );
    const pill = screen.getByTestId("factory-fleet-health");
    expect(pill).toHaveAccessibleName("2 working 1 needs you");

    fireEvent.click(pill);
    const popover = screen.getByRole("dialog", { name: "Fleet" });
    const context = within(popover).getByRole("region", { name: "Not counted above" });
    expect(within(context).getByText("Worker 2")).toBeVisible();
    expect(within(context).getByText("PWR-9 is held outside Factory")).toBeVisible();
    expect(within(context).getByText("Outside thread 1")).toBeVisible();
    expect(within(context).getByText("2 issues held")).toBeVisible();
    expect(popover).toHaveTextContent("1 other thread in scope is idle. They aren’t counted above.");
  });

  it.each([
    [["offline"], "1 other thread in scope is offline."],
    [["offline", "offline"], "2 other threads in scope are offline."],
    [["idle", "offline"], "2 other threads in scope: 1 is idle and 1 is offline."],
    [["idle", "idle", "offline"], "3 other threads in scope: 2 are idle and 1 is offline."],
  ] as const)("never calls an offline outside thread idle (%j)", (statuses, text) => {
    const { fleetHealth } = deriveFactoryFleetHealthAndProblems({ workers: [], refinery: { state: "none" }, now: NOW });
    render(
      <FactoryFleetHealthStrip
        fleet={fleetHealth}
        outsideThreads={statuses.map((status, index) => outside(index, status))}
        onReviewOutside={() => undefined}
      />,
    );
    fireEvent.click(screen.getByTestId("factory-fleet-health"));
    const popover = screen.getByRole("dialog", { name: "Fleet" });
    expect(popover).toHaveTextContent(text);
    const idle = statuses.filter((status) => status === "idle").length;
    if (idle === 0) expect(popover.textContent).not.toMatch(/\bidle\b/);
  });
});
