import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.join(process.env.RUNNER_TEMP, "mcp-relay-report");
const patch = ".github/experiments/mcp-stdio-relay/candidate.patch";
const testRoot = "apps/desktop/src/main/__tests__";
const filenames = ["mcp-ipc-http.test.ts", "codex-agent-tool-ipc.property.test.ts"];
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const runner = {
  model: os.cpus()[0]?.model,
  workers: os.availableParallelism(),
  release: os.release(),
  image: process.env.ImageVersion,
  node: process.version,
  order: process.env.ORDER,
  baselineCommit: "4db4e9e27759375bb19ec6e95227fc9dd84dfe8c",
  experimentCommit: git("rev-parse", "HEAD"),
};
mkdirSync(root, { recursive: true });
if (process.argv[2] === "metadata") {
  writeFileSync(path.join(root, "runner.json"), JSON.stringify(runner));
  console.log(runner);
} else {
  const vitest = path.resolve("node_modules/vitest/vitest.mjs");
  const variants = {
    baseline() {},
    candidate() { git("apply", patch); },
  };
  const order = process.env.ORDER === "baseline-first" ? ["baseline", "candidate"] : ["candidate", "baseline"];
  const results = {};
  try {
    for (const variant of order) {
      variants[variant]();
      try {
        results[variant] = Object.fromEntries(filenames.map((file) => {
          const label = variant + "-" + file;
          const report = path.join(root, label + ".json");
          const log = path.join(root, label + ".log");
          const fd = openSync(log, "w");
          const start = performance.now();
          const result = spawnSync(process.execPath, [vitest, "run", "--config", "vitest.workspace.mts",
            path.join(testRoot, file), "--maxWorkers=2", "--reporter=default", "--reporter=./scripts/ci/vitest-ci-reporter.mjs"], {
            env: { ...process.env, PWRAGENT_CI_TEST_REPORT: report, PWRAGENT_MCP_STDIO_TEST_ARTIFACT:
              variant === "candidate" && process.platform !== "win32" ? process.env.RELAY_ARTIFACT : "" },
            stdio: ["ignore", fd, fd],
          });
          const wallMs = Math.round(performance.now() - start);
          closeSync(fd);
          const output = readFileSync(log, "utf8");
          assert.equal(result.status, 0, output.slice(-4500));
          const inventory = JSON.parse(readFileSync(report, "utf8"));
          assert.ok(inventory.complete && inventory.shutdownComplete && !inventory.unhandledErrors);
          const entries = inventory.suites.flatMap(({ file, tests }) =>
            tests.map(({ name, state, mode }) => [path.relative(process.cwd(), file).replaceAll("\\", "/"), name, state, mode]))
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
          const phases = [...output.matchAll(/\[native-helper-fixtures\] (preparing|ready) (mcpIpc|mcpStdio)/g)]
            .map((match) => [match[1], match[2]]);
          return [file, { wallMs, tests: entries.length, digest: createHash("sha256").update(JSON.stringify(entries)).digest("hex"), phases }];
        }));
      } finally {
        if (variant === "candidate") git("apply", "-R", patch);
      }
      assert.equal(git("status", "--porcelain", "--", ".", ":(exclude).cache"), "");
    }
    for (const file of filenames) assert.equal(results.baseline[file].digest, results.candidate[file].digest);
    if (process.platform !== "win32") {
      git("apply", patch);
      try {
        const helper = "apps/desktop/scripts/mcp-stdio-relay-test-fixture.mjs";
        const prepare = (reason, directory) => {
          const fixture = mkdtempSync(path.join(os.tmpdir(), "pwr-relay-bench-"));
          const output = execFileSync(process.execPath, [helper, "prepare", fixture], {
            env: { ...process.env, PWRAGENT_MCP_STDIO_TEST_ARTIFACT: directory }, encoding: "utf8",
          });
          assert.match(output, new RegExp("fixture: " + reason));
        };
        prepare("artifact", process.env.RELAY_ARTIFACT);
        prepare("source", path.join(root, "absent"));
        const lock = "apps/desktop/native/mcp-stdio-relay/Cargo.lock";
        const original = readFileSync(lock);
        try {
          writeFileSync(lock, Buffer.concat([original, Buffer.from("\\n# cache fingerprint probe\\n".replaceAll("\\n", "\n"))]));
          prepare("source", process.env.RELAY_ARTIFACT);
        } finally {
          writeFileSync(lock, original);
        }
      } finally {
        git("apply", "-R", patch);
      }
    }
  } finally {
    writeFileSync(path.join(root, "results.json"), JSON.stringify({ runner, results }, null, 2));
    console.log(JSON.stringify({ runner, results }, null, 2));
  }
}
