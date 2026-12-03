import { randomInt } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import fc from "fast-check";
import type { ReviewCardScenario, ReviewCardTarget } from "./review-card-fixture";

const longPrTitle =
  "Fetch only active refs during Try Pull and scheduled bulk sync; show rail pause indicator";
const longUnbrokenToken =
  "SupercalifragilisticReviewTargetIdentifierWithoutAnySpacesAtAllToTestWrapping";

const textArb = fc.constantFrom(
  "Fix sync",
  longPrTitle,
  longUnbrokenToken,
  "Handle case-colliding remote refs in bulk fetch and safe pull",
);

const branchArb = fc.constantFrom(
  "main",
  "feat/targeted-bulk-sync-fetch",
  "feat/very-long-branch-name-without-any-spaces-or-natural-wrap-points-at-all",
);

const prArb = fc.record({
  number: fc.constantFrom(7, 732, 733, 123456),
  title: textArb,
  org: fc.constantFrom("pwrdrvr", "very-long-organization-name"),
  repo: fc.constantFrom("PwrGit", "another-repository-with-a-long-name"),
  headRefName: branchArb,
  baseRefName: fc.constantFrom("main", "release/v2026-long-base-branch"),
  lifecycleState: fc.constantFrom("open" as const, "merged" as const, "closed" as const),
  state: fc.constantFrom("passing" as const, "pending" as const, "failing" as const, "unknown" as const),
  mergeQueue: fc.boolean(),
});

