import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test, type Locator } from "./fixtures/electron-test";

const projectCount = 4;

async function writeReplay(root: string): Promise<string> {
  const threads = await Promise.all(Array.from({ length: projectCount }, async (_, index) => {
    const name = `Project ${index}`;
    const directory = path.join(root, name);
    await mkdir(directory);
    return {
      id: `start-actions-${index}`,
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
    metadata: { backend: "codex", scenario: "sidebar-start-actions-layout", threadId: threads[0]!.id },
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

// Every label whole and inside its own border, every button inside the row.
async function startActionMisfits(actions: Locator): Promise<string[]> {
  return actions.evaluate((row) => {
    const out: string[] = [];
    const rowBox = row.getBoundingClientRect();
    for (const button of row.querySelectorAll<HTMLElement>("button")) {
      const box = button.getBoundingClientRect();
      const name = button.textContent ?? "";
      if (box.left < rowBox.left - 0.5 || box.right > rowBox.right + 0.5) out.push(`${name} leaves the row`);
      if (button.scrollWidth > button.clientWidth) out.push(`${name} overflows its button`);
      for (const part of button.children) {
        const partBox = part.getBoundingClientRect();
        if (partBox.left < box.left + 4 - 0.5 || partBox.right > box.right - 4 + 0.5) {
          out.push(`${name}: "${part.textContent}" reaches the button edge`);
        }
        if (part.scrollWidth > part.clientWidth) out.push(`${name}: "${part.textContent}" is cut off`);
      }
    }
    return out;
  });
}

// The thread lane is the sidebar minus the Project Index, which may widen
// until the lane is down to its floor and steps aside below a 356px sidebar.
// The start actions sat in two equal grid columns with unwrapped labels, so
// in a lane at that floor "New scratch thread" and "Add Project Folder" ran
// out past their borders.
test("keeps both start actions inside their buttons at every thread lane width", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-start-actions-"));
  try {
    const app = await launchElectronApp({
      fixturePath: await writeReplay(root),
      windowSize: { width: 1280, height: 820 },
    });
    try {
      const page = app.window;
      const browser = page.getByRole("region", { name: "Thread browser" });
      await browser.getByRole("tab", { name: "Directories", exact: true }).click();
      const index = browser.getByRole("navigation", { name: "Project index" });
      await expect(index.getByRole("button", { name: /^Jump to Project / })).toHaveCount(projectCount);
      // The actions wait for a provider to report in ("Checking providers…").
      const actions = browser.locator(".sidebar-start-actions");
      await expect(actions.getByRole("button", { name: "New scratch thread" })).toBeAttached({ timeout: 30_000 });
      await expect(actions.getByRole("button", { name: "Add Project Folder" })).toBeAttached();

      const sidebar = page.getByRole("separator", { name: "Resize thread sidebar" });
      const grip = page.getByRole("separator", { name: "Resize project index" });
      const pushIndex = async (key: "ArrowLeft" | "ArrowRight"): Promise<void> => {
        await grip.focus();
        for (let step = 0; step < 20; step += 1) await page.keyboard.press(key);
        await expect.poll(() => grip.getAttribute("aria-valuenow"))
          .toBe(await grip.getAttribute(key === "ArrowLeft" ? "aria-valuemin" : "aria-valuemax"));
      };

      await sidebar.focus();
      for (let step = 0; step < 20; step += 1) await page.keyboard.press("ArrowLeft");
      await expect(sidebar).toHaveAttribute("aria-valuenow", "280");

      // Every sidebar width; where the index shows, at its narrowest and widest.
      const widths: number[] = [];
      let indexShown = 0;
      for (;;) {
        const width = Number(await sidebar.getAttribute("aria-valuenow"));
        widths.push(width);
        expect(await startActionMisfits(actions), `sidebar ${width}`).toEqual([]);
        if (await grip.isVisible()) {
          indexShown += 1;
          for (const key of ["ArrowLeft", "ArrowRight"] as const) {
            await pushIndex(key);
            const indexWidth = await grip.getAttribute("aria-valuenow");
            expect(await startActionMisfits(actions), `sidebar ${width}, index ${indexWidth}`).toEqual([]);
          }
        }
        if (width >= 560) break;
        await sidebar.focus();
        await page.keyboard.press("ArrowRight");
        await expect(sidebar).not.toHaveAttribute("aria-valuenow", String(width));
      }
      expect(widths[0]).toBe(280);
      expect(widths.at(-1)).toBe(560);
      // The index must actually have squeezed the lane, or this proves less.
      expect(indexShown).toBeGreaterThan(0);

      // Once the lane fits both, they share one row again.
      await pushIndex("ArrowLeft");
      const tops = await actions.locator("button").evaluateAll((buttons) =>
        buttons.map((button) => Math.round(button.getBoundingClientRect().top)));
      expect(new Set(tops).size).toBe(1);
    } finally {
      await app.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
