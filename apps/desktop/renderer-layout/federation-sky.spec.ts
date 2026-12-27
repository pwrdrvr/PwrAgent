import { expect, test } from "@playwright/test";
import type { SkyMeasure, SkyRect } from "./federation-sky-fixture";

type Chip = { host: string; profileName?: string; online?: boolean };

const ROUTES = ["Direct LAN", "Direct WAN", "Relay UDP", "Via gateway"] as const;

const inside = (inner: SkyRect, outer: SkyRect) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5
  && inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5;
const overlaps = (a: SkyRect, b: SkyRect) => a.left < b.right - 0.5 && b.left < a.right - 0.5
  && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

/** Every rule a drawn sky keeps, as a list of the ones it breaks. */
function violations(measure: SkyMeasure): string[] {
  const found: string[] = [];
  for (const body of measure.bodies) {
    for (const [what, box] of [["planet", body.planet], ...body.parts.map((part) => [part.kind, part.rect] as const)] as const) {
      if (!inside(box, measure.sky)) found.push(`${body.label}: ${what} leaves the sky`);
      if (overlaps(box, measure.caption)) found.push(`${body.label}: ${what} runs under the caption`);
      if (overlaps(box, measure.sun)) found.push(`${body.label}: ${what} runs over the sun`);
      if (what !== "planet" && overlaps(box, body.planet)) found.push(`${body.label}: ${what} runs back over its planet`);
    }
    for (const part of body.parts) {
      // An ellipsized host still says which machine it is.
      if (part.kind.includes("host") && part.clipped && part.rect.width < 16) {
        found.push(`${body.label}: host squeezed to ${part.rect.width.toFixed(1)}px`);
      }
      // A profile ellipsizes only past its cap, so it keeps about five letters.
      if (part.kind.includes("profile") && part.clipped && part.rect.width < 50) {
        found.push(`${body.label}: profile squeezed to ${part.rect.width.toFixed(1)}px`);
      }
    }
  }
  // A long machine name gives way; its route badge stays whole and inside its chip.
  measure.chips.forEach((chip, i) => {
    if (!inside(chip, measure.card)) found.push(`chip ${i} leaves the card`);
  });
  measure.badges.forEach((badge, i) => {
    if (!measure.chips.some((chip) => inside(badge.rect, chip))) found.push(`route badge ${i} leaves its chip`);
    // A long gateway name may give way; a carrier may not, or QUIC and WebSocket read alike.
    if (badge.clipped && !badge.label.startsWith("Via ")) found.push(`route badge ${i} cuts "${badge.label}"`);
  });
  measure.bodies.forEach((a, i) => measure.bodies.slice(i + 1).forEach((b) => {
    if (overlaps(a.name, b.name) || overlaps(a.planet, b.planet)) found.push(`${a.label} overlaps ${b.label}`);
  }));
  return found;
}

const chips = (list: Chip[]) => list.map((chip, index) => ({
  instanceId: `instance-${index}`,
  label: chip.profileName ? `${chip.host} / ${chip.profileName}` : chip.host,
  host: chip.host,
  ...(chip.profileName ? { profileName: chip.profileName } : {}),
  online: chip.online ?? true,
  ...(chip.online === false ? {} : { transport: ROUTES[index % ROUTES.length], viaHost: LONG_HOST }),
  // The longest carrier word, on every route this instance holds itself.
  ...(chip.online === false || ROUTES[index % ROUTES.length] === "Via gateway" ? {}
    : { connection: { peerId: `instance-${index}`, direction: "incoming" as const, carrier: "websocket" as const } }),
}));

const LONG_PROFILE = "feature-branch-experiment-long";
const LONG_HOST = "Studio-MBP-M5-Max-Workstation";

// Counterexamples from a local model of this sky (fast-check over host and
// profile lengths, online flags and counts, real component and app.css).
const CASES: ReadonlyArray<{ name: string; chips: Chip[]; drawn: number }> = [
  {
    // Before the profile had a cap, it was flex: none: the host shrank to 0px,
    // the right-flank name ran past the sky, and the left-flank one ran back
    // across its own planet and over the sun.
    name: "a long profile on each flank",
    chips: [{ host: LONG_HOST, profileName: LONG_PROFILE }, { host: LONG_HOST, profileName: LONG_PROFILE }],
    drawn: 2,
  },
  {
    // A 12-letter profile left a one-letter host 3.5px wide: "/ profile" alone.
    name: "a short host beside a profile",
    chips: [{ host: "Mini", profileName: "aaaaaaaaaaaa" }],
    drawn: 1,
  },
  {
    name: "a full sky of long names, with offline instances left out",
    chips: [
      ...Array.from({ length: 9 }, (_, index) => ({ host: `${LONG_HOST}-${index}`, profileName: index % 2 ? LONG_PROFILE : undefined })),
      { host: "Win PC", profileName: "dev", online: false },
    ],
    drawn: 8,
  },
];

test.describe("Federation popover Star Map preview", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 520, height: 320 });
    await page.goto("/federation-sky.html");
    await page.waitForFunction(() => window.skyReady === true);
  });

  for (const scenario of CASES) {
    test(`keeps every name inside the sky and apart: ${scenario.name}`, async ({ page }) => {
      const measure = await page.evaluate((list) => window.renderSky(list), chips(scenario.chips));
      expect(measure.bodies).toHaveLength(scenario.drawn);
      expect(violations(measure)).toEqual([]);
    });
  }

  // The badge narrows with its carrier, and a tooltip closes when its anchor changes size.
  for (const [trigger, selector] of [["body", ".federation-sky__body"], ["machine chip", ".federation-sky__chip:has(.federation-route)"]] as const) {
    test(`keeps the open tooltip of a ${trigger} current when its link moves to native QUIC`, async ({ page }) => {
      const draw = (carrier: "websocket" | "quic") => page.evaluate((list) => { window.renderSky(list); }, [{
        instanceId: "laptop", label: "Laptop", host: "Laptop", online: true, transport: "Direct LAN" as const,
        connection: { peerId: "laptop", direction: "incoming" as const, carrier },
      }]);
      await draw("websocket");
      await page.locator(selector).first().hover();
      const tooltip = page.getByRole("tooltip");
      await expect(tooltip).toContainText("Laptop · Direct LAN · WebSocket · incoming");
      await draw("quic");
      // Two frames: the anchor's observers have reported the new size by then.
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      expect(await tooltip.allTextContents()).toEqual([expect.stringContaining("Laptop · Direct LAN · QUIC · incoming")]);
    });
  }

  test("keeps the layout rules for every count the sky draws", async ({ page }) => {
    for (let count = 1; count <= 9; count += 1) {
      const list = Array.from({ length: count }, (_, index) => ({
        host: index % 3 ? LONG_HOST : "Mini",
        profileName: index % 2 ? LONG_PROFILE : undefined,
      }));
      const measure = await page.evaluate((input) => window.renderSky(input), chips(list));
      expect({ count, broken: violations(measure) }).toEqual({ count, broken: [] });
    }
  });
});
