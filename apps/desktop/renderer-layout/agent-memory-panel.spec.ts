import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

// Details › Agent › Memory with its Thread, Role and Project scopes: every
// state stays inside the context rail from its 240px floor to a wide rail,
// keeps its controls hit-testable, wraps text it does not mark as clipped,
// and passes WCAG 2.2 AA in both themes. Set PWRAGENT_LAYOUT_EXPORT_DIR to
// also write each state's rail as a PNG for design review.

const RAIL_WIDTHS = [240, 300, 380, 560] as const;
const EXPORT_DIR = process.env.PWRAGENT_LAYOUT_EXPORT_DIR;

type State = { name: string; enter: (page: Page) => Promise<void> };

const rail = (page: Page) => page.getByRole("complementary", { name: "Thread context" });
const agent = (page: Page) => rail(page).getByRole("region", { name: "Agent", exact: true });

async function switchScope(page: Page, name: "Thread" | "Role" | "Project") {
  await agent(page).getByRole("radio", { name }).click();
  await expect(agent(page).getByRole("radio", { name })).toHaveAttribute("aria-checked", "true");
}

async function openFile(page: Page, name: string) {
  const picker = agent(page).getByRole("combobox", { name: "File" });
  await expect(picker).toBeEnabled();
  await picker.click();
  await page.getByRole("option", { name, exact: true }).click();
  await expect(agent(page).getByRole("textbox", { name, exact: true })).toBeVisible();
}

// Each state starts where the previous one left the panel.
const STATES: readonly State[] = [
  {
    name: "01-thread",
    enter: async (page) => {
      await agent(page).getByRole("button", { name: "Memory", exact: true }).click();
      await expect(agent(page).getByRole("textbox", { name: "Index", exact: true })).toHaveValue(/Release captain/);
      await agent(page).getByRole("button", { name: "Hide memory" }).click();
      await expect(agent(page).locator(".agent-memory-panel")).toBeHidden();
      await agent(page).getByRole("button", { name: "Memory", exact: true }).click();
      await expect(agent(page).locator(".agent-memory-panel")).toBeVisible();
    },
  },
  {
    name: "02-role-unavailable",
    enter: async (page) => {
      await switchScope(page, "Role");
      await expect(agent(page).getByText("This thread was not started from an assigned role.")).toBeVisible();
    },
  },
  {
    name: "03-project-pinned-note",
    enter: async (page) => {
      await switchScope(page, "Project");
      await openFile(page, "release-checklist");
      await expect(agent(page).getByText("Consolidation keeps this note.")).toBeVisible();
    },
  },
  {
    name: "04-project-long-note-name",
    enter: async (page) => {
      await openFile(page, "macos-visual-baselines-refresh-from-the-lane-artifact-after-styling");
    },
  },
  {
    name: "05-project-stale-save",
    enter: async (page) => {
      await openFile(page, "Index");
      await page.evaluate(() => window.agentMemoryAuditFixture!.failNextWrite());
      const index = agent(page).getByRole("textbox", { name: "Index", exact: true });
      await index.fill("# PwrAgent project memory\n- visual-baselines: refresh from the lane artifact");
      await agent(page).getByRole("button", { name: "Save", exact: true }).click();
      await expect(agent(page).getByText("This file changed since you opened it.")).toBeVisible();
    },
  },
  {
    name: "06-project-preview",
    enter: async (page) => {
      await agent(page).getByRole("alert").getByRole("button", { name: "Reload", exact: true }).click();
      await agent(page).getByRole("button", { name: "Discard edits", exact: true }).click();
      const plan = agent(page).getByRole("region", { name: "Consolidation" });
      await plan.getByRole("button", { name: "Preview", exact: true }).click();
      await expect(plan.getByText("4 files would change")).toBeVisible();
      // Near duplicates stay; the operator opens them to merge by hand.
      await expect(plan.getByRole("list", { name: "Similar notes kept" }).getByRole("listitem")).toHaveCount(2);
      await expect(plan.getByRole("button", { name: "Open note-release-steps.md", exact: true })).toBeEnabled();
      await plan.getByRole("button", { name: "Show new index", exact: true }).click();
      await expect(plan.getByLabel("Index after consolidation")).toBeVisible();
    },
  },
  {
    name: "07-project-applied",
    enter: async (page) => {
      await agent(page).getByRole("region", { name: "Consolidation" }).getByRole("button", { name: "Apply", exact: true }).click();
      await expect(agent(page).getByText("Consolidated 4 files.")).toBeVisible();
      await expect(agent(page).getByRole("button", { name: "Undo last consolidation", exact: true })).toBeEnabled();
    },
  },
  {
    name: "08-project-undo-confirm",
    enter: async (page) => {
      await agent(page).getByRole("button", { name: "Undo last consolidation", exact: true }).click();
      await expect(agent(page).getByRole("group", { name: "Undo the last consolidation?" })).toBeVisible();
    },
  },
  {
    name: "09-project-restored",
    enter: async (page) => {
      await agent(page).getByRole("group", { name: "Undo the last consolidation?" })
        .getByRole("button", { name: "Restore", exact: true }).click();
      await expect(agent(page).getByText("Restored memory from before the last consolidation.")).toBeVisible();
      await expect(agent(page).getByRole("textbox", { name: "Index", exact: true })).toHaveValue(/release-steps/);
      await expect(agent(page).getByRole("button", { name: "Undo last consolidation", exact: true })).toHaveCount(0);
    },
  },
];

async function mount(page: Page, theme: "dark" | "light", railWidth: number) {
  await page.evaluate((config) => window.agentMemoryAuditFixture!.mount(config), { theme, railWidth });
}

test.describe("Agent memory scopes", () => {
  for (const theme of ["dark", "light"] as const) {
    test(`stays inside the rail and passes WCAG 2.2 AA in ${theme}`, async ({ page }) => {
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message));
      await page.setViewportSize({ width: 900, height: 1400 });
      await page.goto("/agent-memory-panel.html");
      await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");

      for (const railWidth of RAIL_WIDTHS) {
        await mount(page, theme, railWidth);
        for (const state of STATES) {
          await test.step(`${railWidth}px ${state.name}`, async () => {
            await state.enter(page);
            await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            expect(pageErrors, "no uncaught page errors").toEqual([]);
            const result = await page.evaluate(() => window.agentMemoryAuditFixture!.checkInvariants());
            expect(Math.round(result.railWidth), "rail renders at the requested width").toBe(railWidth);
            expect(result.checkedControls, "measured real controls").toBeGreaterThan(0);
            expect(result.hitTestedControls, "hit-tested real controls").toBeGreaterThan(0);
            expect(result.checkedTextRuns, "measured real text").toBeGreaterThan(0);
            expect(result.violations, `${theme} ${railWidth}px ${state.name}`).toEqual([]);
            // axe once per state at the narrowest and the default width keeps the run short.
            if (railWidth === 240 || railWidth === 380) {
              const axe = await runAxeAudit(page, ".context-panel");
              expect(axe.violations.map(({ id, nodes }) => ({ id, targets: nodes.map((node) => node.target) })),
                `axe ${theme} ${railWidth}px ${state.name}`).toEqual([]);
            }
            if (EXPORT_DIR && (railWidth === 380 || railWidth === 240)) {
              await page.locator(".context-panel").screenshot({
                path: path.join(EXPORT_DIR, theme, `${railWidth}`, `${state.name}.png`),
              });
            }
          });
        }
      }
    });
  }
});
