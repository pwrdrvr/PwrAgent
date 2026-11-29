import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const [data, plan] = process.argv.slice(2);
const read = (file) => JSON.parse(readFileSync(path.join(data, file), "utf8"));
const tests = (file) => {
  const report = read(file);
  assert(report.complete && report.shutdownComplete && !report.unhandledErrors, file);
  return report.suites.flatMap(({ file, tests }) => tests.map(({ name, state, mode }) => [
    file.replaceAll("\\", "/").split("/apps/desktop/").at(-1), name, state, mode,
  ])).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
};

function testSummary(entries) {
  return {
    count: entries.length,
    states: Object.fromEntries([...new Set(entries.map((test) => test[2]))].map((state) =>
      [state, entries.filter((test) => test[2] === state).length])),
    digest: createHash("sha256").update(JSON.stringify(entries)).digest("hex"),
  };
}

if (plan === "lane") {
  console.log("Native inventory " + JSON.stringify(testSummary(tests("first.json"))));
  process.exit(0);
}

const clean = tests("clean.json");
const instrumented = tests("profile.json");
assert.deepEqual(instrumented, clean);
const records = readdirSync(data).filter((file) => /^node-\d+\.json$/.test(file)).map(read);
const launches = {};
const directGitCommands = {};
const spans = {};
const exclusiveMs = {};
const phases = ["seed", "fixture", "setup", "cleanup", "operation"];

for (const record of records) {
  for (const [target, source] of [[launches, record.launches], [directGitCommands, record.gitCommands ?? {}]]) {
    for (const [phase, values] of Object.entries(source)) {
      target[phase] ??= {};
      for (const [key, count] of Object.entries(values)) {
        target[phase][key] = (target[phase][key] ?? 0) + count;
      }
    }
  }
  for (const { phase, label, start, end } of record.spans) {
    const key = phase + "." + label;
    spans[key] ??= { count: 0, elapsedMs: 0 };
    spans[key].count++;
    spans[key].elapsedMs += end - start;
  }
  const boundaries = [...new Set(record.spans.flatMap(({ start, end }) => [start, end]))].sort((a, b) => a - b);
  for (let i = 1; i < boundaries.length; i++) {
    const start = boundaries[i - 1];
    const phase = phases.find((phase) => record.spans.some((s) => s.phase === phase
      && s.start <= start && s.end >= boundaries[i]));
    if (phase) exclusiveMs[phase] = (exclusiveMs[phase] ?? 0) + boundaries[i] - start;
  }
}
const commandCounts = {};
const executables = new Map();
const exits = new Map();
let gitStarts = 0;
for (const line of readFileSync(path.join(data, "git.trace"), "utf8").split(/\r?\n/).filter(Boolean)) {
  const entry = JSON.parse(line);
  if (entry.event === "start") gitStarts++;
  if (entry.event === "cmd_name") {
    executables.set(entry.sid, entry.name);
    commandCounts[entry.name] = (commandCounts[entry.name] ?? 0) + 1;
  }
  if (entry.event === "exit" && Number.isFinite(entry.t_abs)) exits.set(entry.sid, entry.t_abs * 1000);
}
const gitCommandWallMs = {};
for (const [sid, duration] of exits) {
  const name = executables.get(sid) ?? "unknown";
  gitCommandWallMs[name] = (gitCommandWallMs[name] ?? 0) + duration;
}
assert(gitStarts > 0 && records.length > 0 && exclusiveMs.fixture > 0 && exclusiveMs.operation > 0);
const kernel = existsSync(path.join(data, "os-launches.json")) ? read("os-launches.json") : null;
const report = { kernel, inventory: testSummary(clean), gitStarts, commandCounts, gitExitEvents: exits.size, gitCommandWallMs, nodeProcesses: records.length,
  nodeChildLaunches: launches, directGitCommands, exclusivePhaseMs: exclusiveMs, observedCalls: spans };
writeFileSync(path.join(data, "report.json"), JSON.stringify(report, null, 2));
console.log("Windows profile " + JSON.stringify({ ...report, observedCalls: undefined, gitCommandWallMs: undefined, directGitCommands: undefined }));
