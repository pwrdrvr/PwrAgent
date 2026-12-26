import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSetupProposalService } from "@pwragent/owner-core/setup-proposal-service";
import type { FactorySetupSpending, SetupProposal } from "@pwragent/shared/setup-proposal";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { ThreadTodoStore } from "@pwragent/sqlite-storage/thread-todo-store";
import { launchElectronApp } from "./fixtures/electron-app";
import type { Locator } from "@playwright/test";
import { expect, test } from "./fixtures/electron-test";
import { applyDesktopSettingsPatch, readDesktopSettingsConfig } from "../src/main/settings/desktop-config";
import { configTomlPathForHomeRoot, stateDbPathForHomeRoot } from "./fixtures/readme-state-seeding";

const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));
const capture = process.env.PWRAGENT_FACTORY_OWNER_CAPTURE_DIR;

const previews = ["applying", "applied", "partial", "expired", "stale", "failed"] as const;

const uncertain = {
  "applied-uncertain": { status: "applied", deliveryUncertain: true },
  "failed-bootstrap": { status: "failed", bootstrapUncertain: true },
  "failed-combined": { status: "failed", bootstrapUncertain: true, deliveryUncertain: true, deliveryFailed: true },
  "denied-combined": { status: "denied", deliveryFailed: true, deliveryUncertain: true },
} as const;

/** Version 3 applied four changes. Only semi-auto is left, and every input for it is missing. */
function writeRemainder(store: SetupProposalStore, proposal: SetupProposal) {
  const record = store.get(proposal.id)!;
  expect(store.write({
    ...record, sequence: record.sequence + 1,
    proposal: {
      ...proposal, version: 7, status: "blocked", agent: { backend: "codex", threadId: "fixture-agent", name: "Setup Agent" },
      applied: {
        version: 3, grants: ["pr_late", "route_jev", "open_ready_pr", "repair_push"],
        readback: [
          { setting: "workflowId", value: "pr-late" },
          { setting: "decisionModel", value: "jev-latest" },
          { setting: "openPrAuthority", value: "auto_ready" },
          { setting: "repairPushAuthority", value: "auto" },
        ],
      },
      plan: {
        ...proposal.plan, requiredGrants: ["semi_auto"],
        changes: [{ grant: "semi_auto", setting: "decisionPolicy.mode", before: "observe", after: "semi_auto" }],
        prerequisites: [
          ...["Choose an investigation model", "Choose a review model", "Choose a repair model"].map((reason) =>
            ({ grant: "semi_auto" as const, reason, kind: "configuration" as const, remedy: "project_setup" as const })),
          { grant: "semi_auto", reason: "Confirm model costs", kind: "authority", remedy: "project_setup" },
          { grant: "semi_auto", reason: "Set a daily budget above $0", kind: "authority", remedy: "project_setup" },
        ],
      },
    },
  })).toBe(true);
}

const saved = {
  grants: ["pr_late", "route_jev", "open_ready_pr", "repair_push"] as SetupProposal["approvedGrants"],
  readback: [{ setting: "workflowId", value: "pr-late" }, { setting: "openPrAuthority", value: "auto_ready" }],
};

/**
 * What 1.6.35 and earlier left behind: version 3 saved four changes and is only in the archive, the refused
 * version 7 does not mention it, and the Setup Agent it created is listed as a finished task. A long to-do
 * card is open over the transcript.
 */
