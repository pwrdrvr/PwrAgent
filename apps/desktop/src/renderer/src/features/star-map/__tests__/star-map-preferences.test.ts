import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import {
  DEFAULT_STAR_MAP_PREFERENCES,
  isOpenPullRequest,
  readStoredPreferences,
  visiblePullRequests,
  writeStoredPreferences,
} from "../star-map-preferences";

const STORAGE_KEY = "pwragent.starMap.viewPreferences";

function seed(value: unknown) {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
}

/**
 * The default lens is a product decision (orbit shows the fleet as a
 * fleet), and it must have exactly one definition: the constant. Every
 * suite that renders the map either seeds a layout or deliberately runs
 * the default, so without these assertions a revert of the constant —
 * or a second default hiding in `readStoredPreferences`' fallback —
 * would ship fully green.
 */
describe("star map view preferences", () => {
  afterEach(() => {
    window.localStorage.removeItem(STORAGE_KEY);
  });

  it("defaults a fresh profile to the orbit lens", () => {
    expect(DEFAULT_STAR_MAP_PREFERENCES.layout).toBe("orbit");
    expect(readStoredPreferences().layout).toBe("orbit");
  });

  it("keeps an explicitly stored layout, including lanes", () => {
    for (const layout of ["lanes", "orbit", "projects"] as const) {
      seed({ layout });
      expect(readStoredPreferences().layout).toBe(layout);
    }
  });

  it("falls back to the SAME default for a blob without a layout", () => {
    // The pre-facet blob shape (and any partial write) has no `layout`
    // key. It must resolve to the fresh-profile default, not to a
    // second hardcoded answer — an operator who never chose a lens gets
    // the default lens, stored blob or not.
    seed({ hideOfflineInstances: true });
    expect(readStoredPreferences().layout).toBe(
      DEFAULT_STAR_MAP_PREFERENCES.layout,
    );

    seed({ layout: "not-a-lens" });
    expect(readStoredPreferences().layout).toBe(
      DEFAULT_STAR_MAP_PREFERENCES.layout,
    );
  });

  it("merges stored card fields over the defaults", () => {
    seed({ layout: "lanes", cardFields: { provider: true } });
    const preferences = readStoredPreferences();
    expect(preferences.cardFields.provider).toBe(true);
    expect(preferences.cardFields.primaryDirectory).toBe(
      DEFAULT_STAR_MAP_PREFERENCES.cardFields.primaryDirectory,
    );
  });

  it("hides offline instances by default and upgrades unversioned legacy blobs", () => {
    expect(DEFAULT_STAR_MAP_PREFERENCES.hideOfflineInstances).toBe(true);
    expect(readStoredPreferences().hideOfflineInstances).toBe(true);

    // Pre-v2 blobs serialized `hideOfflineInstances: false` whenever any
    // other View option was saved; upgrade them to the new default.
    seed({ layout: "orbit", hideOfflineInstances: false });
    expect(readStoredPreferences().hideOfflineInstances).toBe(true);

    // Explicit opt-in persisted through `writeStoredPreferences` is preserved.
    writeStoredPreferences({
      ...DEFAULT_STAR_MAP_PREFERENCES,
      hideOfflineInstances: false,
    });
    expect(readStoredPreferences().hideOfflineInstances).toBe(false);
  });

  it("always keeps every open PR visible regardless of terminalPullRequests", () => {
    const specArb = fc.record({
      lifecycle: fc.constantFrom("open" as const, "merged" as const, "closed" as const),
      checks: fc.constantFrom("passing" as const, "failing" as const, "pending" as const),
    });
    fc.assert(fc.property(
      fc.array(specArb, { minLength: 1, maxLength: 12 }),
      fc.boolean(),
      (specs, terminalPullRequests) => {
        const prs: PrSummary[] = specs.map((spec, index) => ({
          provider: "github.com",
          org: "example",
          repo: "greenhouse",
          number: 100 + index,
          url: `https://github.com/example/greenhouse/pull/${100 + index}`,
          state: spec.lifecycle === "open" ? spec.checks : spec.lifecycle,
          checkState: spec.checks,
          lifecycleState: spec.lifecycle,
        }));
        const visible = visiblePullRequests(prs, {
          ...DEFAULT_STAR_MAP_PREFERENCES.cardFields,
          terminalPullRequests,
        });
        const openPrs = prs.filter(isOpenPullRequest);
        expect(visible).toEqual(expect.arrayContaining(openPrs));
        if (terminalPullRequests) {
          expect(visible).toEqual(prs);
        } else {
          expect(visible).toEqual(openPrs);
        }
      },
    ));
  });

  it("treats lifecycleState as authoritative when state lags on a reopened PR", () => {
    const reopened: PrSummary = {
      provider: "github.com",
      org: "example",
      repo: "greenhouse",
      number: 77,
      url: "https://github.com/example/greenhouse/pull/77",
      state: "closed",
      lifecycleState: "open",
    };
    expect(isOpenPullRequest(reopened)).toBe(true);
    expect(visiblePullRequests([reopened], DEFAULT_STAR_MAP_PREFERENCES.cardFields)).toEqual([reopened]);
  });
});
