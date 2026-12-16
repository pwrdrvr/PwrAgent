import { randomInt } from "node:crypto";
import fc from "fast-check";
import { expect, test, type Page } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";
import type {
  CardHeaderMeasurement,
  CardHeaderScenario,
} from "./transcript-card-headers-fixture";

/**
 * A transcript card's timestamp stays on its header's first row, whole, and
 * a long label elides inside the header instead of pushing it down.
 *
 * The launched-thread card's header was a wrapping flex row: a chip whose
 * title fit beside the verb but not beside the verb AND the time pushed the
 * time onto a line of its own, and the chip only elided once its title no
 * longer fit on a line by itself. All titles here are made up.
 *
 * Set `MBT_RUNS` to widen the generated search, and `PWRAGENT_LAYOUT_SEED`
 * to replay a reported seed.
 */

const TICKET_TITLE = "#ENG-412 [Q3-C] Rewrite the catalog importer retry budget and checkpoint cadence (Batch 1: Cases 1-50) & audit=t0042";

const base: CardHeaderScenario = {
  width: 1000,
  chipTitle: TICKET_TITLE,
  launchSource: "handoff_task",
  setupFailed: false,
  remote: false,
  summary: "Read the header layout",
  age: "today",
  theme: "dark",
};

/** Counterexamples, each named for the defect it caught. */
const regressions: Array<{ name: string; scenario: CardHeaderScenario }> = [
  {
    // The reported card: the chip fit on a row with the verb, the time did not.
    name: "a handoff chip one time-width too long for the row keeps the time beside it",
    scenario: { ...base, width: 1000 },
  },
  {
    name: "a chip longer than the whole row elides and keeps the time on the row",
    scenario: { ...base, width: 640 },
  },
  {
    name: "the setup-failed chip and an older date still share the row",
    scenario: { ...base, width: 720, setupFailed: true, age: "older", launchSource: "fork" },
  },
  {
    // Shrunk from a generated run: in a narrow column even a short chip
    // left no room for the time.
    name: "a short chip in a narrow column keeps the time on the row",
    scenario: { ...base, width: 360, chipTitle: "#ENG-Rewrite", summary: "Rewrite" },
  },
  {
    // Shrunk: at the Star Map card's minimum width, the verb, the chip's
    // floor, "Setup failed", and the time overran the card. The verb and the
    // status label now elide past the chip's floor.
    name: "a setup failure at the narrowest card width keeps the time inside the card",
    scenario: { ...base, width: 320, chipTitle: "#ENG-Rewrite", setupFailed: true, summary: "Rewrite" },
  },
  {
    // Shrunk: a word with no break point ran out of the plan's copy and
    // under its time.
    name: "an unbreakable word in a plan explanation wraps inside the copy",
    scenario: { ...base, width: 320, chipTitle: "#ENG-Rewrite", summary: "Wiederherstellungsprotokoll Rewrite", age: "older" },
  },
  {
    // Review: a 1 1 0 chip with an 80px min-width padded a short title out
    // to an 80px pill.
    name: "a short chip title keeps its own width",
    scenario: { ...base, chipTitle: "#Fix" },
  },
  {
    // Review: once the verb was gone the toggle kept shrinking, and its
    // chevron and icon spilled onto the chip.
    name: "a fork with a setup failure at the narrowest width keeps the toggle's icons in the toggle",
    scenario: { ...base, width: 320, launchSource: "fork", setupFailed: true, age: "older" },
  },
  {
    // Review: a remote thread's pop-out shared the chip's 80px floor.
    name: "a remote thread's chip keeps a readable title beside its pop-out",
    scenario: { ...base, width: 320, remote: true, setupFailed: true },
  },
];

const word = fc.constantFrom(
  "Rewrite", "catalog", "importer", "retry-budget", "checkpoint", "cadence,", "[Q3-D]",
  "A..B", "src/import/worker.ts", "s3://bucket/prefix", "filter", "transport", "t0000-t9999",
  "Wiederherstellungsprotokoll", "很长的标题", "x",
);
const words = (maxLength: number) =>
  fc.array(word, { minLength: 1, maxLength, size: "max" }).map((parts) => parts.join(" "));

