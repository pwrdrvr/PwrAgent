import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

test("Dreaming separates scanning, scheduling, starting and tracking at every Factory width", async ({ page }) => {
  await page.goto("/factory-v3-1.html");
  const trigger = page.getByRole("button", { name: "Dreaming", exact: true });
  await expect(trigger).toBeVisible();
  await page.evaluate(() => {
    const actor = { backend: "codex", threadId: "build-agent" };
    const project = { key: "directory:/Users/harold/pwrdrvr/PwrAgnt", path: "/Users/harold/pwrdrvr/PwrAgnt", label: "PwrAgnt" };
    const todo = {
      ...actor, id: "fix-1", key: "dream-build-" + "a".repeat(64), status: "open", title: "Cache unchanged checks", sourceProject: project,
      action: { type: "start_thread", workMode: "worktree", executionMode: "default", prompt: "Reuse checks by revision. Verify cache invalidation." },
    };
    const mutations: unknown[] = [];
    let schedule: unknown;
    const evaluations: unknown[] = [];
    const host = window as unknown as { pwragent: object; mutations: unknown[] };
    host.mutations = mutations;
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
        if (request.action === "run" || request.action === "track") mutations.push(request);
        if (request.action === "track") evaluations.push({
          id: todo.id, slug: "ci-checks", metric: "failurePct", before: 37.5, beforeRuns: 8, afterRuns: 0,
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
          preview: request.action === "preview" && request.projectKey === project.key
            ? { projectKey: project.key, candidates: [proposal], proposals: [proposal], estimatedUsd: 0.001, sampled: true } : undefined,
        };
      },
      listThreadTodos: async () => ({ todos: todo.status === "open" ? [todo] : [] }),
      resolveThreadTodo: async () => ({ todo }),
      runThreadTodoAction: async (request: object) => {
        mutations.push(request);
        todo.status = "done";
        return { todo: { ...todo, startedThread: { backend: "codex", threadId: "fix-thread" } } };
      },
    });
  });
  const mutations = () => page.evaluate(() => (window as unknown as { mutations: unknown[] }).mutations);
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Dreaming" });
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
  await dialog.getByText("Review to-do").click();
  await expect(dialog.getByText("docs/checks.md")).toBeVisible();
  expect(await mutations()).toEqual([]);
  const start = dialog.getByRole("button", { name: "Start in worktree" });
  for (const theme of ["dark", "light"] as const) {
    await page.evaluate(value => window.factoryInvariants!.setTheme(value), theme);
    for (const width of [420, 650, 1100, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      if (process.env.FACTORY_DREAMING_CAPTURE) {
        await dialog.locator(".factory-slideover__body").evaluate(element => { element.scrollTop = 0; });
        await page.evaluate(() => window.factoryInvariants!.waitSettled());
        await page.screenshot({ path: resolve(process.env.FACTORY_DREAMING_CAPTURE, theme + "-" + width + "-top.png") });
      }
      await start.scrollIntoViewIfNeeded();
      await page.evaluate(() => window.factoryInvariants!.waitSettled());
      const check = await page.evaluate(() => window.factoryInvariants!.checkSurface({
        rootSelector: ".factory-slideover", surface: "Dreaming",
      }));
      expect(check.stats.checkedControls).toBeGreaterThan(5);
      expect(check.stats.hitTestedControls).toBeGreaterThan(2);
      expect(check.violations).toEqual([]);
      if (process.env.FACTORY_DREAMING_CAPTURE) await page.screenshot({
        path: resolve(process.env.FACTORY_DREAMING_CAPTURE, theme + "-" + width + ".png"),
      });
    }
    expect((await runAxeAudit(page, ".factory-slideover")).violations).toEqual([]);
  }
  await dialog.getByRole("button", { name: "Schedule daily" }).click();
  await expect(dialog).toContainText("Scheduled · Daily");
  await dialog.getByRole("button", { name: "Run now" }).click();
  await expect(dialog).toContainText("Run requested");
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
  const projectKey = "directory:/Users/harold/pwrdrvr/PwrAgnt";
  expect(await mutations()).toEqual([
    expect.objectContaining({ scriptInput: { projectKey }, enabled: true, dailyRunLimit: 1 }),
    expect.objectContaining({ action: "run", projectKey }),
    expect.objectContaining({ id: "fix-1", seenExecutionMode: "default", workMode: "worktree" }),
    expect.objectContaining({ action: "track", todoId: "fix-1" }),
  ]);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test("an unassigned scan requires an explicit target and a fresh matching to-do", async ({ page }) => {
  await page.goto("/factory-v3-1.html");
  const trigger = page.getByRole("button", { name: "Dreaming", exact: true });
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
  const dialog = page.getByRole("dialog", { name: "Dreaming" });
  await expect(dialog).toContainText("Partial schedule list");
  await expect(dialog.getByRole("button", { name: "Schedule daily" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Preview scan" }).click();
  await expect(dialog).toContainText("Cost unmeasured");
  await dialog.getByText("Review to-do").click();
  const start = dialog.getByRole("button", { name: "Start in worktree" });
  await expect(start).toHaveCount(0);
  await dialog.getByRole("combobox", { name: "Unassigned work destination" }).click();
  await page.getByRole("option", { name: /Unassigned → PwrAgnt/ }).click();
  await dialog.getByRole("button", { name: "Preview scan" }).click();
  await dialog.getByText("Review to-do").click();
  await page.evaluate(() => (window as unknown as { pwragent: { changePrompt: () => void } }).pwragent.changePrompt());
  await start.click();
  await expect(dialog).toContainText("This proposal changed");
  await dialog.getByRole("button", { name: "Refresh" }).click();
  await expect(dialog).toContainText("Replace lockfile");
  await dialog.getByRole("button", { name: "Dismiss" }).click();
  await expect(dialog).toContainText("Owner is offline");
  await dialog.getByRole("button", { name: "Dismiss" }).click();
  await expect(dialog).toContainText("Dismissed · Add cache");
  await expect(start).toHaveCount(0);
  const dismiss = { id: "draft", status: "dismissed" };
  expect(await page.evaluate(() => (window as unknown as { mutations: unknown[] }).mutations)).toEqual([dismiss, dismiss]);
});
