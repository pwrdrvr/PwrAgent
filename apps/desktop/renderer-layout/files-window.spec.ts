import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

// The real Files window (files-window-fixture.tsx) with a retained thread
// attachment selected: its folder is far longer than its name.

type Theme = "dark" | "light";
type FileKey = "asset" | "project" | "bare";

async function openFiles(page: Page, options: { theme?: Theme; file?: FileKey; width?: number } = {}) {
  await page.setViewportSize({ width: options.width ?? 1200, height: 720 });
  await page.goto(`/files-window.html?theme=${options.theme ?? "dark"}&file=${options.file ?? "asset"}`);
  await expect(page.getByRole("heading", { level: 1, name: "Greenhouse notes" })).toBeVisible();
}

// Rules the gate's WCAG tags leave out: one is a best practice, the other is
// experimental in axe. Both failed here.
const WINDOW_RULES = [
  "label-content-name-mismatch",
  "landmark-main-is-top-level",
  "landmark-no-duplicate-main",
  "landmark-unique",
];

for (const theme of ["dark", "light"] as const) {
  test(`the Files window passes WCAG 2.2 AA and its landmark rules in the ${theme} theme`, async ({ page }) => {
    await openFiles(page, { theme });
    const summarize = (violations: { id: string; nodes: { target: unknown[] }[] }[]) => violations.map((violation) => ({
      id: violation.id,
      targets: violation.nodes.map((node) => node.target.join(" ")),
    }));
    const wcag = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(summarize(wcag.violations)).toEqual([]);
    const landmarks = await new AxeBuilder({ page }).withRules(WINDOW_RULES).analyze();
    expect(landmarks.passes.map((rule) => rule.id)).toEqual(expect.arrayContaining([
      "label-content-name-mismatch",
      "landmark-main-is-top-level",
    ]));
    expect(summarize(landmarks.violations)).toEqual([]);
  });
}

type HeaderGeometry = {
  actionsLeft: number;
  actionsRight: number;
  folderRight: number;
  gap: number;
  headerRight: number;
  iconOpacity: number;
  iconRight: number;
  nameCut: boolean;
  textCut: boolean;
  textWidth: number;
};

async function measureHeader(page: Page): Promise<HeaderGeometry> {
  // Let the folder's ResizeObserver report and React repaint.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  return page.locator(".markdown-files-window .file-viewer-header").evaluate((header) => {
    const name = header.querySelector<HTMLElement>(".file-viewer-header__name")!;
    const folder = header.querySelector<HTMLElement>(".file-viewer-header__folder")!;
    const text = folder.querySelector<HTMLElement>(".file-viewer-header__folder-text")!;
    const icon = folder.querySelector("svg")!;
    const actions = header.querySelector<HTMLElement>(".file-viewer-header__actions")!;
    return {
      actionsLeft: actions.getBoundingClientRect().left,
      actionsRight: actions.getBoundingClientRect().right,
      folderRight: folder.getBoundingClientRect().right,
      gap: Number.parseFloat(getComputedStyle(header).columnGap),
      headerRight: header.getBoundingClientRect().right,
      iconOpacity: Number(getComputedStyle(icon).opacity),
      iconRight: icon.getBoundingClientRect().right,
      nameCut: name.scrollWidth > name.clientWidth,
      textCut: text.scrollWidth > text.clientWidth,
      textWidth: text.getBoundingClientRect().width,
    };
  });
}

test("the folder gives way before the file name, down to its icon, at every width", async ({ page }) => {
  await openFiles(page, { width: 1600 });
  const problems: string[] = [];
  let sawNameCut = false;
  let sawTextCut = false;
  for (let width = 1600; width >= 480; width -= 40) {
    await page.setViewportSize({ width, height: 720 });
    const header = await measureHeader(page);
    const at = `${width}px`;
    // The name is cut only once no folder text is left beside it.
    if (header.nameCut && header.textWidth >= 1) {
      problems.push(`${at}: name cut with ${header.textWidth.toFixed(1)}px of folder still shown`);
    }
    // A cut folder means no room was left: the spring took none of it.
    const slack = header.actionsLeft - header.folderRight - 2 * header.gap;
    if (header.textCut && slack > 0.5) {
      problems.push(`${at}: folder cut with ${slack.toFixed(1)}px free beside it`);
    }
    // Down to its icon, the icon shows at rest.
    if (header.textWidth < 1 && header.iconOpacity < 1) {
      problems.push(`${at}: folder collapsed to an invisible icon`);
    }
    if (header.iconRight > header.folderRight + 0.5) {
      problems.push(`${at}: copy icon spills ${(header.iconRight - header.folderRight).toFixed(1)}px out of the folder`);
    }
    if (header.actionsRight > header.headerRight + 0.5) {
      problems.push(`${at}: actions overflow the header`);
    }
    sawNameCut ||= header.nameCut;
    sawTextCut ||= header.textCut;
  }
  expect(problems).toEqual([]);
  // The sweep reached both regimes, so neither check above passed vacuously.
  expect({ sawNameCut, sawTextCut }).toEqual({ sawNameCut: true, sawTextCut: true });
});

test("a path that fits shows whole, and a file with no folder keeps its copy icon", async ({ page }) => {
  await openFiles(page, { file: "project", width: 1600 });
  const project = await measureHeader(page);
  expect({ nameCut: project.nameCut, textCut: project.textCut }).toEqual({ nameCut: false, textCut: false });
  await expect(page.getByRole("button", { name: "~/code/greenhouse/docs, copy path" })).toBeVisible();

  await openFiles(page, { file: "bare", width: 640 });
  const bare = page.getByRole("button", { name: "Copy path", exact: true });
  await expect(bare).toBeVisible();
  expect(await bare.locator("svg").evaluate((icon) => getComputedStyle(icon).opacity)).toBe("1");
});

test("a file outside the project lists its home-relative path on one line", async ({ page }) => {
  await openFiles(page, { width: 1200 });
  const rows = page.getByRole("complementary", { name: "Open files" }).getByRole("button");
  await expect(rows).toHaveCount(3);
  const paths = await rows.evaluateAll((buttons) => buttons.map((button) => {
    const path = button.querySelector<HTMLElement>("span:last-child")!;
    return {
      text: path.textContent,
      lines: Math.round(path.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(path).lineHeight)),
    };
  }));
  expect(paths[0]?.text).toMatch(/^~\/\.pwragent\/profiles\/default\/state\/thread-assets\/.+\/greenhouse-notes\.md$/);
  expect(paths[1]?.text).toBe("docs/calibration-plan.md");
  expect(paths.map((path) => path.lines)).toEqual([1, 1, 1]);
});
