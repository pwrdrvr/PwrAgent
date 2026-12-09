import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const outDir = process.argv[2];
const files = process.argv.slice(3);

if (!outDir || files.length === 0) {
  console.error("Usage: node analyze.mjs <outDir> <report1.json> [report2.json ...]");
  process.exit(1);
}

function parseReport(path) {
  const raw = readFileSync(path, "utf8");
  const jsonStart = raw.indexOf("{");
  if (jsonStart < 0) {
    throw new Error(`No JSON object found in ${path}`);
  }
  const report = JSON.parse(raw.slice(jsonStart));
  const tests = [];
  function walk(suite, file) {
    const currentFile = suite.file || file;
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const durMs = (test.results ?? []).reduce((sum, r) => sum + (r.duration ?? 0), 0);
        tests.push({
          file: currentFile,
          title: spec.title,
          status: test.status,
          durMs,
        });
      }
    }
    for (const child of suite.suites ?? []) {
      walk(child, currentFile);
    }
  }
  for (const suite of report.suites ?? []) {
    walk(suite, suite.file);
  }
  const entries = tests
    .map(({ file, title, status }) => [file, title, status])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const digest = createHash("sha256").update(JSON.stringify(entries)).digest("hex");

  const byFile = new Map();
  for (const t of tests) {
    const current = byFile.get(t.file) ?? { count: 0, durMs: 0, maxMs: 0 };
    current.count += 1;
    current.durMs += t.durMs;
    current.maxMs = Math.max(current.maxMs, t.durMs);
    byFile.set(t.file, current);
  }
  const topFiles = [...byFile.entries()]
    .sort((a, b) => b[1].durMs - a[1].durMs)
    .slice(0, 12)
    .map(([file, stats]) => ({
      file,
      count: stats.count,
      sumSec: Number((stats.durMs / 1000).toFixed(2)),
      maxSec: Number((stats.maxMs / 1000).toFixed(2)),
    }));

  const stats = report.stats ?? {};
  return {
    name: basename(path, ".json"),
    wallSec: Number(((stats.duration ?? 0) / 1000).toFixed(2)),
    sumTestSec: Number((tests.reduce((s, t) => s + t.durMs, 0) / 1000).toFixed(2)),
    total: tests.length,
    expected: stats.expected ?? 0,
    skipped: stats.skipped ?? 0,
    unexpected: stats.unexpected ?? 0,
    flaky: stats.flaky ?? 0,
    digest,
    topFiles,
  };
}

const results = files.map(parseReport);
const reference = results[0];
const errors = [];

for (const r of results) {
  if (r.unexpected !== 0) {
    errors.push(`${r.name}: ${r.unexpected} unexpected failures`);
  }
  if (r.flaky !== 0) {
    errors.push(`${r.name}: ${r.flaky} flaky tests`);
  }
  if (r.total !== reference.total || r.expected !== reference.expected || r.skipped !== reference.skipped) {
    errors.push(
      `${r.name}: count mismatch (${r.total}/${r.expected}/${r.skipped} vs ${reference.total}/${reference.expected}/${reference.skipped})`,
    );
  }
  if (r.digest !== reference.digest) {
    errors.push(`${r.name}: inventory SHA-256 mismatch (${r.digest} vs ${reference.digest})`);
  }
}

const runner = JSON.parse(readFileSync(join(outDir, "runner.json"), "utf8"));
const summary = { runner, results, inventoryMatch: errors.length === 0 };
writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));

console.log("\n=== Renderer Layout Benchmark Summary ===");
console.log("Runner:", JSON.stringify(runner));
console.log("| Variant | Wall (s) | Sum tests (s) | Expected / Skipped / Total | SHA-256 (12) |");
console.log("| --- | ---: | ---: | --- | --- |");
for (const r of results) {
  console.log(`| ${r.name} | ${r.wallSec} | ${r.sumTestSec} | ${r.expected} / ${r.skipped} / ${r.total} | \`${r.digest.slice(0, 12)}\` |`);
}

for (const r of results) {
  console.log(`\nTop files (${r.name}):`);
  for (const f of r.topFiles) {
    console.log(`  ${String(f.sumSec).padStart(6)}s (${String(f.count).padStart(2)} tests, max ${f.maxSec}s) ${f.file}`);
  }
}

if (errors.length > 0) {
  console.error("\nINVENTORY/PASS CHECK FAILED:");
  for (const err of errors) console.error(" -", err);
  process.exit(1);
}