function writeLegacyRefusal(db: StateDb, store: SetupProposalStore, proposal: SetupProposal) {
  const record = store.get(proposal.id)!;
  const agent = { backend: "codex", threadId: "01a00000-0000-7000-8000-000000000001", name: "Setup Agent" } as const;
  const past: SetupProposal = {
    ...proposal, version: 3, status: "partial", approvedGrants: saved.grants, readbackAt: proposal.createdAt,
    outcome: { status: "partial", readback: saved.readback, remaining: [{ grant: "semi_auto", reason: "Choose a review model" }] },
  };
  db.raw.prepare("INSERT INTO setup_result_history(id, version, payload) VALUES (?, 3, ?)").run(proposal.id, JSON.stringify(past));
  const { proposal: _, ...rest } = record;
  const refused: SetupProposal = {
    ...proposal, version: 7, status: "denied", reason: "Denied by operator.", agent,
    plan: {
      ...proposal.plan, requiredGrants: ["semi_auto"], prerequisites: [],
      changes: [{ grant: "semi_auto", setting: "decisionPolicy.mode", before: "observe", after: "semi_auto" }],
    },
  };
  expect(store.write({ ...rest, sequence: record.sequence + 1, proposal: refused })).toBe(true);
  const now = Date.now();
  const child = { backend: agent.backend, threadId: agent.threadId };
  db.raw.prepare("INSERT INTO task_edges(id, parent_backend, parent_thread, backend, thread, metadata) VALUES (?, ?, ?, ?, ?, ?)")
    .run(JSON.stringify([child.backend, child.threadId, null]), "codex", "thread-smoke", child.backend, child.threadId, JSON.stringify({
      child, parent: { backend: "codex", threadId: "thread-smoke", turnId: "setup" }, roleSlug: "setup-agent", roleName: "Setup Agent",
      agentMode: "isolated", title: "Setup Agent", startedAt: now, finishedAt: now, status: "completed",
    }));
  new ThreadTodoStore(db).insert({
    id: "long-card", backend: "codex", threadId: "thread-smoke", kind: "handoff", title: "Choose the models each workflow step runs on",
    detail: "The last step is held until an investigation, a review and a repair model are set. ".repeat(4),
    action: { type: "start_thread", title: "Model selection", prompt: "Compare the models. ".repeat(60), workMode: "worktree" },
    now,
  });
}

function launchProposal(
  status?: typeof previews[number] | "denied",
  flags?: typeof uncertain[keyof typeof uncertain],
  scenario?: "blocked" | "remainder" | "legacy",
  windowSize = { width: 1440, height: capture ? 2250 : 940 },
  spending?: FactorySetupSpending,
) {
  return launchElectronApp({
    windowSize,
    appearance: { theme: status === "failed" ? "light" : "dark" },
    fixturePath,
    env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
    async preLaunchHook(root) {
      const instanceId = "pwr_" + randomUUID();
      const machineId = "mach_" + randomUUID();
      const db = StateDb.open(stateDbPathForHomeRoot(root));
      try {
        db.setMeta("federation_instance_id", instanceId);
        await writeFile(path.join(root, ".pwragent", "machine-id"), machineId);
        if (!status) applyDesktopSettingsPatch(configTomlPathForHomeRoot(root), {
          factory: { projectTracking: { projectKey: "directory:/fixture", tracked: true } },
        });
        const forbidden = (): never => { throw new Error("No application in the denial fixture."); };
        const store = new SetupProposalStore(db);
        const service = createSetupProposalService({
          store, now: Date.now, alive: () => true, owner: () => ({ instanceId, machineId }),
          candidate: async () => null, origin: () => ({ title: "Replay smoke thread" }),
          inspect: forbidden, create: forbidden, apply: forbidden, resume: forbidden,
          plan: async projectKey => ({
            instanceId, instanceLabel: "Fixture Mac", projectKey, head: "a".repeat(40), revision: "fixture", repositoryKey: "github.com/example/fixture",
            requiredGrants: ["pr_late", "open_ready_pr", "route_jev"],
            changes: [
              { grant: "pr_late", setting: "workflowId", before: "pr-early", after: "pr-late" },
              { grant: "open_ready_pr", setting: "openPrAuthority", before: "ask", after: "auto_ready" },
              { grant: "route_jev", setting: "decisionModel", before: null, after: "jev-latest" },
            ],
            ...(spending ? {
              spending,
              optIns: [
                { grant: "daily_spend" as const, setting: "dailySpendUsd", before: 0, after: spending.offeredDailyUsd },
                { grant: "decision_calls" as const, setting: "decisionCallsApproved", before: false, after: true },
              ],
            } : {}),
            info: [
              { setting: "Intake", value: "Linked local branches (idle, clean, ahead)" },
              { setting: "Signed commits", value: "Already enforced by the pr-late launch" },
              { setting: "Included in pr-late", value: "CI repair and conflict recovery" },
              { setting: "Merge", value: "Unchanged: observe" },
              ...(spending ? [] : [{ setting: "Spend cap", value: "Not set" }]),
            ],
            prerequisites: [
              ...(spending ? [] : [{ grant: "route_jev" as const, reason: "Jev account unavailable" }]),
              ...(scenario === "blocked" ? [
                { grant: "pr_late" as const, reason: "Workflow unavailable" },
                { grant: "open_ready_pr" as const, reason: "Repository requires review" },
              ] : []),
            ],
          }),
        });
        const caller = { backend: "codex", threadId: "thread-smoke", turnId: "setup" };
        const proposal = await service.requester.request(caller, "directory:/fixture");
        if (!status) {
          if (scenario === "remainder") writeRemainder(store, proposal);
          else if (scenario === "legacy") writeLegacyRefusal(db, store, proposal);
          else service.requester.recordRefusal?.(caller, proposal.id);
          return;
        }
        // Render one stored state per replay. No worker, grants or settings are created.
        const record = store.get(proposal.id)!;
        const approved = status === "applying" || status === "applied" || status === "partial";
        proposal.plan.changes = proposal.plan.changes.filter(change => change.grant !== "route_jev");
        proposal.plan.requiredGrants = ["pr_late", "open_ready_pr"];
        proposal.plan.prerequisites = [];
        expect(store.write({
          ...record, sequence: record.sequence + 1, applyingPid: status === "applying" ? process.pid : undefined,
          proposal: {
            ...proposal, ...flags, status, expiresAt: status === "expired" ? Date.now() - 1 : proposal.expiresAt,
            agent: approved || status === "expired" ? { backend: "codex", threadId: "fixture-agent", name: "Setup Agent" } : null,
            approvedGrants: approved ? ["pr_late", "open_ready_pr"] : [],
            reason: status === "failed" ? "Unable to verify setup." : status === "stale" ? "Settings changed." : undefined,
            outcome: status === "applied" || status === "partial" ? {
              status, remaining: status === "partial" ? [{ grant: "open_ready_pr", reason: "Repository requires review." }] : [],
              readback: [
                { setting: "workflowId", value: "pr-late" },
                { setting: "openPrAuthority", value: status === "partial" ? "ask" : "auto_ready" },
              ],
            } : undefined,
          },
        })).toBe(true);
      } finally {
        db.close();
      }
    },
  });
}

