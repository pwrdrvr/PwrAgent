#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputPath = join(repoRoot, "THIRD_PARTY_LICENSES");
/**
 * The pnpm selector naming every workspace project the desktop app ships.
 *
 * The trailing `...` is load-bearing. A bare `@pwragent/desktop` selects that
 * one project, so `pnpm licenses list` reports only the dependencies declared
 * in apps/desktop/package.json — and every dependency reached THROUGH a
 * workspace package is invisible. That is not a corner: @pwragent/desktop
 * depends on eight workspace packages, and the whole npm tree beneath the six
 * messaging providers (discord.js, grammy, @slack/*, @line/bot-sdk,
 * @mattermost/client, @larksuiteoapi/node-sdk and their transitive deps) ships
 * in the packaged application. Before the `...`, 69 shipped packages were
 * absent from this notice and, because check-third-party-license-allowlist.mjs
 * reads the same selector, never gated either.
 *
 * `...` selects the project plus its dependency projects. Combined with
 * `--prod` it yields the same set as pnpm's `--filter-prod`, because no
 * workspace package is a devDependency of another; the two were compared when
 * this was widened. Keep the suffix when editing this string.
 */
export const NOTICE_PNPM_FILTER = "@pwragent/desktop...";
const PLATFORM_VARIANT_SUFFIX = /-(?:android|darwin|freebsd|linux|openbsd|sunos|win32)(?:-|$)/;

/**
 * The two `pnpm licenses list` invocations the notice is built from.
 *
 * Exported so `check-third-party-license-allowlist.mjs` reads the same trees
 * this file transcribes. A gate that queried a different surface than the
 * generator would report a pass for records the notice never contained.
 */
export const NOTICE_PNPM_ARGS = {
  production: ["--prod"],
  all: [],
};

/**
 * devDependencies the notice covers anyway, because they ship.
 *
 * Electron is a devDependency of @pwragent/desktop, so `--prod` never reports
 * it, yet it is the largest single component of the packaged application. The
 * notice merges it in from the `all` report; the allowlist gate imports this
 * same set so the two cannot drift. A name disclosed here but missing from the
 * gate's input would be a shipped component with an unchecked license.
 */
export const NOTICE_DEV_DEPENDENCIES = new Set(["electron"]);

function runPnpmJson(args) {
  const result = spawnSync(
    "pnpm",
    args,
    {
      cwd: repoRoot,
      encoding: "utf8",
      // The full dependency tree is about 1 MB of JSON, and each record
      // repeats the checkout path. The 1 MiB default failed with ENOBUFS
      // in a checkout with a 63-character path.
      maxBuffer: 64 * 1024 * 1024,
      // Windows resolves `pnpm` via the pnpm.cmd shim, which spawnSync only
      // finds through a shell. Without this, spawn fails with ENOENT and
      // result.status/stderr are null (crashing the undefined-stderr write).
      shell: process.platform === "win32",
    },
  );
  if (result.error) {
    process.stderr.write(`failed to run pnpm ${args[0]}: ${result.error.message}\n`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.stderr.write(result.stderr ?? `pnpm ${args[0]} failed\n`);
    process.exit(result.status ?? 1);
  }
  return JSON.parse(result.stdout);
}

export function runPnpmLicenses(args) {
  const report = runPnpmJson(["licenses", "list", "--json", "--filter", NOTICE_PNPM_FILTER, ...args]);
  // pnpm 12's license report omits installed peers. Its dependency tree still
  // includes them; merge those manifests into the same report used by the
  // notice generator and the allowlist gate.
  const projects = runPnpmJson(["list", "--json", "--depth", "Infinity", "--filter", NOTICE_PNPM_FILTER, ...args]);
  return supplementLicenseReport(report, projects);
}

export function supplementLicenseReport(report, projects) {
  const known = new Set(flattenLicenseReport(report).map(stableRecordKey));
  const workspacePaths = new Set(projects.map((project) => realpathSync(project.path)));
  const visited = new Set();
  function visit(entry, optional = false) {
    if (!entry.path || visited.has(entry.path)) return;
    const manifestPath = join(entry.path, "package.json");
    // pnpm list includes optional packages for other platforms even when their
    // files are absent. The existing platform-variant expansion covers those.
    if (optional && !existsSync(manifestPath)) return;
    const packagePath = realpathSync(entry.path);
    if (visited.has(packagePath)) return;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    visited.add(packagePath);
    if (!workspacePaths.has(packagePath)) {
      const key = `${manifest.name}@${manifest.version}`;
      if (!known.has(key)) {
        known.add(key);
        const license = typeof manifest.license === "string" ? manifest.license : "Unknown";
        const entries = report[license] ??= [];
        entries.push({
          name: manifest.name,
          versions: [manifest.version],
          paths: [packagePath],
          homepage: manifest.homepage,
          author: manifest.author,
          description: manifest.description,
        });
      }
    }
    // Unsaved dependencies can be left over from an earlier install. They are
    // absent from the selected dependency graph and must not enter the notice.
    for (const field of ["dependencies", "optionalDependencies", "devDependencies"]) {
      for (const [name, dependency] of Object.entries(entry[field] ?? {})) {
        visit(dependency, field === "optionalDependencies" || Object.hasOwn(manifest.optionalDependencies ?? {}, name));
      }
    }
    // Some optional peers (such as TypeScript under @mattermost/client) appear
    // only as unsaved root links in pnpm list. Follow declared runtime edges
    // through Node's search paths rather than including all unsaved packages.
    const require = createRequire(manifestPath);
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      for (const name of Object.keys(manifest[field] ?? {})) {
        const installedPath = require.resolve.paths(name)?.map((path) => join(path, name))
          .find((path) => existsSync(join(path, "package.json")));
        if (installedPath) visit({ path: installedPath });
      }
    }
  }
  for (const project of projects) visit(project);
  return report;
}

