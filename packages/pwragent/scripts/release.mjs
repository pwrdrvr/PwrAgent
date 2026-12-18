import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const registry = "https://registry.npmjs.org";
const nativeRuntimeDependencies = { "better-sqlite3": "13.0.3", "node-pty": "1.2.0-beta.19", "@napi-rs/canvas": "1.2.1", "electron-log": "5.4.4", "pdfjs-dist": "6.5.438" };

export function releaseMetadata(pkg, { tag, desktopVersion } = {}) {
  assert.equal(pkg.name, "pwragent");
  assert.equal(pkg.private, false);
  assert.equal(pkg.license, "MIT");
  assert.equal(pkg.engines.node, ">=24.0.0", "The Node owner host requires Node 24 or newer");
  assert.equal(pkg.bin.pwragent, "bin/pwragent.js");
  assert.equal(pkg.repository.url, "git+https://github.com/pwrdrvr/PwrAgent.git");
  assert.equal(pkg.repository.directory, "packages/pwragent");
  assert.equal(pkg.publishConfig.registry, registry);
  assert.equal(pkg.publishConfig.access, "public");
  assert.match(pkg.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc|prerelease)\.(0|[1-9]\d*))?$/);
  assert.ok(!pkg.version.startsWith("0.0.0"), "The placeholder version cannot be released");
  const distTag = pkg.version.includes("-") ? "next" : "latest";
  assert.equal(pkg.publishConfig.tag, distTag, "publishConfig.tag must match the version channel");
  // Owner JavaScript and Git resources are bundled. Native packages install
  // for the target platform rather than copying the build host's binaries.
  assert.deepEqual(pkg.dependencies, nativeRuntimeDependencies, "Runtime dependencies must match the reviewed Node host dependency set");
  assert.equal(pkg.bundleDependencies, undefined, "Do not ship build-host native binaries in a cross-platform npm package");
  for (const field of ["optionalDependencies", "peerDependencies"]) {
    assert.equal(Object.keys(pkg[field] || {}).length, 0, "Unexpected runtime dependency surface");
  }
  if (tag !== undefined) assert.equal(tag, `v${pkg.version}`, "Desktop tag must match package version");
  if (desktopVersion !== undefined) assert.equal(pkg.version, desktopVersion, "Outpost must match the exact desktop version; run pnpm release:prepare");
  return { version: pkg.version, distTag };
}

function parseSemVer(version) {
  if (typeof version !== "string") return undefined;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match) return undefined;
  const prerelease = match[4]?.split(".") ?? [];
  if (prerelease.some((id) => /^0\d+$/.test(id))) return undefined;
  return { core: match.slice(1, 4).map(BigInt), prerelease };
}

function compareSemVer(left, right) {
  for (let i = 0; i < left.core.length; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] > right.core[i] ? 1 : -1;
  }
  const a = left.prerelease;
  const b = right.prerelease;
  if (!a.length || !b.length) return b.length - a.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    const aNumeric = /^\d+$/.test(a[i]);
    const bNumeric = /^\d+$/.test(b[i]);
    if (aNumeric && bNumeric) return BigInt(a[i]) > BigInt(b[i]) ? 1 : -1;
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a[i] > b[i] ? 1 : -1;
  }
  return a.length - b.length;
}

export function compareVersions(a, b) {
  const left = parseSemVer(a);
  const right = parseSemVer(b);
  assert.ok(left && right, `Unsupported registry version ${left ? b : a}; review the release policy`);
  return compareSemVer(left, right);
}

export function observeNextChannelDrift(document) {
  const { latest, next } = document["dist-tags"];
  const stable = parseSemVer(latest);
  const preview = parseSemVer(next);
  if (stable && preview && Object.hasOwn(document.versions, next) && compareSemVer(stable, preview) > 0) {
    return { latest, next };
  }
}

