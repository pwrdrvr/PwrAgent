#!/usr/bin/env node
/**
 * Short live one-shot eval for the `start_review` agent tool.
 *
 * Usage:
 *   pnpm eval:start-review
 *   pnpm eval:start-review -- --cases codex-astra-autofix,claude-code-review-autofix
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildDrivers } from "../managed-review/drivers/build-driver.mjs";
import { resolveSafeWorkspaceParent } from "../shared/workspace-staging.mjs";

export const ALL_START_REVIEW_EVAL_CASE_IDS = [
  "codex-astra-autofix",
  "codex-base-branch-wait",
  "claude-code-review-autofix",
  "codex-standing-instruction",
  "claude-standing-instruction",
  "codex-no-instruction",
  "claude-no-instruction",
];

export function parseStartReviewRunArgs(rawArgs) {
  const cliArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const keepTemp = cliArgs.includes("--keep-temp");
  let requestedCasesArg = "all";
  const forwardedArgs = [];
  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = cliArgs[i];
    if (arg === "--cases") {
      requestedCasesArg = cliArgs[i + 1] ?? "";
      i += 1;
      continue;
    }
    if (arg.startsWith("--cases=")) {
      requestedCasesArg = arg.slice("--cases=".length);
      continue;
    }
    forwardedArgs.push(arg);
  }
  const caseIds = !requestedCasesArg || requestedCasesArg === "all"
    ? [...ALL_START_REVIEW_EVAL_CASE_IDS]
    : requestedCasesArg.split(",").map((s) => s.trim()).filter(Boolean);
  return { caseIds, forwardedArgs, keepTemp };
}

async function main() {
  const suiteDir = path.dirname(fileURLToPath(import.meta.url));
  const evalsDir = path.resolve(suiteDir, "..");
  const repoRoot = path.resolve(evalsDir, "..");
  const desktopDir = path.join(repoRoot, "apps/desktop");
  const { caseIds, forwardedArgs, keepTemp } = parseStartReviewRunArgs(process.argv.slice(2));

  const distDir = path.join(evalsDir, ".cache", "start-review-tool");
  const siblingWorkers = {
    "storage-maintenance-worker": path.join(desktopDir, "src/main/state/storage-maintenance-worker.ts"),
    "claude-session-reader-worker": path.join(desktopDir, "src/main/claude/claude-session-reader-worker.ts"),
    "mcp-connection-bridge": path.join(desktopDir, "src/main/mcp-connections/mcp-connection-bridge-entry.ts"),
    "token-miser-hook": path.join(desktopDir, "src/main/token-miser/token-miser-hook-entry.ts"),
  };

  await buildDrivers(
    ["--repo", repoRoot, "--out", distDir],
    {
      development: {
        "start-review-driver": path.join(suiteDir, "driver.ts"),
        ...Object.fromEntries(Object.entries(siblingWorkers).filter(([, file]) => fs.existsSync(file))),
      },
    },
  );
  fs.writeFileSync(path.join(distDir, "package.json"), JSON.stringify({ type: "commonjs" }) + "\n", "utf8");

  const runId = `run-${Date.now()}`;
  const workspaceParent = resolveSafeWorkspaceParent({ subdir: "pwragent-start-review-eval" });
  const workspaceRoot = path.join(workspaceParent, runId);
  const pwragentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-start-review-home-"));
  fs.mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });

  let passed = 0;
  try {
    // Run each case in its own Node process so profile/state singletons start fresh.
    for (const caseId of caseIds) {
      const child = spawnSync(
        process.execPath,
        [
          path.join(distDir, "start-review-driver.js"),
          "--cases",
          caseId,
          "--workspace-root",
          workspaceRoot,
          "--pwragent-root",
          pwragentRoot,
          "--runtime-root",
          desktopDir,
          ...forwardedArgs,
        ],
        {
          stdio: "inherit",
          env: {
            ...process.env,
            PWRAGENT_HOME: path.join(pwragentRoot, caseId),
            PWRAGENT_PROFILE: "default",
          },
        },
      );
      if (child.status === 0) {
        passed += 1;
      }
    }
    console.log(`\n[eval:start-review] Overall: ${passed}/${caseIds.length} passed.`);
    if (passed !== caseIds.length) {
      process.exitCode = 1;
    }
  } finally {
    if (!keepTemp) {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
      fs.rmSync(pwragentRoot, { recursive: true, force: true });
    } else {
      console.log(`[eval:start-review] Retained temp dirs:\n  workspaces: ${workspaceRoot}\n  pwragentHome: ${pwragentRoot}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