const scenarioArb: fc.Arbitrary<ReviewCardScenario> = fc
  .record({
    paneWidth: fc.constantFrom(280, 300, 340, 380, 412, 440, 480, 520, 560, 594, 620, 760),
    paneHeight: fc.constantFrom(380, 540, 640, 720, 900),
    withContextRail: fc.boolean(),
    theme: fc.constantFrom("dark" as const, "light" as const),
    threadBackend: fc.constantFrom("codex" as const, "claude" as const, "acp:antigravity" as const),
    todoTitle: fc.option(textArb, { nil: undefined }),
    projectCount: fc.constantFrom(1 as const, 2 as const),
    longPaths: fc.boolean(),
    prs: fc.array(prArb, { minLength: 0, maxLength: 4 }),
    selectTargetIndex: fc.integer({ min: 0, max: 4 }),
    selectPrCount: fc.integer({ min: 1, max: 3 }),
    divergedBranch: fc.boolean(),
    autoFixSupported: fc.boolean(),
    explicitRunModeSupported: fc.boolean(),
  })
  .map(({ selectTargetIndex, ...rest }) => {
    // Ensure unique PR URLs so React keys and checkboxes are distinct.
    const seen = new Set<string>();
    const uniquePrs = rest.prs.filter((pr) => {
      const key = `${pr.org}/${pr.repo}#${pr.number}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const targets: ReviewCardTarget[] =
      rest.threadBackend === "claude"
        ? uniquePrs.length > 0
          ? ["uncommittedChanges", "pullRequest", "branch", "path"]
          : ["uncommittedChanges", "branch", "path"]
        : uniquePrs.length > 0
          ? ["baseBranch", "uncommittedChanges", "pullRequest", "commit", "custom"]
          : ["baseBranch", "uncommittedChanges", "commit", "custom"];
    return {
      ...rest,
      prs: uniquePrs,
      selectTarget: targets[selectTargetIndex % targets.length],
    };
  });

async function runScenario(page: Page, scenario: ReviewCardScenario) {
  await page.evaluate((s) => window.renderReviewCardScenario(s), scenario);
  if (scenario.selectTarget) {
    const targetBtn = page.locator(
      `.composer__review-option[data-review-target="${scenario.selectTarget}"]`,
    );
    if ((await targetBtn.count()) > 0) {
      await targetBtn.click({ force: true });
      // Selecting `commit` schedules a rAF focus on Commit SHA, which auto-opens
      // the floating commit menu; let that frame settle and dismiss any floating
      // popover before measuring the resting card layout and hit-tests.
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
      if (
        (await page.locator(".review-commit-picker__menu, .review-branch-picker__menu").count()) > 0
      ) {
        await page.keyboard.press("Escape");
      }
    }
  }
  if (
    scenario.selectTarget === "pullRequest"
    && scenario.prs.length >= 2
    && (scenario.selectPrCount ?? 1) >= 2
  ) {
    const checkboxes = page.locator('.review-pr-picker__input[type="checkbox"]');
    const count = Math.min(await checkboxes.count(), scenario.selectPrCount ?? 2);
    for (let i = 0; i < count; i++) {
      const cb = checkboxes.nth(i);
      if (!(await cb.isChecked())) {
        await cb.check({ force: true });
      }
    }
  }
  return page.evaluate(() => window.measureReviewCardLayout());
}

// Pinned shrunk counterexamples from the model-based bug hunt.

/**
 * Reported screenshot case: narrow composer beside a pinned right context rail
 * with long to-do origin, 2 long-path projects, and 2 attached PRs.
 * Caught `<fieldset>` min-content overflow pushing Attached PR, Cancel, and
 * Start review under the rail, and 3-up target titles truncating.
 */
const reportedNarrowRailScenario: ReviewCardScenario = {
  paneWidth: 440,
  paneHeight: 900,
  withContextRail: true,
  theme: "dark",
  threadBackend: "acp:antigravity",
  todoTitle:
    "Review #733 Fetch only active refs during Try Pull and scheduled bulk sync; show rail pause indicator",
  projectCount: 2,
  longPaths: true,
  prs: [
    {
      number: 733,
      title: longPrTitle,
      org: "pwrdrvr",
      repo: "PwrGit",
      headRefName: "feat/targeted-bulk-sync-fetch",
      baseRefName: "main",
      lifecycleState: "open",
      state: "passing",
    },
    {
      number: 732,
      title: "Handle case-colliding remote refs in bulk fetch and safe pull",
      org: "pwrdrvr",
      repo: "PwrGit",
      headRefName: "fix/bulk-sync-case-colliding-refs",
      baseRefName: "main",
      lifecycleState: "merged",
      state: "passing",
    },
  ],
  selectTarget: "pullRequest",
  selectPrCount: 1,
  divergedBranch: false,
  autoFixSupported: true,
};

/**
 * Caught `.pr-chip` inside an `auto` grid track crushing `.review-pr-picker__text`
 * to 0px when a long repository prefix and merge-queue badge appear at 520px.
 */
const repoPrefixedQueuedPrScenario: ReviewCardScenario = {
  paneWidth: 520,
  paneHeight: 720,
  withContextRail: true,
  theme: "dark",
  threadBackend: "acp:antigravity",
  todoTitle: longPrTitle,
  projectCount: 2,
  longPaths: true,
  prs: [
    {
      number: 123456,
      title: longPrTitle,
      org: "very-long-organization-name",
      repo: "another-repository-with-a-long-name",
      headRefName: "feat/targeted-bulk-sync-fetch",
      baseRefName: "main",
      lifecycleState: "open",
      state: "passing",
      mergeQueue: true,
    },
    {
      number: 732,
      title: "Handle case-colliding remote refs in bulk fetch and safe pull",
      org: "pwrdrvr",
      repo: "PwrGit",
      headRefName: "fix/bulk-sync-case-colliding-refs",
      baseRefName: "main",
      lifecycleState: "merged",
      state: "passing",
    },
  ],
  selectTarget: "pullRequest",
  selectPrCount: 2,
  divergedBranch: false,
  autoFixSupported: true,
};

/**
 * Caught two ultra-narrow (280px) bugs: stacked `.composer__review-origin`
 * overflowing horizontally without `align-items: stretch`, and
 * `.composer__review-effort-levels` clipping `max` inside `overflow: hidden`.
 */
const ultraNarrowClaudeEffortScenario: ReviewCardScenario = {
  paneWidth: 280,
  paneHeight: 640,
  withContextRail: false,
  theme: "light",
  threadBackend: "claude",
  todoTitle: longUnbrokenToken,
  projectCount: 2,
  longPaths: true,
  prs: [
    {
      number: 733,
      title: longPrTitle,
      org: "pwrdrvr",
      repo: "PwrGit",
      headRefName: "feat/very-long-branch-name-without-any-spaces-or-natural-wrap-points-at-all",
      baseRefName: "main",
      lifecycleState: "open",
      state: "passing",
    },
  ],
  selectTarget: "branch",
  selectPrCount: 1,
  divergedBranch: true,
  autoFixSupported: true,
  explicitRunModeSupported: true,
};

/**
 * Caught vertical overflow in a 640px minimum-height window pushing Cancel,
 * Start review, and the composer footer toolbar below `.thread-view`'s clip.
 */
const shortWindowMultiPrBatchScenario: ReviewCardScenario = {
  paneWidth: 340,
  paneHeight: 640,
  withContextRail: true,
  theme: "dark",
  threadBackend: "claude",
  todoTitle: longPrTitle,
  projectCount: 2,
  longPaths: true,
  prs: [
    {
      number: 733,
      title: longPrTitle,
      org: "pwrdrvr",
      repo: "PwrGit",
      headRefName: "feat/targeted-bulk-sync-fetch",
      baseRefName: "main",
      lifecycleState: "open",
      state: "passing",
    },
    {
      number: 732,
      title: "Handle case-colliding remote refs in bulk fetch and safe pull",
      org: "pwrdrvr",
      repo: "PwrGit",
      headRefName: "fix/bulk-sync-case-colliding-refs",
      baseRefName: "main",
      lifecycleState: "open",
      state: "pending",
    },
    {
      number: 731,
      title: "Another pull request in the batch",
      org: "pwrdrvr",
      repo: "PwrGit",
      headRefName: "feat/third-pr",
      baseRefName: "main",
      lifecycleState: "merged",
      state: "passing",
    },
  ],
  selectTarget: "pullRequest",
  selectPrCount: 2,
  divergedBranch: true,
  autoFixSupported: true,
};

/**
 * Caught `.review-pr-picker__row` clipping a six-digit queued PR number (#123456)
 * at 280x540 with Antigravity (seed 1326235340) because placing `.review-pr-picker__age`
 * beside `.pr-chip` starved `.pr-chip__label` down to ~39px.
 */
const ultraNarrowSixDigitQueuedPrScenario: ReviewCardScenario = {
  paneWidth: 280,
  paneHeight: 540,
  withContextRail: false,
  theme: "light",
  threadBackend: "acp:antigravity",
  todoTitle: longPrTitle,
  projectCount: 2,
  longPaths: true,
  prs: [
    {
      number: 123456,
      title: "Handle case-colliding remote refs in bulk fetch and safe pull",
      org: "very-long-organization-name",
      repo: "PwrGit",
      headRefName: "feat/very-long-branch-name-without-any-spaces-or-natural-wrap-points-at-all",
      baseRefName: "release/v2026-long-base-branch",
      lifecycleState: "open",
      state: "failing",
      mergeQueue: true,
    },
  ],
  selectTarget: "pullRequest",
  selectPrCount: 1,
  divergedBranch: false,
  autoFixSupported: true,
  explicitRunModeSupported: false,
};

let pageErrors: string[] = [];

async function expectUnclippedMenu(
  page: Page,
  menuSelector: string,
  minVisibleHeight: number,
) {
  const menu = page.locator(menuSelector);
  await expect(menu).toBeVisible();
  const report = await menu.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    let visLeft = Math.max(0, rect.left);
    let visRight = Math.min(window.innerWidth, rect.right);
    let visTop = Math.max(0, rect.top);
    let visBottom = Math.min(window.innerHeight, rect.bottom);

    const isFixed = getComputedStyle(element).position === "fixed";
    const clippedBy: string[] = [];
    for (let ancestor = element.parentElement; ancestor && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      if (isFixed) {
        // Only a containing block (transform/filter/contain: layout|paint) clips a fixed element.
        const trapsFixed =
          style.transform !== "none"
          || style.filter !== "none"
          || style.contain.includes("paint")
          || style.contain.includes("layout");
        if (!trapsFixed) continue;
      }
      const clipsX = style.overflowX !== "visible";
      const clipsY = style.overflowY !== "visible";
      if (!clipsX && !clipsY) continue;
      const aRect = ancestor.getBoundingClientRect();
      const aLeft = aRect.left + ancestor.clientLeft;
      const aTop = aRect.top + ancestor.clientTop;
      const aRight = aLeft + ancestor.clientWidth;
      const aBottom = aTop + ancestor.clientHeight;
      if (clipsX) {
        if (aLeft > visLeft + 1 || aRight < visRight - 1) {
          clippedBy.push(`${ancestor.tagName.toLowerCase()}.${[...ancestor.classList].join(".")} (x)`);
        }
        visLeft = Math.max(visLeft, aLeft);
        visRight = Math.min(visRight, aRight);
      }
      if (clipsY) {
        if (aTop > visTop + 1 || aBottom < visBottom - 1) {
          clippedBy.push(`${ancestor.tagName.toLowerCase()}.${[...ancestor.classList].join(".")} (y)`);
        }
        visTop = Math.max(visTop, aTop);
        visBottom = Math.min(visBottom, aBottom);
      }
    }

    const visibleWidth = Math.max(0, visRight - visLeft);
    const visibleHeight = Math.max(0, visBottom - visTop);
    const topProbeX = visLeft + visibleWidth / 2;
    const topProbeY = visTop + Math.min(16, visibleHeight / 2);
    const midProbeY = visTop + visibleHeight / 2;
    const topHit = visibleWidth > 0 && visibleHeight > 0
      ? document.elementFromPoint(topProbeX, topProbeY)
      : null;
    const midHit = visibleWidth > 0 && visibleHeight > 0
      ? document.elementFromPoint(topProbeX, midProbeY)
      : null;
    return {
      rawWidth: rect.width,
      rawHeight: rect.height,
      visibleWidth,
      visibleHeight,
      clippedBy,
      topHitInside: Boolean(topHit && (element === topHit || element.contains(topHit))),
      midHitInside: Boolean(midHit && (element === midHit || element.contains(midHit))),
    };
  });

  expect(report.clippedBy, `${menuSelector} clipped by ancestor`).toEqual([]);
  expect(report.visibleWidth, `${menuSelector} visible width`).toBeGreaterThanOrEqual(report.rawWidth - 2);
  expect(report.visibleHeight, `${menuSelector} visible height`).toBeGreaterThanOrEqual(
    Math.max(minVisibleHeight, report.rawHeight - 2),
  );
  expect(report.topHitInside, `${menuSelector} top area painted and hittable`).toBe(true);
  expect(report.midHitInside, `${menuSelector} middle area painted and hittable`).toBe(true);
}

test.beforeEach(async ({ page }) => {
  pageErrors = [];
  page.on("pageerror", (error) => {
    pageErrors.push(error.stack ?? error.message);
  });
  await page.goto("/review-card.html");
  await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");
  expect(pageErrors).toEqual([]);
});

test.afterEach(() => {
  expect(pageErrors, "uncaught pageerror during scenario").toEqual([]);
});

test("keeps the narrow review card and its actions inside a pane beside a pinned rail", async ({ page }) => {
  const result = await runScenario(page, reportedNarrowRailScenario);
  expect(result.findings).toEqual([]);
  await expect(page.locator(".composer__review-option-summary")).toBeVisible();
});

test("keeps PR titles readable next to long repo-prefixed queued chips", async ({ page }) => {
  const result = await runScenario(page, repoPrefixedQueuedPrScenario);
  expect(result.findings).toEqual([]);
});

test("fits to-do origin and Claude effort levels at the 280px narrow floor", async ({ page }) => {
  const result = await runScenario(page, ultraNarrowClaudeEffortScenario);
  expect(result.findings).toEqual([]);
});

test("keeps Start review and the composer footer reachable in a 640px window", async ({ page }) => {
  const result = await runScenario(page, shortWindowMultiPrBatchScenario);
  expect(result.findings).toEqual([]);
});

test("preserves six-digit and repo-prefixed PR numbers in the compact review PR picker", async ({ page }) => {
  const singleQueued = await runScenario(page, ultraNarrowSixDigitQueuedPrScenario);
  expect(singleQueued.findings, "280x540 single queued 6-digit PR").toEqual([]);

  const multiRepoPrs = [
    ...ultraNarrowSixDigitQueuedPrScenario.prs,
    {
      number: 123456789,
      title: longPrTitle,
      org: "pwrdrvr",
      repo: "another-repository-with-a-long-name",
      headRefName: "feat/targeted-bulk-sync-fetch",
      baseRefName: "main",
      lifecycleState: "open" as const,
      state: "passing" as const,
      mergeQueue: true,
    },
  ];
  const multiRepoQueued = await runScenario(page, {
    ...ultraNarrowSixDigitQueuedPrScenario,
    theme: "dark",
    prs: multiRepoPrs,
    selectPrCount: 2,
  });
  expect(multiRepoQueued.findings, "280x540 multi-repo queued 6- and 9-digit PRs").toEqual([]);

  const thresholdResult = await runScenario(page, {
    ...ultraNarrowSixDigitQueuedPrScenario,
    paneWidth: 412,
    prs: multiRepoPrs,
    selectPrCount: 2,
  });
  expect(thresholdResult.findings, "412x540 multi-repo queued 6- and 9-digit PRs").toEqual([]);
});

test("scrolls baseBranch and commit fields without overlapping Reviewer in a tight pane", async ({ page }) => {
  for (const selectTarget of ["baseBranch", "commit"] as const) {
    const result = await runScenario(page, {
      ...reportedNarrowRailScenario,
      paneWidth: 300,
      paneHeight: 380,
      withContextRail: false,
      selectTarget,
    });
    expect(result.findings, `${selectTarget} in 300x380 pane`).toEqual([]);
    const scrolled = await page.locator(".composer__review-body").evaluate((body) => ({
      overflowY: getComputedStyle(body).overflowY,
      scrollHeight: body.scrollHeight,
      clientHeight: body.clientHeight,
    }));
    expect(scrolled.overflowY, `${selectTarget} body scrolls`).toBe("auto");
    expect(scrolled.scrollHeight, `${selectTarget} body actually overflows vertically`).toBeGreaterThan(
      scrolled.clientHeight,
    );
  }
});

test("keeps upward pickers unclipped inside the narrow review card", async ({ page }) => {
  const reviewTarget = page.getByRole("group", { name: "Review target" });

  // Base branch picker (portalled into `<fieldset aria-label="Review target">`,
  // outside scrollable `.composer__review-body` so scoped option queries keep working)
  await runScenario(page, {
    ...reportedNarrowRailScenario,
    paneWidth: 380,
    paneHeight: 720,
    selectTarget: "baseBranch",
  });
  await reviewTarget.getByRole("combobox", { name: "Base branch" }).click();
  await expectUnclippedMenu(page, ".review-branch-picker__menu", 150);
  await expect(reviewTarget.getByRole("option", { name: "main", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  // Commit picker (portalled into `<fieldset aria-label="Review target">`)
  await page.locator('.composer__review-option[data-review-target="commit"]').click();
  await reviewTarget.getByRole("combobox", { name: "Commit SHA" }).click();
  await expectUnclippedMenu(page, ".review-commit-picker__menu", 50);
  await expect(reviewTarget.getByRole("option", { name: /d2efad3/ })).toBeVisible();
  await page.keyboard.press("Escape");

  // Reviewer model settings picker (sits outside `.composer__review-body`)
  await page.locator('.composer__review-option[data-review-target="pullRequest"]').click();
  await page.locator(".composer__review-reviewer .model-settings__pill").click();
  await expectUnclippedMenu(page, ".composer__review-reviewer .model-settings__panel", 180);
  await page.keyboard.press("Escape");

  // Review location dropdown (also sits outside `.composer__review-body`)
  await runScenario(page, {
    ...reportedNarrowRailScenario,
    paneWidth: 380,
    paneHeight: 720,
    threadBackend: "codex",
    selectTarget: "pullRequest",
  });
  await page.locator(".composer__review-location-chip .composer-dropdown__button").click();
  await expectUnclippedMenu(page, ".composer__review-location-chip .composer-dropdown__menu", 60);
});

test("review card stays contained and readable across generated widths, targets, and copy", async ({ page }) => {
  const seed = Number(process.env.PWRAGENT_LAYOUT_SEED ?? randomInt(-(2 ** 31), 2 ** 31));
  const numRuns = Number(process.env.MBT_RUNS ?? 6);
  const failures: Array<{ index: number; scenario: ReviewCardScenario; findings: string[] }> = [];
  const samples = fc.sample(scenarioArb, { seed, numRuns });
  for (const [index, scenario] of samples.entries()) {
    const result = await runScenario(page, scenario);
    if (result.findings.length > 0) {
      failures.push({ index, scenario, findings: result.findings });
    }
  }
  expect(
    failures.map((f) => ({
      index: f.index,
      paneWidth: f.scenario.paneWidth,
      paneHeight: f.scenario.paneHeight,
      backend: f.scenario.threadBackend,
      target: f.scenario.selectTarget,
      projects: f.scenario.projectCount,
      prs: f.scenario.prs.length,
      selectPrs: f.scenario.selectPrCount,
      todo: Boolean(f.scenario.todoTitle),
      findings: f.findings,
    })),
    `seed=${seed}, failed ${failures.length}/${numRuns}`,
  ).toEqual([]);
});
