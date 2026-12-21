import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { PromptTemplateService } from "../src/main/saved-prompts/prompt-template-service";
import { SqliteOverlayStore } from "../src/main/storage/overlay-store-sqlite";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import { seedProfileOverlayState } from "./fixtures/overlay-state-seeding";
import { stateDbPathForHomeRoot } from "./fixtures/readme-state-seeding";

const captureDir = process.env.PWRAGENT_COS_CAPTURE_DIR;
const CHIEF_INSTRUCTION =
  "Triage unfinished work, delegate an independent review, then return the top three decisions with links.";
const LIVE_RESULT_SUMMARY =
  "Top 3 decisions: (1) Ship BB-6 usability gate; (2) Keep allowlists explicit; (3) Preserve standing identity.";

const themes: ReadonlyArray<"dark" | "light"> = captureDir ? ["dark", "light"] : ["dark"];

function buildChiefReplayFixture() {
  return {
    metadata: {
      backend: "codex",
      scenario: "chief-of-staff-usability",
      threadId: "thread-smoke",
    },
    steps: [
      {
        id: "initialize-1",
        kind: "response",
        method: "initialize",
        result: {
          serverInfo: { name: "Replay Codex", version: "1.0.0" },
          methods: ["thread/list", "thread/read", "skills/list", "thread/start", "turn/start"],
        },
      },
      {
        id: "thread-list-1",
        kind: "response",
        method: "thread/list",
        result: [
          {
            id: "thread-smoke",
            title: "Release planning",
            titleSource: "explicit",
            summary: "Project Alpha release planning conversation",
            source: "codex",
            executionMode: "default",
            linkedDirectories: [],
            inbox: { inInbox: true, reason: "new-thread" },
            updatedAt: 1760000000000,
          },
          {
            id: "worker-chief-1",
            title: "Chief worker",
            titleSource: "explicit",
            summary: "Standing Chief of Staff worker",
            source: "codex",
            executionMode: "default",
            linkedDirectories: [],
            inbox: { inInbox: false },
            updatedAt: 1760000001000,
          },
          {
            id: "thread-gamma",
            title: "Gamma inbox",
            titleSource: "explicit",
            summary: "Project Gamma conversation with no roles",
            source: "codex",
            executionMode: "default",
            linkedDirectories: [],
            inbox: { inInbox: false },
            updatedAt: 1760000002000,
          },
          {
            id: "thread-factory-ops",
            title: "Factory Operator",
            titleSource: "explicit",
            summary: "Full-access Agent thread with Factory grant",
            source: "codex",
            executionMode: "full-access",
            linkedDirectories: [],
            inbox: { inInbox: false },
            updatedAt: 1760000003000,
          },
        ],
      },
      {
        id: "thread-read-1",
        kind: "response",
        method: "thread/read",
        result: {
          entries: [
            { type: "message", id: "m1", role: "user", text: "Please triage unfinished work for the release." },
            { type: "message", id: "m2", role: "assistant", text: "Ready to track delegations here." },
          ],
          messages: [
            { id: "m1", role: "user", text: "Please triage unfinished work for the release." },
            { id: "m2", role: "assistant", text: "Ready to track delegations here." },
          ],
          lastUserMessage: "Please triage unfinished work for the release.",
          lastAssistantMessage: "Ready to track delegations here.",
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      },
      {
        id: "turn-start-1",
        kind: "response",
        method: "turn/start",
        result: { threadId: "worker-chief-1", turnId: "turn-live-1" },
      },
      {
        id: "item-completed-1",
        kind: "notification",
        notification: {
          method: "item/completed",
          params: {
            threadId: "worker-chief-1",
            turnId: "turn-live-1",
            item: { type: "agentMessage", id: "chief-msg-1", text: LIVE_RESULT_SUMMARY },
          },
        },
      },
      {
        id: "turn-completed-1",
        kind: "notification",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "worker-chief-1",
            turnId: "turn-live-1",
            turn: { id: "turn-live-1", status: "completed" },
          },
        },
      },
      {
        id: "turn-start-wakeup-1",
        kind: "response",
        method: "turn/start",
        result: { threadId: "thread-smoke", turnId: "turn-wakeup-1" },
      },
      {
        id: "turn-start-2",
        kind: "response",
        method: "turn/start",
        result: { threadId: "worker-chief-1", turnId: "turn-live-2" },
      },
      {
        id: "item-completed-2",
        kind: "notification",
        notification: {
          method: "item/completed",
          params: {
            threadId: "worker-chief-1",
            turnId: "turn-live-2",
            item: { type: "agentMessage", id: "chief-msg-2", text: "Blocker #3 verified after restart." },
          },
        },
      },
      {
        id: "turn-completed-2",
        kind: "notification",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "worker-chief-1",
            turnId: "turn-live-2",
            turn: { id: "turn-live-2", status: "completed" },
          },
        },
      },
      {
        id: "turn-start-3",
        kind: "response",
        method: "turn/start",
        result: { threadId: "worker-chief-1", turnId: "turn-live-3" },
      },
      {
        id: "item-completed-3",
        kind: "notification",
        notification: {
          method: "item/completed",
          params: {
            threadId: "worker-chief-1",
            turnId: "turn-live-3",
            item: { type: "agentMessage", id: "chief-msg-3", text: "Follow-up triage completed from Agents." },
          },
        },
      },
      {
        id: "turn-completed-3",
        kind: "notification",
        notification: {
          method: "turn/completed",
          params: {
            threadId: "worker-chief-1",
            turnId: "turn-live-3",
            turn: { id: "turn-live-3", status: "completed" },
          },
        },
      },
    ],
  };
}

