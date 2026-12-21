import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test, type Page } from "./fixtures/electron-test";

const projectCount = 42;
const projectName = (index: number) => `Project ${String(index).padStart(2, "0")}`;

async function writeReplay(root: string): Promise<string> {
  const threads = await Promise.all(Array.from({ length: projectCount }, async (_, index) => {
    const name = projectName(index);
    const directory = path.join(root, name);
    await mkdir(directory);
    return {
      id: `project-index-${index}`,
      title: `${name} thread`,
      titleSource: "explicit",
      source: "codex",
      executionMode: "default",
      createdAt: 1760000000000 - index,
      updatedAt: 1760000000000 - index,
      linkedDirectories: [{ id: `repo-${index}`, kind: "local", label: name, path: directory }],
    };
  }));
  const fixturePath = path.join(root, "replay.fixture.json");
  await writeFile(fixturePath, JSON.stringify({
    metadata: { backend: "codex", scenario: "project-index-scroll", threadId: threads[0]!.id },
    steps: [
      {
        id: "initialize-1",
        kind: "response",
        method: "initialize",
        result: { serverInfo: { name: "Replay Codex", version: "1.0.0" }, methods: ["thread/list", "thread/read"] },
      },
      { id: "thread-list-1", kind: "response", method: "thread/list", result: threads },
      ...threads.map(({ id }) => ({
        id: `read-${id}`, kind: "response", method: "thread/read", threadId: id,
        result: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
      })),
    ],
  }));
  return fixturePath;
}

async function expectIndexMatchesViewport(
  page: Page,
  reactionChange?: { present: boolean; previousHeight: number },
  /** The project last clicked in the index, while the selection is unchanged. */
  jumpedKey?: string,
): Promise<void> {
  await expect.poll(() => page.evaluate(({ expectedReaction, jumpedKey }) => {
    const list = document.querySelector<HTMLElement>(".sidebar__scroll-region > .directory-list")!;
    const nav = document.querySelector<HTMLElement>("nav.project-index")!;
    if (expectedReaction !== undefined) {
      const row = list.querySelector('[data-thread-key="codex:project-index-0"]');
      const reaction = row?.querySelector('[aria-label="Remove reaction 👀 from thread"]');
      if (!row || Boolean(reaction) !== expectedReaction.present) return "waiting for rendered reaction";
      const height = row.closest("section.directory-row")!.getBoundingClientRect().height;
      const resized = expectedReaction.present
        ? height > expectedReaction.previousHeight
        : height < expectedReaction.previousHeight;
      if (!resized) return { reason: "waiting for project section height to change", height, ...expectedReaction };
    }
    const top = list.getBoundingClientRect().top;
    const bottom = top + list.clientHeight;
    const region = list.parentElement!;
    const reserve = region.classList.contains("has-selected-thread-dock-top")
      ? parseFloat(getComputedStyle(region).getPropertyValue("--selected-thread-dock-reserve"))
      : 0;
    const onScreen = [...list.querySelectorAll(":scope > section[data-directory-key]")].filter((section) => {
      const { top: start, bottom: end } = section.getBoundingClientRect();
      return end > top + reserve + 1 && start < bottom;
    });
    const expected = onScreen.map((section) => section.getAttribute("data-directory-key")!);
    // The accent marks the project the operator last chose while it is on
    // screen: a name clicked in the index, then the selected thread's
    // project; else the project at the top. The selection is read from the
    // list's own rows, not from the index. A project's header is a
    // `.thread-row` too, and can carry `is-selected`, so it is excluded by
    // name, as DirectoriesList's reveal does.
    const located = (jumpedKey !== undefined && expected.includes(jumpedKey) ? jumpedKey : undefined)
      ?? onScreen.find((section) =>
        section.querySelector(".thread-row.is-selected:not(.directory-row__summary)"))
        ?.getAttribute("data-directory-key")
      ?? expected[0];
    const current = nav.querySelector("[aria-current=location]")?.getAttribute("data-project-key");
    const visible = Array.from(nav.querySelectorAll(".is-current, .is-in-view"), (item) =>
      item.getAttribute("data-project-key")!).sort();
    if (expected.length > 0 && current === located && JSON.stringify(visible) === JSON.stringify([...expected].sort())) {
      return "matched";
    }
    return { expected, located, current, visible, reserve };
  }, { expectedReaction: reactionChange, jumpedKey })).toBe("matched");
}

