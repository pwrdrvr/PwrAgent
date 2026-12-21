import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { PromptTemplateService } from "../src/main/saved-prompts/prompt-template-service";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import { seedProfileOverlayState } from "./fixtures/overlay-state-seeding";
import { stateDbPathForHomeRoot } from "./fixtures/readme-state-seeding";

const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));
const captureDir = process.env.PWRAGENT_COS_CAPTURE_DIR;
const CHIEF_INSTRUCTION =
  "Triage unfinished work, delegate an independent review, then return the top three decisions with links.";

const themes: ReadonlyArray<"dark" | "light"> = captureDir ? ["dark", "light"] : ["dark"];

for (const theme of themes) {
  test(`Chief of Staff usability journey (${theme})`, async () => {
    if (captureDir) await mkdir(captureDir, { recursive: true });
    let alphaKey = "";
    let betaKey = "";

    const app = await launchElectronApp({
      fixturePath,
      appearance: { theme },
      windowSize: { width: 1280, height: 860 },
      async preLaunchHook(root) {
        const realRoot = await realpath(root);
        const alphaCheckout = path.join(realRoot, "project-alpha");
        const betaCheckout = path.join(realRoot, "project-beta");
        alphaKey = "directory:" + alphaCheckout;
        betaKey = "directory:" + betaCheckout;
        await mkdir(alphaCheckout, { recursive: true });
        await mkdir(betaCheckout, { recursive: true });

        await seedProfileOverlayState(root, {
          directoryLaunchpads: [
            {
              directoryKey: alphaKey,
              directoryKind: "directory",
              directoryLabel: "Project Alpha",
              directoryPath: alphaCheckout,
              registeredAt: 1,
              createdAt: 1,
              updatedAt: 1,
              backend: "codex",
              workMode: "local",
              executionMode: "default",
              prompt: "",
            },
            {
              directoryKey: betaKey,
              directoryKind: "directory",
              directoryLabel: "Project Beta",
              directoryPath: betaCheckout,
              registeredAt: 2,
              createdAt: 2,
              updatedAt: 2,
              backend: "codex",
              workMode: "local",
              executionMode: "default",
              prompt: "",
            },
          ],
          threads: [
            {
              backend: "codex",
              threadId: "thread-smoke",
              extraLinkedDirectories: [
                {
                  id: alphaKey,
                  label: "Project Alpha",
                  path: alphaCheckout,
                  kind: "local",
                },
              ],
            },
          ],
        });

        const promptService = new PromptTemplateService(path.join(root, ".pwragent"));
        await promptService.upsert({
          name: "chief-of-staff-instructions",
          body: CHIEF_INSTRUCTION,
          description: "Chief of Staff instructions",
        });

        const db = StateDb.open(stateDbPathForHomeRoot(root));
        try {
          const roles = new AssignedAgentStore(db, () => true);
          const chief = roles.upsert({
            defaultBackend: "codex",
            defaultModel: "gpt-5.5",
            defaultReasoningEffort: "medium",
            scope: "project",
            projectKey: alphaKey,
            mode: "singleton",
            name: "Chief of Staff",
            slug: "chief-of-staff",
            description: "Standing triage and delegation for Project Alpha",
            instructionsTemplateId: "chief-of-staff-instructions",
            toolAllowlist: ["search_threads"],
          });
          const reviewer = roles.upsert({
            defaultBackend: "codex",
            defaultModel: "gpt-5.5",
            defaultReasoningEffort: "medium",
            scope: "project",
            projectKey: alphaKey,
            mode: "isolated",
            name: "Independent Reviewer",
            slug: "independent-reviewer",
            description: "Per-task independent review",
            toolAllowlist: ["read_thread"],
          });
          roles.upsert({
            defaultBackend: "codex",
            defaultModel: "gpt-5.5",
            defaultReasoningEffort: "medium",
            scope: "project",
            projectKey: betaKey,
            mode: "singleton",
            name: "Beta Lead",
            slug: "beta-lead",
            description: "Project Beta only — must never appear in Project Alpha threads",
            toolAllowlist: [],
          });

          // Bind Chief to a standing worker and seed one completed task with a Reviewer sub-task
          // plus one running task so both live and completed ThreadDelegations states are verified.
          roles.bind(chief, { backend: "codex", threadId: "worker-chief-1" });
          const doneDispatch = roles.beginDispatch({
            requestId: "req-done-1",
            roleId: chief.id,
            roleSlug: chief.slug,
            roleName: chief.name,
            projectKey: alphaKey,
            origin: { backend: "codex", threadId: "thread-smoke" },
            worker: { backend: "codex", threadId: "worker-chief-1", turnId: "turn-done-1" },
            title: "Triage unfinished work and return top three decisions",
            status: "completed",
          });
          roles.markDispatchResultDelivered(doneDispatch.dispatch.requestId);
          roles.start({
            parent: { backend: "codex", threadId: "worker-chief-1", turnId: "turn-done-1" },
            child: { backend: "codex", threadId: "worker-reviewer-1", turnId: "turn-rev-1" },
            roleId: reviewer.id,
            roleSlug: reviewer.slug,
            roleName: reviewer.name,
            agentMode: "isolated",
            model: "fixture",
            title: "Independent review of unfinished PRs",
            startedAt: Date.now() - 30_000,
            status: "completed",
          });
          roles.finish(
            { backend: "codex", threadId: "worker-reviewer-1", turnId: "turn-rev-1" },
            "completed",
          );

          roles.beginDispatch({
            requestId: "req-running-2",
            roleId: chief.id,
            roleSlug: chief.slug,
            roleName: chief.name,
            projectKey: alphaKey,
            origin: { backend: "codex", threadId: "thread-smoke" },
            worker: { backend: "codex", threadId: "worker-chief-1", turnId: "turn-run-2" },
            title: "Follow up on release blocker #3 after restart",
            status: "running",
          });
        } finally {
          db.close();
        }
      },
      env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
    });

    try {
      const snap = async (page: typeof app.window, name: string) => {
        if (!captureDir) return;
        await page.mouse.move(10, 10);
        await page.screenshot({ path: path.join(captureDir, `${name}-${theme}.png`) });
      };

      // 1. Open the seeded conversation thread-smoke in the main window.
      await app.window.evaluate(async () => {
        const api = (window as Window & {
          pwragent?: { openThreadInMainWindow?: (req: { backend: "codex"; threadId: string }) => Promise<void> };
        }).pwragent;
        await api?.openThreadInMainWindow?.({ backend: "codex", threadId: "thread-smoke" });
      });

      // Main window: ThreadDelegations card is visible with both running and completed tasks.
      const delegations = app.window.getByRole("region", { name: "Delegations" });
      await expect(delegations).toBeVisible();
      await expect(delegations).toContainText("Chief of Staff · Running");
      await expect(delegations).toContainText("Chief of Staff · Done");
      await expect(delegations).toContainText("1 sub-task");
      await expect(delegations.getByRole("button", { name: "Result in conversation" })).toBeVisible();
      await snap(app.window, "thread-delegations-running-and-result");

      // Open Thread Info → Agent → Delegate task… and confirm Beta Lead NEVER appears.
      const detailsTab = app.window.getByRole("tab", { name: /Details|Thread info|Thread/i }).first();
      if (await detailsTab.isVisible().catch(() => false)) {
        await detailsTab.click();
      }
      const delegateTrigger = app.window.getByRole("button", { name: "Delegate task…" });
      await expect(delegateTrigger).toBeVisible();
      await delegateTrigger.click();
      await expect(app.window.getByText("Delegate task")).toBeVisible();
      await expect(app.window.getByText("Beta Lead")).toHaveCount(0);
      await snap(app.window, "thread-info-delegate-form");
      await app.window.getByRole("button", { name: "Cancel" }).first().click();

      // 2. Open Automations → Agents and inspect Chief of Staff.
      const [automations] = await Promise.all([
        app.electronApp.waitForEvent("window"),
        app.window.getByRole("button", { name: "Open automations" }).first().click(),
      ]);
      await expect(automations).toHaveURL(/#automations\?/);
      await automations
        .getByRole("navigation", { name: "Automation navigation" })
        .getByRole("button", { name: "Agents", exact: true })
        .click();

      const panel = automations.getByRole("region", { name: "Agents", exact: true });
      await panel.getByRole("button", { name: /Chief of Staff/ }).click();

      // Expand Instructions disclosure to view exact read-only prompt text.
      const instructionsBtn = panel.getByRole("button", { name: /Instructions · chief-of-staff-instructions/ });
      await expect(instructionsBtn).toHaveAttribute("aria-expanded", "false");
      await instructionsBtn.click();
      await expect(instructionsBtn).toHaveAttribute("aria-expanded", "true");
      await expect(panel.getByText(CHIEF_INSTRUCTION)).toBeVisible();
      await snap(automations, "role-details-instructions");

      // Expand completed task to inspect Reviewer sub-task & Return to conversation.
      const doneTaskBtn = panel.getByRole("button", { name: /Triage unfinished work/ });
      await doneTaskBtn.click();
      await expect(panel.getByText(/Independent Reviewer · Per task · Done/)).toBeVisible();
      await snap(automations, "role-details-subtask");

      // Add tools grouped checklist & confirmation (nothing pre-ticked, explicit confirmation).
      await panel.getByRole("button", { name: "Add tools…" }).click();
      const dispatchBox = panel.getByRole("checkbox", { name: /assigned_agent_dispatch/ });
      const memoryBox = panel.getByRole("checkbox", { name: /agent_memory/ });
      await expect(dispatchBox).not.toBeChecked();
      await expect(memoryBox).not.toBeChecked();
      await dispatchBox.check();
      await memoryBox.check();
      await snap(automations, "add-tools-checklist");
      await panel.getByRole("button", { name: "Allow (2)" }).click();
      await expect(panel.getByText("Allow Chief of Staff to call these owner tools?")).toBeVisible();
      await snap(automations, "add-tools-confirm");
      await panel.getByRole("button", { name: "Allow", exact: true }).click();
      await expect(panel.getByText("Allowlist · 3")).toBeVisible();

      // Pause blocks Send task and displays blocking line + inline Resume.
      await panel.getByRole("button", { name: "Pause", exact: true }).click();
      await expect(panel.getByText("Paused. Resume to send tasks.")).toBeVisible();
      await expect(panel.getByRole("button", { name: "Send task", exact: true })).toBeDisabled();
      await snap(automations, "send-task-paused");
      await panel.getByRole("button", { name: "Resume", exact: true }).first().click();
      await expect(panel.getByRole("button", { name: "Send task", exact: true })).toBeEnabled();

      // Open Send task form inline.
      await panel.getByRole("button", { name: "Send task", exact: true }).click();
      await expect(panel.getByRole("textbox", { name: "Task", exact: true })).toBeFocused();
      await snap(automations, "send-task-form");
      await panel.getByRole("button", { name: "Cancel", exact: true }).click();

      // Narrow width (<640px) check: zero horizontal overflow!
      await app.electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()
          .find((win) => win.webContents.getURL().includes("#automations?"))!
          .setSize(560, 700);
      });
      await expect.poll(() => automations.evaluate(() => innerWidth)).toBe(560);
      expect(await panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      await snap(automations, "narrow-640");

      // Return to conversation focuses Delegations card heading in main window!
      await app.electronApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()
          .find((win) => win.webContents.getURL().includes("#automations?"))!
          .setSize(1180, 860);
      });
      const returnBtn = panel.getByRole("button", { name: "Return to conversation" }).first();
      if (!(await returnBtn.isVisible().catch(() => false))) {
        await panel.getByRole("button", { name: /Triage unfinished work/ }).click();
      }
      await panel.getByRole("button", { name: "Return to conversation" }).first().click();
      await expect(app.window.getByRole("heading", { name: "Delegations" })).toBeFocused();

      // Create a brand new role with instructions via the form and verify empty allowlist.
      await panel.getByRole("button", { name: "Create", exact: true }).click();
      const createForm = panel.getByRole("form", { name: "Create role" });
      await createForm.getByLabel("Name", { exact: true }).fill("Release Captain");
      await createForm.getByLabel("Description").fill("Coordinates release checks");
      await createForm.getByRole("textbox", { name: "Instructions", exact: true }).fill("Verify release notes and blockers.");
      await createForm.getByRole("button", { name: "Create role", exact: true }).click();
      await expect(panel.getByText(/None\. Workers can’t call/)).toBeVisible();
      await expect(panel.getByRole("button", { name: /Instructions · release-captain-instructions/ })).toBeVisible();

      // Silence unused var lint while confirming both project keys seeded.
      expect(alphaKey).not.toBe(betaKey);
    } finally {
      await app.close();
    }
  });
}
