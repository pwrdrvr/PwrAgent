import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { dreamingBatch } from "../src/main/workflows/dreaming-corrections";
import { runAxeAudit } from "./axe-audit";

test("Dreaming separates scanning, scheduling, starting and tracking at every Factory width", async ({ page }) => {
  await page.goto("/factory-v3-1.html");
  const trigger = page.getByRole("tab", { name: /^Dreaming/ });
  await expect(trigger).toBeVisible();
  await page.evaluate(() => {
    const actor = { backend: "codex", threadId: "build-agent" };
    const project = { key: "directory:/Users/harold/pwrdrvr/PwrAgnt", path: "/Users/harold/pwrdrvr/PwrAgnt", label: "PwrAgnt" };
    const todo = {
      ...actor, id: "fix-1", key: "dream-build-" + "a".repeat(64), status: "open", title: "Cache unchanged checks", sourceProject: project,
      dispatchDefaults: { thread: { backend: actor.backend }, lastDispatch: { backend: "claude", model: "opus", reasoningEffort: "high" } },
      action: { type: "start_thread", workMode: "worktree", executionMode: "default", prompt: "Reuse checks by revision. Verify cache invalidation." },
    };
    const mutations: unknown[] = [];
    let schedule: unknown;
    const evaluations: unknown[] = [];
    const host = window as unknown as { pwragent: object; mutations: unknown[]; scans: number };
    host.mutations = mutations;
    host.scans = 0;
    Object.assign(host.pwragent, {
      readFactoryPortfolios: async () => ({ groups: [{ name: "Tools", revision: 1, members: [{ projectKey: project.key }] }] }),
      readDreamingSchedules: async () => ({
        schedules: [
          { ...actor, threadId: "profile-agent", id: "profile", status: "paused", schedule: { kind: "interval", every: 24, unit: "hours" } },
          ...(schedule ? [schedule] : []),
        ],
        truncated: false,
      }),
      createAutomation: async (request: { scriptInput: object }) => {
        mutations.push(request);
        schedule = { ...request, ...request.scriptInput, status: "enabled", id: "dream" };
        return { automation: schedule };
      },
      pauseAutomation: async () => {},
      readAutomationSavings: async () => ({ savedUsd: { p50: 82, low: 30, high: 130 }, measuredUsd: 21, estimatedUsd: 2 }),
      dreaming: async (request: { action: string; projectKey?: string }) => {
        if (request.action === "preview") host.scans++;
        if (request.action === "run" || request.action === "track") mutations.push(request);
        if (request.action === "track") evaluations.push({
          id: todo.id, slug: "ci-checks", projectKey: project.key, sampled: true, metric: "failurePct", before: 37.5, beforeRuns: 8, afterRuns: 0,
          status: "collecting", startedAt: Date.now(),
        });
        const proposal = {
          actor, key: todo.key, kind: "script", title: todo.title, detail: "The same revision was checked repeatedly.",
          plan: "Skip identical inputs.", verification: ["Check a fresh revision."], source: "workflow", slug: "ci-checks",
          projectKey: project.key, todoId: todo.id, status: todo.status, runs: 8, micros: 8000000, tokens: 12000,
          failures: 3, retries: 2, lastAt: 1798500000000, knowledge: [{ citation: "docs/checks.md", text: "Cache <revision> only." }],
        };
        return {
          last: { actor, status: "completed", at: proposal.lastAt }, evaluations,
          startedFixes: todo.status === "done" && !evaluations.length ? [{
            actor, todoId: todo.id, title: todo.title, projectKey: project.key, startedThread: { backend: "claude", threadId: "fix-thread" },
          }] : [],
          preview: request.action === "preview" && request.projectKey === project.key
            ? { projectKey: project.key, candidates: [proposal], proposals: [proposal], estimatedUsd: 0.001, sampled: true } : undefined,
        };
      },
      listThreadTodos: async () => ({ todos: todo.status === "open" ? [todo] : [] }),
      resolveThreadTodo: async () => ({ todo }),
      runThreadTodoAction: async (request: object) => {
        mutations.push(request);
        todo.status = "done";
        return { todo: { ...todo, startedThread: { backend: "claude", threadId: "fix-thread" } } };
      },
    });
  });
  const mutations = () => page.evaluate(() => (window as unknown as { mutations: unknown[] }).mutations);
  await trigger.click();
  const dialog = page.getByRole("tabpanel", { name: "Dreaming" });
  await dialog.getByRole("combobox", { name: "Project group" }).click();
  await page.getByRole("option", { name: "Tools" }).click();
  await dialog.getByRole("combobox", { name: "Scan scope" }).click();
  await page.getByRole("option", { name: /PwrAgnt/ }).click();
  await expect(dialog).toContainText("Not scheduled");
  await dialog.getByText("All schedules", { exact: false }).click();
  await expect(dialog.getByText("Entire local profile · Paused · Daily")).toBeVisible();
  await dialog.getByText("All schedules", { exact: false }).click();
  await dialog.getByRole("button", { name: "Preview scan" }).click();
  await expect(dialog).toContainText("3 failures");
  await expect(dialog).toContainText("Preview can search project notes locally. It skips paid classification.");
  await dialog.getByText("Review to-do").click();
  await expect(dialog.getByText("docs/checks.md")).toBeVisible();
  await expect(dialog).toContainText("claude · opus · high");
  expect(await mutations()).toEqual([]);
  const start = dialog.getByRole("button", { name: "Start in worktree" });
  await page.keyboard.press("Escape");
  await expect(dialog.getByText("Review to-do")).toBeFocused();
  for (const theme of ["dark", "light"] as const) {
    await page.evaluate(value => window.factoryInvariants!.setTheme(value), theme);
    for (const width of [420, 650, 959, 960, 1100, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      if (process.env.FACTORY_DREAMING_CAPTURE) {
        await dialog.evaluate(element => { element.scrollTop = 0; });
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        await page.screenshot({ path: resolve(process.env.FACTORY_DREAMING_CAPTURE, theme + "-" + width + "-top.png") });
      }
      const surface = await page.evaluate(() => window.factoryInvariants!.checkSurface({
        rootSelector: ".factory-dream--tab", surface: "Dreaming tab",
      }));
      expect(surface.violations).toEqual([]);
      await dialog.getByText("Review to-do").click();
      await start.scrollIntoViewIfNeeded();
      await page.evaluate(() => window.factoryInvariants!.waitSettled());
      const check = await page.evaluate(() => window.factoryInvariants!.checkSurface({
        rootSelector: ".factory-slideover", surface: "Dreaming",
      }));
      expect(check.stats.checkedControls).toBeGreaterThan(2);
      expect(check.stats.hitTestedControls).toBeGreaterThan(2);
      expect(check.violations).toEqual([]);
      if (process.env.FACTORY_DREAMING_CAPTURE) await page.screenshot({
        path: resolve(process.env.FACTORY_DREAMING_CAPTURE, theme + "-" + width + ".png"),
      });
      await page.keyboard.press("Escape");
    }
    expect((await runAxeAudit(page, ".factory-dream--tab")).violations).toEqual([]);
  }
  await dialog.getByRole("button", { name: "Schedule daily" }).click();
  await expect(dialog).toContainText("Scheduled · Daily");
  await dialog.getByRole("button", { name: "Run now" }).click();
  await expect(dialog).toContainText("Run requested");
  await dialog.getByText("Review to-do").click();
  await start.click();
  await expect(dialog).toContainText("Worktree started");
  await expect(dialog.getByRole("button", { name: "Open fix thread" })).toBeVisible();
  await dialog.getByRole("button", { name: "Mark live…" }).click();
  await dialog.getByRole("button", { name: "Track 7 days" }).click();
  await expect(dialog).toContainText("ci-checks · collecting");
  await expect(dialog).toContainText("37.5% (8 turns)");
  await page.setViewportSize({ width: 650, height: 900 });
  await page.evaluate(() => window.factoryInvariants!.waitSettled());
  expect(await page.evaluate(() => !!document.activeElement?.closest(".factory-split"))).toBe(false);
  if (process.env.FACTORY_DREAMING_CAPTURE) {
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(value => window.factoryInvariants!.setTheme(value), theme);
      for (const width of [650, 1100, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await dialog.getByText("ci-checks · collecting").scrollIntoViewIfNeeded();
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        await page.screenshot({ path: resolve(process.env.FACTORY_DREAMING_CAPTURE, theme + "-" + width + "-tracked.png") });
      }
    }
  }
  expect(await page.evaluate(() => (window as unknown as { scans: number }).scans)).toBe(1);
  const projectKey = "directory:/Users/harold/pwrdrvr/PwrAgnt";
  expect(await mutations()).toEqual([
    expect.objectContaining({ scriptInput: { projectKey }, enabled: true, dailyRunLimit: 1 }),
    expect.objectContaining({ action: "run", projectKey }),
    expect.objectContaining({ id: "fix-1", seenExecutionMode: "default", workMode: "worktree",
      modelSettings: { backend: "claude", model: "opus", reasoningEffort: "high" } }),
    expect.objectContaining({ action: "track", todoId: "fix-1" }),
  ]);
  await trigger.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("tab", { name: /^Backlog/ })).toBeFocused();
  await page.keyboard.press("4");
  await expect(trigger).toHaveAttribute("aria-selected", "true");
  await expect(dialog).toContainText("37.5% (8 turns)");
});

