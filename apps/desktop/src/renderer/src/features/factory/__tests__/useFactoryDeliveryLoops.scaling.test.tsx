import "@testing-library/jest-dom/vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import { useFactoryDeliveryLoops } from "../useFactoryDeliveryLoops";

afterEach(() => {
  cleanup();
});

function snapshotFor(projectKey: string): FactoryDeliveryLoopSnapshot {
  return {
    projectKey,
    linearConnected: false,
    liveExecutionAvailable: false,
    config: defaultFactoryDeliveryLoopConfig(projectKey, { now: 0 }),
    issues: [],
  };
}

/** Counts snapshot reads per project and the most reads in flight at once. */
function countingCommand() {
  const reads = new Map<string, number>();
  let inFlight = 0;
  let maxInFlight = 0;
  const command = async (request: FactoryDeliveryLoopCommand): Promise<FactoryDeliveryLoopSnapshot> => {
    if (request.action === "snapshot") reads.set(request.projectKey, (reads.get(request.projectKey) ?? 0) + 1);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    inFlight -= 1;
    return snapshotFor(request.projectKey);
  };
  return {
    command,
    total: () => [...reads.values()].reduce((sum, count) => sum + count, 0),
    readsOf: (projectKey: string) => reads.get(projectKey) ?? 0,
    maxInFlight: () => maxInFlight,
  };
}

describe("useFactoryDeliveryLoops read fan-out", () => {
  it.each([3, 6, 12])(
    "reads each of %i projects once per refresh, never more than two at a time, and only the changed project on a team change",
    async (projectCount) => {
      const keys = Array.from({ length: projectCount }, (_, index) => `directory:/example/p${index}`);
      const counter = countingCommand();
      function Harness(props: { nonce: number; teams: Record<string, string | undefined> }) {
        const state = useFactoryDeliveryLoops({
          command: counter.command,
          // A fresh array each render, as FactoryWindow derives it.
          projectKeys: [...keys],
          linearTeamByProject: props.teams,
          refreshNonce: props.nonce,
          refreshOnSync: true,
        });
        return <output data-testid="loaded">{state.snapshots.length}</output>;
      }

      const view = render(<Harness nonce={0} teams={{}} />);
      await waitFor(() => expect(view.getByTestId("loaded")).toHaveTextContent(String(projectCount)));
      expect(counter.total()).toBe(projectCount);

      // A rerender with equal inputs reads nothing.
      view.rerender(<Harness nonce={0} teams={{}} />);
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      expect(counter.total()).toBe(projectCount);

      view.rerender(<Harness nonce={1} teams={{}} />);
      await waitFor(() => expect(counter.total()).toBe(2 * projectCount));

      view.rerender(<Harness nonce={1} teams={{ [keys[0]!]: "TEAM" }} />);
      await waitFor(() => expect(counter.readsOf(keys[0]!)).toBe(3));
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      expect(counter.total()).toBe(2 * projectCount + 1);
      expect(counter.maxInFlight()).toBeLessThanOrEqual(2);
    },
  );
});
