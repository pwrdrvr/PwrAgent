import { expect, it, vi } from "vitest";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { journeyLanding } from "./helpers/factory-journey-landing";
import { journeySetup } from "./helpers/factory-journey-project";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const projectKey = "directory:/test/orchard";
const repository = "sample/orchard";
const model = "jev-1.14";
const threadId = "docs";
const headOid = "a".repeat(40);
const baseOid = "b".repeat(40);

it("checks both revisions, current decision authority and the separate opt-in before a single low-risk merge", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { tempDir, dbPath } = createTempStateDb("landing-journey-");
  const db = StateDb.open(dbPath);
  const setup = journeySetup(tempDir, projectKey, baseOid, [threadId], db);
  try {
    expect(await setup.assign("ask")).toMatchObject({ ok: true });
    await setup.enable(0.5, "observe");
    const threadRef = setup.refs[0]!;
    const publication = {
      projectKey, repository, prNumber: 1, prUrl: "https://github.com/" + repository + "/pull/1",
      threadId, threadRef, threadBackend: "codex", headOid, reviewedHeadOid: headOid, baseOid,
    };
    const { forge, start } = journeyLanding(setup.read, publication);
    const { live, merges, requests } = forge;
    const deliver = start(db);
    const initial = await measureSqliteWrites(deliver);
    expect(initial.result).toMatchObject({
      recommendation: "merge", targetHeadOid: headOid,
      assessment: { status: "assessed", band: "low", model, reservedUsd: 0.02, spendStatus: "unavailable" },
    });
    expectSqliteWriteBudget({ scenario: "factory-launch-landing", writes: initial.writes,
      note: "Record a PR Late publication, reserve one decision and retain an observation-only recommendation" });
    expect(requests).toEqual([baseOid]);
    expect(merges).toEqual([]);
    await setup.enable(0.5, "auto_low");
    live.baseOid = "c".repeat(40);
    expect((await deliver())?.status).not.toBe("merged");
    expect(merges).toEqual([]);
    live.baseOid = baseOid;
    forge.primary = "other/orchard";
    expect((await deliver())?.status).not.toBe("merged");
    forge.primary = repository;
    setup.state.complete = false;
    expect((await deliver())?.status).not.toBe("merged");
    expect(merges).toEqual([]);
    setup.state.complete = true;
    await Promise.all([deliver(), deliver()]);
    expect((await deliver())?.status).toBe("merged");
    expect(merges).toEqual([headOid + "/" + baseOid]);
    expect(requests).toEqual([baseOid]);
    if (process.env.FACTORY_LAUNCH_METRICS === "1") console.info(JSON.stringify({
      fixture: "landing", headOid, baseOid, model, decisions: requests.length, merges: merges.length,
      recommendation: initial.result?.recommendation, reservedUsd: initial.result?.assessment?.reservedUsd,
      spendStatus: initial.result?.assessment?.spendStatus,
    }));
  } finally {
    setup.dispose();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});