test("a profile-only owner cannot imply scope or complete coverage", async ({ page }) => {
  await page.goto("/factory-v3-1.html");
  const trigger = page.getByRole("tab", { name: /^Dreaming/ });
  await expect(trigger).toBeVisible();
  await page.evaluate(() => {
    Object.assign((window as unknown as { pwragent: object }).pwragent, {
      readFactoryPortfolios: async () => ({ groups: [] }),
      readDreamingSchedule: async () => undefined,
      dreaming: async () => ({ evaluations: [], preview: { candidates: [], sampled: false, estimatedUsd: 0 } }),
    });
  });
  await trigger.click();
  const dialog = page.getByRole("tabpanel", { name: "Dreaming" });
  await dialog.getByRole("button", { name: "Preview scan" }).click();
  await expect(dialog).toContainText("Coverage unknown");
  await expect(dialog).not.toContainText("No recurring work found");
  await expect(dialog.getByRole("combobox", { name: "Scan scope" })).toHaveCount(0);
});

test("a completed proposal alone does not authorize tracking", async ({ page }) => {
  await page.goto("/factory-v3-1.html");
  const trigger = page.getByRole("tab", { name: /^Dreaming/ });
  await expect(trigger).toBeVisible();
  await page.evaluate(() => {
    const actor = { backend: "codex", threadId: "agent" };
    Object.assign((window as unknown as { pwragent: object }).pwragent, {
      readFactoryPortfolios: async () => ({ groups: [] }),
      readDreamingSchedules: async () => ({ schedules: [], truncated: false }),
      dreaming: async ({ projectKey }: { projectKey?: string }) => ({ evaluations: [], preview: {
        projectKey, candidates: [], sampled: false, estimatedUsd: 0, coverage: { eligible: 1, read: 1, failed: 0, omitted: 0 },
        proposals: [{ actor, projectKey, key: "dream-build-" + "a".repeat(64), todoId: "older", title: "Repair",
          kind: "script", status: "done", verification: [], runs: 2, tokens: 0, micros: 0, lastAt: 1 }],
      } }),
    });
  });
  await trigger.click();
  const dialog = page.getByRole("tabpanel", { name: "Dreaming" });
  await dialog.getByRole("button", { name: "Preview scan" }).click();
  await expect(dialog).toContainText("Complete scan");
  await expect(dialog).toContainText("Closed");
  await expect(dialog.getByRole("button", { name: "Mark live…" })).toHaveCount(0);
});

