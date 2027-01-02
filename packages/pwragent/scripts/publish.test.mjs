import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { priorNpmSubmissionsSkipped } from "./check-npm-submission-history.mjs";
import { publishRelease, reconcileNextAfterPublish, verifyRelease } from "./publish.mjs";
import { requiresReadOnlyRecovery } from "./release-context.mjs";
import { readCurrentPublicTags, registryCacheObservation, registryRetryDelay } from "./release.mjs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const source = { tag: "v1.3.7", commit: "a".repeat(40) };
const bytes = Buffer.from("tested tarball fixture");
const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
const input = () => ({ pkg: { ...structuredClone(pkg), version: "1.3.7", publishConfig: { ...pkg.publishConfig, tag: "latest" } },
  desktopVersion: "1.3.7", source, bytes, expectedIntegrity: integrity, npmVersion: "11.5.1",
  packed: { filename: "pwragent-1.3.7.tgz", version: "1.3.7", integrity, release: source },
  manifest: { ...structuredClone(pkg), version: "1.3.7", publishConfig: { ...pkg.publishConfig, tag: "latest" }, pwragentRelease: source } });
const registry = () => ({ name: "pwragent", maintainers: [{ name: "huntharo" }],
  versions: { "0.0.0": {} }, "dist-tags": { latest: "0.0.0" } });
const published = () => ({ ...registry(), "dist-tags": { latest: "1.3.7" }, versions: { "0.0.0": {}, "1.3.7": {
  pwragentRelease: { ...source }, dist: { integrity, attestations: { provenance: { predicateType: "https://slsa.dev/provenance/v1" } } },
} } });

test("records acceptance after publishing once without any immediate registry verification", async () => {
  let reads = 0;
  const calls = [];
  const result = await publishRelease(input(), {
    readRegistry: async () => {
      assert.equal(++reads, 1, "must not read after publish");
      return { document: registry() };
    },
    publish: async (filename, tag) => calls.push([filename, tag]),
  });
  assert.deepEqual(calls, [["pwragent-1.3.7.tgz", "latest"]]);
  assert.equal(result.status, "accepted");
  assert.equal(result.integrity, integrity);
  assert.equal(result.commit, source.commit);
});

test("an identical published version is a verified retry without any npm mutation", async () => {
  const result = await publishRelease(input(), { readRegistry: async () => ({ document: published() }),
    publish: async () => assert.fail("must not republish immutable version") });
  assert.equal(result.status, "verified-existing");
});

test("prerelease desktop versions publish to next with the exact prerelease version", async () => {
  const version = "1.4.0-prerelease.2";
  const request = input();
  request.source = { ...source, tag: `v${version}` };
  request.desktopVersion = version;
  request.pkg = { ...request.pkg, version, publishConfig: { ...pkg.publishConfig, tag: "next" } };
  request.manifest = { ...request.pkg, pwragentRelease: request.source };
  request.packed = { ...request.packed, filename: `pwragent-${version}.tgz`, version, release: request.source };
  const document = published();
  document.versions[version] = { ...document.versions["1.3.7"], pwragentRelease: request.source };
  document["dist-tags"].next = version;
  let reads = 0;
  const calls = [];
  const result = await publishRelease(request, { now: () => 0, readRegistry: async () => {
    assert.equal(++reads, 1);
    return { document: registry() };
  },
    publish: async (filename, tag) => calls.push([filename, tag]) });
  assert.deepEqual(calls, [[`pwragent-${version}.tgz`, "next"]]);
  assert.equal(result.version, version);
  assert.equal((await verifyRelease(request, result, verifier([document]).deps)).distTag, "next");
});

test("retry verifies an older identical version without rolling a later channel backwards", async () => {
  const document = published();
  document.versions["1.3.8"] = {};
  document["dist-tags"].latest = "1.3.8";
  assert.equal((await publishRelease(input(), { readRegistry: async () => ({ document }),
    publish: async () => assert.fail("must not mutate channel") })).status, "verified-existing");
});

