import { expect, it } from "vitest";
import { createFactoryStoppedTurns, type FactoryLaunchSelection } from "../factory/factory-stopped-turns";

const step = { id: "investigate", label: "Investigate", kind: "prompt", gate: "auto" } as const;
const fresh: FactoryLaunchSelection = { step, resume: false, reconcileOnly: false, gate: false, operator: true };
const latest = { working: false, latestTurnId: "mine", latestStatus: "interrupted" };

it.each([
  ["starting a step", fresh, undefined],
  ["continuing past a pause", { ...fresh, gate: true }, { turnId: "mine", status: "interrupted" }],
  ["an approved Open PR in progress", { ...fresh, resume: true }, { turnId: "mine", status: "interrupted" }],
])("%s goes ahead, and only a new step settles the stopped turn", (_name, selected, waiting) => {
  const turns = createFactoryStoppedTurns();
  expect(turns.decide("owner", undefined, { ...fresh, operator: false }, latest).ready).toBe(false);
  expect(turns.decide("owner", undefined, selected, latest).ready).toBe(true);
  expect(turns.waiting("owner")).toEqual(waiting);
  // Accepting one turn says nothing about the next.
  turns.observe("owner", "again", "cancelled");
  expect(turns.waiting("owner")).toEqual({ turnId: "again", status: "cancelled" });
});