test("identical proposal hashes on different Agents keep separate expanded reviews", async ({ page }) => {
  await page.goto("/factory-v3-1.html");
  const trigger = page.getByRole("tab", { name: /^Dreaming/ });
  await expect(trigger).toBeVisible();
  await page.evaluate(() => {
    let reverse = false;
    Object.assign((window as unknown as { pwragent: object }).pwragent, {
      readFactoryPortfolios: async () => ({ groups: [] }),
      readDreamingSchedules: async () => ({ schedules: [], truncated: false }),
      dreaming: async ({ projectKey, action }: { projectKey?: string; action: string }) => {
        const proposals = ["first", "second"].map(threadId => ({
          actor: { backend: "codex", threadId }, projectKey, key: "dream-build-" + "a".repeat(64),
          title: threadId, detail: threadId + " evidence", kind: "script", status: "new",
          verification: [], runs: 2, tokens: 0, micros: 0, lastAt: 1,
        }));
        if (reverse) proposals.reverse();
        if (action === "preview") reverse = true;
        return { evaluations: [], preview: { projectKey, candidates: [], sampled: false, estimatedUsd: 0, proposals } };
      },
    });
  });
  await trigger.click();
  const dialog = page.getByRole("tabpanel", { name: "Dreaming" });
  const preview = dialog.getByRole("button", { name: "Preview scan" });
  await preview.click();
  await dialog.getByText("Review proposal").first().click();
  await expect(dialog.getByText(/first evidence/)).toBeVisible();
  await page.keyboard.press("Escape");
  await preview.click();
  await expect(dialog).toContainText("1. second");
  await dialog.getByText("Review proposal").last().click();
  await expect(dialog.getByText(/first evidence/)).toBeVisible();
});