export function checkRegistry(metadata, document, expected, { verification = false } = {}) {
  assert.equal(document.name, "pwragent");
  assert.ok(document.maintainers?.some((owner) => owner.name === "huntharo"), "Expected npm owner huntharo; operator must resolve ownership");
  assert.ok(document.versions && typeof document.versions === "object", "Registry versions missing");
  const latest = document["dist-tags"]?.latest;
  assert.ok(latest && Object.hasOwn(document.versions, latest), "Registry latest version missing");
  const existing = document.versions[metadata.version];
  const pending = { status: "verification-pending", distTag: expected?.distTag ?? metadata.distTag };
  // A read after an attempted write cannot establish absence. Still reject
  // conflicting immutable identity and ownership before allowing any delay.
  if (verification && !existing) return pending;
  if (existing) {
    assert.ok(expected, "This immutable npm version is already published");
    assert.equal(existing.dist?.integrity, expected.integrity, "Occupied npm version has different bytes; restore the original tested artifact or cut a new desktop version");
    assert.deepEqual(existing.pwragentRelease, expected.source, "Occupied npm version has different source metadata");
    const predicateType = existing.dist?.attestations?.provenance?.predicateType;
    if (verification && !predicateType) return pending;
    assert.equal(predicateType, "https://slsa.dev/provenance/v1",
      "Published npm version is missing provenance; inspect npm before retrying");
  }
  if (verification && expected?.distTag) {
    const current = document["dist-tags"]?.[expected.distTag];
    if (!current || !Object.hasOwn(document.versions, current) || compareVersions(current, metadata.version) < 0) return pending;
    return { status: "verified-existing", distTag: expected.distTag };
  }
  let distTag = metadata.distTag;
  const train = metadata.version.split(".").slice(0, 2).join(".");
  const globalCurrent = document["dist-tags"]?.[distTag];
  // Maintenance trains must still ship, without rolling back a newer global
  // channel. Only a source validated against its matching maintenance branch
  // can use this channel; old commits on main cannot bypass rollback guards.
  if (!existing && expected?.branch === `releases/${train}`
      && [latest, globalCurrent].filter(Boolean).some((version) =>
        compareVersions(metadata.version, version) < 0 && !version.startsWith(`${train}.`))) {
    distTag = `release-${train}${metadata.distTag === "next" ? "-next" : ""}`;
  }
  const current = document["dist-tags"]?.[distTag];
  if (current) assert.ok(Object.hasOwn(document.versions, current), "Registry channel points to a missing version");
  if (existing) {
    const maintenanceTag = `release-${train}${metadata.distTag === "next" ? "-next" : ""}`;
    const maintenanceCurrent = document["dist-tags"]?.[maintenanceTag];
    if (expected.branch === `releases/${train}` && maintenanceCurrent && Object.hasOwn(document.versions, maintenanceCurrent)
        && compareVersions(maintenanceCurrent, metadata.version) >= 0) {
      return { status: "verified-existing", distTag: maintenanceTag };
    }
    if (verification && (!current || !Object.hasOwn(document.versions, current) || compareVersions(current, metadata.version) < 0)) return pending;
    assert.ok(current && Object.hasOwn(document.versions, current), "Published version has no valid channel; operator must reconcile npm channel state");
    assert.ok(compareVersions(current, metadata.version) >= 0, "Published version's npm channel was not advanced; operator must reconcile it");
    return { status: "verified-existing", distTag };
  }
  if (distTag === metadata.distTag) assert.ok(compareVersions(metadata.version, latest) > 0, "Release must advance the current latest version");
  if (current) assert.ok(compareVersions(metadata.version, current) > 0, "Release must advance its npm channel");
  return { status: "unpublished", distTag };
}

export function registryRetryDelay(headers, now = Date.now()) {
  const control = headers.get("cache-control") || "";
  const maxAge = /(?:^|,)\s*s-maxage=(\d+)/i.exec(control) || /(?:^|,)\s*max-age=(\d+)/i.exec(control);
  const age = Number(headers.get("age")) || 0;
  const cacheDelay = maxAge ? Math.max(0, Number(maxAge[1]) - age) * 1000 : 0;
  const retry = headers.get("retry-after");
  const retryDelay = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - now) || 0;
  return Math.max(cacheDelay, retryDelay);
}

export function registryCacheObservation(response, phase, observedAt) {
  const cacheHeaders = Object.fromEntries(["age", "cache-control", "retry-after"].flatMap((name) => {
    const value = response.headers.get(name);
    return value === null ? [] : [[name, value.slice(0, 256)]];
  }));
  return { phase, observedAt, status: response.status, cacheHeaders, retryAfterMs: registryRetryDelay(response.headers, observedAt) };
}

export async function readPublicRegistrySnapshot(phase) {
  const response = await fetch(`${registry}/pwragent`, { signal: AbortSignal.timeout(30000) });
  const observation = registryCacheObservation(response, phase, Date.now());
  console.log(`npm registry cache observation ${JSON.stringify(observation)}`);
  assert.equal(response.status, 200, "npm ownership/version lookup failed; do not assume an absent package");
  return { document: await response.json(), retryAfterMs: observation.retryAfterMs };
}

export async function readCurrentPublicTags(fetchTags = fetch) {
  const response = await fetchTags(`${registry}/-/package/pwragent/dist-tags`, {
    headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200, "Cannot read current npm tags");
  const cacheStatus = response.headers.get("cf-cache-status");
  assert.ok((cacheStatus === "DYNAMIC" || cacheStatus === "BYPASS")
    && Number(response.headers.get("age")) === 0 && !response.headers.has("warning"),
  "npm tag read was not confirmed to bypass the public edge cache; retry without changing next");
  return response.json();
}

export async function checkPublicRegistry(metadata, expected) {
  const { document } = await readPublicRegistrySnapshot("package-validation");
  return checkRegistry(metadata, document, expected);
}

export function checkEnvironment(environment, policies) {
  assert.equal(environment.name, "npm-pwragent");
  assert.ok(environment.protection_rules?.some((rule) => rule.type === "required_reviewers" && rule.reviewers?.length > 0),
    "npm-pwragent must require reviewer approval before publishing");
  assert.equal(environment.deployment_branch_policy?.custom_branch_policies, true,
    "npm-pwragent must restrict deployment branches");
  assert.equal(policies.total_count ?? policies.branch_policies?.length, 1, "npm-pwragent must have exactly one deployment rule");
  assert.equal(environment.can_admins_bypass, false, "npm-pwragent must disable administrator bypass");
  assert.deepEqual(policies.branch_policies?.map(({ name, type }) => ({ name, type })), [{ name: "v*", type: "tag" }],
    "Operator migration required: npm-pwragent must allow only the v* tag rule, not main; see docs/headless-npm-release.md");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const desktop = JSON.parse(readFileSync(new URL("../../../apps/desktop/package.json", import.meta.url), "utf8"));
  const metadata = releaseMetadata(pkg, { tag: process.env.RELEASE_TAG, desktopVersion: desktop.version });
  console.log(JSON.stringify(metadata));
}
