import { expect, it } from "vitest";
import type { FederationInstanceDescriptor } from "@pwragent/shared/contracts/federation-tools";
import { PhonePlacement } from "../native-voice/phone-placement";

const now = 1_800_000_000_000;
function machine(instanceId: string, machineId = instanceId) {
  return {
    instanceId, status: "connected", host: { machineId }, connection: { kind: "direct-lan" },
    capabilities: ["thread_navigation", "turn_control", "launchpad_metadata"],
  } as FederationInstanceDescriptor;
}
const cpu = (granted: number, queued = 0) => ({ sampledAt: now, cpu: { capacity: 4, granted, queued } });
const yes = () => true;

it.each([[4, 0], [1, 1]])("#5988 ranks actual room before unknown before pressure (%i held, %i queued)", (held, queued) => {
  const placement = new PhonePlacement();
  const facts = new Map([["a", cpu(held, queued)], ["c", cpu(1)]]);
  const rows = [machine("a"), machine("b"), machine("c"), machine("d", "a")];
  for (const order of [rows, rows.slice().reverse()]) {
    const page = placement.page(order, yes, now, facts);
    expect(page.suggestedInstanceIds).toEqual(["c", "b", "a"]);
    expect(page.instances.find(row => row.instanceId === "c")?.placement.reservations)
      .toEqual({ capacity: 4, granted: 1, queued: 0, available: 3 });
  }
  placement.exclude("c");
  expect(placement.page(rows, yes, now, facts).suggestedInstanceIds).toEqual(["b", "a"]);
});

it("#5988 suppresses a draining machine across profiles without changing pins or exclusions", () => {
  const placement = new PhonePlacement();
  const page = placement.page([machine("a"), machine("b", "a"), machine("c")], yes, now,
    new Map([["b", { sampledAt: now, availability: "draining" as const }]]));
  expect(page.suggestedInstanceIds).toEqual(["c"]);
  expect(placement.excludes("a")).toBe(false);
});

it.each([-60_001, 1])("#5988 and #5989 reject timestamps offset by %i ms", offset => {
  const page = new PhonePlacement().page([machine("a")], yes, now,
    new Map([["a", { ...cpu(4), sampledAt: now + offset, connection: "wired" as const, availability: "draining" as const }]]));
  expect(page.instances[0]!.placement).toMatchObject({ reservations: null, connectionClass: null, availability: null });
  expect(page.suggestedInstanceIds).toEqual(["a"]);
});

it("#5989 follows connection changes without presuming a LAN is Wi-Fi or caching an opt-out", () => {
  const placement = new PhonePlacement();
  const list = (connection?: "wifi" | "wired" | "metered") => placement.page([machine("a"), machine("b")], yes, now,
    new Map([["b", { sampledAt: now, connection }]]));
  expect(list("wired").suggestedInstanceIds).toEqual(["b", "a"]);
  expect(list("wifi").instances[1]!.placement.connectionClass).toBe("wifi");
  expect(list("metered").suggestedInstanceIds).toEqual(["a", "b"]);
  const unknown = list();
  expect(unknown.instances.map(row => row.placement.connectionClass)).toEqual([null, null]);
  expect(unknown.suggestedInstanceIds).toEqual(["a", "b"]);
});

it("#5988 does not let free checkout units hide actual saturation", () => {
  const rows = [machine("a"), machine("b")];
  rows[0]!.host!.platform = "darwin";
  rows[0]!.load = { sampledAt: now, cpuCount: 8, loadAvg1: 40, loadAvg5: 40, loadAvg15: 40, availableMemoryBytes: 1 };
  expect(new PhonePlacement().page(rows, yes, now, new Map([["a", cpu(0)]])).suggestedInstanceIds).toEqual(["b", "a"]);
});

it("#5989 a wired tie-breaker does not concentrate independent starts", () => {
  const placement = new PhonePlacement();
  const picks: string[] = [];
  for (let i = 0; i < 6; ++i) {
    const page = placement.page([machine("a"), machine("b")], yes, now,
      new Map([["b", { sampledAt: now, connection: "wired" as const }]]));
    const pick = page.suggestedInstanceIds[0]!;
    picks.push(pick);
    placement.started(pick);
  }
  expect(picks).toEqual(["b", "a", "b", "a", "b", "a"]);
});

it("keeps a silent default profile distinct from the shared machine summary", () => {
  const rows = [{ ...machine("a"), profileName: "default" }, machine("b", "a")];
  const facts = new Map([["b", { ...cpu(2), connection: "wired" as const, availability: "available" as const }]]);
  const page = new PhonePlacement().page(rows, yes, now, facts);
  expect(page.suggestedInstanceIds).toEqual(["a"]);
  expect(page.instances[0]!.placement).toMatchObject({ reservations: null, availability: null, connectionClass: null });
  expect(page.placements).toEqual([{
    representativeInstanceId: "a", eligible: true,
    machine: { reservations: { ...cpu(2).cpu, available: 2 }, availability: "available", connectionClass: "wired" },
  }]);
  const denied = new PhonePlacement().page(rows, id => id === "a", now, facts);
  expect(denied.placements[0]!.machine).toEqual({ reservations: null, availability: null, connectionClass: null });
});
