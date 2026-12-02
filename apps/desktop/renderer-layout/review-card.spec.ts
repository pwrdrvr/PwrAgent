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
    paneHeight: fc.constantFrom(540, 640, 720, 900),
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

test.beforeEach(async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => {
    pageErrors.push(error.stack ?? error.message);
  });
  await page.goto("/review-card.html");
  await page.waitForFunction(() => document.body.dataset.fixtureReady === "true");
  expect(pageErrors).toEqual([]);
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

test("keeps upward pickers unclipped inside the narrow review card", async ({ page }) => {
  // Base branch picker
  await runScenario(page, {
    ...reportedNarrowRailScenario,
    paneWidth: 380,
    paneHeight: 720,
    selectTarget: "baseBranch",
  });
  await page.locator(".review-branch-picker .composer__review-input").click();
  const branchMenu = page.locator(".review-branch-picker__menu");
  await expect(branchMenu).toBeVisible();
  expect((await branchMenu.boundingBox())!.height).toBeGreaterThan(150);
  await page.keyboard.press("Escape");

  // Commit picker
  await page.locator('.composer__review-option[data-review-target="commit"]').click();
  await page.locator(".review-commit-picker .composer__review-input").click();
  const commitMenu = page.locator(".review-commit-picker__menu");
  await expect(commitMenu).toBeVisible();
  expect((await commitMenu.boundingBox())!.height).toBeGreaterThan(50);
  await page.keyboard.press("Escape");

  // Reviewer model settings picker (sits outside `.composer__review-body`)
  await page.locator('.composer__review-option[data-review-target="pullRequest"]').click();
  await page.locator(".composer__review-reviewer .model-settings__pill").click();
  const modelPanel = page.locator(".composer__review-reviewer .model-settings__panel");
  await expect(modelPanel).toBeVisible();
  expect((await modelPanel.boundingBox())!.height).toBeGreaterThan(180);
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
  const locationMenu = page.locator(".composer__review-location-chip .composer-dropdown__menu");
  await expect(locationMenu).toBeVisible();
  expect((await locationMenu.boundingBox())!.height).toBeGreaterThan(60);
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