test("source, artifact, ownership, channel and OIDC prerequisites fail before publishing", async () => {
  for (const change of [{ bytes: Buffer.from("tampered") }, { expectedIntegrity: "sha512-other" },
    { desktopVersion: "1.3.8" }, { npmVersion: "11.5.0" },
    { packed: { ...input().packed, release: { ...source, commit: "b".repeat(40) } } },
    { manifest: { ...input().manifest, pwragentRelease: undefined } }]) {
    await assert.rejects(publishRelease({ ...input(), ...change }, { readRegistry: async () => ({ document: registry() }),
      publish: async () => assert.fail("invalid input published") }));
  }
  for (const change of [{ maintainers: [] }, { "dist-tags": {} },
    { versions: { "0.0.0": {}, "1.3.7": { pwragentRelease: source, dist: { integrity: "wrong" } } } }]) {
    await assert.rejects(publishRelease(input(), { readRegistry: async () => ({ document: { ...registry(), ...change } }),
      publish: async () => assert.fail("invalid registry published") }));
  }
});

test("an occupied version with different source or no provenance is never accepted as success", async () => {
  for (const change of [{ pwragentRelease: { ...source, commit: "b".repeat(40) } },
    { dist: { integrity } }, { dist: { integrity: "wrong", attestations: {} } }]) {
    const document = published();
    Object.assign(document.versions["1.3.7"], change);
    await assert.rejects(publishRelease(input(), { readRegistry: async () => ({ document }),
      publish: async () => assert.fail("must not overwrite") }));
  }
});

const minute = 60_000;
const receipt = (status = "accepted") => ({ ...source, version: "1.3.7", distTag: "latest", integrity,
  status, attemptedAt: 0 });

test("a stale latest defers to a fresh runner without polling, republishing or replaying a tag target", async () => {
  for (const nextCheckAt of [undefined, 5 * minute, 40 * minute]) {
    const attempt = { ...receipt(), nextCheckAt };
    const effects = [];
    const tags = { latest: "1.3.6", next: "1.3.5" };
    let time = 0;
    const deps = {
      now: () => time,
      wait: async (ms) => { time += ms; effects.push("wait"); },
      readTags: async () => { effects.push("read"); return { ...tags }; },
      setNext: async (version) => { effects.push(version); tags.next = version; },
    };
    const retryAt = Math.max(20 * minute, nextCheckAt ?? 0);
    const summaries = [];
    await assert.rejects(reconcileNextAfterPublish(input(), attempt, {
      ...deps, reportPending: (message) => summaries.push(message),
    }));
    assert.deepEqual(effects, ["read"]);
    assert.match(summaries[0], /accepted.*latest.*1\.3\.6.*1\.3\.7.*next unchanged/);
    assert.ok(summaries[0].includes(new Date(retryAt).toISOString()));

    // Model a failed-job retry after a newer prerelease landed in the same queue.
    time = retryAt;
    const restored = await publishRelease(input(), { previousReceipt: attempt,
      publish: async () => assert.fail("accepted bytes cannot be submitted again") });
    tags.latest = "1.3.7";
    tags.next = "1.3.8-alpha.1";
    await reconcileNextAfterPublish(input(), restored, deps);
    assert.deepEqual(effects, ["read", "read"]);
  }
});

test("verification returns a pending receipt without waiting on a busy runner", async () => {
  const attempt = { ...receipt(), nextCheckAt: 5 * minute };
  const now = () => minute;
  const result = await verifyRelease(input(), attempt, {
    now,
    wait: async () => assert.fail("must release the runner"),
    readRegistry: async () => assert.fail("cache deadline is still in the future"),
  });
  assert.equal(result.status, "verification-pending");
  assert.equal(result.nextCheckAt, 5 * minute);
});

test("stable publication advances next by SemVer and a retry leaves it in place", async () => {
  for (const [next, shouldWrite] of [["1.3.0-prerelease.6", true], ["1.3.7-rc.10", true],
    ["1.3.7", false], ["1.3.7+other", false], ["1.3.8-alpha.1", false], [undefined, false]]) {
    const tags = { latest: "1.3.7", next };
    const writes = [];
    const deps = { readTags: async () => ({ ...tags }), setNext: async (version) => {
      writes.push(version);
      tags.next = version;
    } };
    await reconcileNextAfterPublish(input(), receipt(), deps);
    await reconcileNextAfterPublish(input(), receipt(), deps);
    assert.deepEqual(writes, shouldWrite ? ["1.3.7"] : [], next);
  }
});

