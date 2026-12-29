import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const piece = 16 * 1024;
const checkpoints = [16, 32, 64];
const concurrency = ["1×1", "1×2", "1×4", "2×1", "4×1", "4×4"];

// Missing workloads, missing directions and duplicate results must fail even
// when a renamed Vitest case or a skipped suite leaves the runner green.
function* budgets() {
  for (const n of checkpoints) {
    yield { workload: "full replay", stage: "append-" + n, body: piece * n * (n + 1) / 2 };
  }
  for (const group of concurrency) {
    // The window fills one row per read, then revalidates the newest six.
    for (const calls of [...checkpoints, 65]) {
      const rows = 6 * calls - 15;
      const materialized = Math.min(calls, 64);
      yield { workload: "owner " + group, stage: calls === 65 ? "reopen" : "append-" + calls,
        calls, rows, materialized, hashedBytes: piece * materialized, selectedBytes: piece * rows };
    }
  }
  for (const route of ["direct", "routed"]) {
    const hops = route === "direct" ? 1 : 2;
    for (const kind of ["repeated", "variable", "phone"]) {
      const phone = kind === "phone";
      const workload = phone ? "phone " + route : `desktop ${route} ${kind}`;
      function window(stage, calls, body) {
        const links = Array.from({ length: hops }, (_, hop) => {
          // Phone reads also replace a live interest. The ingress is
          // uncompressed. Desktop and forwarded replies compress repeated text.
          const compressed = phone ? hop === 1 : kind === "repeated";
          return (reads, newBytes) => ({
            upBytes: reads * (phone ? 4096 : 3072),
            upWrites: reads * (phone ? (hop === 0 ? 4 : 5) : 2),
            downBytes: (compressed ? 0 : newBytes) + reads * 1024,
            downWrites: reads * (phone ? 5 : 2),
          });
        });
        return { workload, stage, calls, body, links };
      }
      for (const n of checkpoints) yield window("append-" + n, n, n * piece);
      if (phone) {
        yield window("reopen", 1, 0);
        yield window("churn", 4, piece);
        yield window("background", 0, 0);
        yield window("resume", 1, 64);
      } else {
        yield window("active-reopen", 1, 0);
        yield window("settled-reopen", 1, 0);
        yield window("settled-unchanged", 1, 0);
        if (hops === 2) yield window("promotion", 1, 0);
      }
    }
  }
}

function checkHistory(rows) {
  const errors = [];
  const measured = new Map();
  const key = row => row.workload + "/" + row.stage;
  for (const row of rows) {
    if (measured.has(key(row))) errors.push("duplicate " + key(row));
    measured.set(key(row), row);
  }
  for (const budget of budgets()) {
    const name = key(budget);
    const row = measured.get(name);
    if (!row) {
      errors.push("missing " + name);
      continue;
    }
    measured.delete(name);
    const { links } = budget;
    for (const [metric, value] of Object.entries(budget)) {
      if (metric === "links") continue;
      if (row[metric] !== value) errors.push(`${name} ${metric}=${row[metric]}, expected ${value}`);
    }
    if (!links) continue;
    if (!Array.isArray(row.links) || row.links.length !== links.length) {
      errors.push(`${name} expected ${links.length} links`);
      continue;
    }
    links.forEach((limits, index) => {
      const label = `${name} link ${index + 1}`;
      const link = row.links[index];
      const check = (where, current, previous, bounds) => {
        for (const [metric, max] of Object.entries(bounds)) {
          const n = current?.[metric] - (previous ? previous[metric] : 0);
          const min = max === 0 ? 0 : 1;
          if (!Number.isSafeInteger(current?.[metric]) || n < min || n > max) {
            errors.push(`${where} ${metric}=${n}, expected ${min}–${max}`);
          }
        }
      };
      const total = limits(budget.calls, budget.body);
      check(label, link, undefined, total);
      const samples = link?.samples;
      if (!Array.isArray(samples) || samples.length !== budget.calls) {
        errors.push(`${label} expected ${budget.calls} read samples`);
        return;
      }
      // A small request must never subsidize a large one. During focus churn
      // only the first open can transfer the initial message.
      samples.forEach((sample, i) => {
        const added = budget.stage.startsWith("append-") ? piece : i === 0 ? budget.body : 0;
        check(`${label} read ${i + 1}`, sample, samples[i - 1], limits(1, added));
      });
      if (samples.length && Object.keys(total).some(metric => link[metric] !== samples.at(-1)?.[metric])) {
        errors.push(`${label} traffic outside measured reads`);
      }
    });
  }
  for (const name of measured.keys()) errors.push("unexpected " + name);
  return errors;
}