export function flattenLicenseReport(report) {
  const records = [];
  for (const [declaredLicense, entries] of Object.entries(report)) {
    for (const entry of entries) {
      const versions = entry.versions?.length ? entry.versions : [""];
      const paths = entry.paths?.length ? entry.paths : [undefined];
      for (let index = 0; index < versions.length; index += 1) {
        const packagePath = paths[index] ?? paths[0];
        let effectiveLicense = declaredLicense;
        // pnpm reports its pre-patch metadata. Respect the installed manifest
        // when a patch supplies a missing declaration (e.g. khroma's shipped
        // MIT license). The allowlist still evaluates the resulting SPDX id.
        if (declaredLicense === "Unknown" && packagePath) {
          const manifestPath = join(packagePath, "package.json");
          if (existsSync(manifestPath)) {
            const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
            if (manifest.name === entry.name
              && manifest.version === (versions[index] ?? versions[0])
              && typeof manifest.license === "string") {
              effectiveLicense = manifest.license;
            }
          }
        }
        records.push({
          name: entry.name,
          version: versions[index] ?? versions[0] ?? "",
          declaredLicense: effectiveLicense,
          packagePath,
          homepage: entry.homepage,
          author: entry.author,
          description: entry.description,
        });
      }
    }
  }
  return records;
}

export class StaleInstallError extends Error {
  constructor(record, detail) {
    super(
      [
        `Cannot generate THIRD_PARTY_LICENSES for ${stableRecordKey(record)}: ${detail}.`,
        "The installed dependencies are stale or incomplete. Run `pnpm install`, then rerun the license command.",
      ].join("\n"),
    );
    this.name = "StaleInstallError";
  }
}

function readPackageJson(record) {
  if (!record.packagePath) {
    throw new StaleInstallError(
      record,
      "`pnpm licenses` did not report an installed package path",
    );
  }
  if (!existsSync(record.packagePath)) {
    throw new StaleInstallError(
      record,
      `\`pnpm licenses\` reported package path "${record.packagePath}", but that directory does not exist`,
    );
  }
  const packageJsonPath = join(record.packagePath, "package.json");
  if (!existsSync(packageJsonPath)) {
    throw new StaleInstallError(
      record,
      `\`pnpm licenses\` reported package path "${record.packagePath}", but "${packageJsonPath}" does not exist`,
    );
  }
  return JSON.parse(readFileSync(packageJsonPath, "utf8"));
}