test("an unassigned scan requires an explicit target and a fresh matching to-do", async ({ page }) => {
  await page.goto("/factory-v3-1.html");
  const trigger = page.getByRole("tab", { name: /^Dreaming/ });
  await expect(trigger).toBeVisible();
  await page.evaluate(() => {
    const actor = { backend: "codex", threadId: "agent" };
    const project = { key: "directory:/Users/harold/pwrdrvr/PwrAgnt", path: "/Users/harold/pwrdrvr/PwrAgnt", label: "PwrAgnt" };
    const card = {
      ...actor, id: "draft", key: "dream-build-" + "b".repeat(64), title: "Add cache", status: "open", targetProject: project,
      action: { type: "start_thread", workMode: "worktree", executionMode: "default", prompt: "Cache immutable dependencies" },
    };
    let reject = false;
    const host = window as unknown as { pwragent: object; mutations: unknown[] };
    host.mutations = [];
    Object.assign(host.pwragent, {
      readFactoryPortfolios: async () => ({ groups: [] }),
      readDreamingSchedules: async () => ({ schedules: [], truncated: true }),
      createAutomation: async () => { host.mutations.push("enroll"); },
      dreaming: async (request: { action: string; targetProjectKey?: string }) => {
        if (request.action === "run") host.mutations.push(request);
        const proposal = {
          key: card.key, kind: "script", title: card.title, detail: "Repeated dependency downloads",
          plan: "Use a cache", verification: [], source: "automation", slug: "install",
          targetProjectKey: request.targetProjectKey, todoId: card.id, status: card.status, runs: 3, micros: 0, tokens: 0,
          failures: 3, retries: 1, lastAt: 1798500000000,
        };
        return {
          last: { actor, status: "completed", at: proposal.lastAt }, evaluations: [],
          preview: request.action === "preview" ? { targetProjectKey: request.targetProjectKey, proposals: [proposal], candidates: [], sampled: false, estimatedUsd: 0 } : undefined,
        };
      },
      listThreadTodos: async () => ({ todos: card.status === "open" ? [structuredClone(card)] : [] }),
      runThreadTodoAction: async () => { host.mutations.push("started"); },
      resolveThreadTodo: async (request: unknown) => {
        host.mutations.push(request);
        if (!reject) {
          reject = true;
          throw new Error("Owner is offline");
        }
        card.status = "dismissed";
        return { todo: card };
      },
      changePrompt: () => { card.action.prompt = "Replace lockfile"; },
    });
  });
  await trigger.click();
  const dialog = page.getByRole("tabpanel", { name: "Dreaming" });
  await expect(dialog).toContainText("Partial schedule list");
  await expect(dialog.getByRole("button", { name: "Schedule daily" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Preview scan" }).click();
  await expect(dialog).toContainText("Cost unmeasured");
  await dialog.getByText("Review to-do").click();
  const start = dialog.getByRole("button", { name: "Start in worktree" });
  await expect(start).toHaveCount(0);
  await page.keyboard.press("Escape");
  await dialog.getByRole("combobox", { name: "Unassigned work destination" }).click();
  await page.getByRole("option", { name: /Unassigned → PwrAgnt/ }).click();
  await dialog.getByRole("button", { name: "Preview scan" }).click();
  await dialog.getByText("Review to-do").click();
  await page.evaluate(() => (window as unknown as { pwragent: { changePrompt: () => void } }).pwragent.changePrompt());
  await start.click();
  await expect(dialog).toContainText("This proposal changed");
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Refresh" }).click();
  await dialog.getByText("Review to-do").click();
  await expect(dialog).toContainText("Replace lockfile");
  await dialog.getByRole("button", { name: "Dismiss" }).click();
  await expect(dialog).toContainText("Unassigned → PwrAgnt · Owner is offline");
  await dialog.getByRole("button", { name: "Dismiss" }).click();
  await expect(dialog).toContainText("Dismissed · Add cache");
  await expect(start).toHaveCount(0);
  await page.keyboard.press("Escape");
  const dismiss = { id: "draft", status: "dismissed" };
  expect(await page.evaluate(() => (window as unknown as { mutations: unknown[] }).mutations)).toEqual([dismiss, dismiss]);
});

test("a saved review stays on its original Agent through navigation and a pending run", async ({ page }) => {
  await page.goto("/factory-v3-1.html");
  const trigger = page.getByRole("tab", { name: /^Dreaming/ });
  await expect(trigger).toBeVisible();
  await page.evaluate(() => {
    const host = window as unknown as { pwragent: object; calls: string[]; finishRun: () => void };
    host.calls = [];
    const actor = { backend: "codex", threadId: "repair-agent" };
    const key = "dream-build-" + "2".repeat(64);
    const row = { actor, key, todoId: "saved" };
    const at = Date.now() - 8 * 86400000;
    Object.assign(host.pwragent, {
      readFactoryPortfolios: async () => ({ groups: [] }),
      readDreamingSchedules: async () => ({
        schedules: [{ ...actor, id: "profile", status: "paused", schedule: { kind: "interval", every: 24, unit: "hours" } }],
        truncated: false,
      }),
      dreaming: async ({ action }: { action: string }) => {
        host.calls.push(action);
        if (action === "run") await new Promise<void>(resolve => { host.finishRun = resolve; });
        return {
          evaluations: [], scans: [{ at, sampled: true, actor, open: [row, row] }],
          reviewSources: [{ ...row, sources: [{ backend: "claude", threadId: "checked", title: "Source thread 2" }] }],
        };
      },
      listThreadTodos: async ({ threadId }: { threadId: string }) => ({
        todos: threadId === actor.threadId ? [{ id: row.todoId, key, ...actor, status: "open",
          title: "Reconcile manifests", action: { type: "start_thread", workMode: "worktree", prompt: "Verify" } }] : [],
      }),
    });
  });
  await page.keyboard.press("4");
  const tab = page.getByRole("tabpanel", { name: "Dreaming" });
  await expect(trigger).toContainText("1+ old");
  await expect(tab).toContainText("Reconcile manifests");
  const actions = () => page.evaluate(() => (window as unknown as { calls: string[] }).calls.filter(action => action !== "status"));
  expect(await actions()).toEqual([]);
  await tab.getByRole("button", { name: "Review to-do" }).click();
  await expect(tab.getByRole("button", { name: "Open source 2" })).toBeVisible();
  await page.keyboard.press("Escape");
  const run = tab.getByRole("button", { name: "Run now" });
  await run.click();
  await expect(run).toBeDisabled();
  await page.keyboard.press("3");
  await expect(tab).toBeHidden();
  await page.keyboard.press("4");
  await expect(run).toBeDisabled();
  await page.getByTestId("factory-scope").click();
  await page.getByTestId("factory-scope-menu").locator("[data-scope-filter-state]").first().click();
  await page.keyboard.press("Escape");
  await expect(run).toBeDisabled();
  await page.evaluate(() => (window as unknown as { finishRun: () => void }).finishRun());
  await expect(tab).toContainText("Run requested");
  expect(await actions()).toEqual(["run"]);
  await page.setViewportSize({ width: 650, height: 900 });
  await page.getByTestId("factory-scope").click();
  await page.getByTestId("factory-scope-menu").locator('[data-scope-filter-state="neutral"]').first().click();
  await page.keyboard.press("Escape");
  await expect(tab).toContainText("Entire local profile");
  await expect(tab).not.toContainText("Run requested");
  await expect(tab.getByRole("button", { name: "Run now" })).toBeVisible();
  if (process.env.FACTORY_DREAMING_CAPTURE) {
    await page.screenshot({ path: resolve(process.env.FACTORY_DREAMING_CAPTURE, "all-tracked-650.png") });
  }
});

// Exercise the owner's real card format. An adoption follow-up carries
// evidence and a rule to check, whereas a new correction carries a patch.
async function sharedRepeat() {
  const now = Date.now();
  const adoptedAt = now - 86_400_000;
  const threads = Array.from({ length: 12 }, (_, i) => ({
    backend: "codex", threadId: i === 3 ? "private-reference" : "checked-" + i,
  }));
  const index = (id: string) => threads.findIndex(t => t.threadId === id);
  const host = {
    getCachedThreadSummary: ({ threadId }: { threadId: string }) => ({
      linkedDirectories: [{ path: index(threadId) < 3 ? "/app" : "/library" }],
    }),
    readDreamingEntries: async ({ threadId }: { threadId: string }) =>
      [adoptedAt - 3000, now - 1000].flatMap((at, period) => [
        { type: "message", role: "assistant", id: "a" + period, createdAt: at - 1 },
        { type: "message", role: "user", id: "b" + period, createdAt: at,
          text: index(threadId) < (period ? 4 : 6) ? "Always run tests before publishing." : "Thanks." },
      ]),
  } as unknown as Parameters<typeof dreamingBatch>[0];
  const scan = (adopted?: string) => dreamingBatch(host, {
    correctionSources: () => ({ threads, reviews: [], hasAdoptions: !!adopted }),
    correctionOutcomes: (keys: string[]) => adopted && keys.includes(adopted)
      ? [{ key: adopted, at: adoptedAt, status: "adopted", todoId: "first" }] : [],
  } as unknown as Parameters<typeof dreamingBatch>[1], adopted ? now : adoptedAt - 1,
    new AbortController().signal, [], undefined, new Set(["directory:/app", "directory:/library"]));
  const [item] = (await scan()).inputs;
  if (!item || !("rule" in item)) throw new Error("No shared correction");
  expect(item).toMatchObject({ runs: 6, projectRuns: [3, 3] });
  const [repeat] = (await scan(item.key)).repeats;
  if (!repeat || repeat.citations.length !== 4) throw new Error("Missing shared repeat evidence");
  return repeat;
}

test("a saved repeat shows the owner comparison and only verified sources", async ({ page }) => {
  const repeat = await sharedRepeat();
  await page.goto("/factory-v3-1.html");
  const trigger = page.getByRole("tab", { name: /^Dreaming/ });
  await expect(trigger).toBeVisible();
  await page.evaluate(correction => {
    const actor = { backend: "codex", threadId: "reviewer" };
    const review = { actor, key: correction.key, todoId: "correction" };
    const older = { actor, key: "dream-build-" + "d".repeat(64), todoId: "older" };
    const host = window as unknown as { pwragent: object; opened: string[] };
    host.opened = [];
    Object.assign(host.pwragent, {
      readFactoryPortfolios: async () => ({ groups: [] }),
      readDreamingSchedules: async () => ({ schedules: [], truncated: false }),
      readAutomationSavings: async () => ({ savedUsd: { low: 8, p50: 10, high: 12 }, estimatedUsd: 5, measuredUsd: 14 }),
      openFactoryThread: async (url: string) => { host.opened.push(url); },
      resolveThreadTodo: async () => { throw new Error("Unexpected dismiss"); },
      dreaming: async ({ action }: { action: string }) => {
        if (action !== "status" && action !== "preview") throw new Error("Unexpected mutation");
        return {
          preview: action === "preview" ? { sampled: false, estimatedUsd: 0, candidates: [],
            coverage: { eligible: 12, read: 12, omitted: 0, failed: 0 } } : undefined,
          scans: [{ at: Date.now() - 3600000, sampled: false, actor, open: [review] }],
          evaluations: [{ id: "untracked", projectKey: "directory:/Users/harold/pwrdrvr/pwragent-site",
            startedAt: 1, status: "improved", metric: "tokens", slug: "ci-checks", before: 1300, after: 510,
            beforeRuns: 3, afterRuns: 8 }, { id: "ci", startedAt: 1, status: "improved", metric: "failurePct", slug: "ci-checks",
            targetProjectKey: "directory:/Users/harold/pwrdrvr/PwrAgnt", before: 60, after: 15, beforeRuns: 10, afterRuns: 20, sampled: true }],
          reviewSources: [{ ...review, unavailable: 1, sources: correction.citations
            .filter(c => c.threadId !== "private-reference").map((c, i) => ({ ...c, title: "Source thread " + (i + 1) })) }],
        };
      },
      listThreadTodos: async () => ({ todos: [
        { ...actor, id: review.todoId, key: review.key, status: "open", title: correction.title, detail: correction.detail },
        { ...actor, id: older.todoId, key: older.key, status: "open", title: "Reduce CI retries",
          action: { type: "start_thread", workMode: "worktree", prompt: "Verify" } },
      ] }),
    });
  }, repeat);
  await trigger.click();
  const tab = page.getByRole("tabpanel", { name: "Dreaming" });
  await expect(trigger).toContainText("1");
  await tab.getByRole("button", { name: "Review to-do" }).first().click();
  const review = page.locator(".factory-slideover");
  await expect(review).toContainText("Shared · repeats by project A 3, B 1");
  await expect(review).toContainText("Before 6 corrections / 12 threads read");
  await expect(review).toContainText("After 4 corrections / 12 threads read");
  await expect(review).toContainText("Check whether the Agent loaded this rule");
  await expect(review).not.toContainText("Apply changes manually");
  await expect(review).not.toContainText("private-reference");
  await expect(review).toContainText("1 source is no longer available");
  await expect(review.getByRole("button", { name: /Open source/i })).toHaveCount(3);
  await expect(review.getByRole("button", { name: /Start in worktree|Mark live|Test draft/ })).toHaveCount(0);
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate(value => window.factoryInvariants!.setTheme(value), theme);
    for (const width of [650, 1100]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => window.factoryInvariants!.waitSettled());
      const check = await page.evaluate(() => window.factoryInvariants!.checkSurface({
        rootSelector: ".factory-slideover", surface: "Correction review",
      }));
      expect(check.violations).toEqual([]);
      if (process.env.FACTORY_DREAMING_CAPTURE) await page.screenshot({
        animations: "disabled", path: resolve(process.env.FACTORY_DREAMING_CAPTURE, theme + "-" + width + "-correction.png"),
      });
    }
  }
  await review.getByRole("button", { name: /Open source/i }).first().click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { opened: string[] }).opened)).toEqual([expect.stringContaining("checked-0")]);
  await page.keyboard.press("Escape");
  await expect(tab).toContainText("Not counted");
  await expect(tab).toContainText("pwragent-site · Not tracked");
  await expect(tab).toContainText("Review repeated correction · Run · tests before publishing");
  await expect(tab).toContainText("Unassigned → PwrAgnt · Partial sample");
  if (process.env.FACTORY_DREAMING_CAPTURE) {
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(value => window.factoryInvariants!.setTheme(value), theme);
      for (const width of [650, 1100]) {
        await page.setViewportSize({ width, height: 900 });
        await tab.getByText("Tracked repairs").evaluate(node => node.scrollIntoView({ block: "center" }));
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        await page.screenshot({ animations: "disabled", path: resolve(process.env.FACTORY_DREAMING_CAPTURE, theme + "-" + width + "-study.png") });
      }
    }
  }
  await tab.getByRole("button", { name: "Review to-do" }).last().click();
  await expect(review).toContainText("Source threads weren’t saved");
  await expect(review.getByRole("button", { name: /Open source/i })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await tab.getByRole("button", { name: "Preview scan" }).click();
  await expect(tab).toContainText("Includes open review-only to-dos");
  await expect(tab).not.toContainText("No recurring work found");
  await expect(trigger).toContainText("1");
  await page.setViewportSize({ width: 650, height: 900 });
  await tab.getByText("To review").evaluate(node => node.scrollIntoView({ block: "center" }));
  await captureState(page, "correction-after-preview");
});