test("Project Index tracks live directory geometry during navigation and scroll", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-project-index-"));
  try {
    const app = await launchElectronApp({
      fixturePath: await writeReplay(root),
      appearance: { density: "compact" },
      windowSize: { width: 1280, height: 720 },
    });
    try {
      const page = app.window;
      const browser = page.getByRole("region", { name: "Thread browser" });
      const index = browser.getByRole("navigation", { name: "Project index" });
      const projects = browser.locator(".directory-list");
      const directories = browser.getByRole("tab", { name: "Directories", exact: true });
      await expect(page.getByRole("button", { name: /^Show Project 00 in Directories$/ })).toBeVisible();
      await directories.click();
      await expect(index.getByRole("button", { name: /^Jump to Project / })).toHaveCount(projectCount);
      await expectIndexMatchesViewport(page);

      const startupProject = page.getByRole("button", { name: projectName(0), exact: true });
      const startupSection = projects.locator("section.directory-row").filter({ has: startupProject });
      await expect(startupSection.getByRole("button", { name: projectName(0), exact: true }))
        .toHaveAttribute("aria-expanded", "true");
      // An owner pin moves a late project above the currently open section and adds a divider.
      await projects.getByRole("button", { name: projectName(4), exact: true }).click({ button: "right" });
      await page.getByRole("menuitem", { name: "Pin Directory", exact: true }).click();
      // Closing the menu can leave the pointer holding a different row in place.
      // Measure settled geometry here. sidebar-hover-user-actions covers pinning under hover.
      await page.mouse.move(1000, 400);
      const firstProject = projects.locator(".directory-row").first();
      await expect(firstProject).toContainText(projectName(4));
      await expect(firstProject).toHaveAttribute("data-directory-pinned", "true");
      await expectIndexMatchesViewport(page);

      // Reactions use the owner navigation update path while scroll crosses sections.
      for (const [step, offset] of [235, 476, 620, 289].entries()) {
        const present = step % 2 === 0;
        const previousHeight = await startupSection.evaluate((section) => section.getBoundingClientRect().height);
        await projects.evaluate(async (list, { offset, present }) => {
          const api = (window as unknown as { pwragent: DesktopApi }).pwragent;
          list.scrollTop = offset;
          await api.setThreadReaction!({
            backend: "codex", threadId: "project-index-0", emoji: "👀", present,
          });
        }, { offset, present });
        // Wait for the owner update to render and add or remove the chip row.
        await expectIndexMatchesViewport(page, { present, previousHeight });
      }

      await expect(browser.locator(".sidebar__scroll-region")).toHaveClass(/has-selected-thread-dock-top/);
      const tabStop = index.locator("button[data-project-key][tabindex='0']");
      await expect(tabStop).toHaveCount(1);
      await tabStop.focus();
      await page.keyboard.press("End");
      const last = index.getByRole("button", { name: /^Jump to Project 41/ });
      await expect(last).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(last).toHaveAttribute("aria-current", "location");
      await expect(last).toBeFocused();
      const jumpedKey = (await last.getAttribute("data-project-key"))!;
      await expectIndexMatchesViewport(page, undefined, jumpedKey);

      await browser.getByRole("tab", { name: "Updated", exact: true }).click();
      await expect(projects).toHaveCount(0);
      await expect(index.locator("[aria-current=location]")).toHaveCount(0);
      await directories.click();
      await expect(projects).toHaveCount(1);
      // The index stays mounted across lenses, so the click still counts.
      await expectIndexMatchesViewport(page, undefined, jumpedKey);
    } finally {
      await app.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