test("an older receipt uses the current latest even before the packument cache deadline", async () => {
  const tags = { latest: "1.4.0", next: "1.3.6" };
  const writes = [];
  await reconcileNextAfterPublish(input(), { ...receipt(), nextCheckAt: 5 * minute }, {
    now: () => 0,
    readTags: async () => ({ ...tags }),
    setNext: async (version) => {
      writes.push(version);
      tags.next = version;
    },
  });
  assert.deepEqual(writes, ["1.4.0"], "a retained receipt must use the currently published latest");
});

test("an unconfirmed tag write fails closed after one short recheck", async () => {
  const effects = [];
  let time = 0;
  await assert.rejects(reconcileNextAfterPublish(input(), receipt(), {
    now: () => time,
    readTags: async () => { effects.push("read"); return { latest: "1.3.7", next: "1.3.6" }; },
    setNext: async (version) => { effects.push(version); },
    wait: async (ms) => { time += ms; effects.push(ms); },
  }), /npm next change is not visible/);
  assert.deepEqual(effects, ["read", "1.3.7", "read", 15_000, "read"]);
});

test("late tag confirmation performs more reads without repeating the write", async () => {
  let time = 0;
  const writes = [];
  const reads = [];
  await reconcileNextAfterPublish(input(), receipt(), {
    now: () => time,
    wait: async (ms) => { time += ms; },
    readTags: async () => {
      reads.push(time);
      return { latest: "1.3.7", next: time >= 15_000 ? "1.3.7" : "1.3.6" };
    },
    setNext: async (version) => { writes.push(version); },
  });
  assert.deepEqual(writes, ["1.3.7"]);
  assert.deepEqual(reads, [0, 0, 15_000]);
});

test("channel writes require a tag response that bypassed the edge cache", async () => {
  const tags = { latest: "1.3.7", next: "1.3.6" };
  const response = (headers) => async (url, options) => {
    assert.equal(url, "https://registry.npmjs.org/-/package/pwragent/dist-tags");
    assert.equal(options.headers["cache-control"], "no-cache");
    return new Response(JSON.stringify(tags), { headers });
  };
  assert.deepEqual(await readCurrentPublicTags(response({ "cf-cache-status": "DYNAMIC" })), tags);
  for (const headers of [{}, { "cf-cache-status": "HIT" }, { "cf-cache-status": "DYNAMIC", age: "1" }]) {
    await assert.rejects(reconcileNextAfterPublish(input(), receipt(), { readTags: () => readCurrentPublicTags(response(headers)),
      setNext: async () => assert.fail("cache freshness is unconfirmed") }), /bypass the public edge cache/);
  }
});

test("an ambiguous next write is retried by observing both tags again", async () => {
  const tags = { latest: "1.3.7", next: "1.3.6" };
  const readTags = async () => ({ ...tags });
  await assert.rejects(reconcileNextAfterPublish(input(), receipt(), { readTags, setNext: async (version) => {
    tags.next = version;
    throw new Error("connection closed");
  } }), /connection closed/);
  await reconcileNextAfterPublish(input(), receipt(), { readTags,
    setNext: async () => assert.fail("accepted write must not be sent again") });
});

test("maintenance and uncertain submissions cannot reconcile public next", async () => {
  const branch = "releases/1.3";
  const deps = { readTags: async () => assert.fail("must not read channels"), setNext: async () => assert.fail("must not retag") };
  await reconcileNextAfterPublish(input(), receipt("publish-uncertain"), deps);
  await reconcileNextAfterPublish(input(), { ...receipt("verification-required"), distTag: null }, deps);
  await reconcileNextAfterPublish({ ...input(), source: { ...source, branch } },
    { ...receipt(), branch, distTag: "release-1.3" }, deps);
});

function verifier(documents, startedAt = 0) {
  const reads = [];
  return { reads, deps: {
    now: () => startedAt,
    readRegistry: async () => {
      reads.push(startedAt);
      const next = documents.shift();
      assert.ok(next, "unexpected extra registry read");
      return next.document ? next : { document: next };
    },
  } };
}

