import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FACTORY_AVAILABILITY_MODES, FACTORY_CONDITION_POLICIES, FACTORY_OFFLINE_KINDS,
  defaultFactoryAvailabilityPlan, parseFactoryAvailabilityPlan, type FactoryAvailabilityPlan,
} from "@pwragent/shared/factory-availability";
import { factoryFleetGrants, type FactoryFleetEnrollment, type FactoryFleetRecord } from "@pwragent/shared/factory-fleet";
import type { DesktopSettingsConfigPatch } from "@pwragent/shared/contracts/settings";
import { modelRoles } from "../settings/factory-project-automation";
import { applyDesktopSettingsPatch, parseDesktopSettingsToml } from "../settings/desktop-config";

const PROP_RUNS = Number(process.env.MBT_RUNS ?? 40);
const REPO = "github.com/pwrdrvr/pwragent";
let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-fleet-config-"));
  file = path.join(dir, "config.toml");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function save(factory: NonNullable<DesktopSettingsConfigPatch["factory"]>) {
  applyDesktopSettingsPatch(file, { factory });
  return load();
}

function load() {
  return parseDesktopSettingsToml(fs.readFileSync(file, "utf8"), file).factory;
}

const instant = fc.integer({ min: 1, max: 4_000_000_000_000 });
const word = fc.constantFrom("Home", "Train \"quiet\" car", "a = b # c", "Ünïcode ✈");
const usd = fc.integer({ min: 0, max: 1_000_000 }).map((cents) => cents / 100);
const grantList = fc.subarray([...factoryFleetGrants]);

const planArb: fc.Arbitrary<FactoryAvailabilityPlan> = fc.record({
  revision: fc.nat(), updatedAt: instant,
  mode: fc.constantFrom(...FACTORY_AVAILABILITY_MODES),
  modeUntil: instant,
  note: word,
  drainLeadMinutes: fc.integer({ min: 0, max: 1_440 }),
  onBattery: fc.constantFrom(...FACTORY_CONDITION_POLICIES),
  onMetered: fc.constantFrom(...FACTORY_CONDITION_POLICIES),
  meteredOverride: fc.boolean(),
  periods: fc.uniqueArray(fc.record({
    id: fc.integer({ min: 1, max: 99 }).map((id) => `p${id}`),
    kind: fc.constantFrom(...FACTORY_OFFLINE_KINDS),
    startsAt: instant,
    length: fc.option(fc.integer({ min: 1, max: 1_000_000 }), { nil: undefined }),
    label: fc.option(word, { nil: undefined }),
  }), { selector: (period) => period.id, maxLength: 4 }).map((periods) => periods.map(({ length, label, ...period }) => ({
    ...period,
    ...(length === undefined ? {} : { endsAt: period.startsAt + length }),
    ...(label === undefined ? {} : { label }),
  }))),
}, { requiredKeys: [
  "revision", "updatedAt", "mode", "drainLeadMinutes", "onBattery", "onMetered", "periods",
] }).map((plan) => parseFactoryAvailabilityPlan(plan)!);

const enrollmentArb: fc.Arbitrary<FactoryFleetEnrollment> = fc.record({
  managers: fc.subarray(["pwr_a", "pwr_b", "pwr_c"]), grants: grantList, dailySpendUsd: usd,
  costs: fc.record({
    planDigest: fc.constantFrom("sha256:one", "sha256:two"),
    models: fc.subarray([...modelRoles]).map((roles) => Object.fromEntries(roles.map((role) => [role, `${role}-model`]))),
    turnMaxUsd: usd, jevMaxUsd: usd,
  }, { requiredKeys: ["planDigest", "models", "turnMaxUsd"] }),
}, { requiredKeys: ["managers", "grants", "dailySpendUsd"] });

const recordArb: fc.Arbitrary<FactoryFleetRecord> = fc.constantFrom(REPO, "github.com/pwrdrvr/pwrsnap").chain((repositoryKey) =>
  fc.record({
    workflow: fc.record({
      repositoryKey: fc.constant(repositoryKey), revision: fc.nat(), updatedAt: instant,
      updatedByInstanceId: fc.constantFrom("pwr_a", "pwr_b"),
      members: fc.subarray(["pwr_a", "pwr_b"]), grants: grantList, dailyBudgetUsd: usd,
    }),
    ownerProjectKey: fc.constantFrom("directory:/srv/PwrAgnt", "directory:/Users/me/code/pwragent"),
    share: fc.record({
      repositoryKey: fc.constant(repositoryKey), usd, ceilingUsd: usd, refineryEpoch: fc.nat(), sequence: fc.nat(),
      coordinatorId: fc.constant("pwr_a"),
    }),
    settled: grantList,
  }, { requiredKeys: ["workflow"] }));