// Mutate one measurement at a time after a clean run. Reuse the actual
// quadratic control, and check both directions even on the second hop.
function verifySensitivity(rows) {
  function reject(workload, stage, mutate, reason = "") {
    const copy = rows.slice();
    const index = copy.findIndex(row => row.workload === workload && row.stage === stage);
    copy[index] = structuredClone(copy[index]);
    mutate(copy[index]);
    if (!checkHistory(copy).some(error => error.includes(reason))) {
      throw Error(`Undetected regression in ${workload}/${stage}: ${mutate}`);
    }
  }
  for (const { workload, stage, body } of rows) {
    if (workload === "full replay") reject("desktop direct repeated", stage, row => { row.body = body; });
  }
  for (const metric of ["calls", "rows", "materialized", "hashedBytes", "selectedBytes"]) {
    reject("owner 4×4", "reopen", row => { row[metric]++; });
  }
  reject("desktop direct repeated", "active-reopen", row => { row.body++; });
  reject("desktop routed variable", "promotion", row => { row.body++; });
  reject("phone direct", "reopen", row => { row.body++; });
  reject("phone routed", "churn", row => { row.calls++; });
  reject("phone routed", "churn", row => { row.links[0].upWrites = 17; }, "link 1 upWrites=");
  reject("phone routed", "churn", row => { row.links[1].downWrites = 21; }, "link 2 downWrites=");
  reject("phone direct", "resume", row => { row.body = 0; });
  reject("phone direct", "background", row => { row.calls++; });
  reject("phone routed", "background", row => { row.links[1].downWrites++; });
  reject("phone routed", "resume", row => { row.links.pop(); });
  // 10 KiB followed by fifteen 2 KiB requests is under the 48 KiB
  // checkpoint. Only a per-read budget can catch it.
  reject("desktop direct variable", "append-16", row => {
    const link = row.links[0];
    link.samples.forEach((sample, i) => { sample.upBytes = 10240 + i * 2048; });
    link.upBytes = link.samples.at(-1).upBytes;
  }, "read 1 upBytes=");
  for (const hop of [0, 1]) {
    const limits = { upBytes: 3072 * 64, downBytes: (piece + 1024) * 64, upWrites: 128, downWrites: 128 };
    for (const [metric, limit] of Object.entries(limits)) {
      const reason = `link ${hop + 1} ${metric}=`;
      reject("desktop routed variable", "append-64", row => { row.links[hop][metric] = limit + 1; }, reason);
      reject("desktop routed variable", "append-64", row => { row.links[hop][metric] = 0; }, reason);
      // Shift one unit to the first read without changing the checkpoint.
      reject("desktop routed variable", "append-64", row => {
        row.links[hop].samples[0][metric] = limit / 64 + 1;
      }, `link ${hop + 1} read 1 ${metric}=`);
    }
  }
  if (!checkHistory(rows.slice(1)).length) throw Error("Incomplete workload passed");
}

function summary(rows, errors) {
  const lines = ["## PWF3 history " + (errors.length ? "❌" : "✅"), ""];
  if (errors.length) lines.push("```", ...errors.slice(0, 20), "```", "");
  const find = (workload, stage) => rows.find(row => row.workload === workload && row.stage === stage);
  const bodies = name => checkpoints.map(n => find(name, "append-" + n)?.body ?? "?").join(" / ");
  lines.push("Body bytes after 16 / 32 / 64 appends of 16 KiB each", "",
    "- Desktop routed (variable) — " + bodies("desktop routed variable"),
    "- Phone routed — " + bodies("phone routed"),
    "- Full replay (direct control) — " + bodies("full replay"), "",
    "Encrypted bytes / writes per link, viewer first. ↑ toward owner, ↓ toward viewer.", "");
  function table(expanded) {
    lines.push("| Workload | Stage | Body B | Calls | ↑ 1 | ↓ 1 | ↑ 2 | ↓ 2 |",
      "|---|---|---:|---:|---:|---:|---:|---:|");
    for (const { workload, stage, links } of budgets()) {
      if (!links) continue;
      const brief = stage === "append-64" || workload === "phone routed" && !stage.startsWith("append-")
        || workload === "desktop routed variable" && ["active-reopen", "promotion"].includes(stage);
      if (brief === expanded) continue;
      const row = find(workload, stage);
      if (!row) continue;
      const cells = [workload, stage, row.body, row.calls];
      for (const link of row.links ?? []) {
        cells.push(`${link.upBytes} / ${link.upWrites}`, `${link.downBytes} / ${link.downWrites}`);
      }
      lines.push("| " + cells.join(" | ") + " |");
    }
  }
  table(false);
  lines.push("", "Owner totals including reopen. Same limits across six groups up to 4 identities × 4 readers.", "",
    "| 4 × 4 | Calls | Rows | Selected B | Pieces | Hashed B |", "|---|---:|---:|---:|---:|---:|");
  for (const stage of ["append-16", "append-32", "append-64", "reopen"]) {
    const row = find("owner 4×4", stage);
    if (row) lines.push(`| ${stage} | ${row.calls} | ${row.rows} | ${row.selectedBytes} | ${row.materialized} | ${row.hashedBytes} |`);
  }
  lines.push("", "<details><summary>Other checkpoints and verified reopens</summary>", "");
  table(true);
  lines.push("", "</details>");
  return lines.join("\n") + "\n";
}

function run() {
  const dir = mkdtempSync(join(tmpdir(), "pwf3-history-"));
  const file = join(dir, "costs.jsonl");
  try {
    appendFileSync(file, "");
    const result = spawnSync(process.execPath, [
      "node_modules/vitest/vitest.mjs", "run", "--config", "vitest.workspace.mts", "--maxWorkers=2",
      "pwf3-history-wire-measurement.test.ts", "pwf3-owner-tail-measurement.test.ts", "pwf3-phone-window.test.ts",
      "-t", ["measures ordered history on one hop with repeated", "bounds the encrypted desktop viewport",
        "counts work for", "reads a bounded verified phone screen", "bounds phone subscription churn"].join("|"),
    ], {
      stdio: "inherit",
      env: { ...process.env, PWRAGENT_MEASURE_HISTORY: "1", PWRAGENT_HISTORY_REPORT: file },
    });
    const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    const errors = checkHistory(rows);
    if (result.status !== 0) errors.unshift("Vitest failed: " + (result.error ?? result.signal ?? result.status));
    if (!errors.length) {
      try { verifySensitivity(rows); }
      catch (error) { errors.push(String(error)); }
    }
    const report = summary(rows, errors);
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
    if (errors.length) process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

run();
