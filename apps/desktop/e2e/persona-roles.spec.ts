import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteOverlayStore } from "../src/main/storage/overlay-store-sqlite";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { seedProfileOverlayState } from "./fixtures/overlay-state-seeding";
import { stateDbPathForHomeRoot } from "./fixtures/readme-state-seeding";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";

const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));

const capture = process.env.PWRAGENT_FACTORY_OWNER_CAPTURE_DIR;

test("manage a role without granting tools or dispatching a worker", async () => {
  const app = await launchElectronApp({
    fixturePath,
    async preLaunchHook(root) {
      const checkout = path.join(await realpath(root), "mail");
      const projectKey = "directory:" + checkout;
      await mkdir(checkout);
      await seedProfileOverlayState(root, {
        directoryLaunchpads: [{
          directoryKey: projectKey, directoryKind: "directory", directoryLabel: "Inbox tools",
          directoryPath: checkout, registeredAt: 1, createdAt: 1, updatedAt: 1,
          backend: "codex", workMode: "local", executionMode: "default", prompt: "",
        }],
        threads: ["Inbox Agent", "Docs Agent"].map((name, i) => ({
          backend: "codex", threadId: i ? "docs" : "thread-smoke", extraLinkedDirectories: [],
          agent: { name, instructionLineCount: 0, instructionsTooLong: false, updatedAt: 1 },
        })),
      });
      const db = StateDb.open(stateDbPathForHomeRoot(root));
      try {
        const roles = new AssignedAgentStore(db, () => true);
        roles.upsert({
          defaultBackend: "codex", defaultModel: "fixture", defaultReasoningEffort: "medium",
          scope: "profile", mode: "singleton", name: "Operations", slug: "ops", description: "Intake",
        });
        const role = roles.upsert({
          defaultBackend: "codex", defaultModel: "fixture", defaultReasoningEffort: "medium",
          scope: "project", projectKey, mode: "singleton", name: "Project triage", slug: "triage",
          toolAllowlist: ["get_current_turn_input_source"], description: "Read incoming issues",
        });
        roles.bind(role, { backend: "codex", threadId: "triage-worker" });
        roles.start({
          parent: { backend: "codex", threadId: "parent" },
          child: { backend: "codex", threadId: "thread-smoke", turnId: "demo" },
          title: "Triage", startedAt: 1, status: "completed",
          workflow: { slug: "inbox", runId: "demo", nodeId: "triage" },
        });
      } finally {
        db.close();
      }
    },
    env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
  });
  try {
    const [page] = await Promise.all([
      app.electronApp.waitForEvent("window"),
      app.window.getByRole("button", { name: "Open automations" }).first().click(),
    ]);
    await expect(page).toHaveURL(/#automations\?/);
    await page.getByRole("navigation", { name: "Automation navigation" })
      .getByRole("button", { name: "Agents", exact: true }).click();
    const panel = page.getByRole("region", { name: "Agents", exact: true });
    const button = (name: string) => panel.getByRole("button", { name, exact: true });
    const snapshot = async (name: string) => {
      if (!capture) return;
      await page.mouse.move(10, 10);
      await page.screenshot({ path: path.join(capture, name + ".png") });
    };
    await panel.getByRole("button", { name: /Inbox Agent/ }).click();
    await expect(panel.getByText("inbox · triage")).toBeVisible();
    await snapshot("linked");
    await panel.getByRole("button", { name: /Docs Agent/ }).click();
    await expect(panel.getByText("Relationships")).toHaveCount(0);
    await expect(panel.getByText("Thread unavailable")).toBeVisible();
    await expect(button("Open thread")).toHaveCount(0);
    await expect(panel.locator(".persona-worker")).not.toContainText(/All projects|unknown/i);
    await snapshot("unlinked");
    await panel.getByRole("button", { name: /Operations/ }).click();
    await expect(panel.getByText("No role limit. Worker permissions still apply.")).toBeVisible();
    await snapshot("unlimited");
    await panel.getByRole("button", { name: /Project triage/ }).click();
    await expect(panel.locator(".persona-worker")).toContainText("Inbox tools");
    await snapshot("project");
    await button("Create").click();
    const form = panel.getByRole("form", { name: "Create role" });
    await form.getByLabel("Name", { exact: true }).fill("Fixture reviewer");
    await expect(form.getByLabel("Slug")).toHaveValue("fixture-reviewer");
    await form.getByLabel("Description").fill("Fixture only");
    await snapshot("create");
    await button("Create role").click();
    await expect(panel.getByText(/None. Workers can’t call/)).toBeVisible();
    await snapshot("roles");
    await button("Edit").click();
    await expect(panel.getByRole("form", { name: "Edit role" })).toBeVisible();
    await snapshot("edit");
    await button("Cancel").click();
    await app.electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find(item => item.webContents.getURL().includes("#automations?"))!.setSize(760, 740);
    });
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(760);
    await snapshot("middle");
    await app.electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find(item => item.webContents.getURL().includes("#automations?"))!.setSize(560, 600);
    });
    await button("‹ Agents").click();
    await panel.getByRole("button", { name: /Fixture reviewer/ }).click();
    await expect(button("‹ Agents")).toBeVisible();
    expect(await panel.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    if (capture) await page.screenshot({ path: path.join(capture, "narrow.png") });
    // A role mutation in Automations must invalidate the main window's
    // grant projection without requiring the operator to reopen Thread Info.
    await app.window.evaluate(() => {
      const api = (window as Window & { pwragent?: DesktopApi }).pwragent!;
      document.body.dataset.roleChanges = "0";
      api.onPersonaDirectoryChanged!(() => {
        document.body.dataset.roleChanges = String(Number(document.body.dataset.roleChanges) + 1);
      });
    });
    await button("Pause").click();
    await expect(app.window.locator("body")).toHaveAttribute("data-role-changes", "1");
    await button("Resume").click();
    await expect(app.window.locator("body")).toHaveAttribute("data-role-changes", "2");
    await app.electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find(item => item.webContents.getURL().includes("#automations?"))!.setSize(1180, 1040);
    });
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1180);
    await button("Duplicate").click();
    await expect(form.getByLabel("Slug")).toHaveValue("fixture-reviewer-copy");
    await snapshot("duplicate");
    await form.getByLabel("Slug").fill("fixture-reviewer");
    await expect(button("Create role")).toBeDisabled();
    await button("Cancel").click();
    await button("Discard").click();
    await button("Role actions").click();
    await panel.getByRole("menuitem", { name: "Delete…" }).click();
    await button("Delete").click();
    await expect(panel.getByText("Fixture reviewer", { exact: true })).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("an open Thread Info drops the effective grant when its role is paused", async ({}, testInfo) => {
  const replay = testInfo.outputPath("grant-replay.json");
  await writeFile(replay, (await readFile(fixturePath, "utf8")).replaceAll(
    "The replay harness is live.", "Inspect the [worker](pwragent://thread/thread-smoke?backend=codex).",
  ));
  const app = await launchElectronApp({
    fixturePath: replay,
    async preLaunchHook(root) {
      const db = StateDb.open(stateDbPathForHomeRoot(root));
      try {
        const overlays = new SqliteOverlayStore(db);
        const worker = { backend: "codex" as const, threadId: "thread-smoke" };
        await overlays.setThreadAgent({ ...worker, agent: { name: "Fixture Agent" } });
        await overlays.setThreadExecutionMode({ ...worker, executionMode: "full-access" });
        const roles = new AssignedAgentStore(db, () => true);
        const role = roles.upsert({
          defaultBackend: "codex", defaultModel: "fixture", defaultReasoningEffort: "medium",
          scope: "profile", mode: "singleton", name: "Fixture role", slug: "fixture", description: "Fixture only",
          toolAllowlist: ["configure_factory_project_workflow"],
        });
        roles.bind(role, worker);
        roles.restrict(worker, role.toolAllowlist!);
        roles.start({
          parent: { backend: "codex", threadId: "parent" }, child: { ...worker, turnId: "fixture" },
          roleId: role.id, roleSlug: role.slug, agentMode: role.mode, title: "Fixture task", startedAt: 1, status: "completed",
        });
      } finally {
        db.close();
      }
    },
    env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
  });
  try {
    const chip = app.window.locator(".thread-chip").first();
    await expect(chip).toBeVisible();
    await chip.focus();
    const info = app.window.locator(".thread-info-card").first();
    await expect(info).toBeVisible();
    const grants = info.getByText("Effective grants", { exact: true });
    await expect(grants).toBeVisible();
    await expect(info.getByText("configure_factory_project_workflow")).toBeVisible();
    if (capture) await info.screenshot({ path: path.join(capture, "grants-before.png") });
    // Invoke the same operator action without taking focus from the thread chip.
    await app.window.evaluate(async () => {
      const api = (window as Window & { pwragent?: DesktopApi }).pwragent!;
      const role = (await api.readPersonaDirectory!()).roles.find(item => item.slug === "fixture")!;
      await api.mutatePersona!({ action: "pause", id: role.id, updatedAt: role.updatedAt });
    });
    await expect(grants).toHaveCount(0);
    await expect(info.getByText("Agent", { exact: true })).toBeVisible();
    if (capture) await info.screenshot({ path: path.join(capture, "grants-after.png") });
  } finally {
    await app.close();
  }
});