describe("Factory fleet settings", () => {
  it("reads back exactly the last save of each part, whatever was saved before it", () => {
    fc.assert(fc.property(fc.array(fc.oneof(
      planArb.map((availability) => ({ availability })),
      fc.option(enrollmentArb, { nil: null }).map((enrollment) => ({ enrollment })),
      recordArb.map((fleetRecord) => ({ fleetRecord })),
    ), { minLength: 1, maxLength: 8 }), (patches) => {
      fs.writeFileSync(file, "# keep me\n[general]\n", "utf8");
      let availability: FactoryAvailabilityPlan | undefined;
      let enrollment: FactoryFleetEnrollment | undefined;
      const fleet: Record<string, FactoryFleetRecord> = {};
      for (const patch of patches) {
        const read = save(patch);
        if ("availability" in patch) availability = patch.availability;
        if ("enrollment" in patch) enrollment = patch.enrollment ?? undefined;
        if ("fleetRecord" in patch) fleet[patch.fleetRecord.workflow.repositoryKey] = patch.fleetRecord;
        expect(read?.availability).toEqual(availability);
        expect(read?.enrollment).toEqual(enrollment);
        expect(read?.fleet).toEqual(Object.keys(fleet).length ? fleet : undefined);
      }
      expect(fs.readFileSync(file, "utf8")).toContain("# keep me");
    }), { numRuns: PROP_RUNS });
  });

  it("round-trips local cost pins and removes omitted options on replacement", () => {
    fs.writeFileSync(file, "", "utf8");
    const costs = { planDigest: "one", models: { review: "code", decision: "jev-latest" }, turnMaxUsd: 1 };
    const enrollment = { managers: ["pwr_a"], grants: [], dailySpendUsd: 5, costs };
    const modelOptions = {
      review: { accountRef: "a".repeat(64), reasoningEffort: "high", contextWindow: 200000 },
      decision: { accountRef: "b".repeat(64) },
    };
    expect(save({ enrollment: { ...enrollment, costs: { ...costs, modelOptions } } })?.enrollment?.costs)
      .toEqual({ ...costs, modelOptions });
    expect(save({ enrollment })?.enrollment?.costs).toEqual(costs);
    const invalid = { review: { accountRef: "truncated" } };
    expect(save({ enrollment: { ...enrollment, costs: { ...costs, modelOptions: invalid } } })?.enrollment).toBeUndefined();
  });

  it("takes no new work while the saved availability plan cannot be read", () => {
    fs.writeFileSync(file, "[factory.availability]\nrevision = 4\nmode = \"on holiday\"\n", "utf8");
    expect(load()?.availability).toMatchObject({ revision: 4, mode: "draining" });
  });

  it("enrolls nobody from an unreadable enrollment", () => {
    fs.writeFileSync(file, "[factory.enrollment]\nmanagers = [\"pwr_a\"]\ndaily_spend_usd = \"lots\"\n", "utf8");
    expect(load()?.enrollment).toBeUndefined();
  });

  it("keeps a project managed with nothing to spend when its row cannot be read", () => {
    fs.writeFileSync(file, "[[factory.fleet]]\nrepository_key = \"github.com/PwrDrvr/PwrAgent\"\ndaily_budget_usd = 50\n", "utf8");
    expect(load()?.fleet?.[REPO]?.workflow).toMatchObject({ revision: 0, members: [], grants: [], dailyBudgetUsd: 0 });
  });

  it("replaces a row whose spelling differs, and keeps a newer version's fields", () => {
    fs.writeFileSync(file, "[[factory.fleet]]\nrepository_key = \"github.com/PwrDrvr/PwrAgent\"\nshare_usd = 5\nfuture = \"kept\"\n", "utf8");
    const read = save({ fleetRecord: { workflow: {
      repositoryKey: REPO, revision: 2, updatedAt: 9, updatedByInstanceId: "pwr_a", members: ["pwr_a"], grants: [], dailyBudgetUsd: 1,
    } } });
    const text = fs.readFileSync(file, "utf8");
    expect(text.match(/\[\[factory\.fleet\]\]/g)).toHaveLength(1);
    expect(text).toContain("future = \"kept\"");
    expect(text).not.toContain("share_usd");
    expect(read?.fleet?.[REPO]?.workflow).toMatchObject({ revision: 2, dailyBudgetUsd: 1 });
  });

  it("refuses to save an invalid plan", () => {
    expect(() => save({ availability: { ...defaultFactoryAvailabilityPlan(), drainLeadMinutes: -1 } })).toThrow(/invalid/i);
  });
});
