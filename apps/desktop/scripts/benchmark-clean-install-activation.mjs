#!/usr/bin/env node
/**
 * Reproducible macOS clean-install activation benchmark comparing PwrAgent
 * desktop against T3 Code desktop (`PWR-234` / `PWR-236`).
 *
 * Keeps UI/app/fixture timings strictly separate from live provider turn
 * timings, uses `--use-mock-keychain` and isolated state roots so operator
 * profiles and macOS Keychain are never touched, disables T3 Code telemetry,
 * and introduces zero product telemetry.
 *
 * Usage:
 *   pnpm --filter @pwragent/desktop build
 *   node apps/desktop/scripts/benchmark-clean-install-activation.mjs \
 *     [--app all|pwragent|t3code] \
 *     [--scenario all|no-provider|ready-provider] \
 *     [--t3-app "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)"]
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const desktopRoot = path.resolve(__dirname, "..");
const require = createRequire(path.join(desktopRoot, "package.json"));
const { chromium } = require("@playwright/test");
const pwragentElectronBinary = require("electron");

const DEFAULT_T3_BINARY =
  "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)";

function parseArgs(argv) {
  const options = {
    app: "all",
    scenario: "all",
    t3App: DEFAULT_T3_BINARY,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--app" && argv[i + 1]) {
      options.app = argv[++i];
    } else if (arg === "--scenario" && argv[i + 1]) {
      options.scenario = argv[++i];
    } else if (arg === "--t3-app" && argv[i + 1]) {
      options.t3App = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: benchmark-clean-install-activation.mjs "
          + "[--app all|pwragent|t3code] "
          + "[--scenario all|no-provider|ready-provider] "
          + "[--t3-app <path>]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function createContrivedRepo(parentDir) {
  const repoDir = path.join(parentDir, "bench-repo");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "README.md"),
    "# Activation Benchmark Repo\n\nToken: BENCH-ALPHA-742\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "src", "math.ts"),
    "export function sumPair(a: number, b: number): number {\n  return a + b;\n}\n",
    "utf8",
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Benchmark"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "bench@example.invalid"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
  return repoDir;
}

async function launchOverCdp(executablePath, args, options, cdpPort) {
  const t0 = performance.now();
  const child = spawn(executablePath, [...args, `--remote-debugging-port=${cdpPort}`], {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (d) => {
    logs += d.toString();
  });
  child.stderr.on("data", (d) => {
    logs += d.toString();
  });

  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Process exited early (${child.exitCode}):\n${logs.slice(-1500)}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
      if (res.ok) break;
    } catch {
      // retry until DevTools endpoint listens
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  let page;
  const pageDeadline = Date.now() + 20_000;
  while (Date.now() < pageDeadline) {
    for (const ctx of browser.contexts()) {
      for (const candidate of ctx.pages()) {
        const url = candidate.url();
        if (url && !url.startsWith("devtools://") && url !== "about:blank") {
          page = candidate;
          break;
        }
      }
      if (page) break;
    }
    if (page) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!page) throw new Error(`No app window opened:\n${logs.slice(-1500)}`);
  return { child, browser, page, t0 };
}

async function stopChild(browser, child) {
  await browser?.close().catch(() => undefined);
  if (child && child.exitCode === null) {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
        resolve();
      }, 6_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function readRuntimeMarkers(pwragentHome, profileName) {
  const markerDir = path.join(pwragentHome, "profiles", profileName, "state", "runtime-instances");
  if (!fs.existsSync(markerDir)) return [];
  return fs
    .readdirSync(markerDir)
    .filter((file) => file.endsWith(".json") && !file.startsWith("runtime-v2-"))
    .map((file) => JSON.parse(fs.readFileSync(path.join(markerDir, file), "utf8")));
}

function buildCodexOnlyBinDir(parentDir) {
  const binDir = path.join(parentDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const codexPath = execFileSync("which", ["codex"], { encoding: "utf8" }).trim();
  fs.symlinkSync(codexPath, path.join(binDir, "codex"));
  return binDir;
}

function countWorktrees(repoDir) {
  const raw = execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  return raw.split("\n").filter((line) => line.startsWith("worktree ")).length;
}

async function waitForTranscriptToken(page, token, timeoutMs = 90_000) {
  let approvalClicks = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await page.evaluate((expected) => {
      const text = document.body?.innerText ?? "";
      const approveBtn = [...document.querySelectorAll("button")].find((btn) =>
        /^(Approve|Approve once|Allow|Accept|Run)$/i.test((btn.textContent ?? "").trim()),
      );
      return {
        matched: text.includes(expected),
        approveText: approveBtn ? (approveBtn.textContent ?? "").trim() : null,
      };
    }, token);
    if (state.matched) {
      return { approvalClicks };
    }
    if (state.approveText) {
      await page.getByRole("button", { name: state.approveText, exact: true }).first().click();
      approvalClicks += 1;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const snippet = await page.evaluate(() => (document.body?.innerText ?? "").slice(0, 1500));
  throw new Error(`Timed out waiting for token "${token}". Page snippet:\n${snippet}`);
}

async function runPwrAgentNoProvider() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bench-pwragent-noprovider-"));
  const homeDir = path.join(tmpRoot, "home");
  fs.mkdirSync(homeDir, { recursive: true });
  const pwragentHome = path.join(homeDir, ".pwragent");
  const userDataDir = path.join(tmpRoot, "userdata");

  const env = {
    HOME: homeDir,
    USER: process.env.USER ?? "bench",
    LOGNAME: process.env.LOGNAME ?? "bench",
    TMPDIR: tmpRoot,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    PWRAGENT_HOME: pwragentHome,
    PWRAGENT_DISABLE_MESSAGING: "1",
    PWRAGENT_DEV_DISABLE_SECRET_STORAGE: "1",
    PWRAGENT_E2E_DISABLE_UPDATER: "1",
    NODE_ENV: "production",
  };

  let handle;
  try {
    handle = await launchOverCdp(
      pwragentElectronBinary,
      [desktopRoot, `--user-data-dir=${userDataDir}`, "--use-mock-keychain"],
      { cwd: desktopRoot, env },
      9341,
    );
    const { page, t0, child } = handle;
    const dialog = page.getByRole("dialog", { name: "Get started" });
    await dialog.waitFor({ state: "visible", timeout: 20_000 });
    const launchToWelcomeMs = Math.round(performance.now() - t0);

    const startWithout = dialog.getByRole("button", { name: "Start without an agent" });
    await startWithout.waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForFunction(() => {
      const dlg = document.querySelector('[role="dialog"][aria-label="Get started"]');
      return Boolean(dlg && !(dlg.textContent ?? "").includes("Checking"));
    }, undefined, { timeout: 15_000 }).catch(() => undefined);
    const providerCheckSettledMs = Math.round(performance.now() - t0);

    const tGrad = performance.now();
    await startWithout.click();
    await dialog.waitFor({ state: "hidden", timeout: 20_000 });
    let bootAfter = null;
    const gradDeadline = Date.now() + 15_000;
    while (Date.now() < gradDeadline) {
      try {
        bootAfter = await page.evaluate(() => window.pwragent?.getBootInfo?.());
        if (bootAfter?.mode === "active-profile") break;
      } catch {
        // page reload in flight
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const graduationMs = Math.round(performance.now() - tGrad);
    const markers = readRuntimeMarkers(pwragentHome, "default");

    return {
      app: "PwrAgent",
      scenario: "no-provider",
      uiAndFixtureTimingsMs: {
        launchToWelcomeMs,
        providerCheckSettledMs,
        graduationMs,
      },
      graduationVerification: {
        samePid: markers[0]?.processId === child.pid,
        hasRendererReadyAt: typeof markers[0]?.rendererReadyAt === "number",
        bootstrapRemoved: !fs.existsSync(path.join(pwragentHome, ".bootstrap")),
        bootAfter,
      },
      deliberateActionsToWorkspace: 1,
    };
  } finally {
    await stopChild(handle?.browser, handle?.child);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function runT3CodeNoProvider(t3Binary) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bench-t3code-noprovider-"));
  const homeDir = path.join(tmpRoot, "home");
  fs.mkdirSync(homeDir, { recursive: true });
  const t3Home = path.join(tmpRoot, "t3home");
  const userDataDir = path.join(tmpRoot, "userdata");

  const env = {
    HOME: homeDir,
    USER: process.env.USER ?? "bench",
    LOGNAME: process.env.LOGNAME ?? "bench",
    TMPDIR: tmpRoot,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    T3CODE_HOME: t3Home,
    T3CODE_PORT: "39342",
    T3CODE_TELEMETRY_ENABLED: "0",
    DO_NOT_TRACK: "1",
    T3CODE_OTEL_SDK_DISABLED: "true",
    OTEL_SDK_DISABLED: "true",
  };

  let handle;
  try {
    handle = await launchOverCdp(
      t3Binary,
      [`--user-data-dir=${userDataDir}`, "--use-mock-keychain"],
      { env },
      9342,
    );
    const { page, t0 } = handle;
    await page.waitForFunction(() => {
      const text = document.body?.innerText ?? "";
      return text.includes("Welcome") || text.includes("Agents") || text.includes("Set up");
    }, undefined, { timeout: 25_000 });
    const launchToWelcomeMs = Math.round(performance.now() - t0);

    await page.waitForFunction(() => !(document.body?.innerText ?? "").includes("Checking"), undefined, {
      timeout: 15_000,
    }).catch(() => undefined);
    const providerCheckSettledMs = Math.round(performance.now() - t0);

    const startWithout = page.getByRole("button", { name: /Start without an agent/i });
    const tGrad = performance.now();
    await startWithout.click();
    await page.waitForFunction(() => !location.href.includes("/welcome"), undefined, { timeout: 15_000 });
    const toWorkspaceMs = Math.round(performance.now() - tGrad);

    const sideEffects = [];
    for (const rel of ["bin/t3", "usage-host-id", "userdata/anonymous-id", "userdata/clerk"]) {
      if (fs.existsSync(path.join(t3Home, rel))) sideEffects.push(`T3CODE_HOME/${rel}`);
    }
    if (fs.existsSync(path.join(homeDir, ".local/bin/t3"))) sideEffects.push("~/.local/bin/t3");

    return {
      app: "T3 Code",
      scenario: "no-provider",
      uiAndFixtureTimingsMs: {
        launchToWelcomeMs,
        providerCheckSettledMs,
        toWorkspaceMs,
      },
      deliberateActionsToWorkspace: 1,
      sideEffects,
    };
  } finally {
    await stopChild(handle?.browser, handle?.child);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function runPwrAgentReadyProvider() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bench-pwragent-ready-"));
  const repoDir = createContrivedRepo(tmpRoot);
  const pwragentHome = path.join(tmpRoot, ".pwragent");
  const userDataDir = path.join(tmpRoot, "userdata");
  const emptyClaudeDir = path.join(tmpRoot, "empty-claude");
  const emptyGeminiDir = path.join(tmpRoot, "empty-gemini");
  fs.mkdirSync(emptyClaudeDir, { recursive: true });
  fs.mkdirSync(emptyGeminiDir, { recursive: true });
  const binDir = buildCodexOnlyBinDir(tmpRoot);

  const env = {
    ...process.env,
    PATH: `${binDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
    CLAUDE_CONFIG_DIR: emptyClaudeDir,
    GEMINI_CLI_HOME: emptyGeminiDir,
    PWRAGENT_HOME: pwragentHome,
    PWRAGENT_DISABLE_MESSAGING: "1",
    PWRAGENT_DEV_DISABLE_SECRET_STORAGE: "1",
    PWRAGENT_E2E_DISABLE_UPDATER: "1",
    NODE_ENV: "production",
  };
  delete env.PWRAGENT_PROFILE;
  delete env.PWRAGENT_INSTANCE_ROOT;

  let handle;
  try {
    handle = await launchOverCdp(
      pwragentElectronBinary,
      [desktopRoot, `--user-data-dir=${userDataDir}`, "--use-mock-keychain"],
      { cwd: desktopRoot, env },
      9351,
    );
    const { page, t0, child } = handle;
    const dialog = page.getByRole("dialog", { name: "Get started" });
    await dialog.waitFor({ state: "visible", timeout: 20_000 });
    const launchToWelcomeMs = Math.round(performance.now() - t0);

    await page.waitForFunction(() => {
      const dlg = document.querySelector('[role="dialog"][aria-label="Get started"]');
      if (!dlg) return false;
      const btn = [...dlg.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Start");
      return Boolean(btn && !btn.disabled);
    }, undefined, { timeout: 25_000 });
    const providerReadyMs = Math.round(performance.now() - t0);

    const tGrad = performance.now();
    await dialog.getByRole("button", { name: "Start", exact: true }).click();
    await dialog.waitFor({ state: "hidden", timeout: 20_000 });
    let bootAfter = null;
    const gradDeadline = Date.now() + 15_000;
    while (Date.now() < gradDeadline) {
      try {
        bootAfter = await page.evaluate(() => window.pwragent?.getBootInfo?.());
        if (bootAfter?.mode === "active-profile") break;
      } catch {
        // page reload in flight
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const graduationMs = Math.round(performance.now() - tGrad);

    await page.getByRole("textbox", { name: "New thread" }).waitFor({ state: "visible", timeout: 20_000 });
    const workspaceReadyMs = Math.round(performance.now() - tGrad);

    const tAddRepo = performance.now();
    await page.evaluate(async (folder) => await window.pwragent.registerDirectoryFromDisk({ path: folder }), repoDir);
    const addRepoMs = Math.round(performance.now() - tAddRepo);

    await page.getByRole("tab", { name: "Directories" }).click();
    const launchpadBtn = page.getByRole("button", { name: "Open new thread launchpad for bench-repo" }).first();
    await launchpadBtn.waitFor({ state: "visible", timeout: 10_000 });
    await launchpadBtn.click({ force: true });

    const t1Box = page.getByRole("textbox", { name: "New thread" });
    await t1Box.waitFor({ state: "visible", timeout: 10_000 });
    await t1Box.fill(
      'Read README.md in the current directory and reply with ONLY the exact token after "Token: " (no other words).',
    );
    const t1SendStart = performance.now();
    await page.getByRole("button", { name: /Start thread|Send/i }).first().click();
    await page.getByRole("textbox", { name: "Reply" }).waitFor({ state: "visible", timeout: 20_000 });
    const t1UiAcceptMs = Math.round(performance.now() - t1SendStart);
    const t1Turn = await waitForTranscriptToken(page, "BENCH-ALPHA-742");
    const t1EndToEndMs = Math.round(performance.now() - t1SendStart);

    // Thread 2 in an isolated Git worktree
    await launchpadBtn.click({ force: true });
    const t2Box = page.getByRole("textbox", { name: "New thread" });
    await t2Box.waitFor({ state: "visible", timeout: 15_000 });
    const whereBtn = page.getByRole("button", { name: /^Where:/i }).first();
    await whereBtn.waitFor({ state: "visible", timeout: 10_000 });
    const whereLabel = (await whereBtn.getAttribute("aria-label")) ?? "";
    if (!/worktree/i.test(whereLabel)) {
      await whereBtn.click();
      const wsMode = page.locator('[aria-label^="Workspace mode"]').first();
      await wsMode.waitFor({ state: "visible", timeout: 5_000 });
      await wsMode.click();
      await page.getByRole("option", { name: /Worktree/i }).or(page.getByText(/Worktree/i)).first().click();
      await page.keyboard.press("Escape");
    }
    await t2Box.fill(
      "Read src/math.ts in the current directory and reply with ONLY the exported function name (no other words).",
    );
    const t2SendStart = performance.now();
    await page.getByRole("button", { name: /Start thread|Send/i }).first().click();
    await page.getByRole("textbox", { name: "Reply" }).waitFor({ state: "visible", timeout: 30_000 });
    const t2UiAcceptMs = Math.round(performance.now() - t2SendStart);
    const t2Turn = await waitForTranscriptToken(page, "sumPair");
    const t2EndToEndMs = Math.round(performance.now() - t2SendStart);

    const worktreeCount = countWorktrees(repoDir);

    const tr1 = performance.now();
    await page.locator('button.thread-row__open[aria-label*="README"]').first().click();
    await page.waitForFunction(() => (document.body?.innerText ?? "").includes("BENCH-ALPHA-742"), undefined, {
      timeout: 10_000,
    });
    const reopenT1Ms = Math.round(performance.now() - tr1);

    const tr2 = performance.now();
    await page
      .locator(
        'button.thread-row__open[aria-label*="math"], button.thread-row__open[aria-label*="sumPair"], button.thread-row__open[aria-label*="function"]',
      )
      .first()
      .click();
    await page.waitForFunction(() => (document.body?.innerText ?? "").includes("sumPair"), undefined, {
      timeout: 10_000,
    });
    const reopenT2Ms = Math.round(performance.now() - tr2);

    const markers = readRuntimeMarkers(pwragentHome, "default");
    return {
      app: "PwrAgent",
      scenario: "ready-provider",
      uiAndFixtureTimingsMs: {
        launchToWelcomeMs,
        providerReadyMs,
        graduationMs,
        workspaceReadyMs,
        addRepoMs,
        t1UiAcceptMs,
        t2UiAcceptMs,
        reopenT1Ms,
        reopenT2Ms,
      },
      liveProviderTurnTimingsMs: {
        t1EndToEndMs,
        t1ProviderOnlyMs: t1EndToEndMs - t1UiAcceptMs,
        t2EndToEndMs,
        t2ProviderOnlyMs: t2EndToEndMs - t2UiAcceptMs,
      },
      graduationVerification: {
        samePid: markers[0]?.processId === child.pid,
        hasRendererReadyAt: typeof markers[0]?.rendererReadyAt === "number",
        bootstrapRemoved: !fs.existsSync(path.join(pwragentHome, ".bootstrap")),
        bootAfter,
      },
      t1ApprovalClicks: t1Turn.approvalClicks,
      t2ApprovalClicks: t2Turn.approvalClicks,
      worktreeCount,
    };
  } finally {
    await stopChild(handle?.browser, handle?.child);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function runT3CodeReadyProvider(t3Binary) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bench-t3code-ready-"));
  const repoDir = createContrivedRepo(tmpRoot);
  const t3Home = path.join(tmpRoot, "t3home");
  const userDataDir = path.join(tmpRoot, "userdata");
  const emptyClaudeDir = path.join(tmpRoot, "empty-claude");
  const emptyGeminiDir = path.join(tmpRoot, "empty-gemini");
  fs.mkdirSync(emptyClaudeDir, { recursive: true });
  fs.mkdirSync(emptyGeminiDir, { recursive: true });
  const binDir = buildCodexOnlyBinDir(tmpRoot);

  const env = {
    ...process.env,
    PATH: `${binDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
    CLAUDE_CONFIG_DIR: emptyClaudeDir,
    GEMINI_CLI_HOME: emptyGeminiDir,
    T3CODE_HOME: t3Home,
    T3CODE_PORT: "39352",
    T3CODE_TELEMETRY_ENABLED: "0",
    DO_NOT_TRACK: "1",
    T3CODE_OTEL_SDK_DISABLED: "true",
    OTEL_SDK_DISABLED: "true",
  };

  let handle;
  try {
    handle = await launchOverCdp(
      t3Binary,
      [`--user-data-dir=${userDataDir}`, "--use-mock-keychain"],
      { env },
      9352,
    );
    const { page, t0 } = handle;
    await page.waitForFunction(() => {
      const text = document.body?.innerText ?? "";
      return text.includes("Welcome to T3 Code") || text.includes("Agents");
    }, undefined, { timeout: 25_000 });
    const launchToWelcomeMs = Math.round(performance.now() - t0);

    await page.waitForFunction(() => {
      const btn = [...document.querySelectorAll("button")].find((b) => {
        const text = (b.textContent ?? "").trim();
        return (/^Start(\b|\s)/i.test(text) || /^Import\b/i.test(text)) && !/without an agent/i.test(text);
      });
      return Boolean(btn && !btn.disabled);
    }, undefined, { timeout: 25_000 });
    const providerReadyMs = Math.round(performance.now() - t0);

    await new Promise((r) => setTimeout(r, 800));
    let extraDeselectClicks = 0;
    const selectNone = page.getByRole("button", { name: /Select none/i }).first();
    if (await selectNone.isVisible({ timeout: 2_000 }).catch(() => false)) {
      await selectNone.click();
      extraDeselectClicks = 1;
      await new Promise((r) => setTimeout(r, 300));
    }

    const tStart = performance.now();
    await page
      .locator("button")
      .filter({ hasText: /^(Start|Import\b)/i })
      .filter({ hasNotText: /without an agent/i })
      .last()
      .click();
    await page.waitForFunction(() => !location.href.includes("/welcome"), undefined, { timeout: 20_000 });
    const toWorkspaceMs = Math.round(performance.now() - tStart);
    await new Promise((r) => setTimeout(r, 400));

    const tAddRepo = performance.now();
    const addProjectBtn = page.getByRole("button", { name: "Add project", exact: true }).last();
    if (await addProjectBtn.isVisible({ timeout: 5_000 }).catch(() => false)) {
      await addProjectBtn.click();
    } else {
      await page.keyboard.press("Meta+k");
      await page.getByText(/Add project/i).first().click();
    }
    await page.getByText("Local folder", { exact: true }).first().click();
    const pathInput = page.locator('input[type="text"], input:not([type="hidden"]):not([type="checkbox"])').first();
    await pathInput.waitFor({ state: "visible", timeout: 10_000 });
    await pathInput.fill(repoDir);
    await pathInput.press("Enter");
    const composer = page.locator('[contenteditable="true"], textarea').first();
    await composer.waitFor({ state: "visible", timeout: 15_000 });
    const addRepoMs = Math.round(performance.now() - tAddRepo);

    await composer.click();
    await page.keyboard.type(
      'Read README.md in the current directory and reply with ONLY the exact token after "Token: " (no other words).',
    );
    const t1SendStart = performance.now();
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => (document.body?.innerText ?? "").includes("Read README.md in the current directory"),
      undefined,
      { timeout: 15_000 },
    );
    const t1UiAcceptMs = Math.round(performance.now() - t1SendStart);
    const t1Turn = await waitForTranscriptToken(page, "BENCH-ALPHA-742");
    const t1EndToEndMs = Math.round(performance.now() - t1SendStart);
    const t1Url = page.url();

    await page.getByRole("button", { name: /New thread/i }).first().click();
    await new Promise((r) => setTimeout(r, 500));
    const workspaceBtn = page.locator('button[aria-label="Workspace"]').first();
    await workspaceBtn.waitFor({ state: "visible", timeout: 5_000 });
    await workspaceBtn.click();
    await page
      .getByRole("menuitem", { name: /New worktree/i })
      .or(page.getByRole("menuitemradio", { name: /New worktree/i }))
      .or(page.getByText(/New worktree/i))
      .first()
      .click();

    const composer2 = page.locator('[contenteditable="true"], textarea').first();
    await composer2.click();
    await page.keyboard.type(
      "Read src/math.ts in the current directory and reply with ONLY the exported function name (no other words).",
    );
    const t2SendStart = performance.now();
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => (document.body?.innerText ?? "").includes("Read src/math.ts in the current directory"),
      undefined,
      { timeout: 25_000 },
    );
    const t2UiAcceptMs = Math.round(performance.now() - t2SendStart);
    const t2Turn = await waitForTranscriptToken(page, "sumPair");
    const t2EndToEndMs = Math.round(performance.now() - t2SendStart);
    const t2Url = page.url();

    const worktreeCount = countWorktrees(repoDir);

    const tr1 = performance.now();
    await page.evaluate((u) => {
      location.href = u;
    }, t1Url);
    await page.waitForFunction(() => (document.body?.innerText ?? "").includes("BENCH-ALPHA-742"), undefined, {
      timeout: 10_000,
    });
    const reopenT1Ms = Math.round(performance.now() - tr1);

    const tr2 = performance.now();
    await page.evaluate((u) => {
      location.href = u;
    }, t2Url);
    await page.waitForFunction(() => (document.body?.innerText ?? "").includes("sumPair"), undefined, {
      timeout: 10_000,
    });
    const reopenT2Ms = Math.round(performance.now() - tr2);

    return {
      app: "T3 Code",
      scenario: "ready-provider",
      uiAndFixtureTimingsMs: {
        launchToWelcomeMs,
        providerReadyMs,
        toWorkspaceMs,
        addRepoMs,
        t1UiAcceptMs,
        t2UiAcceptMs,
        reopenT1Ms,
        reopenT2Ms,
      },
      liveProviderTurnTimingsMs: {
        t1EndToEndMs,
        t1ProviderOnlyMs: t1EndToEndMs - t1UiAcceptMs,
        t2EndToEndMs,
        t2ProviderOnlyMs: t2EndToEndMs - t2UiAcceptMs,
      },
      extraDeselectClicks,
      t1ApprovalClicks: t1Turn.approvalClicks,
      t2ApprovalClicks: t2Turn.approvalClicks,
      worktreeCount,
    };
  } finally {
    await stopChild(handle?.browser, handle?.child);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const results = [];
  const runPwr = options.app === "all" || options.app === "pwragent";
  const runT3 = options.app === "all" || options.app === "t3code";
  const runNoProvider = options.scenario === "all" || options.scenario === "no-provider";
  const runReadyProvider = options.scenario === "all" || options.scenario === "ready-provider";

  if (runT3 && !fs.existsSync(options.t3App)) {
    throw new Error(`T3 Code binary not found at ${options.t3App}. Pass --t3-app or --app pwragent.`);
  }

  if (runNoProvider) {
    if (runPwr) results.push(await runPwrAgentNoProvider());
    if (runT3) results.push(await runT3CodeNoProvider(options.t3App));
  }
  if (runReadyProvider) {
    if (runPwr) results.push(await runPwrAgentReadyProvider());
    if (runT3) results.push(await runT3CodeReadyProvider(options.t3App));
  }
  console.log(JSON.stringify({ recordedAt: new Date().toISOString(), results }, null, 2));
}

await main();
