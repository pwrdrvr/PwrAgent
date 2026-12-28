import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { appearanceName, THEME_APPEARANCES } from "./theme-appearances";

/**
 * Muted text on a surface that paints an accent tint clears WCAG AA in every
 * appearance. Light --text-muted is floored against the flat surfaces only
 * and reads 4.47:1 on --accent-soft over white, so each surface here reads
 * --text-secondary while it is tinted. Each case copies its component's
 * markup; the ids name the text the test requires axe to have measured.
 */
const CASES: Array<{ name: string; ids: string[]; html: string }> = [
  {
    // LogsWindow: Debug pressed while debug collection is off.
    name: "logs debug segment",
    ids: ["logs-debug-off"],
    html: `<div class="log-window__segmented">
      <button type="button" class="log-window__segment" aria-pressed="true" data-debug-collection="off" id="logs-debug-off">Debug</button>
    </div>`,
  },
  {
    // PrRollupChip: the row a PR menu was opened from. The popover floats
    // in the app; here it stays in flow on its own elevated panel.
    name: "PR rollup menu target",
    ids: ["pr-rollup-status"],
    html: `<div class="pr-rollup-popover" style="position: relative"><ul class="pr-rollup-popover__list">
      <li class="pr-rollup-popover__item is-menu-target">
        <button type="button" class="pr-rollup-popover__row">
          <span class="pr-rollup-popover__title">Retry the lease renewal</span>
          <span class="pr-rollup-popover__status" id="pr-rollup-status">Open · checks passing</span>
        </button>
      </li>
    </ul></div>`,
  },
  {
    // StackTag / ForgeReferenceChip: the current layer of a stack.
    name: "stack current layer",
    ids: ["stack-status", "stack-position"],
    html: `<ol class="stack-display__list" reversed>
      <li class="stack-display__layer" data-current="">
        <span class="stack-display__node" data-tone="passing" aria-hidden="true"></span>
        <div class="stack-display__text">
          <button type="button" class="stack-display__title stack-display__open">Split the renewal test</button>
          <span class="stack-display__status" id="stack-status">#42 · Open</span>
        </div>
        <div class="stack-display__position" id="stack-position">2/3</div>
      </li>
    </ol>`,
  },
  {
    // AutomationsScreen: a replayed message the trigger matches.
    name: "automation replay match",
    ids: ["automation-meta"],
    html: `<ul class="automation-preview__list">
      <li class="automation-preview__item is-match">
        <span class="automation-preview__meta" id="automation-meta">2:41 PM · Ada</span>
        <span class="automation-preview__row-text">deploy finished</span>
        <span class="automation-preview__row-actions"><span class="automation-preview__badge">matches</span></span>
      </li>
    </ul>`,
  },
  {
    // AutomationEditor: a preview message the trigger matches.
    name: "automation editor match",
    ids: ["automation-sender-id", "automation-source", "automation-time"],
    html: `<ul class="automation-preview__list">
      <li class="automation-preview__item is-match">
        <span class="automation-preview__sender">
          <span class="automation-preview__sender-name">Ada</span>
          <span class="automation-preview__sender-id" id="automation-sender-id">U024BE7LH</span>
          <span class="automation-preview__source" id="automation-source">in #deploys</span>
          <span class="automation-preview__time" id="automation-time">2m ago</span>
        </span>
        <span class="automation-preview__text">deploy finished</span>
      </li>
    </ul>`,
  },
  {
    // SettingsLayout: the chosen composite option.
    name: "settings option",
    ids: ["settings-option-sub"],
    html: `<div class="settings-comp-opts">
      <button type="button" class="settings-comp-opt is-active">
        <span aria-hidden="true" class="settings-comp-opt__radio is-on"><span class="settings-comp-opt__radio-dot"></span></span>
        <span class="settings-comp-opt__text">
          <span class="settings-comp-opt__title">Compact</span>
          <span class="settings-comp-opt__sub" id="settings-option-sub">Fewer lines per thread row</span>
        </span>
      </button>
    </div>`,
  },
  {
    // StarMapScreen: a selected cluster label. The map positions the label
    // inline around its center.
    name: "star map cluster",
    ids: ["star-map-cluster-count"],
    html: `<div style="position: relative; height: 32px">
      <button type="button" class="star-map__cluster-label" aria-pressed="true" style="left: 80px; top: 16px">
        <span class="star-map__cluster-name">catalog</span>
        <span class="star-map__cluster-count" id="star-map-cluster-count">12</span>
      </button>
    </div>`,
  },
  {
    // ReviewPullRequestPicker: a chosen pull request.
    name: "review PR picker",
    ids: ["review-pr-status", "review-pr-age"],
    html: `<div class="review-pr-picker__row is-checked">
      <input class="review-pr-picker__input" type="checkbox" checked aria-label="catalog#42 Retry the lease renewal" />
      <label class="review-pr-picker__text">
        <span class="review-pr-picker__title">Retry the lease renewal</span>
        <span class="review-pr-picker__status" id="review-pr-status">Open · <span class="review-pr-picker__branch">lease-retry</span></span>
      </label>
      <label class="review-pr-picker__age" id="review-pr-age">opened 2h ago</label>
    </div>`,
  },
  {
    // Composer: the `#` picker's active thread row.
    name: "hash picker thread",
    ids: ["hash-picker-age"],
    html: `<div class="composer__autocomplete composer__autocomplete--hash-references" style="position: relative">
      <button type="button" class="composer__autocomplete-option is-active">
        <span class="composer__autocomplete-title">
          <span class="composer__autocomplete-label">Retry the lease renewal</span>
          <span class="composer__autocomplete-time" id="hash-picker-age">42m</span>
        </span>
      </button>
    </div>`,
  },
];

test("muted text on accent-tinted surfaces passes axe in every theme", async ({ page }) => {
  await page.goto("/accent-tint-text.html");
  await page.waitForFunction(() => Boolean(window.accentTintText));
  const html = CASES.map((entry) => `<section style="margin-bottom: 16px">${entry.html}</section>`).join("");
  const ids = CASES.flatMap((entry) => entry.ids);
  for (const appearance of THEME_APPEARANCES) {
    const at = appearanceName(appearance);
    await test.step(at, async () => {
      await page.evaluate(async ({ html, appearance }) => {
        window.accentTintText.render(html, appearance.theme, appearance.colorTheme);
        await document.fonts.ready;
      }, { html, appearance });
      const results = await new AxeBuilder({ page }).include("#cases").withRules(["color-contrast"]).analyze();
      const contrast = (list: typeof results.passes) => list.find((result) => result.id === "color-contrast")?.nodes ?? [];
      const failing = contrast(results.violations).map((node) => `${node.target.join(" ")}: ${node.failureSummary}`);
      expect.soft(failing, `${at}: contrast failures`).toEqual([]);
      const undecided = contrast(results.incomplete)
        .map((node) => `${node.target.join(" ")}: ${node.any.map((check) => check.message).join("; ")}`);
      expect.soft(undecided, `${at}: undecided`).toEqual([]);
      // Each named text was measured, so a case that stopped rendering it
      // cannot pass by having nothing to check.
      const measured = new Set(
        [...contrast(results.passes), ...contrast(results.violations)].map((node) => String(node.target[0])),
      );
      expect.soft(ids.filter((id) => !measured.has(`#${id}`)), `${at}: text axe never measured`).toEqual([]);
    });
  }
});
