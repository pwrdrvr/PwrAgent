import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import { compareGrokVersions, type GrokReleaseStatus, type GrokRuntimeStatus } from "../../../../../shared/grok-setup";
import { grokRuntimeView, grokUpdateNoticeVersion } from "../../settings/grok-runtime-view";
import { buildManagedGrokUpdateNotice, buildXaiGrokCliUpdateNotice } from "../GrokCliUpdateNotice";

const versionArb = fc
  .tuple(fc.constant(1), fc.constant(0), fc.integer({ min: 80, max: 105 }))
  .map(([major, minor, patch]) => `${major}.${minor}.${patch}`);

describe("Grok update notice and runtime view properties", () => {
  it("never shows both managed and external CLI notices, and obeys version/enablement/dismissal rules", () => {
    fc.assert(
      fc.property(
        fc.record({
          managedKind: fc.constantFrom("installed" as const, "not-installed" as const, "unsupported" as const),
          managedVersion: versionArb,
          latestNpmVersion: fc.option(versionArb, { nil: undefined }),
          activeSource: fc.constantFrom("managed" as const, "path" as const, "none" as const),
          enabled: fc.boolean(),
          dismissedManaged: fc.option(versionArb, { nil: undefined }),
          pathUpdateVersion: fc.option(versionArb, { nil: undefined }),
          pathDismissed: fc.boolean(),
        }),
        (state) => {
          const managedCommand = `/home/user/.pwragent/agents/grok/versions/${state.managedVersion}-0123456789abcdef/bin/grok`;
          const runtime: GrokRuntimeStatus = state.managedKind === "installed"
            ? { status: "installed", runtime: { command: managedCommand, version: state.managedVersion } }
            : { status: state.managedKind };
          const release: GrokReleaseStatus | undefined = state.latestNpmVersion
            ? { latestVersion: state.latestNpmVersion, checkedAt: 1_000 }
            : undefined;
          const activeCommand = state.activeSource === "managed" && state.managedKind === "installed"
            ? managedCommand
            : state.activeSource === "path"
              ? "/usr/local/bin/grok"
              : undefined;
          const isManagedActive = state.activeSource === "managed" && state.managedKind === "installed";

          const entry: AcpAgentSettingsEntry = {
            backendId: "acp:grok",
            registryId: "grok",
            name: "Grok Build",
            authors: ["SpaceXAI"],
            distributionKind: "local",
            distributionSource: "grok agent stdio",
            installable: false,
            installed: activeCommand !== undefined,
            installStatus: activeCommand !== undefined ? "installed" : "unavailable",
            authStatus: "not-required",
            verificationStatus: "not-applicable",
            enabled: state.enabled,
            activeCommand,
            version: isManagedActive ? state.managedVersion : "1.0.85",
            pwrAgentManagedRuntime: isManagedActive,
            update: state.pathUpdateVersion
              ? {
                  status: "available",
                  currentVersion: isManagedActive ? state.managedVersion : "1.0.85",
                  latestVersion: state.pathUpdateVersion,
                  checkedAt: 1_000,
                  ...(state.pathDismissed ? { dismissedAt: 1_500 } : {}),
                }
              : undefined,
          };

          const view = grokRuntimeView({ runtime, release, entry });
          const managedOffer = grokUpdateNoticeVersion(view, state.dismissedManaged);
          const managedNotice = managedOffer && view.kind === "installed"
            ? buildManagedGrokUpdateNotice({
                latestVersion: managedOffer,
                currentVersion: view.version,
                installing: false,
                onUpdate: () => undefined,
                onDismiss: () => undefined,
              })
            : undefined;
          const externalNotice = buildXaiGrokCliUpdateNotice({
            entry,
            now: 2_000,
            onOpenUpdatePage: () => undefined,
            onDismiss: () => undefined,
            onSnooze: () => undefined,
          });

          // Mutual exclusivity: managed and external CLI notices can NEVER both apply.
          expect(Boolean(managedNotice && externalNotice)).toBe(false);

          // Disabled Grok NEVER shows either notice.
          if (!state.enabled) {
            expect(managedNotice).toBeUndefined();
            expect(externalNotice).toBeUndefined();
          }

          // Managed notice ONLY shows when managed install is active, enabled, newer, and not dismissed.
          if (managedOffer) {
            expect(state.enabled).toBe(true);
            expect(isManagedActive).toBe(true);
            expect(compareGrokVersions(managedOffer, state.managedVersion)).toBeGreaterThan(0);
            expect(managedOffer).not.toBe(state.dismissedManaged);
          }

          // External notice NEVER shows when PwrAgent's managed runtime is active.
          if (isManagedActive) {
            expect(externalNotice).toBeUndefined();
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 100) },
    );
  });

  it("recognizes Windows managed Grok paths regardless of drive-letter or segment casing", () => {
    const view = grokRuntimeView({
      runtime: {
        status: "installed",
        runtime: {
          command: "C:\\Users\\Alice\\.pwragent\\agents\\grok\\versions\\1.0.92-0123456789abcdef\\bin\\grok.exe",
          version: "1.0.92",
        },
      },
      release: { latestVersion: "1.0.93", checkedAt: 1_000 },
      entry: {
        enabled: true,
        installed: true,
        activeCommand: "c:\\users\\alice\\.pwragent\\agents\\grok\\versions\\1.0.92-0123456789abcdef\\bin\\grok.exe",
        version: "1.0.92",
      },
    });
    expect(view).toMatchObject({ kind: "installed", inUse: true, updateAvailable: true });
    expect(grokUpdateNoticeVersion(view)).toBe("1.0.93");
  });
});