async function captureState(page: import("@playwright/test").Page, name: string) {
  await page.evaluate(() => window.factoryInvariants!.waitSettled());
  if (process.env.FACTORY_DREAMING_CAPTURE) await page.screenshot({
    animations: "disabled", path: resolve(process.env.FACTORY_DREAMING_CAPTURE, name + "-650.png"),
  });
}

test("first run moves focus both ways and remote-only projects leave scanning opt-in", async ({ page }) => {
  await page.setViewportSize({ width: 650, height: 900 });
  await page.goto("/factory-v3-1.html?dreamingProjects=first");
  const setup = () => page.evaluate(() => {
    Object.assign((window as unknown as { pwragent: object }).pwragent, {
      readFactoryPortfolios: async () => ({ groups: [] }),
      readDreamingSchedules: async () => ({ schedules: [], truncated: false }),
      dreaming: async () => ({ evaluations: [] }),
      readAutomationSavings: async () => ({ savedUsd: { low: 0, p50: 0, high: 0 }, estimatedUsd: 0, measuredUsd: 0 }),
    });
  });
  const launch = page.getByRole("button", { name: "Dreaming" });
  await launch.focus();
  await setup();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: "Dreaming" })).toBeFocused();
  await captureState(page, "first-run");
  expect(await page.locator(".factory-dream__first").evaluate(row => row.getBoundingClientRect().height))
    .toBeLessThan(60);
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await expect(launch).toBeFocused();
  await page.goto("/factory-v3-1.html?dreamingProjects=remote");
  await setup();
  await page.getByRole("tab", { name: /^Dreaming/ }).click();
  await expect(page.getByText("Choose what to scan", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: /Preview scan|Run now/ })).toHaveCount(0);
  await captureState(page, "remote-only");
});

