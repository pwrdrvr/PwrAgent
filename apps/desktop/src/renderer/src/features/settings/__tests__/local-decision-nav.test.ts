import { expect, it } from "vitest";
import type { DecisionModelListing, DesktopDecisionModelSettings } from "@pwragent/shared/decision-models";
import type {
  DesktopSettingsSecretState,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import { modelServiceEntries } from "../provider-kinds";

const UNSET: DesktopSettingsSecretState = { configured: false, source: "unset", writable: true };

// Only the fields these rows read.
function snapshot(decisionModels: DesktopDecisionModelSettings): DesktopSettingsSnapshot {
  return {
    models: {
      decisionModels,
      decisionSecrets: { localApiKey: UNSET, jevApiKey: UNSET },
      openaiDecisions: { apiKey: UNSET },
    },
  } as unknown as DesktopSettingsSnapshot;
}

const LISTINGS: Array<[string, DecisionModelListing | undefined]> = [
  ["not asked yet", undefined],
  ["listed", { ok: true, models: [{ id: "clef-flash" }] }],
  ["listed nothing", { ok: true, models: [] }],
  ["nothing answered", { ok: false, detail: "Nothing answered.", unreachable: true }],
  ["refused the key", { ok: false, detail: "The server refused the API key." }],
  ["HTTP 500", { ok: false, detail: "returned HTTP 500" }],
];

const ENDPOINTS: Array<[string, string | undefined, boolean]> = [
  ["default", undefined, true],
  ["custom loopback", "http://127.0.0.1:9000", true],
  ["not loopback", "http://example.com:8787", false],
];

// Oracle: the row is green exactly when the provider is on, its address is
// one the client will use, and a server there answered its model list. A
// valid address with nothing running behind it was green before.
it("shows the local decision model green only when a server answered", () => {
  for (const enabled of [true, false]) {
    for (const [endpointName, endpoint, endpointValid] of ENDPOINTS) {
      for (const [listingName, listing] of LISTINGS) {
        const nav = modelServiceEntries(
          snapshot({ local: { ...(enabled ? {} : { enabled: false }), ...(endpoint ? { endpoint } : {}) } }),
          listing,
        ).find((entry) => entry.decisionProvider === "local")?.nav;
        const label = `enabled=${enabled} endpoint=${endpointName} listing=${listingName}`;
        expect(nav?.dot === "ok", label).toBe(enabled && endpointValid && listing?.ok === true);
        // The dot is aria-hidden, so any shown state but green names itself.
        if (nav?.dot && nav.dot !== "ok") expect(nav.chip, label).toBeTruthy();
      }
    }
  }
});

it("names an unreachable local server offline, and other failures an error", () => {
  const nav = (listing: DecisionModelListing) => modelServiceEntries(snapshot({}), listing)
    .find((entry) => entry.decisionProvider === "local")?.nav;
  expect(nav({ ok: false, detail: "Nothing answered.", unreachable: true })).toEqual({ dot: "off", chip: "offline" });
  expect(nav({ ok: false, detail: "The server refused the API key." })).toEqual({ dot: "bad", chip: "error" });
});