const scenarioArb: fc.Arbitrary<CardHeaderScenario> = fc.record({
  width: fc.integer({ min: 320, max: 1200 }),
  chipTitle: words(24).map((title) => `#ENG-${title}`),
  launchSource: fc.constantFrom("handoff_task", "create_instance_thread", "fork"),
  setupFailed: fc.boolean(),
  remote: fc.boolean(),
  summary: words(18),
  age: fc.constantFrom("today", "yesterday", "older"),
  theme: fc.constantFrom("dark", "light"),
});

/** Every broken promise in one measured page, empty when the layout holds. */
function violations(cards: CardHeaderMeasurement[]): string[] {
  const found: string[] = [];
  const near = 0.5;
  for (const card of cards) {
    const at = `${card.kind}`;
    if (card.missing) {
      found.push(`${at}: no ${card.missing} rendered`);
      continue;
    }
    const { time, lead } = card;
    // The card itself fits the transcript column.
    if (card.card.right > card.column.right + near || card.card.left < card.column.left - near) {
      found.push(`${at}: card ${card.card.left}-${card.card.right} leaves the column ${card.column.left}-${card.column.right}`);
    }
    // The time shares a row with the header's first text, never a row of its own.
    if (time.top >= lead.bottom - near || time.bottom <= lead.top + near) {
      found.push(`${at}: time ${time.top}-${time.bottom} is off the lead's row ${lead.top}-${lead.bottom}`);
    }
    // The time prints whole, on one line, inside its card.
    if (time.scrollWidth > time.clientWidth + near) {
      found.push(`${at}: time "${time.text}" is clipped (${time.scrollWidth} > ${time.clientWidth})`);
    }
    if (time.height > time.lineHeight * 1.5) {
      found.push(`${at}: time "${time.text}" wraps (${time.height}px tall)`);
    }
    if (time.right > card.card.right + near || time.left < card.card.left - near) {
      found.push(`${at}: time ${time.left}-${time.right} leaves the card ${card.card.left}-${card.card.right}`);
    }
    for (const item of card.items) {
      if (item.width === 0) continue;
      if (item.right > card.card.right + near) {
        found.push(`${at}: ${item.name} ends at ${item.right}, past the card's ${card.card.right}`);
      }
      // Nothing spills out of its own item onto the next one.
      if (item.ownScrollWidth > item.ownClientWidth + 1) {
        found.push(`${at}: ${item.name} content spills out (${item.ownScrollWidth} > ${item.ownClientWidth})`);
      }
      // Cut text says so with an ellipsis. A flex or grid box never draws
      // one: its text sits in an anonymous item the property does not reach.
      if (
        item.scrollWidth > item.clientWidth + near
        && (item.textOverflow !== "ellipsis" || /flex|grid/.test(item.display))
      ) {
        found.push(`${at}: ${item.name} is cut without an ellipsis (${item.display}, ${item.textOverflow})`);
      }
    }
    // Header items sit side by side without covering one another.
    const items = card.items.filter((item) => item.width > 0);
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i]!;
        const b = items[j]!;
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (overlapX > near && overlapY > near) {
          found.push(`${at}: ${a.name} and ${b.name} overlap by ${overlapX}x${overlapY}`);
        }
      }
    }
    if (card.kind === "launchedChip" || card.kind === "launchedPlainChip") {
      // The launched header is one row: every item shares the verb's row.
      for (const item of items) {
        if (item.top >= lead.bottom - near || item.bottom <= lead.top + near) {
          found.push(`${at}: ${item.name} wrapped below the verb's row`);
        }
      }
      // The chip stays readable rather than collapsing to its icon.
      const chip = items.find((item) => /\bthread-chip(-group)?\b/.test(item.name));
      if (!chip) {
        found.push(`${at}: no chip in the header`);
      } else {
        // The chip stays readable while the verb or the status label still
        // has width to give up; only past both may it go below that.
        const giving = items.filter((item) => item !== chip && /__toggle|__label|rail-chip/.test(item.name));
        if (chip.clientWidth < Math.min(40, chip.scrollWidth) && giving.some((item) => item.clientWidth > 0.5)) {
          found.push(`${at}: chip label is ${chip.clientWidth}px wide while ${giving.map((item) => `${item.name} has ${item.clientWidth}px`).join(", ")}`);
        }
        // A short title keeps its own width: no empty pill past the label.
        if (chip.chipSlack > 1) {
          found.push(`${at}: chip runs ${chip.chipSlack}px past its contents`);
        }
      }
    }
  }
  return found;
}