test("zero states and new repair limits are explicit at narrow widths", async ({ page }) => {
  await page.setViewportSize({ width: 650, height: 900 });
  await page.goto("/factory-v3-1.html?theme=light");
  const trigger = page.getByRole("tab", { name: /^Dreaming/ });
  await expect(trigger).toBeVisible();
  await page.evaluate(() => {
    const host = window as unknown as { pwragent: object; state: string };
    const actor = { backend: "codex", threadId: "reviewer" };
    Object.assign(host.pwragent, {
      readFactoryPortfolios: async () => ({ groups: [] }),
      readDreamingSchedules: async () => ({ schedules: [], truncated: false }),
      listThreadTodos: async () => ({ todos: [] }),
      readAutomationSavings: async () => ({ savedUsd: { low: 8, p50: 10, high: 12 }, estimatedUsd: 5, measuredUsd: 14 }),
      dreaming: async ({ action }: { action: string }) => ({
        evaluations: [], scans: !host.state ? [] : [{ actor, open: [], sampled: host.state === "partial",
          at: Date.now() - (host.state === "old" ? 8 : 1) * 86400000 }],
        preview: action === "preview" ? { sampled: false, estimatedUsd: 0, candidates: [],
          coverage: { eligible: 2, read: 2, omitted: 0, failed: 0 },
          proposals: ["build", "install", "check", "lint", "format"].map((slug, index) => ({
            key: "dream-build-" + String(index).repeat(64), kind: "script", title: "Reduce retries in " + slug,
            projectKey: "directory:/Users/harold/pwrdrvr/pwragent-site", slug, runs: 6, failures: 2, status: "new",
            source: "workflow", tokens: 12000, micros: 1500000,
          })) } : undefined,
      }),
    });
  });
  await trigger.click();
  const tab = page.getByRole("tabpanel", { name: "Dreaming" });
  for (const [state, expected] of [["unknown", "–"], ["old", "Old"], ["partial", "Partial"], ["complete", "0"], ["limit", "0"]] as const) {
    if (state === "unknown") await expect(tab).toContainText("No saved scan");
    else if (state === "limit") {
      await tab.getByRole("button", { name: "Preview scan" }).click();
      await expect(tab).toContainText("5 qualify. 2 more");
      await expect(tab.getByText("pwragent-site · Not tracked")).toHaveCount(5);
    } else {
      await page.evaluate(value => { (window as unknown as { state: string }).state = value; }, state);
      await tab.getByRole("button", { name: "Refresh" }).click();
    }
    await expect(trigger.locator(".factory-segmented__count")).toHaveText(expected);
    await captureState(page, state);
    const check = await page.evaluate(() => window.factoryInvariants!.checkSurface({
      rootSelector: ".factory-dream--tab", surface: "Dreaming reviews",
    }));
    expect(check.violations).toEqual([]);
  }
});
