import { randomInt } from "node:crypto";
import fc from "fast-check";
import { expect, test } from "@playwright/test";
import { bandLayoutViolations, bandScenario, regressionBands, type BandScenario } from "./composer-band-oracles";

/**
 * The bands above a composer in real layout, the composer's holding the
 * real dictation feedback. A band holding only "No speech was transcribed." showed a
 * scrollbar, cut the line and faded it: the overflow fades were 24px sticky
 * boxes whose margins cancelled their height in flow, but scrollable
 * overflow counts the box, which reached past a single 17px line. The
 * stylesheet before the fades took zero height fails every regression here.
 *
 * Set `MBT_RUNS` to widen the generated search, and `PWRAGENT_LAYOUT_SEED`
 * to replay a reported seed.
 */
test("scrolls and fades a composer band only for rows past its edges", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/composer-band.html");
  await page.waitForFunction(() => typeof window.measureComposerBand === "function");
  const violations = async (scenario: BandScenario) =>
    bandLayoutViolations(await page.evaluate((input) => window.measureComposerBand!(input), scenario));

  for (const { name, scenario } of regressionBands) {
    await test.step(name, async () => {
      expect(await violations(scenario)).toEqual([]);
    });
  }

  const seed = Number(process.env.PWRAGENT_LAYOUT_SEED ?? randomInt(-(2 ** 31), 2 ** 31));
  if (!Number.isInteger(seed) || (seed | 0) !== seed) {
    throw new Error("PWRAGENT_LAYOUT_SEED must be a signed 32-bit integer");
  }
  await test.step(`fast-check seed ${seed}`, async () => {
    await fc.assert(fc.asyncProperty(bandScenario, async (scenario) => {
      expect(await violations(scenario)).toEqual([]);
    }), { seed, numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });
  expect(pageErrors).toEqual([]);
});
