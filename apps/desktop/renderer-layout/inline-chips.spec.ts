import { expect, test, type Page } from "@playwright/test";
import type { InlineChipKind } from "./inline-chips-fixture";

/**
 * A chip inside a transcript sentence reads as part of that sentence only
 * when its label shares the sentence's baseline.
 *
 * Every one of these chips is inline-flex, and an inline-flex box takes its
 * baseline from its FIRST flex item. For most of them that is an icon, and an
 * SVG's baseline is its bottom edge, so the pill rode up until the icon's foot
 * sat on the line. `vertical-align: middle` (thread, skill, directory chips)
 * only lands near the line, by a distance that changes with the font and the
 * transcript text size.
 */
const CHIPS: Record<InlineChipKind, { chip: string; label: string }> = {
  instance: { chip: ".chip--instance", label: ".chip--instance__label" },
  thread: { chip: ".thread-chip", label: ".thread-chip__label" },
  pullRequest: { chip: ".pr-chip", label: ".pr-chip__label" },
  skill: { chip: ".skill-chip", label: ".skill-chip__label" },
  directory: { chip: ".directory-chip", label: ".skill-chip__label" },
  issue: { chip: ".pr-chip", label: ".pr-chip__label" },
  closedIssue: { chip: ".pr-chip", label: ".pr-chip__label" },
  stack: { chip: ".pr-chip", label: ".pr-chip__label" },
};

const TEXT_SIZES = { xs: "12px", md: "14px", xl: "16px" } as const;

async function open(page: Page, textSize: keyof typeof TEXT_SIZES) {
  await page.goto("/inline-chips.html");
  await page.waitForFunction(() => Boolean(window.inlineChips));
  // Prose and chip labels are Geist Sans; the PR chip is `--font-mono` at
  // 500 11px. A face that arrives mid-measurement moves the baselines.
  await page.evaluate(async () => {
    await Promise.all(['400 14px "Geist Sans"', '500 12px "Geist Sans"', '500 11px "Geist Mono"']
      .map((font) => document.fonts.load(font)));
  });
  await page.evaluate(async (textSize) => {
    window.inlineChips.render({ theme: "dark", textSize });
    // Anything the render itself requested settles before measuring.
    await document.fonts.ready;
  }, textSize);
  // Issue and stack chips answer after they are first seen.
  await page.waitForFunction(() => document.querySelectorAll("[data-forge-reference] .pr-chip__mark").length === 3
    && !document.querySelector(".pr-chip--issue-unknown")
    && Boolean(document.querySelector(".pr-chip__layers")));
}

for (const textSize of Object.keys(TEXT_SIZES) as Array<keyof typeof TEXT_SIZES>) {
  test(`every inline chip's label sits on the sentence baseline (${textSize} transcript text)`, async ({ page }) => {
    await open(page, textSize);
    const measured = await page.evaluate((chips) => {
      // A zero-size inline-block's bottom edge is the baseline of the line it sits in.
      const baselineAt = (host: Element, before: Node | null) => {
        const probe = document.createElement("span");
        probe.style.cssText = "display:inline-block;width:0;height:0";
        host.insertBefore(probe, before);
        const bottom = probe.getBoundingClientRect().bottom;
        probe.remove();
        return bottom;
      };
      return Object.entries(chips).map(([kind, selectors]) => {
        const row = document.querySelector(`[data-chip-kind="${kind}"]`);
        const paragraph = row?.querySelector("p");
        const chip = paragraph?.querySelector<HTMLElement>(selectors.chip);
        const label = chip?.querySelector(selectors.label);
        const first = chip?.firstElementChild;
        if (!paragraph || !chip || !label || !first) {
          return { kind, missing: true, fontSize: "", offset: Number.NaN, insetError: Number.NaN };
        }
        // Probe beside the label's first run of text, in the element that
        // lays it out: a label can itself be a flex container (the PR chip's),
        // where a probe would become a flex item instead of sitting on a line.
        const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
        let text = walker.nextNode();
        while (text && !text.nodeValue?.trim()) text = walker.nextNode();
        const textHost = text?.parentElement;
        if (!text || !textHost) {
          return { kind, missing: true, fontSize: "", offset: Number.NaN, insetError: Number.NaN };
        }
        // Measure the sentence's baseline right after the chip's own inline
        // ancestor, so a wrapper (the thread chip's group) counts as the chip.
        let inline: Node = chip;
        while (inline.parentNode && inline.parentNode !== paragraph) inline = inline.parentNode;
        const style = getComputedStyle(chip);
        const expectedInset = chip.clientLeft + Number.parseFloat(style.paddingLeft);
        return {
          kind,
          missing: false,
          fontSize: getComputedStyle(paragraph).fontSize,
          offset: baselineAt(textHost, text.nextSibling) - baselineAt(paragraph, inline.nextSibling),
          insetError: first.getBoundingClientRect().left - chip.getBoundingClientRect().left - expectedInset,
        };
      });
    }, CHIPS);

    for (const chip of measured) {
      expect(chip.missing, `${chip.kind} chip rendered`).toBe(false);
      expect.soft(chip.fontSize, `${chip.kind} paragraph font size`).toBe(TEXT_SIZES[textSize]);
      expect.soft(Math.abs(chip.offset), `${chip.kind}: label baseline vs. sentence baseline`).toBeLessThan(0.5);
      // Whatever fixes the baseline must not widen the pill: the first item
      // still starts at the chip's border + padding, with no leftover gap.
      expect.soft(Math.abs(chip.insetError), `${chip.kind}: first item vs. chip padding`).toBeLessThan(0.5);
    }
  });
}
