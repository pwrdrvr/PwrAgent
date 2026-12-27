import { expect, test } from "@playwright/test";
import { runAxeAudit } from "./axe-audit";

/** Settings → Experimental → Direct connections, in each synthetic state (`?direct=` in settings-nav-fixture.tsx). */
const STATES = ["old", "no-vpn", "v3off", "off", "out", "wait", "failed", "in", "team", "unpaid", "relay", "refused", "phones", "offline", "revoked"];

for (const theme of ["dark", "light"] as const) {
  for (const width of [1100, 650]) {
    test(`the Direct connections card fits and passes axe in every state (${theme}, ${width}px)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      for (const state of STATES) {
        await page.goto(`/settings-nav.html?pane=experimental&sheet=1&direct=${state}&theme=${theme}`);
        const card = page.getByRole("region", { name: "Direct connections", exact: true });
        await expect(card, state).toBeVisible();
        // From its top: centered, a card taller than the window hides its notice under its own sticky header.
        await card.evaluate(node => node.scrollIntoView({ block: "start" }));
        await page.evaluate(() => document.fonts.ready);
        const outside = await card.evaluate(node => {
          const edge = node.getBoundingClientRect();
          return [...node.querySelectorAll("*")].filter(child => {
            const box = child.getBoundingClientRect();
            return box.width > 0 && (box.left < edge.left - 1 || box.right > edge.right + 1);
          }).map(child => child.className);
        });
        expect(outside, state).toEqual([]);
        const { violations } = await runAxeAudit(page, ".settings-panel:has(.connect-computers, [aria-label='Direct connections'])");
        expect(violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target.join(" ")) })), state).toEqual([]);
        // Last, because a screenshot of a tall card scrolls it.
        if (process.env.DIRECT_SHOTS) await card.screenshot({ path: `${process.env.DIRECT_SHOTS}/${state}-${theme}-${width}.png` });
      }
    });
  }
}
