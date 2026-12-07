import { randomInt } from "node:crypto";
import fc from "fast-check";
import { expect, test, type Page } from "@playwright/test";
import {
  composerInputViolations,
  composerScenario,
  initialComposerModel,
  regressionScenarios,
  stepComposerModel,
  type ComposerOp,
  type ComposerScenario,
} from "./composer-input-box-model";

/**
 * The thread composer's input keeps its box through every frame that changes
 * the rows around it (see `composer-input-box-model.ts` for the promise and
 * the fixture's shape). `.composer__input-wrap` is a size container. While the
 * Referenced folders row was rendered in the same fieldset, picking another
 * project from `@` left the editor with no box: the composer showed the
 * folders row and its controls, and the draft vanished.
 *
 * Set `MBT_RUNS` to widen the generated search (a replay takes about 0.2s,
 * so pass Playwright's `--timeout` for a wide one), and
 * `PWRAGENT_LAYOUT_SEED` to replay a reported seed.
 */
async function replay(page: Page, scenario: ComposerScenario): Promise<void> {
  let model = initialComposerModel();
  expect(composerInputViolations(model, await page.evaluate(() => window.resetComposerInputBox!()))).toEqual([]);
  for (const [index, requested] of scenario.entries()) {
    const ops: ComposerOp[] = [];
    for (const op of requested) {
      // Skip what the composer cannot do from here, such as closing a picker
      // that is not open or editing the draft while Review replaces it.
      const next = stepComposerModel(model, op);
      if (!next) continue;
      model = next;
      ops.push(op);
    }
    if (ops.length === 0) continue;
    const measured = await page.evaluate((batch) => window.applyComposerOps!(batch), ops);
    expect({ step: index, ops, violations: composerInputViolations(model, measured) })
      .toEqual({ step: index, ops, violations: [] });
  }
}

test("keeps the composer input's box through same-frame row changes", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/composer-input-box.html");
  await page.waitForFunction(() => typeof window.applyComposerOps === "function");

  for (const { name, scenario } of regressionScenarios) {
    await test.step(name, () => replay(page, scenario));
  }

  const seed = Number(process.env.PWRAGENT_LAYOUT_SEED ?? randomInt(-(2 ** 31), 2 ** 31));
  if (!Number.isInteger(seed) || (seed | 0) !== seed) {
    throw new Error("PWRAGENT_LAYOUT_SEED must be a signed 32-bit integer");
  }
  await test.step(`fast-check seed ${seed}`, async () => {
    await fc.assert(fc.asyncProperty(composerScenario, (scenario) => replay(page, scenario)), {
      seed,
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });
  expect(pageErrors).toEqual([]);
});