function withChannels(latest, next) {
  const document = published();
  document.versions[latest] ??= {};
  document.versions[next] ??= {};
  document["dist-tags"] = { latest, next };
  return document;
}

test("reports stale public next from the same verified registry snapshot", async () => {
  const harness = verifier([withChannels("1.6.27", "1.6.0-prerelease.6")]);
  const result = await verifyRelease(input(), receipt(), harness.deps);
  assert.deepEqual(harness.reads, [0]);
  assert.equal(result.status, "verified-existing");
  assert.deepEqual(result.nextChannelDrift, { latest: "1.6.27", next: "1.6.0-prerelease.6" });
});

test("reports drift only when public latest has strictly greater SemVer precedence", async () => {
  // This ordered sequence is the oracle. Build suffixes do not affect its ranks.
  const ascending = ["1.6.0-alpha.9", "1.6.0-alpha.10", "1.6.0-alpha.10.a", "1.6.0-alpha.9007199254740992",
    "1.6.0-alpha.9007199254740993", "1.6.0-alpha.beta", "1.6.0-beta", "1.6.0-rc.1", "1.6.0", "1.6.27",
    "1.7.0-prerelease.1", "2.0.0-alpha.1"];
  for (const [latestRank, version] of ascending.entries()) {
    for (const [nextRank, next] of ascending.entries()) {
      const latest = `${version}+release.build`;
      const harness = verifier([withChannels(latest, next)]);
      const result = await verifyRelease(input(), receipt(), harness.deps);
      assert.deepEqual(result.nextChannelDrift, latestRank > nextRank ? { latest, next } : undefined, `${latest} vs ${next}`);
    }
  }
});

test("maintenance recovery reports global drift without using the maintenance version as the target", async () => {
  const branch = "releases/1.3";
  const request = { ...input(), source: { ...source, branch } };
  const document = withChannels("1.6.27", "1.6.0-prerelease.6");
  document["dist-tags"]["release-1.3"] = "1.3.7";
  const submission = await publishRelease(request, { now: () => 0,
    readRegistry: async () => ({ document }), publish: async () => assert.fail("must not republish on recovery") });
  assert.equal(submission.distTag, "release-1.3");
  const recovered = await verifyRelease(request, submission, verifier([document]).deps);
  assert.equal(recovered.distTag, "release-1.3");
  assert.deepEqual(recovered.nextChannelDrift, { latest: "1.6.27", next: "1.6.0-prerelease.6" });

  const fresh = withChannels("1.6.27", "1.7.0-alpha.1");
  fresh["dist-tags"]["release-1.3"] = "1.3.7";
  const rechecked = await verifyRelease(request, submission, verifier([fresh]).deps);
  assert.equal(rechecked.distTag, "release-1.3");
  assert.equal(rechecked.nextChannelDrift, undefined);
});

test("omits drift if next is missing, unresolved or invalid, or publication is unverified", async () => {
  const missing = published();
  const unresolved = published();
  unresolved["dist-tags"].next = "1.6.0-prerelease.6";
  const invalid = withChannels("1.6.27", "1.6.0-prerelease.06");
  const unverified = withChannels("1.6.27", "1.6.0-prerelease.6");
  delete unverified.versions["1.3.7"];
  for (const document of [missing, unresolved, invalid, unverified]) {
    const result = await verifyRelease(input(), receipt(), verifier([document]).deps);
    assert.equal(result.nextChannelDrift, undefined);
  }
});

test("verification reads only at or after all retained deadlines", async () => {
  for (const status of ["accepted", "publish-uncertain", "verification-required"]) {
    for (const elapsed of [0, 1, 29, 30, 31, 90]) {
      for (const savedDeadline of [0, 25, 30, 37]) {
        const startedAt = elapsed * minute;
        const attempt = { ...receipt(status), nextCheckAt: 5 * minute };
        const previousVerification = { ...attempt, status: "verification-pending", nextCheckAt: savedDeadline * minute };
        const nextCheckAt = Math.max(attempt.nextCheckAt, previousVerification.nextCheckAt);
        const due = startedAt >= nextCheckAt;
        const harness = verifier(due ? [published()] : [], startedAt);
        const result = await verifyRelease(input(), attempt, { ...harness.deps, previousVerification });
        assert.deepEqual(harness.reads, due ? [startedAt] : [],
          JSON.stringify({ status, elapsed, savedDeadline }));
        assert.equal(result.status, due ? "verified-existing" : "verification-pending");
        if (!due) assert.equal(result.nextCheckAt, nextCheckAt);
        assert.equal(result.publicationStatus, status);
      }
    }
  }
});

