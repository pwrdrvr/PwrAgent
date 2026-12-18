#!/usr/bin/env node
/**
 * Rank whatever produced the most sqlite write volume in a run.
 *
 * Reads the JSONL that `PWRAGENT_DEV_SQLITE_WRITE_METRICS_FILE` collected —
 * one line per vitest file, or per app process in an E2E run — and prints the
 * heaviest writers by WAL commits. Older reports contain logical commits
 * and file growth only.
 *
 * Usage:
 *   node scripts/report-sqlite-writes.mjs <metrics.jsonl> [--top N]
 */
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const file = args.find((arg) => !arg.startsWith("--"));
const topIndex = args.indexOf("--top");
const top = topIndex >= 0 ? Number(args[topIndex + 1]) : 15;

if (!file) {
  console.error("usage: report-sqlite-writes.mjs <metrics.jsonl> [--top N]");
  process.exit(64);
}

let lines = [];
try {
  lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
} catch {
  console.error(`No metrics were recorded at ${file}.`);
  console.error(
    "Nothing opened a real StateDb, or the run was not started with PWRAGENT_DEV_SQLITE_WRITE_METRICS=1.",
  );
  process.exit(1);
}

const entries = [];
for (const line of lines) {
  try {
    entries.push(JSON.parse(line));
  } catch {
    // A truncated final line from a killed run should not lose the rest.
  }
}

if (entries.length === 0) {
  console.error(`No usable metrics in ${file}.`);
  process.exit(1);
}

const hasWalMetrics = (entry) => typeof entry.walCommits === "number";
const measured = entries.filter(hasWalMetrics);
const older = entries.filter((entry) => !hasWalMetrics(entry));
const totals = entries.reduce(
  (sum, entry) => ({
    commits: sum.commits + entry.commits,
    rowsChanged: sum.rowsChanged + entry.rowsChanged,
    statements: sum.statements + entry.statements,
  }),
  { commits: 0, rowsChanged: 0, statements: 0 },
);
const walTotals = measured.reduce(
  (sum, entry) => ({
    bytes: sum.bytes + entry.walBytes,
    commits: sum.commits + entry.walCommits,
    frames: sum.frames + entry.walFrames,
    attempts: sum.attempts + entry.preparedDmlAttempts,
    errors: sum.errors + entry.walSampleErrors,
  }),
  { bytes: 0, commits: 0, frames: 0, attempts: 0, errors: 0 },
);

const byTable = new Map();
for (const entry of entries) {
  for (const table of entry.tables) {
    const current = byTable.get(table.table) ?? {
      commits: 0,
      statements: 0,
      table: table.table,
    };
    current.commits += table.commits;
    current.statements += table.statements;
    byTable.set(table.table, current);
  }
}

console.log("");
console.log("sqlite write volume");
console.log("===================");
console.log(
  `${entries.length} source(s) · ${fmt(totals.commits)} logical commits · `
    + `${fmt(totals.statements)} successful DML runs · ${fmt(totals.rowsChanged)} rows`,
);
if (measured.length > 0) {
  console.log(
    `${fmt(walTotals.commits)} WAL commits · ${fmt(walTotals.frames)} frames · ${fmt(walTotals.bytes)} WAL bytes · `
      + `${fmt(walTotals.attempts)} prepared DML attempts · ${fmt(walTotals.errors)} WAL sample errors`,
  );
  console.log("");
  console.log(`Top ${Math.min(top, measured.length)} by WAL commits:`);
  for (const entry of measured.sort((left, right) => right.walCommits - left.walCommits).slice(0, top)) {
    console.log(
      `  ${pad(fmt(entry.walCommits), 8)} WAL commits  ${pad(formatBytes(entry.walBytes), 10)}  ${short(entry.label)}`
        + (entry.walSampleErrors ? `  [${fmt(entry.walSampleErrors)} sample errors]` : ""),
    );
  }
}
if (older.length > 0) {
  console.log("");
  console.log(`Top ${Math.min(top, older.length)} legacy sources by logical commits and WAL file growth:`);
  for (const entry of older.sort((left, right) => right.commits - left.commits).slice(0, top)) {
    console.log(`  ${pad(fmt(entry.commits), 8)} logical commits  ${pad(formatBytes(entry.walBytes), 10)}  ${short(entry.label)}`);
  }
}

console.log("");
// Statements are shown alongside because a table only ever written inside
// explicit transactions has its commits attributed to the transaction, not to
// any one table — it would otherwise look like it never writes at all.
console.log("Top tables by logical commits:");
for (const table of [...byTable.values()]
  .sort((left, right) => right.commits - left.commits)
  .slice(0, top)) {
  console.log(
    `  ${pad(fmt(table.commits), 8)} logical commits  ${pad(fmt(table.statements), 8)} stmts  ${table.table}`,
  );
}
console.log("");

function fmt(value) {
  return value.toLocaleString("en-US");
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${fmt(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

function pad(value, width) {
  return String(value).padStart(width);
}

function short(label) {
  const marker = "/apps/desktop/";
  const index = label.indexOf(marker);
  return index >= 0 ? label.slice(index + marker.length) : label;
}