function normalizeRepository(repository) {
  const raw =
    typeof repository === "string"
      ? repository
      : repository && typeof repository.url === "string"
        ? repository.url
        : undefined;
  if (!raw) {
    return undefined;
  }
  return raw
    .replace(/^git\+/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/^ssh:\/\/git@github\.com\//, "https://github.com/")
    .replace(/^git@github\.com:/, "https://github.com/")
    .replace(/\.git$/, "");
}

function npmPackageUrl(name) {
  return `https://www.npmjs.com/package/${encodeURIComponent(name).replace(
    "%40",
    "@",
  )}`;
}

function findLicenseFile(packagePath) {
  if (!packagePath || !existsSync(packagePath)) {
    return undefined;
  }
  const candidates = readdirSync(packagePath, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => /^(licen[cs]e|copying|copyright)(?:[.-].*)?$/i.test(name))
    .sort((a, b) => a.localeCompare(b));
  return candidates[0] ? join(packagePath, candidates[0]) : undefined;
}

function formatAuthor(author) {
  if (!author) {
    return undefined;
  }
  if (typeof author === "string") {
    return author;
  }
  if (typeof author.name === "string") {
    return author.name;
  }
  return undefined;
}

function declaredLicenseFallbackText(record, packageJson) {
  if (record.declaredLicense === "MIT") {
    const holder = formatAuthor(packageJson?.author) ?? record.name;
    return `The installed package does not include a separate license file. Its package metadata declares MIT.

MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;
  }

  return [
    `No license text file was found in the installed package for ${stableRecordKey(
      record,
    )}.`,
    `The package declares license: ${record.declaredLicense}.`,
  ].join("\n");
}

function normalizeLicenseText(text) {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

function stableRecordKey(record) {
  return `${record.name}@${record.version}`;
}

export function expandOptionalPlatformVariants(records) {
  const variants = new Map();

  for (const record of records) {
    const packageJson = readPackageJson(record);
    for (const [name, version] of Object.entries(packageJson.optionalDependencies ?? {})) {
      if (
        !name.startsWith(`${record.name}-`)
        || !PLATFORM_VARIANT_SUFFIX.test(name)
        || version !== record.version
      ) {
        continue;
      }

      variants.set(`${name}@${version}`, {
        ...record,
        name,
        version,
      });
    }
  }

  if (variants.size === 0) {
    return records;
  }

  return [
    ...records.filter((record) => !variants.has(stableRecordKey(record))),
    ...variants.values(),
  ];
}

export function enrichRecord(record) {
  const packageJson = readPackageJson(record);
  const licensePath = findLicenseFile(record.packagePath);
  const licenseText = licensePath
    ? normalizeLicenseText(readFileSync(licensePath, "utf8"))
    : declaredLicenseFallbackText(record, packageJson);
  return {
    ...record,
    source:
      normalizeRepository(packageJson?.repository) ??
      packageJson?.homepage ??
      record.homepage ??
      npmPackageUrl(record.name),
    licenseFile: licensePath
      ? relative(record.packagePath, licensePath)
      : "package metadata",
    licenseText,
    licenseTextHash: createHash("sha256").update(licenseText).digest("hex"),
  };
}

/**
 * A bounded description of how the committed notice differs from a fresh one.
 *
 * Reports package-level changes rather than a line diff, because the notice
 * repeats each package in a summary list and again in a license section, so a
 * raw diff of a single added package runs to dozens of lines. Capped so a large
 * drift cannot flood a CI log.
 */
export function describeNoticeDrift(current, generated) {
  const CAP = 20;
  const packageKeys = (text) =>
    new Set(
      text
        .split("\n")
        .map((line) => /^- (\S+@\S+) \| /.exec(line)?.[1])
        .filter((key) => key !== undefined),
    );

  const before = packageKeys(current);
  const after = packageKeys(generated);
  const added = [...after].filter((key) => !before.has(key)).sort();
  const removed = [...before].filter((key) => !after.has(key)).sort();

  const lines = [];
  const report = (label, keys) => {
    if (keys.length === 0) return;
    lines.push(`${label} (${keys.length}): ${keys.slice(0, CAP).join(", ")}`);
    if (keys.length > CAP) {
      lines.push(`  ...and ${keys.length - CAP} more`);
    }
  };
  report("only in the freshly generated notice", added);
  report("only in the committed notice", removed);

  if (lines.length === 0) {
    // Same package set, so the difference is in the license text, the source
    // URL, or the ordering of a section — nothing the package-level view shows.
    const currentLines = current.split("\n");
    const generatedLines = generated.split("\n");
    const index = currentLines.findIndex((line, i) => line !== generatedLines[i]);
    lines.push(
      "the package set is identical; the text differs"
        + (index === -1
          ? " only in length"
          : ` from line ${index + 1}: committed ${JSON.stringify(currentLines[index] ?? "")}`
            + `, generated ${JSON.stringify(generatedLines[index] ?? "")}`),
    );
  }

  return lines;
}

function compareRecords(a, b) {
  return (
    a.name.localeCompare(b.name) ||
    a.version.localeCompare(b.version) ||
    a.declaredLicense.localeCompare(b.declaredLicense)
  );
}

function main() {
  const check = process.argv.includes("--check");
  const productionRecords = flattenLicenseReport(runPnpmLicenses(NOTICE_PNPM_ARGS.production));
  const allRecords = flattenLicenseReport(runPnpmLicenses(NOTICE_PNPM_ARGS.all));
  const recordsByKey = new Map();

  for (const record of productionRecords) {
    recordsByKey.set(stableRecordKey(record), record);
  }

  for (const record of allRecords) {
    if (NOTICE_DEV_DEPENDENCIES.has(record.name)) {
      recordsByKey.set(stableRecordKey(record), record);
    }
  }

  const records = expandOptionalPlatformVariants(Array.from(recordsByKey.values()))
    .sort(compareRecords)
    .map(enrichRecord);

  const recordsByLicense = new Map();
  for (const record of records) {
    const group = recordsByLicense.get(record.declaredLicense) ?? [];
    group.push(record);
    recordsByLicense.set(record.declaredLicense, group);
  }

  const textGroups = new Map();
  for (const record of records) {
    const group = textGroups.get(record.licenseTextHash) ?? {
      declaredLicenses: new Set(),
      records: [],
      text: record.licenseText,
      representative: record,
    };
    group.declaredLicenses.add(record.declaredLicense);
    group.records.push(record);
    textGroups.set(record.licenseTextHash, group);
  }

  const lines = [];
  lines.push("PwrAgent Third-Party Licenses");
  lines.push("==============================");
  lines.push("");
  lines.push("Generated by scripts/generate-third-party-licenses.mjs.");
  lines.push("Do not edit this file manually; run `pnpm licenses:generate`.");
  lines.push("");
  lines.push("Scope");
  lines.push("-----");
  lines.push("");
  lines.push(
    "This notice covers npm production dependencies for @pwragent/desktop and the workspace packages it ships, plus the Electron runtime package.",
  );
  lines.push(
    "Electron includes Chromium and Node.js runtime components. PwrAgent includes Electron's MIT runtime license here; Chromium's generated credits are maintained upstream by Chromium/Electron and are intentionally not appended to this text notice because Electron's generated LICENSES.chromium.html is about 18 MB for the pinned runtime.",
  );
  lines.push(
    "For Chromium runtime credits, see https://source.chromium.org/chromium and Electron's packaged LICENSES.chromium.html in the corresponding Electron release.",
  );
  lines.push(
    "The renderer build emits Geist Sans and Geist Mono webfont assets from @fontsource/geist-sans and @fontsource/geist-mono. Those packages are listed below under OFL-1.1, and their SIL Open Font License text is included in the License Texts section.",
  );
  lines.push(
    "The renderer build also emits the unmodified Symbols Nerd Font Mono asset from Nerd Fonts v3.5.1 (loaded lazily when an integrated terminal opens). Its MIT license and upstream icon-set attributions are included in the Bundled terminal symbol font section below.",
  );
  lines.push(
    "Codex App Server Rust dependency disclosures are maintained by the Codex distribution; PwrAgent invokes a local Codex App Server and does not vendor those Rust crates into this npm notice.",
  );
  lines.push("");
  lines.push("Bundled Git runtime (approved separate-executable license exception)");
  lines.push("------------------------------------------------------------------");
  const customGit = JSON.parse(readFileSync(join(repoRoot, "apps/desktop/custom-git-runtime.json"), "utf8"));
  lines.push(`macOS/Linux: Custom Git ${customGit.version}; exact source https://github.com/huntharo/git/tree/${customGit.source_revision}.`);
  lines.push(`Matching source archives, dependency sources, symbols, build recipes and checksums: https://github.com/huntharo/git/releases/tag/v${customGit.version}.`);
  lines.push("The custom Git payload includes exact SOURCES, build provenance, Git/LFS licenses and Linux dependency notices. Git/LFS remain separate command-line programs; PwrAgent remains MIT licensed.");
  // The Linux payloads ship curl's Mozilla CA bundle at Dugite's path. The
  // repository keeps the payload's own notice and license; the pinned license
  // hash keeps a repin from leaving an older text here.
  const caBundles = [...new Set(Object.values(customGit.assets)
    .filter((asset) => asset.ca_bundle)
    .map((asset) => JSON.stringify(asset.ca_bundle)))].map((ca) => JSON.parse(ca));
  if (caBundles.length > 1) throw new Error("Custom Git platforms pin different CA bundles");
  const [caBundle] = caBundles;
  if (caBundle) {
    const caNotices = join(repoRoot, "apps/desktop/resources/custom-git");
    const license = readFileSync(join(caNotices, "LICENSE.ca-bundle"));
    if (createHash("sha256").update(license).digest("hex") !== caBundle.license_sha256) {
      throw new Error("apps/desktop/resources/custom-git/LICENSE.ca-bundle differs from the pinned custom Git CA license");
    }
    lines.push(
      "",
      `Linux: the custom Git payload installs the Mozilla CA certificate bundle (${caBundle.certificate_count} certificates, dated ${caBundle.date}) at ${caBundle.path}, under ${caBundle.license}. Source: ${caBundle.url}.`,
      "",
      readFileSync(join(caNotices, "NOTICE.ca-bundle"), "utf8").trim(),
      "",
      license.toString("utf8").trim(),
      "",
    );
  }
  lines.push("The following existing Dugite distribution and notices apply to Windows:", "");
  const gitNotices = join(repoRoot, "apps/desktop/resources/embedded-git");
  for (const file of ["SOURCES", "COPYING", "LICENSE.git-lfs", "LICENSE.git-credential-manager", "NOTICE"]) {
    lines.push(readFileSync(join(gitNotices, file), "utf8").trim(), "");
  }
  lines.push("Color theme palettes");
  lines.push("--------------------");
  lines.push("");
  const colorThemeNotices = join(repoRoot, "apps/desktop/resources/color-themes");
  for (const file of ["LICENSE.catppuccin", "LICENSE.solarized"]) {
    lines.push(readFileSync(join(colorThemeNotices, file), "utf8").trim(), "");
  }
  lines.push("Bundled terminal symbol font");
  lines.push("----------------------------");
  lines.push("");
  const nerdFontNotices = join(repoRoot, "apps/desktop/resources/nerd-fonts");
  lines.push(
    readFileSync(join(nerdFontNotices, "LICENSE.symbols-nerd-font-mono"), "utf8").trim(),
    "",
  );
  lines.push("Dependency Summary");
  lines.push("------------------");
  lines.push("");

  for (const [declaredLicense, group] of Array.from(recordsByLicense.entries()).sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    lines.push(`${declaredLicense}`);
    lines.push("~".repeat(declaredLicense.length));
    for (const record of group.sort(compareRecords)) {
      lines.push(`- ${stableRecordKey(record)} | ${record.source}`);
    }
    lines.push("");
  }

  lines.push("License Texts");
  lines.push("-------------");
  lines.push("");

  const sortedTextGroups = Array.from(textGroups.values()).sort((a, b) => {
    const aFirst = a.records.slice().sort(compareRecords)[0];
    const bFirst = b.records.slice().sort(compareRecords)[0];
    return compareRecords(aFirst, bFirst);
  });

  for (const group of sortedTextGroups) {
    const appliesTo = group.records.slice().sort(compareRecords);
    const licenses = Array.from(group.declaredLicenses).sort().join(", ");
    lines.push(`${stableRecordKey(group.representative)} (${licenses})`);
    lines.push("-".repeat(`${stableRecordKey(group.representative)} (${licenses})`.length));
    lines.push("");
    lines.push("Applies to:");
    for (const record of appliesTo) {
      lines.push(`- ${stableRecordKey(record)} (${record.declaredLicense})`);
    }
    lines.push("");
    lines.push(`Representative file: ${stableRecordKey(group.representative)}/${group.representative.licenseFile}`);
    lines.push("");
    lines.push(group.text);
    lines.push("");
  }

  const output = `${lines.join("\n").replace(/[ \t]+$/gm, "").trimEnd()}\n`;

  if (check) {
    const current = existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "";
    if (current !== output) {
      console.error(
        "THIRD_PARTY_LICENSES is out of date. Run `pnpm licenses:generate` and commit the result.",
      );
      // Say what moved. "Out of date" alone sends the reader to regenerate
      // locally and diff by hand, which reproduces neither side when the branch
      // and the machine running the check resolve different dependency
      // versions — a branch that predates a dependency bump on main is the
      // common case, and it looks identical to a stale commit until something
      // names the packages.
      for (const line of describeNoticeDrift(current, output)) {
        console.error(`  ${line}`);
      }
      // `process.exitCode` rather than `process.exit`, which discards queued
      // asynchronous stderr writes. The drift report above runs to 22 lines,
      // and CI captures stderr through a pipe, where writes are async on Linux
      // — exiting here can drop the one thing that makes this failure
      // actionable. Same reason check-third-party-license-allowlist.mjs and
      // check-electron-version-policy.mjs do it.
      process.exitCode = 1;
      return;
    }
    console.log("third-party license notice check passed");
  } else {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, output);
    console.log(`wrote ${relative(repoRoot, outputPath)} (${records.length} packages)`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    if (error instanceof StaleInstallError) {
      console.error(error.message);
      process.exitCode = 1;
    } else {
      throw error;
    }
  }
}