test("a stale first read persists its deadline and a fresh runner resumes when due", async () => {
  const first = verifier([{ document: registry(), retryAfterMs: 60 * minute }]);
  const pending = await verifyRelease(input(), receipt(), first.deps);
  assert.deepEqual(first.reads, [0]);
  assert.equal(pending.status, "verification-pending");
  assert.equal(pending.publicationStatus, "accepted");
  assert.equal(pending.integrity, integrity);
  assert.equal(pending.nextCheckAt, 60 * minute + 1000);

  const early = verifier([], 31 * minute);
  assert.deepEqual(await verifyRelease(input(), receipt(), { ...early.deps, previousVerification: pending }), pending);
  assert.deepEqual(early.reads, []);

  const due = verifier([published()], pending.nextCheckAt);
  const result = await verifyRelease(input(), receipt(), { ...due.deps, previousVerification: pending });
  assert.equal(result.status, "verified-existing");
  assert.equal(result.publicationStatus, "accepted");
  assert.equal(result.verifiedAt, pending.nextCheckAt);
});

test("pre-submit cache hints survive acceptance and can postpone the first verification", async () => {
  let time = 0;
  const accepted = await publishRelease(input(), {
    now: () => time,
    readRegistry: async () => ({ document: registry(), retryAfterMs: 70 * minute }),
    publish: async () => { time = minute; },
  });
  const harness = verifier([], time);
  const pending = await verifyRelease(input(), accepted, harness.deps);
  assert.equal(pending.nextCheckAt, 70 * minute + 1000);
  assert.equal(pending.publicationStatus, "accepted");
  assert.deepEqual(harness.reads, []);
});

test("registry cache lifetime and Retry-After are independent lower bounds", () => {
  const headers = (values) => new Headers(values);
  assert.equal(registryRetryDelay(headers({ "cache-control": "public, max-age=300", age: "100" })), 200_000);
  assert.equal(registryRetryDelay(headers({ "cache-control": "max-age=60, s-maxage=900", age: "100" })), 800_000);
  assert.equal(registryRetryDelay(headers({ "cache-control": "max-age=60", age: "100", "retry-after": "120" })), 120_000);
  assert.equal(registryRetryDelay(headers({ "retry-after": "Thu, 01 Jan 1970 00:10:00 GMT" }), 0), 10 * minute);
  assert.equal(registryRetryDelay(headers({ "retry-after": "invalid" })), 0);
});

test("missing metadata stays pending across runs until provenance and channel become visible", async () => {
  const noProvenance = published();
  delete noProvenance.versions["1.3.7"].dist.attestations;
  const oldChannel = published();
  oldChannel["dist-tags"].latest = "0.0.0";
  let pending;
  let startedAt = 0;
  const attempt = receipt();
  for (const document of [registry(), noProvenance, oldChannel]) {
    const harness = verifier([document], startedAt);
    pending = await verifyRelease(input(), attempt, { ...harness.deps, previousVerification: pending });
    assert.equal(pending.status, "verification-pending");
    assert.deepEqual(harness.reads, [startedAt]);
    assert.equal(pending.nextCheckAt, harness.reads[0] + 20 * minute);
    assert.equal(pending.publicationStatus, "accepted");
    startedAt = pending.nextCheckAt;
  }
  const harness = verifier([published()], startedAt);
  assert.equal((await verifyRelease(input(), attempt, { ...harness.deps, previousVerification: pending })).status, "verified-existing");
});