for (const theme of themes) {
  test(`Chief of Staff usability journey (${theme})`, async () => {
    if (captureDir) await mkdir(captureDir, { recursive: true });
    const replayPath = test.info().outputPath(`chief-replay-${theme}.json`);
    await writeFile(replayPath, JSON.stringify(buildChiefReplayFixture(), null, 2));

    let alphaKey = "";
    let betaKey = "";
    let gammaKey = "";

    const app = await launchElectronApp({
      fixturePath: replayPath,
      appearance: { theme },
      windowSize: { width: 1280, height: 860 },
      async preLaunchHook(root) {
        const realRoot = await realpath(root);
        const alphaCheckout = path.join(realRoot, "project-alpha");
        const betaCheckout = path.join(realRoot, "project-beta");
        const gammaCheckout = path.join(realRoot, "project-gamma");
        alphaKey = "directory:" + alphaCheckout;
        betaKey = "directory:" + betaCheckout;
        gammaKey = "directory:" + gammaCheckout;
        await mkdir(alphaCheckout, { recursive: true });
        await mkdir(betaCheckout, { recursive: true });
        await mkdir(gammaCheckout, { recursive: true });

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
            {
              directoryKey: gammaKey,
              directoryKind: "directory",
              directoryLabel: "Project Gamma",
              directoryPath: gammaCheckout,
              registeredAt: 3,
              createdAt: 3,
              updatedAt: 3,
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
                { id: alphaKey, label: "Project Alpha", path: alphaCheckout, kind: "local" },
              ],
            },
            {
              backend: "codex",
              threadId: "worker-chief-1",
              extraLinkedDirectories: [
                { id: alphaKey, label: "Project Alpha", path: alphaCheckout, kind: "local" },
              ],
              agent: { name: "Chief of Staff", instructionLineCount: 2, instructionsTooLong: false, updatedAt: 1 },
            },
            {
              backend: "codex",
              threadId: "thread-gamma",
              extraLinkedDirectories: [
                { id: gammaKey, label: "Project Gamma", path: gammaCheckout, kind: "local" },
              ],
            },
            {
              backend: "codex",
              threadId: "thread-factory-ops",
              extraLinkedDirectories: [
                { id: alphaKey, label: "Project Alpha", path: alphaCheckout, kind: "local" },
              ],
              agent: { name: "Factory Operator", instructionLineCount: 1, instructionsTooLong: false, updatedAt: 1 },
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
          const overlays = new SqliteOverlayStore(db);
          await overlays.setThreadAgent({
            backend: "codex",
            threadId: "worker-chief-1",
            agent: { name: "Chief of Staff" },
          });
          await overlays.setThreadAgent({
            backend: "codex",
            threadId: "thread-factory-ops",
            agent: { name: "Factory Operator" },
          });
          await overlays.setThreadExecutionMode({
            backend: "codex",
            threadId: "thread-factory-ops",
            executionMode: "full-access",
          });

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
            toolAllowlist: ["search_threads", "read_thread", "get_thread_status", "task_lineage_get"],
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
          roles.upsert({
            defaultBackend: "codex",
            defaultModel: "removed-legacy-model",
            defaultReasoningEffort: "medium",
            scope: "project",
            projectKey: alphaKey,
            mode: "isolated",
            name: "Legacy Planner",
            slug: "legacy-planner",
            description: "Uses an unavailable model to verify blocking line",
            toolAllowlist: [],
          });

          roles.bind(chief, { backend: "codex", threadId: "worker-chief-1" });
          roles.restrict(
            { backend: "codex", threadId: "worker-chief-1" },
            ["search_threads", "read_thread", "get_thread_status", "task_lineage_get"],
          );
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
            model: "gpt-5.5",
            title: "Independent review of unfinished PRs",
            startedAt: Date.now() - 30_000,
            status: "completed",
          });
          roles.finish(
            { backend: "codex", threadId: "worker-reviewer-1", turnId: "turn-rev-1" },
            "completed",
          );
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

      const openMainThread = async (threadId: string) => {
        await app.window.evaluate(async (id) => {
          const api = (window as Window & {
            pwragent?: { openThreadInMainWindow?: (req: { backend: "codex"; threadId: string }) => Promise<void> };
          }).pwragent;
          await api?.openThreadInMainWindow?.({ backend: "codex", threadId: id });
        }, threadId);
      };

      // 1. Project Gamma thread: zero eligible roles -> "No roles for Project Gamma." + Open Agents.
      await openMainThread("thread-gamma");
      const detailsTab = app.window.getByRole("tab", { name: /Details|Thread info|Thread/i }).first();
      if (await detailsTab.isVisible().catch(() => false)) await detailsTab.click();
      const delegateTrigger = app.window.getByRole("button", { name: "Delegate task…" });
      await expect(delegateTrigger).toBeVisible();
      await delegateTrigger.click();
      await expect(app.window.getByText("No roles for Project Gamma.")).toBeVisible();
      await expect(app.window.getByRole("button", { name: "Open Agents" })).toBeVisible();
      await snap(app.window, "no-eligible-roles");
      await app.window.getByRole("button", { name: "Cancel" }).first().click();

      // 2. Project Alpha thread ("Release planning"): delegate a LIVE task via real personas:dispatch IPC
      // so we get a live resultExcerpt next to "Result in conversation"!
      await openMainThread("thread-smoke");
      const delegations = app.window.getByRole("region", { name: "Delegations" });
      await expect(delegations).toBeVisible();
      await expect(delegations).toContainText("Triage unfinished work and return top three decisions");

      // Open Delegate task… from Thread Info → Agent: Role combobox focused first, Beta Lead excluded.
      await delegateTrigger.click();
      await expect(app.window.getByRole("combobox", { name: "Role" })).toBeFocused();
      await expect(app.window.getByText("Beta Lead")).toHaveCount(0);
      await snap(app.window, "thread-info-delegate-form");

      // Pick Chief of Staff and send live task #1 ("Review launch checklist"), then complete it.
      const threadPanel = app.window.getByRole("tabpanel", { name: "Thread" });
      await threadPanel.getByRole("combobox", { name: "Role" }).click();
      await app.window.getByRole("option", { name: "Chief of Staff" }).click();
      await threadPanel.getByRole("textbox", { name: "Task", exact: true }).fill("Review launch checklist");
      await threadPanel.getByRole("button", { name: "Send", exact: true }).click();
      await expect(delegations).toContainText("Review launch checklist");
      await app.advance({ stepId: "item-completed-1" });
      await app.advance({ stepId: "turn-completed-1" });
      await expect(delegations).toContainText("Top 3 decisions:");

      // Send live task #2 ("Follow up on release blocker #3 after restart") and leave turn-live-2 actively running!
      await delegateTrigger.click();
      await threadPanel.getByRole("combobox", { name: "Role" }).click();
      await app.window.getByRole("option", { name: "Chief of Staff" }).click();
      await threadPanel.getByRole("textbox", { name: "Task", exact: true }).fill("Follow up on release blocker #3 after restart");
      await threadPanel.getByRole("button", { name: "Send", exact: true }).click();
      const runningDelegationBtn = delegations.getByRole("button", { name: /Follow up on release blocker #3 after restart/ });
      await expect(runningDelegationBtn).toContainText("Running");

      // Expand the running follow-up row to verify "Open worker" is visible alongside the done result row.
      await runningDelegationBtn.click();
      await expect(delegations.getByRole("button", { name: "Open Chief of Staff worker" })).toBeVisible();
      await snap(app.window, "thread-delegations-running-and-result");

      // 3. Open Automations → Agents.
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

      // Capture Unavailable role blocking line.
      await panel.getByRole("button", { name: /Legacy Planner/ }).click();
      await expect(panel.getByText(/is unavailable\. Duplicate the role to choose another model\./)).toBeVisible();
      await snap(automations, "unavailable-role");

      // Capture Effective grants wrapping chips on the Full-access Agent thread.
      await panel.getByRole("button", { name: /Factory Operator/ }).click();
      await expect(panel.getByText("Effective grants")).toBeVisible();
      await expect(panel.getByText("configure_factory_project_workflow")).toBeVisible();
      await snap(automations, "effective-grants-wrapping");

      // Select Chief of Staff.
      await panel.getByRole("button", { name: /Chief of Staff/ }).click();

      // Expand Instructions (normal-case code + version).
      const instructionsBtn = panel.getByRole("button", { name: /Instructions chief-of-staff-instructions/ });
      await expect(instructionsBtn).toHaveAttribute("aria-expanded", "false");
      await instructionsBtn.click();
      await expect(instructionsBtn).toHaveAttribute("aria-expanded", "true");
      await expect(panel.getByText(CHIEF_INSTRUCTION)).toBeVisible();
      await snap(automations, "role-details-instructions");

      // Expand the live-completed task ("Review launch checklist"): shows result summary + "From Release planning"!
      const liveDoneBtn = panel.getByRole("button", { name: /Review launch checklist/ });
      await liveDoneBtn.click();
      await expect(panel.getByText(/Top 3 decisions:/)).toBeVisible();
      await expect(panel.getByText("From Release planning").first()).toBeVisible();
      await snap(automations, "expanded-done-task-with-result");

      // Expand seeded task with Reviewer sub-task and verify distinct accessible names for Open thread buttons.
      const subTaskRow = panel.getByRole("button", { name: /Triage unfinished work/ });
      await subTaskRow.click();
      await expect(panel.getByText(/Independent Reviewer · Per task · Done/)).toBeVisible();
      await expect(panel.getByRole("button", { name: "Open Independent Reviewer thread" })).toBeVisible();
      await expect(panel.getByRole("button", { name: "Open Chief of Staff thread" }).first()).toBeVisible();
      await snap(automations, "role-details-subtask");

      // Standing role currently has 1 Running task and 0 queued: header must NOT show "Queue 1"!
      await expect(panel.getByText(/Queue 1/)).toHaveCount(0);

      // Send a task from Agents while worker-chief-1 is genuinely busy with turn-live-2:
      // shows "Runs after the current task", accepts as Queued, closes form, focuses the new Queued row,
      // and updates the role header to "Queue 1"!
      await panel.getByRole("button", { name: "Send task", exact: true }).click();
      const taskBox = panel.getByRole("textbox", { name: "Task", exact: true });
      await expect(taskBox).toBeFocused();
      await expect(panel.getByText("Runs after the current task")).toBeVisible();
      await taskBox.fill("Check follow-up status from Agents");
      await snap(automations, "send-task-form");
      await panel.getByRole("button", { name: "Send", exact: true }).click();
      const newTaskToggle = panel.getByRole("button", { name: /Check follow-up status from Agents/ });
      await expect(newTaskToggle).toBeVisible();
      await expect(newTaskToggle).toContainText("Queued");
      await expect(panel.getByRole("button", { name: /Follow up on release blocker #3 after restart/ })).toContainText("Running");
      await expect(panel.getByText(/Queue 1/).first()).toBeVisible();
      await expect(newTaskToggle).toBeFocused();
      await snap(automations, "send-task-accepted-focused");

      // Complete turn-live-2 -> queued task promotes Queued -> Running and Queue 1 clears!
      await app.advance({ stepId: "item-completed-2" });
      await app.advance({ stepId: "turn-completed-2" });
      await expect(panel.getByRole("button", { name: /Follow up on release blocker #3 after restart/ })).toContainText("Done");
      await expect(newTaskToggle).toContainText("Running");
      await expect(panel.getByText(/Queue 1/)).toHaveCount(0);

      // Complete turn-live-3 -> task finishes cleanly before Add tools / Pause checks.
      await app.advance({ stepId: "item-completed-3" });
      await app.advance({ stepId: "turn-completed-3" });
      await expect(newTaskToggle).toContainText("Done");

      // Add tools grouped checklist & confirmation with updated plain §18 descriptions.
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
      await expect(panel.getByText("Allowlist · 6")).toBeVisible();

      // Pause blocks Send task and displays blocking line + inline Resume.
      await panel.getByRole("button", { name: "Pause", exact: true }).click();
      await expect(panel.getByText("Paused. Resume to send tasks.")).toBeVisible();
      await expect(panel.getByRole("button", { name: "Send task", exact: true })).toBeDisabled();
      await snap(automations, "send-task-paused");
      await panel.getByRole("button", { name: "Resume", exact: true }).first().click();
      await expect(panel.getByRole("button", { name: "Send task", exact: true })).toBeEnabled();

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
      await panel.getByRole("button", { name: "Return to conversation" }).first().click();
      await expect(app.window.getByRole("heading", { name: "Delegations" })).toBeFocused();

      // Create a new role with instructions via the form and verify empty allowlist.
      await panel.getByRole("button", { name: "Create", exact: true }).click();
      const createForm = panel.getByRole("form", { name: "Create role" });
      await createForm.getByLabel("Name", { exact: true }).fill("Release Captain");
      await createForm.getByLabel("Description").fill("Coordinates release checks");
      await createForm.getByRole("textbox", { name: "Instructions", exact: true }).fill("Verify release notes and blockers.");
      await createForm.getByRole("button", { name: "Create role", exact: true }).click();
      await expect(panel.getByText(/None\. Workers can’t call/)).toBeVisible();
      await expect(panel.getByRole("button", { name: /Instructions release-captain-instructions/ })).toBeVisible();

      expect(new Set([alphaKey, betaKey, gammaKey]).size).toBe(3);
    } finally {
      await app.close();
    }
  });
}