async function open(page: Page) {
  await page.goto("/transcript-card-headers.html");
  await page.waitForFunction(() => Boolean(window.transcriptCardHeaders));
  // A face that arrives mid-measurement moves every edge.
  await page.evaluate(async () => {
    await Promise.all(['600 12px "Geist Sans"', '500 12px "Geist Sans"', '400 12px "Geist Sans"', '600 13px "Geist Sans"']
      .map((font) => document.fonts.load(font)));
  });
}

async function measure(page: Page, scenario: CardHeaderScenario): Promise<string[]> {
  const cards = await page.evaluate(async (input) => {
    window.transcriptCardHeaders.render(input);
    await document.fonts.ready;
    return window.transcriptCardHeaders.measure();
  }, scenario);
  return violations(cards);
}

test("keeps every transcript card's time on its header row and elides long labels", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await open(page);

  for (const { name, scenario } of regressions) {
    await test.step(name, async () => {
      expect.soft(await measure(page, scenario), name).toEqual([]);
    });
  }

  const seed = Number(process.env.PWRAGENT_LAYOUT_SEED ?? randomInt(-(2 ** 31), 2 ** 31));
  if (!Number.isInteger(seed) || (seed | 0) !== seed) {
    throw new Error("PWRAGENT_LAYOUT_SEED must be a signed 32-bit integer");
  }
  await test.step(`fast-check seed ${seed}`, async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, async (scenario) => {
      expect(await measure(page, scenario)).toEqual([]);
    }), { seed, numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });
  expect(pageErrors).toEqual([]);
});

// Every color theme repaints the tint and the text ladder, so each is audited
// in the one scheme it renders in, as e2e/a11y.spec.ts gates them. The
// Tangerine pair also covers both time formats.
const WARNING_CARD_APPEARANCES: Array<{
  theme: CardHeaderScenario["theme"];
  colorTheme?: string;
  ages: Array<CardHeaderScenario["age"]>;
}> = [
  { theme: "dark", ages: ["today", "older"] },
  { theme: "light", ages: ["today", "older"] },
  ...["catppuccin-mocha", "solarized-dark", "gray-dark", "blue-dark", "phosphor-dark"]
    .map((colorTheme) => ({ theme: "dark" as const, colorTheme, ages: ["older" as const] })),
  ...["catppuccin-latte", "solarized-light", "gray-light", "blue-light"]
    .map((colorTheme) => ({ theme: "light" as const, colorTheme, ages: ["older" as const] })),
];

test("a failed turn's card passes axe on its accent tint in every theme", async ({ page }) => {
  // The card paints --accent-soft under its text, so a token floored only
  // against the flat surfaces can miss here: light --text-muted read 4.47:1
  // on the time.
  await open(page);
  const card = page.locator('[data-card-kind="warningActivity"]');
  for (const { theme, colorTheme, ages } of WARNING_CARD_APPEARANCES) {
    for (const age of ages) {
      const at = `${colorTheme ?? `tangerine-${theme}`} ${age}`;
      await test.step(at, async () => {
        await page.evaluate(async ({ scenario, colorTheme }) => {
          window.transcriptCardHeaders.render(scenario);
          if (colorTheme) document.documentElement.dataset.colorTheme = colorTheme;
          else delete document.documentElement.dataset.colorTheme;
          await document.fonts.ready;
        }, { scenario: { ...base, theme, age, summary: "Turn failed" }, colorTheme });
        await expect(card.locator(".transcript-activity__time")).toBeVisible();
        // Collapsed, then open on the error the operator expands to read. The
        // disclosure outlives a re-render, so set it rather than toggle it.
        const toggle = card.locator("[aria-expanded]").first();
        for (const state of ["collapsed", "expanded"] as const) {
          const open = String(state === "expanded");
          if (await toggle.getAttribute("aria-expanded") !== open) await toggle.click();
          await expect(toggle).toHaveAttribute("aria-expanded", open);
          if (state === "expanded") {
            await expect(card.getByText("The model connection closed")).toBeVisible();
          }
          const audit = await runAxeAudit(page, '[data-card-kind="warningActivity"]');
          expect.soft(audit.violations, `${at} ${state}`).toEqual([]);
          expect.soft(
            audit.incomplete.filter((result) => result.id === "color-contrast"),
            `${at} ${state}: contrast axe could not decide`,
          ).toEqual([]);
        }
      });
    }
  }
});