test("verification fails immediately for conflicting bytes/source, invalid owner or invalid provenance", async () => {
  for (const [change, error] of [
    [(doc) => { doc.versions["1.3.7"].dist.integrity = "wrong"; }, /different bytes/],
    [(doc) => { doc.versions["1.3.7"].pwragentRelease.commit = "b".repeat(40); }, /different source metadata/],
    [(doc) => { doc.maintainers = []; }, /Expected npm owner/],
    [(doc) => { doc.versions["1.3.7"].dist.attestations.provenance.predicateType = "invalid"; }, /missing provenance/],
  ]) {
    const document = published();
    change(document);
    const harness = verifier([document]);
    await assert.rejects(verifyRelease(input(), receipt(), harness.deps), error);
    assert.deepEqual(harness.reads, [0]);
  }
});

test("uncertain or authentication failure records intent and fails, while recovery never republishes", async () => {
  for (const message of ["socket closed after PUT", "npm E401 unauthorized", "npm E403 forbidden"]) {
    let saved;
    await assert.rejects(publishRelease(input(), {
      now: () => 0,
      readRegistry: async () => ({ document: registry() }),
      recordReceipt: (value) => { saved = structuredClone(value); },
      publish: async () => {
        assert.equal(saved.status, "publish-uncertain", "intent must be retained before invoking npm");
        throw new Error(message);
      },
    }), (error) => error.cause.message === message && /uncertain/.test(error.message));
    const recovered = await publishRelease(input(), { previousReceipt: saved,
      readRegistry: async () => assert.fail("recovery must defer reads"),
      publish: async () => assert.fail("recovery must not republish") });
    const stale = verifier([registry()]);
    assert.equal((await verifyRelease(input(), recovered, stale.deps)).status, "verification-pending");
    const visible = verifier([published()]);
    assert.equal((await verifyRelease(input(), recovered, visible.deps)).status, "verified-existing");
  }
});

test("unproven tag retries and dispatches stay read-only even when they lose the receipt", async () => {
  let writes = 0;
  let reads = 0;
  let saved;
  const deps = {
    now: () => 0,
    readRegistry: async () => { reads++; return { document: registry() }; },
    publish: async () => { writes++; },
    recordReceipt: (value) => { saved = structuredClone(value); },
  };
  const original = await publishRelease(input(), { ...deps, resume: requiresReadOnlyRecovery("push", "1") });
  assert.equal(original.status, "accepted");
  for (const event of ["push", "workflow_dispatch"]) {
    for (const attempt of [undefined, "1", "2", "3"]) {
      if (event === "push" && attempt === "1") continue;
      for (const previousReceipt of [original, undefined]) {
        const recovered = await publishRelease(input(), { ...deps, previousReceipt,
          resume: requiresReadOnlyRecovery(event, attempt, event !== "push" || attempt === undefined) });
        assert.equal(saved.status, previousReceipt ? "accepted" : "verification-required");
        const harness = verifier([published()]);
        assert.equal((await verifyRelease(input(), recovered, harness.deps)).status, "verified-existing");
      }
    }
  }
  assert.equal(writes, 1);
  assert.equal(reads, 1);
});

const npmJob = (id, conclusion = "skipped") => ({
  id, name: "Submit matching Outpost to npm", status: "completed", conclusion, steps: [],
});
const jobPages = (...jobs) => jobs.map((job) => ({ total_count: jobs.length, jobs: [job] }));

test("a protected tag push can submit on the first eligible attempt regardless of upstream skips", async () => {
  // Model a release that gets through desktop publication after zero or more
  // skipped submission jobs. Once npm is called, a missing receipt cannot
  // turn the next run into a first submission.
  for (let skips = 0; skips <= 6; skips++) {
    let writes = 0;
    const deps = {
      now: () => 0,
      readRegistry: async () => ({ document: registry() }),
      publish: async () => { writes++; },
    };
    const attempt = skips + 1;
    const skipped = (number) => jobPages({ id: number * 2, name: "Build desktop" }, npmJob(number * 2 + 1));
    const proof = skips > 0 && priorNpmSubmissionsSkipped(String(attempt), skipped);
    const result = await publishRelease(input(), { ...deps,
      resume: requiresReadOnlyRecovery("push", String(attempt), proof) });
    assert.equal(result.status, "accepted", `first eligible attempt ${attempt}`);
    const afterSubmission = priorNpmSubmissionsSkipped(String(attempt + 1), (number) =>
      number < attempt ? skipped(number) : jobPages(npmJob(number * 2 + 1, "success")));
    for (const previousReceipt of [undefined, result]) {
      const recovered = await publishRelease(input(), { ...deps, previousReceipt,
        resume: requiresReadOnlyRecovery("push", String(attempt + 1), afterSubmission) });
      assert.equal(recovered.status, previousReceipt ? "accepted" : "verification-required");
    }
    assert.equal(writes, 1);
  }
});

