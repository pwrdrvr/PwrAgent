import fc from "fast-check";
import { expect, it } from "vitest";
import { expandOutpostProxyGrants } from "../federation/outpost-model-proxy-manager";
import { validateOutpostModelProxies } from "@pwragent/shared/outpost-model-proxy";

const a = "4f9b407d-2bb9-4893-9b98-28b88952a3de";
const b = "88888888-2bb9-4893-9b98-28b88952a3de";
const base = { id: "model", authorizedPeerId: a, upstreamUrl: "https://example.org/v1" };

it("retains a second grant on one listener", () => {
  expect(validateOutpostModelProxies([{ ...base, additionalPeerIds: [b] }])[0])
    .toMatchObject({ authorizedPeerId: a, additionalPeerIds: [b] });
});

it("accepts a Codex reference without a duplicated endpoint or key binding", () => {
  expect(validateOutpostModelProxies([{ id: "model", authorizedPeerId: a, codexProviderId: "existing" }])[0])
    .toMatchObject({ codexProviderId: "existing" });
});

it("preserves each selected grant exactly once across validation", () => {
  fc.assert(fc.property(fc.uniqueArray(fc.uuid(), { minLength: 2, maxLength: 10 }), (ids) => {
    const [row] = validateOutpostModelProxies([{ ...base, authorizedPeerId: ids[0], additionalPeerIds: ids.slice(1) }]);
    expect([row!.authorizedPeerId, ...(row!.additionalPeerIds ?? [])]).toEqual(ids);
  }));
});

it("all-enrolled follows the current roster and cannot be combined with an explicit grant", () => {
  const all = { id: "model", codexProviderId: "existing", allOutposts: true };
  const config = validateOutpostModelProxies([all]);
  expect(() => validateOutpostModelProxies([{ ...all, authorizedPeerId: a }])).toThrow();
  for (const roster of [[a], [a, b], [b], [], [a]]) {
    const grants = expandOutpostProxyGrants(config, [{ id: "existing", baseUrl: base.upstreamUrl }], roster);
    expect(grants.map((entry) => entry.authorizedPeerId)).toEqual(roster);
    expect(grants.map((entry) => entry.id)).toEqual(roster.map((id) => `model:${id}`));
  }
});