/** A settled result starts as a compact receipt. */
async function openReceipt(card: Locator) {
  const details = card.getByRole("button", { name: "Details" });
  if (await details.count() && await details.getAttribute("aria-expanded") === "false") await details.click();
}

if (capture) {
  for (const [name, flags] of Object.entries(uncertain)) test("inspect stored recovery " + name, async () => {
    const app = await launchProposal(flags.status, flags);
    try {
      const card = app.window.getByRole("article", { name: "Setup proposal" });
      await expect(card).toHaveAttribute("data-status", flags.status);
      await openReceipt(card);
      await expect(card.getByText(/A Setup Agent may have been created/)).toHaveCount("bootstrapUncertain" in flags ? 1 : 0);
      await expect(card.getByText(/This result may not have reached/)).toHaveCount(name === "applied-uncertain" ? 1 : 0);
      await expect(card.getByText(/Couldn’t post this result/)).toHaveCount("deliveryFailed" in flags ? 1 : 0);
      await card.screenshot({ path: path.join(capture, name + ".png") });
    } finally {
      await app.close();
    }
  });
  for (const status of previews) test("inspect stored setup proposal " + status, async () => {
    const app = await launchProposal(status);
    try {
      const card = app.window.getByRole("article", { name: "Setup proposal" });
      // A live PID from a different lease is not a live application.
      await expect(card).toHaveAttribute("data-status", status === "applying" ? "failed" : status);
      await openReceipt(card);
      if (status === "applying") await expect(card).toContainText("Setup was interrupted");
      if (status === "expired") await expect(card).toContainText("Who applies it · Setup Agent · Existing Agent");
      await card.screenshot({ path: path.join(capture, (status === "applying" ? "interrupted" : status) + ".png") });
      if (status === "stale" || status === "failed") {
        await card.getByRole("button", { name: "Deny" }).click();
        await expect(card).toHaveAttribute("data-status", "denied");
      }
    } finally {
      await app.close();
    }
  });
}

