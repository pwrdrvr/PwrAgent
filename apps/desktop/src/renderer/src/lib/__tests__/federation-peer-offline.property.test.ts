import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  describeRemotePeerOffline,
  isFederationRuntimeStopped,
  type RemotePeerOfflineSurface,
} from "../federation-peer-offline";

const surfaceArbitrary = fc.constantFrom<RemotePeerOfflineSurface>(
  "thread",
  "launchpad",
  "window",
);

describe("federation-peer-offline properties", () => {
  it("never claims to be reconnecting when Federation is stopped, and always reports staleness only on thread/window surfaces", () => {
    fc.assert(
      fc.property(
        fc.option(fc.string({ maxLength: 40 }), { nil: undefined }),
        fc.boolean(),
        surfaceArbitrary,
        (ownerLabel, federationStopped, surface) => {
          const notice = describeRemotePeerOffline({
            ownerLabel,
            federationStopped,
            surface,
          });
          const expectedOwner = ownerLabel?.trim() || "Remote instance";

          expect(notice.label.length).toBeGreaterThan(0);
          expect(notice.message.length).toBeGreaterThan(0);

          if (federationStopped) {
            expect(notice.label).toBe("Federation stopped");
            expect(notice.message).not.toMatch(/reconnecting/i);
            expect(notice.message).toContain("Federation is stopped for this app instance.");
          } else {
            expect(notice.label).toBe("Disconnected");
            expect(notice.message).toContain(`${expectedOwner} is unreachable — reconnecting.`);
          }

          if (surface === "launchpad") {
            expect(notice.message).not.toMatch(/stale/i);
            expect(notice.message).toMatch(/draft stays here/i);
          } else {
            expect(notice.message).toContain(expectedOwner);
            expect(notice.message).toMatch(/stale/i);
          }

          if (surface === "thread") {
            expect(notice.message).toMatch(/draft stays here/i);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("lets an explicit healthEnabled reading take precedence and falls back to the runtime-stopped reason only while health is unknown", () => {
    fc.assert(
      fc.property(
        fc.option(fc.boolean(), { nil: undefined }),
        fc.option(
          fc.constantFrom(
            "Federation runtime stopped.",
            "Socket closed",
            "Connection timed out",
            "",
          ),
          { nil: undefined },
        ),
        (healthEnabled, peerUnavailableReason) => {
          const stopped = isFederationRuntimeStopped({
            healthEnabled,
            peerUnavailableReason,
          });
          expect(stopped).toBe(
            healthEnabled !== undefined
              ? healthEnabled === false
              : peerUnavailableReason === "Federation runtime stopped.",
          );
        },
      ),
      { numRuns: 50 },
    );
  });
});