test("missing, incomplete, or ambiguous history cannot prove that all submission jobs were skipped", () => {
  const skipped = npmJob(1);
  const incompleteHistories = [
    [], jobPages({ id: 1, name: "Build desktop" }), jobPages(skipped, npmJob(2)),
    jobPages(skipped, { ...skipped, name: "Build desktop" }),
    [{ total_count: 2, jobs: [skipped] }], jobPages({ ...skipped, status: "queued" }),
    jobPages({ ...skipped, steps: undefined }), jobPages({ ...skipped, steps: [{ conclusion: "success" }] }),
    ...["failure", "cancelled", "timed_out", "success", null].map((conclusion) => jobPages(npmJob(1, conclusion))),
  ];
  for (const pages of incompleteHistories) {
    // A later skipped attempt does not erase an earlier possible publication.
    assert.equal(priorNpmSubmissionsSkipped("3", (attempt) => attempt === 1 ? pages : jobPages(npmJob(3))), false);
  }
  assert.throws(() => priorNpmSubmissionsSkipped("2", () => { throw new Error("Actions API unavailable"); }),
    /Actions API unavailable/);
});

test("receipt identity and channel must match the protected source and tested bytes", async () => {
  for (const change of [{ integrity: "wrong" }, { commit: "b".repeat(40) }, { version: "1.3.8" },
    { tag: "v1.3.8" }, { branch: "releases/1.3" }, { distTag: "release-1.3" }, { status: "published" }]) {
    const previousReceipt = { ...receipt(), ...change };
    await assert.rejects(publishRelease(input(), { previousReceipt,
      publish: async () => assert.fail("invalid receipt published") }));
    await assert.rejects(verifyRelease(input(), previousReceipt, verifier([]).deps));
  }
});

test("registry unavailability fails closed before publishing or during verification", async () => {
  await assert.rejects(publishRelease(input(), { readRegistry: async () => { throw new Error("registry unavailable"); },
    publish: async () => assert.fail("must fail closed") }), /registry unavailable/);
  await assert.rejects(verifyRelease(input(), receipt(), { now: () => 30 * minute,
    readRegistry: async () => { throw new Error("registry unavailable"); } }), /registry unavailable/);
});

test("verification-only occupied-version recovery preserves later and maintenance channels", async () => {
  const later = published();
  later.versions["1.3.8"] = {};
  later["dist-tags"].latest = "1.3.8";
  assert.equal((await verifyRelease(input(), receipt(), verifier([later]).deps)).distTag, "latest");
  const request = input();
  request.source = { ...source, branch: "releases/1.3" };
  const maintenance = published();
  maintenance.versions["1.4.0"] = {};
  maintenance["dist-tags"] = { latest: "1.4.0", "release-1.3": "1.3.7" };
  const attempt = { ...receipt(), branch: "releases/1.3", distTag: "release-1.3" };
  assert.equal((await verifyRelease(request, attempt, verifier([maintenance]).deps)).distTag, "release-1.3");
  assert.equal((await verifyRelease(request, { ...attempt, distTag: null }, verifier([maintenance]).deps)).distTag, "release-1.3");
});


test("cache observations log only allowlisted public headers and the delay used by the verifier", () => {
  for (const phase of ["package-validation", "submission-preflight", "verification"]) {
    for (const age of [0, 60, 301]) {
      const response = { status: 200, headers: new Headers({
        age: String(age), "cache-control": "max-age=300", "retry-after": "60",
        "set-cookie": "secret", authorization: "private",
      }) };
      assert.deepEqual(registryCacheObservation(response, phase, 0), {
        phase, observedAt: 0, status: 200, cacheHeaders: { age: String(age), "cache-control": "max-age=300", "retry-after": "60" },
        retryAfterMs: Math.max(300 - age, 60) * 1000,
      });
    }
  }
});