test("ask for the missing inputs instead of approval when every setup change is blocked", async () => {
  const app = await launchProposal(undefined, undefined, "blocked");
  try {
    const card = app.window.getByRole("article", { name: "Setup proposal" });
    await expect(card.getByRole("status")).toHaveText("Needs input");
    await expect(card.getByRole("region", { name: "Missing inputs" })).toContainText("Workflow unavailable");
    await expect(card.getByRole("button", { name: "Approve" })).toHaveCount(0);
    await expect(card.getByRole("button", { name: "Refresh proposal" })).toHaveCount(0);
    await expect(card.getByRole("button", { name: "Check again" })).toBeEnabled();
    await expect(card.getByRole("button", { name: "Close" })).toBeEnabled();
    if (capture) await card.screenshot({ path: path.join(capture, "fully-blocked.png") });
    await app.window.getByRole("button", { name: "New thread", exact: true }).first().click();
    await expect(card).toHaveCount(0);
    await expect(app.window.getByText("Setup proposal waiting")).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("offer a daily limit and decision calls without selecting either", async () => {
  const app = await launchProposal(undefined, undefined, undefined, undefined, {
    period: "utc_day", scope: "project", currentDailyUsd: 0, offeredDailyUsd: 5,
    limits: [{ source: "repository", usd: 60 }, { source: "machine", usd: 3 }],
    decision: {
      provider: "jev", model: "jev-latest", account: "Fixture Jev", bound: "operator", enabled: false, requiresRoute: true,
    },
    codingTurns: { confirmed: false },
    requestCeilings: { threadsPerProjectDay: 24, turnsPerThreadDay: 8, decisionsPerThreadDay: 8 },
    holds: [],
  });
  try {
    const card = app.window.getByRole("article", { name: "Setup proposal" });
    const section = card.getByRole("region", { name: "Spending" });
    const approve = card.getByRole("button", { name: /^Approve/ });
    const limit = section.getByRole("checkbox", { name: "Set a daily limit for this project" });
    const calls = section.getByRole("checkbox", { name: "Allow decision calls" });
    await expect(limit).not.toBeChecked();
    await expect(calls).not.toBeChecked();
    await expect(section).toContainText("No spending allowed");
    await expect(approve).toBeEnabled();
    if (capture) await card.screenshot({ path: path.join(capture, "spending-offered.png") });
    await calls.check();
    await expect(approve).toBeDisabled();
    await expect(card).toContainText("Decision calls need a daily limit above $0.");
    await limit.check();
    await expect(section.getByRole("textbox", { name: "Daily limit (USD)" })).toHaveValue("5");
    await expect(section).toContainText("This machine allows $3.00 · $3.00 per day applies");
    const perCall = section.getByRole("textbox", { name: "Most one call can cost (USD)" });
    await expect(perCall).toHaveValue("");
    await expect(approve).toBeDisabled();
    await perCall.fill("4");
    await expect(card).toContainText("$4.00 per decision call exceeds $3.00 per day (set by this machine). Enter $3.00 or less.");
    await expect(approve).toBeDisabled();
    await perCall.fill("0.25");
    await expect(approve).toBeEnabled();
    expect(await section.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    if (capture) {
      await card.screenshot({ path: path.join(capture, "spending-selected.png") });
      await app.window.getByRole("button", { name: "Hide sidebar" }).click();
      await app.window.setViewportSize({ width: 560, height: 2250 });
      await perCall.scrollIntoViewIfNeeded();
      expect(await section.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await card.screenshot({ path: path.join(capture, "spending-560.png"), animations: "disabled" });
    }
  } finally {
    await app.close();
  }
});

// Inspect the running profile independently of the service used to seed it.
function setupEffects(homeRoot: string) {
  const db = new Database(stateDbPathForHomeRoot(homeRoot), { readonly: true });
  try {
    return {
      agents: db.prepare(`SELECT thread_id FROM threads
        WHERE json_valid(payload) AND json_type(payload, '$.agent') = 'object' ORDER BY thread_id`).all(),
      restricted: db.prepare("SELECT backend, thread, tools FROM assigned_threads ORDER BY backend, thread").all(),
      lineage: db.prepare("SELECT id FROM task_edges WHERE json_extract(metadata, '$.roleSlug') = 'setup-agent' ORDER BY id").all(),
      reservations: db.prepare("SELECT * FROM setup_bootstrap ORDER BY project").all(),
      factory: readDesktopSettingsConfig(configTomlPathForHomeRoot(homeRoot)).factory,
    };
  } finally {
    db.close();
  }
}

test("review one grouped setup request and decline it in the origin without creating an Agent", async () => {
  const app = await launchProposal();
  try {
    await expect(app.window.getByText("The replay harness is live.")).toBeVisible();
    const card = app.window.getByRole("article", { name: "Setup proposal" });
    await expect(card).toContainText("Blocked · Jev account unavailable");
    await expect(card.getByRole("button", { name: "Refresh proposal" })).toHaveClass(/button--secondary/);
    await expect(card).toContainText("Only you can approve this. The agent can’t approve its own request.");
    await expect(card.getByRole("button", { name: "Deny" })).toBeVisible();
    await expect(card).toContainText("Single ready PR");
    await expect(card).toContainText("Not included");
    const statusBesideTitle = () => card.locator("header").evaluate(header => {
      const title = header.querySelector("strong")!.getBoundingClientRect();
      const status = header.querySelector('[role="status"]')!.getBoundingClientRect();
      return status.left >= title.right && status.top < title.bottom;
    });
    expect(await statusBesideTitle()).toBe(true);
    if (capture) {
      await card.screenshot({ path: path.join(capture, "pending.png") });
      await app.window.getByRole("button", { name: "Hide sidebar" }).click();
      await app.window.setViewportSize({ width: 560, height: 2250 });
      await expect(app.window.getByRole("button", { name: "Show sidebar" })).toBeVisible();
      expect(await app.window.evaluate(() => innerWidth)).toBe(560);
      await card.screenshot({ path: path.join(capture, "viewport560.png"), animations: "disabled" });
      expect(await card.evaluate(el => [
        el, ...el.querySelectorAll<HTMLElement>(".persona-body, .persona-actions"),
      ].map(node => [node.className, node.scrollWidth - node.clientWidth]).filter(([, excess]) => Number(excess) > 1))).toEqual([]);
      const values = card.locator(".persona-diff > code[data-column]");
      await expect(values.first()).toHaveCSS("white-space", "pre");
      await expect.poll(() => values.evaluateAll(nodes => {
        const [before, after] = nodes.map(node => node.getBoundingClientRect());
        return before.bottom <= after.top;
      })).toBe(true);
      await expect.poll(() => card.locator(".persona-body").evaluate(body =>
        getComputedStyle(body, "::after").position)).toBe("sticky");
      // Keep the rail and size the viewport to give the proposal itself 560 CSS pixels.
      const width = await card.evaluate(el => innerWidth - el.getBoundingClientRect().width + 560);
      await app.window.setViewportSize({ width: Math.round(width), height: 2250 });
      await card.screenshot({ path: path.join(capture, "compact.png") });
      await app.window.setViewportSize({ width: 1440, height: 1150 });
      await app.window.getByRole("button", { name: "Show sidebar" }).click();
    }
    await app.window.getByRole("button", { name: "New thread", exact: true }).first().click();
    await expect(app.window.getByText("Setup proposal waiting")).toBeVisible();
    if (capture) {
      const toast = app.window.locator(".app-notice-toast").filter({ hasText: "Setup proposal waiting" });
      await expect(toast).toHaveCSS("opacity", "1");
      await toast.screenshot({ path: path.join(capture, "notice.png"), animations: "disabled" });
      await app.window.getByRole("tab", { name: /^Attention/ }).hover();
      await expect(app.window.getByText("Approval needed", { exact: true }).first()).toBeVisible();
      await app.window.screenshot({ path: path.join(capture, "attention.png") });
    }
    await app.window.getByRole("button", { name: "Review", exact: true }).click();
    if (capture) await app.window.setViewportSize({ width: 1440, height: 2250 });
    await card.getByRole("button", { name: "Review each" }).click();
    await expect(card.getByRole("checkbox", { name: "decisionModel" })).toBeDisabled();
    await card.getByRole("checkbox", { name: "openPrAuthority" }).uncheck();
    await expect(card).not.toContainText("Single ready PR");
    await expect(card.getByRole("button", { name: "Approve", exact: true })).toBeEnabled();
    if (capture) await card.screenshot({ path: path.join(capture, "proposal.png") });
    const before = setupEffects(app.homeRoot);
    expect(before.reservations).toEqual([]);
    expect(before.factory).toBeDefined();
    await card.getByLabel("Reason for denial").fill("Keep current settings");
    await card.getByRole("button", { name: "Deny" }).click();
    await expect(card).toHaveAttribute("data-status", "denied");
    await expect(card.getByRole("status")).toHaveText("Denied");
    await expect(card).toContainText("Keep current settings · No changes made.");
    expect(await statusBesideTitle()).toBe(true);
    await expect(card).not.toContainText("Not included");
    await openReceipt(card);
    await expect(card).toContainText("Not included");

    await expect(card).not.toContainText("setup_status");
    await expect(card.getByRole("button", { name: "Approve" })).toHaveCount(0);
    expect(setupEffects(app.homeRoot)).toEqual(before);
    if (capture) await card.screenshot({ path: path.join(capture, "denied.png") });
  } finally {
    await app.close();
  }
});

/** What the owner holds for each request, without the delivery state of its report. */
function storedDecisions(homeRoot: string) {
  const db = new Database(stateDbPathForHomeRoot(homeRoot), { readonly: true });
  try {
    return db.prepare("SELECT payload FROM setup_proposals ORDER BY rowid").pluck().all().map((payload) => {
      const { proposal } = JSON.parse(payload as string) as { proposal: SetupProposal };
      const { id, version, status, closedAt, approvedGrants, applied } = proposal;
      return { id, version, status, closedAt, approvedGrants, applied };
    });
  } finally {
    db.close();
  }
}

test("close the blocked remainder by keyboard in a small window and give the space back", async () => {
  const app = await launchProposal(undefined, undefined, "remainder", { width: 720, height: 560 });
  try {
    const { window } = app;
    const card = window.getByRole("article", { name: "Setup proposal" });
    const reply = window.getByRole("textbox", { name: "Reply", exact: true });
    await expect(card.getByRole("status")).toHaveText("Needs input");
    await expect(card.getByRole("button", { name: "Set up models and costs" })).toBeEnabled();
    await reply.fill("Draft that must survive");
    await reply.evaluate(async (element) => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 360;
      const blob = await new Promise<Blob>((resolve) => canvas.toBlob((value) => resolve(value!), "image/png"));
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob], "fixture.png", { type: "image/png" }));
      element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
    });
    const attachment = window.getByAltText("fixture.png", { exact: true });
    await expect(attachment).toBeVisible();
    const height = async (locator: Locator) => (await locator.boundingBox())!.height;
    const open = await height(card);
    if (capture) await window.screenshot({ path: path.join(capture, "small-needs-input.png") });
    const before = setupEffects(app.homeRoot);

    await card.getByRole("button", { name: "Close" }).focus();
    await window.keyboard.press("Enter");
    const details = card.getByRole("button", { name: "Details" });
    await expect(details).toBeFocused();
    await expect(details).toHaveAttribute("aria-expanded", "false");
    await expect(card).toContainText("The 4 changes you approved earlier were kept.");
    if (capture) await window.screenshot({ path: path.join(capture, "small-closed.png") });
    // The replay cannot run the turn that reports the result, so a failed turn
    // joins the transcript. Measure with it there: it takes space from Reply.
    await expect(window.locator(".transcript-panel").getByText("Turn failed", { exact: true })).toBeVisible();
    const compact = await height(card);
    expect(compact).toBeLessThan(100);
    expect(compact).toBeLessThan(open);
    await expect(attachment).toBeInViewport();
    await expect(reply).toBeInViewport();

    const settled = storedDecisions(app.homeRoot);
    expect(settled).toMatchObject([{ version: 7, status: "denied", approvedGrants: [], applied: { version: 3 } }]);
    await window.keyboard.press("Enter");
    await expect(details).toHaveAttribute("aria-expanded", "true");
    await expect(details).toBeFocused();
    await expect(card).toContainText("Already applied in v3");
    // This narrow, the thread stacks and the page scrolls. Opening the receipt
    // takes no more than the request did, and Reply is a scroll away.
    expect(await height(card)).toBeLessThanOrEqual(open);
    if (capture) await window.screenshot({ path: path.join(capture, "small-expanded.png") });
    await reply.scrollIntoViewIfNeeded();
    await expect(reply).toBeInViewport({ ratio: 1 });
    await window.setViewportSize({ width: 1200, height: 560 });
    await expect(reply).toBeInViewport({ ratio: 1 });
    await window.setViewportSize({ width: 720, height: 560 });
    await expect(details).toBeFocused();
    await window.keyboard.press("Tab");
    await expect(card.getByRole("button", { name: "Dismiss setup proposal" })).toBeFocused();
    await window.keyboard.press("Enter");
    await expect(card).toHaveCount(0);
    await expect(reply).toBeFocused();
    await expect(reply).toContainText("Draft that must survive");
    await expect(attachment).toBeVisible();

    await window.setViewportSize({ width: 1200, height: 560 });
    await window.getByRole("button", { name: "New thread", exact: true }).first().click();
    await expect(window.getByRole("textbox", { name: "New thread" })).toBeVisible();
    await window.getByTestId("history-nav-back").click();
    await expect(reply).toContainText("Draft that must survive");
    await expect(card).toHaveCount(0);

    await window.reload();
    await expect(window.getByText("The replay harness is live.")).toBeVisible();
    await expect(reply).toBeVisible();
    await expect(card).toHaveCount(0);
    // Expanding and dismissing stay in this window. The owner keeps the same record and settings.
    expect(storedDecisions(app.homeRoot)).toEqual(settled);
    expect(setupEffects(app.homeRoot)).toEqual(before);
  } finally {
    await app.close();
  }
});

test("dismiss a legacy refusal under an open to-do card for good, and find it again in Details", async () => {
  const app = await launchProposal(undefined, undefined, "legacy", { width: 1280, height: 620 });
  try {
    const { window } = app;
    const card = window.getByRole("article", { name: "Setup proposal" });
    const deck = window.locator(".thread-todo-card");
    await expect(window.getByText("The replay harness is live.")).toBeVisible();
    await expect(deck).toBeVisible();
    await expect(card).toBeVisible();
    if (capture) await window.screenshot({ path: path.join(capture, "legacy-thread.png"), animations: "disabled" });
    // Version 3 saved four changes, whatever version 7 says about itself.
    await expect(card.getByRole("status")).toHaveText("Rest denied");
    await expect(card).toContainText("The 4 changes you approved earlier were kept.");
    await expect(card).not.toContainText("No changes made");
    // One setup, one receipt: the Agent it created is not also a finished delegation.
    await expect(window.getByRole("region", { name: "Delegations" })).toHaveCount(0);
    const settled = storedDecisions(app.homeRoot);
    const over = async () => {
      const [above, below] = [await deck.boundingBox(), await card.boundingBox()];
      return above!.y + above!.height - below!.y;
    };
    for (const height of [620, 520]) {
      await window.setViewportSize({ width: 1280, height });
      await expect.poll(over).toBeLessThanOrEqual(1);
    }
    await card.getByRole("button", { name: "Dismiss setup proposal" }).click({ timeout: 5_000 });
    await expect(card).toHaveCount(0);
    await expect(window.getByRole("textbox", { name: "Reply", exact: true })).toBeFocused();
    if (capture) await window.screenshot({ path: path.join(capture, "legacy-dismissed.png"), animations: "disabled" });

    await window.reload();
    await expect(window.getByText("The replay harness is live.")).toBeVisible();
    await expect(deck).toBeVisible();
    await expect(card).toHaveCount(0);
    await expect(window.getByRole("region", { name: "Delegations" })).toHaveCount(0);

    await window.setViewportSize({ width: 1280, height: 900 });
    const history = window.getByRole("region", { name: "Setup and delegation history" });
    if (!await history.isVisible()) await window.getByRole("tab", { name: "Details" }).click();
    await history.getByRole("button", { name: /Setup and delegations/ }).click();
    await expect(history.getByRole("listitem")).toHaveCount(2);
    await expect(history.getByRole("button", { name: "Open worker: Setup Agent" })).toBeEnabled();
    if (capture) await window.screenshot({ path: path.join(capture, "legacy-history.png"), animations: "disabled" });
    await history.getByRole("button", { name: /^Show in thread: Setup/ }).click();
    await expect(card).toContainText("The 4 changes you approved earlier were kept.");
    // Hiding and showing stay in this window.
    expect(storedDecisions(app.homeRoot)).toEqual(settled);
  } finally {
    await app.close();
  }
});
