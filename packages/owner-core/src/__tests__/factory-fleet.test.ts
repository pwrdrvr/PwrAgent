import { describe, expect, it } from "vitest";
import type { FactoryFleetEnrollment, FactoryFleetRecord } from "@pwragent/shared/factory-fleet";
import { factoryFleetSpendLimit, isSharedFactoryProject, splitFactoryFleetGrants } from "../factory-fleet";

const REPO = "github.com/acme/widget";
const OWNER = "directory:/work/widget";
const enrollment: FactoryFleetEnrollment = { managers: ["m4"], grants: ["pr_late", "semi_auto"], dailySpendUsd: 20 };

function record(change: Partial<FactoryFleetRecord> = {}, members = ["m2"]): FactoryFleetRecord {
  return {
    workflow: {
      repositoryKey: REPO, revision: 1, updatedAt: 1, updatedByInstanceId: "m4", members, grants: [], dailyBudgetUsd: 30,
    },
    ownerProjectKey: OWNER,
    share: { repositoryKey: REPO, usd: 12, ceilingUsd: 30, refineryEpoch: 1, sequence: 1, coordinatorId: "m4" },
    ...change,
  };
}
const limit = (entry: FactoryFleetRecord, projectKey = OWNER, repositoryKey?: string, owner = enrollment) =>
  factoryFleetSpendLimit({ fleet: { [REPO]: entry }, enrollment: owner }, { projectKey, repositoryKey }, "m2");

describe("isSharedFactoryProject", () => {
  it.each(["github.com/acme/widget", "gitlab.com/acme/tools/widget", "git.acme.test/widget"])(
    "recognises another checkout of %s", async (repositoryKey) => {
      const fleet = { [repositoryKey]: record({ workflow: { ...record().workflow, repositoryKey } }) };
      const shared = (projectKey: string, key?: string) => isSharedFactoryProject(fleet, projectKey, async () => key);
      expect(await shared(OWNER)).toBe(true);
      expect(await shared("directory:/other/widget", repositoryKey)).toBe(true);
      expect(await shared("directory:/other/gadget", "github.com/acme/gadget")).toBe(false);
      expect(await shared("directory:/no/remote")).toBe(false);
    },
  );
});

describe("factoryFleetSpendLimit", () => {
  it("is the smallest of the project ceiling, the share and the owner's own limit", () => {
    expect(limit(record())).toBe(12);
    expect(limit(record(), OWNER, REPO, { ...enrollment, dailySpendUsd: 5 })).toBe(5);
    const entry = record();
    expect(limit({ ...entry, workflow: { ...entry.workflow, dailyBudgetUsd: 3 } })).toBe(3);
  });

  it("allows nothing before a share arrives, after leaving, or without enrollment", () => {
    expect(limit(record({ share: undefined }))).toBe(0);
    expect(limit(record({}, ["m4"]))).toBe(0);
    expect(factoryFleetSpendLimit({ fleet: { [REPO]: record() } }, { projectKey: OWNER }, "m2")).toBe(0);
  });

  it("allows nothing in a second checkout of the same repository", () => {
    expect(limit(record(), "directory:/work/widget-copy", REPO)).toBe(0);
  });

  it("does not limit a project that this machine does not manage", () => {
    expect(limit(record({ ownerProjectKey: undefined }), OWNER, REPO)).toBeUndefined();
    expect(limit(record(), "directory:/work/other", "github.com/acme/other")).toBeUndefined();
  });
});

it("keeps grants the owner did not allow with the operator", () => {
  expect(splitFactoryFleetGrants(["pr_late", "repair_push"], enrollment)).toMatchObject({
    allowed: ["pr_late"], withheld: [{ grant: "repair_push" }],
  });
  expect(splitFactoryFleetGrants(["pr_late"], undefined).allowed).toEqual([]);
});
