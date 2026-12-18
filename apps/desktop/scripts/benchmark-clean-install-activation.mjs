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
const { chromium, _electron: electron } = require("@playwright/test");
const pwragentElectronBinary = require("electron");

const DEFAULT_T3_BINARY =
  "/Applications/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)";

function parseArgs(argv) {
  const options = {
    app: "all",
    scenario: "all",
    t3App: DEFAULT_T3_BINARY,
    t3Model: "gpt-6.1-terra",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--app" && argv[i + 1]) {
      options.app = argv[++i];
    } else if (arg === "--scenario" && argv[i + 1]) {
      options.scenario = argv[++i];
    } else if (arg === "--t3-app" && argv[i + 1]) {
      options.t3App = argv[++i];
    } else if (arg === "--t3-model" && argv[i + 1]) {
      options.t3Model = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: benchmark-clean-install-activation.mjs "
          + "[--app all|pwragent|t3code] "
          + "[--scenario all|no-provider|ready-provider] "
          + "[--t3-app <path>] [--t3-model <model>]",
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

function countWorktrees(repoDir, fixtureRoot) {
  const raw = execFileSync("git", ["worktree", "list", "--porcelain", "-z"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  const entries = raw.split("\0").filter((field) => field.startsWith("worktree "));
  if (fixtureRoot) {
    const prefix = fs.realpathSync(fixtureRoot) + path.sep;
    for (const entry of entries) {
      const checkout = fs.realpathSync(entry.slice("worktree ".length));
      if (!checkout.startsWith(prefix)) throw new Error(`Worktree outside benchmark fixture: ${checkout}`);
    }
  }
  return entries.length;
}

// Both apps use a real Enter keydown and the first animation frame with the
// submitted prompt visible in the conversation, outside the editable composer.
async function measurePromptFrame(page, selector, prompt) {
  await page.evaluate(({ selector, prompt }) => {
    window.benchmarkPromptFrame = new Promise((resolve) => {
      document.addEventListener("keydown", function onKey(event) {
        if (event.key !== "Enter") return;
        document.removeEventListener("keydown", onKey, true);
        const start = performance.now();
        const observe = () => {
          const visible = [...document.querySelectorAll(selector)].some((node) =>
            node.checkVisibility() && node.innerText.includes(prompt));
          if (visible) resolve(Math.round(performance.now() - start));
          else if (performance.now() - start > 20_000) resolve(null);
          else requestAnimationFrame(observe);
        };
        requestAnimationFrame(observe);
      }, true);
    });
  }, { selector, prompt });
  await page.keyboard.press("Enter");
  const duration = await page.evaluate(() => window.benchmarkPromptFrame);
  if (duration === null) throw new Error("Submitted prompt never appeared in the conversation");
  return duration;
}

async function readSendPhases(app) {
  return await app.evaluate(() => {
    const events = globalThis.__PWRAGENT_E2E_MAIN_PROCESS_TIMING__?.().listings.events ?? [];
    const start = events.findLast((e) => e.stage === "workflow" && e.phase === "start" && e.query === "first-send");
    if (!start) throw new Error("Missing first-send diagnostics");
    const phases = {};
    const ends = new Map(events.filter((e) => e.phase === "end").map((e) => [e.id, e]));
    const finish = ends.get(start.id);
    if (!finish || finish.outcome !== "ok") throw new Error("First send did not complete successfully");
    const ids = new Set([start.id]);
    for (const event of events.filter((e) => e.stage === "workflow" && e.phase === "start" && e.at <= finish.at)) {
      if (event.id !== start.id && !ids.has(event.parentId)) continue;
      ids.add(event.id);
      const end = ends.get(event.id);
      if (end && end.at <= finish.at) {
        phases[event.query] = { offsetMs: event.at - start.at, durationMs: end.durationMs };
      }
    }
    return phases;
  });
}

async function waitForTranscriptToken(page, token, timeoutMs = 90_000) {
  let approvalClicks = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await page.evaluate((expected) => {
      const replies = document.querySelectorAll('.transcript-message--assistant, [data-message-role="assistant"]');
      const approveBtn = [...document.querySelectorAll("button")].find((btn) =>
        /^(Approve|Approve once|Allow|Accept|Run)$/i.test((btn.textContent ?? "").trim()),
      );
      return {
        matched: [...replies].some((reply) => reply.checkVisibility() && reply.innerText.includes(expected)),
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
  try {
    return await benchmarkPwrAgentReadyProvider(tmpRoot);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function benchmarkPwrAgentReadyProvider(tmpRoot) {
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

  let app;
  try {
    const t0 = performance.now();
    app = await electron.launch({
      executablePath: pwragentElectronBinary,
      args: [desktopRoot, `--user-data-dir=${userDataDir}`, "--use-mock-keychain"],
      cwd: desktopRoot,
      env: { ...env, PWRAGENT_E2E_MAIN_PROCESS_TIMING: "1" },
    });
    const page = await app.firstWindow();
    const child = app.process();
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

    // Keep the live Codex login while the disposable profile owns both checkouts.
    const storage = await page.evaluate(async () => {
      const { snapshot } = await window.pwragent.writeSettingsConfig({ patch: { worktrees: { storage: "in-repo" } } });
      return snapshot.worktrees.storage.value;
    });
    if (storage !== "in-repo") throw new Error("Could not isolate benchmark worktrees");

    const tAddRepo = performance.now();
    await page.evaluate(async (folder) => await window.pwragent.registerDirectoryFromDisk({ path: folder }), repoDir);
    const addRepoMs = Math.round(performance.now() - tAddRepo);

    await page.getByRole("tab", { name: "Directories" }).click();
    const launchpadBtn = page.getByRole("button", { name: "Open new thread launchpad for bench-repo" }).first();
    await launchpadBtn.waitFor({ state: "visible", timeout: 10_000 });
    await launchpadBtn.click({ force: true });

    const t1Box = page.getByRole("textbox", { name: "New thread" });
    await t1Box.waitFor({ state: "visible", timeout: 10_000 });
    const workspaceMode = page.getByRole("group", { name: "Workspace mode" });
    if (await workspaceMode.getAttribute("data-value") !== "local") throw new Error("Expected a local first thread");
    await t1Box.fill(
      'Read README.md in the current directory and reply with ONLY the exact token after "Token: " (no other words).',
    );
    const t1SendStart = performance.now();
    const t1PromptFrameMs = await measurePromptFrame(page, ".launchpad-submitted-message, .transcript-message--user", "Read README.md in the current directory");
    await page.getByRole("textbox", { name: "Reply" }).waitFor({ state: "visible", timeout: 30_000 });
    const t1ReplyVisibleMs = Math.round(performance.now() - t1SendStart);
    const t1Turn = await waitForTranscriptToken(page, "BENCH-ALPHA-742");
    const t1EndToEndMs = Math.round(performance.now() - t1SendStart);
    const t1Phases = await readSendPhases(app);

    // Thread 2 in an isolated Git worktree
    await launchpadBtn.click({ force: true });
    const t2Box = page.getByRole("textbox", { name: "New thread" });
    await t2Box.waitFor({ state: "visible", timeout: 15_000 });
    await workspaceMode.getByRole("button", { name: "New worktree" }).click();
    await page.waitForFunction(() => document.querySelector('[role="group"][aria-label="Workspace mode"]')?.dataset.value === "worktree");
    await t2Box.fill(
      "Read src/math.ts in the current directory and reply with ONLY the exported function name (no other words).",
    );
    const t2SendStart = performance.now();
    const t2PromptFrameMs = await measurePromptFrame(page, ".launchpad-submitted-message, .transcript-message--user", "Read src/math.ts in the current directory");
    await page.getByRole("textbox", { name: "Reply" }).waitFor({ state: "visible", timeout: 30_000 });
    const t2ReplyVisibleMs = Math.round(performance.now() - t2SendStart);
    const t2Turn = await waitForTranscriptToken(page, "sumPair");
    const t2EndToEndMs = Math.round(performance.now() - t2SendStart);
    const t2Phases = await readSendPhases(app);

    const worktreeCount = countWorktrees(repoDir, tmpRoot);
    if (worktreeCount !== 2) throw new Error(`Expected two worktrees, found ${worktreeCount}`);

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
        t1PromptFrameMs,
        t2PromptFrameMs,
        t1ReplyVisibleMs,
        t2ReplyVisibleMs,
        reopenT1Ms,
        reopenT2Ms,
      },
      materializationPhases: { t1Phases, t2Phases },
      liveProviderTurnTimingsMs: {
        t1EndToEndMs,
        t1AfterReplyVisibleMs: t1EndToEndMs - t1ReplyVisibleMs,
        t2EndToEndMs,
        t2AfterReplyVisibleMs: t2EndToEndMs - t2ReplyVisibleMs,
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
    await app?.close();
  }
}

async function selectT3Model(page, model) {
  const picker = page.locator("[data-chat-provider-model-picker]");
  const selection = () => picker.getAttribute("aria-label");
  const normalize = (name) => name?.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
  const matches = (label) => normalize(label?.split(",")[0]) === normalize(model);
  if (!matches(await selection())) {
    await picker.click();
    const menu = page.locator("[data-model-picker-content]");
    await menu.getByPlaceholder(/Search models/i).fill(model);
    const options = menu.getByRole("option");
    const names = await options.allTextContents();
    const index = names.findIndex((name) => matches(name));
    if (index < 0) throw new Error(`T3 Code does not offer ${model}. Matches: ${names.join(", ")}`);
    await options.nth(index).click();
    if (await menu.isVisible()) await page.keyboard.press("Escape");
  }
  const label = await selection();
  if (!matches(label)) throw new Error(`Expected T3 Code model ${model}, composer reports ${label}`);
  return label;
}

async function runT3CodeReadyProvider(t3Binary, model) {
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
    HOME: tmpRoot,
    CODEX_HOME: process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"),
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

    const t1Model = await selectT3Model(page, model);
    await composer.click();
    await page.keyboard.type(
      'Read README.md in the current directory and reply with ONLY the exact token after "Token: " (no other words).',
    );
    const t1SendStart = performance.now();
    const t1PromptFrameMs = await measurePromptFrame(page, "[data-user-message-body]", "Read README.md in the current directory");
    const t1Turn = await waitForTranscriptToken(page, "BENCH-ALPHA-742");
    const t1EndToEndMs = Math.round(performance.now() - t1SendStart);
    const t1Url = page.url();

    await page.getByRole("button", { name: "New thread in bench-repo", exact: true }).click();
    const workspaceBtn = page.locator('[data-composer-shortcut="composer.workspace"]');
    await workspaceBtn.waitFor({ state: "visible", timeout: 5_000 });
    await workspaceBtn.click();
    await page
      .getByRole("menuitem", { name: /New worktree/i })
      .or(page.getByRole("menuitemradio", { name: /New worktree/i }))
      .or(page.getByText(/New worktree/i))
      .first()
      .click();

    const composer2 = page.locator('[contenteditable="true"], textarea').first();
    const t2Model = await selectT3Model(page, model);
    await composer2.click();
    await page.keyboard.type(
      "Read src/math.ts in the current directory and reply with ONLY the exported function name (no other words).",
    );
    const t2SendStart = performance.now();
    const t2PromptFrameMs = await measurePromptFrame(page, "[data-user-message-body]", "Read src/math.ts in the current directory");
    const t2Turn = await waitForTranscriptToken(page, "sumPair");
    const t2EndToEndMs = Math.round(performance.now() - t2SendStart);
    const t2Url = page.url();

    const worktreeCount = countWorktrees(repoDir);
    if (worktreeCount !== 2) throw new Error(`Expected two worktrees, found ${worktreeCount}`);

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
        t1PromptFrameMs,
        t2PromptFrameMs,
        reopenT1Ms,
        reopenT2Ms,
      },
      liveProviderTurnTimingsMs: {
        t1EndToEndMs,
        t2EndToEndMs,
      },
      modelSelection: { t1Model, t2Model },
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
    if (runT3) results.push(await runT3CodeReadyProvider(options.t3App, options.t3Model));
  }
  console.log(JSON.stringify({ recordedAt: new Date().toISOString(), results }, null, 2));
}

await main();
