import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import { compareGrokVersions, type GrokReleaseStatus, type GrokRuntimeStatus } from "../../../../../shared/grok-setup";
import { grokRuntimeView, grokUpdateNoticeVersion } from "../../settings/grok-runtime-view";
import { buildXaiGrokUpdateItem } from "../GrokUpdateSource";

const versionArb = fc
  .tuple(fc.constant(1), fc.constant(0), fc.integer({ min: 80, max: 105 }))
  .map(([major, minor, patch]) => `${major}.${minor}.${patch}`);

describe("Grok update offers and runtime view properties", () => {
  it("never offers both the managed and the external CLI, and obeys version/enablement/dismissal rules", () => {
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
          const externalItem = buildXaiGrokUpdateItem({
            entry,
            now: 2_000,
            running: false,
            onUpdate: () => undefined,
            onCopyCommand: () => undefined,
            onOpenUpdatePage: () => undefined,
            onAcknowledge: () => undefined,
          });

          // Mutual exclusivity: they share one row, so both can never apply.
          expect(Boolean(managedOffer && externalItem)).toBe(false);

          // Disabled Grok is never offered an update.
          if (!state.enabled) {
            expect(managedOffer).toBeUndefined();
            expect(externalItem).toBeUndefined();
          }

          // The managed offer shows only when managed install is active, enabled, newer, and not dismissed.
          if (managedOffer) {
            expect(state.enabled).toBe(true);
            expect(isManagedActive).toBe(true);
            expect(compareGrokVersions(managedOffer, state.managedVersion)).toBeGreaterThan(0);
            expect(managedOffer).not.toBe(state.dismissedManaged);
          }

          // The external offer never shows when PwrAgent's managed runtime is active.
          if (isManagedActive) {
            expect(externalItem).toBeUndefined();
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 100) },
    );
  });

  it("withdraws a cached offer when the executable advances between discovery and a read", () => {
    const operations = ["external-update", "check", "snooze", "read"] as const;
    fc.assert(fc.property(fc.array(fc.constantFrom(...operations), { maxLength: 24 }), (steps) => {
      let installedVersion = "1.0.96";
      const latestVersion = "1.0.97";
      let entry = {
        registryId: "grok", enabled: true, version: installedVersion,
        update: { currentVersion: installedVersion, latestVersion, status: "available", checkedAt: 1 },
      } as AcpAgentSettingsEntry;
      let snoozed = false;
      for (const step of steps) {
        if (step === "external-update") installedVersion = latestVersion;
        if (step === "check") {
          entry = { ...entry, version: installedVersion, update: {
            ...entry.update!, currentVersion: installedVersion,
            status: installedVersion === latestVersion ? "up-to-date" : "available",
          } };
        }
        if (step === "snooze" && installedVersion !== latestVersion) {
          snoozed = true;
          entry = { ...entry, update: { ...entry.update!, snoozedUntil: 10 } };
        }
        const noop = () => undefined;
        const item = buildXaiGrokUpdateItem({
          entry, now: 2, running: false, plan: { canRunUpdate: true, installedVersion },
          onUpdate: noop, onCopyCommand: noop, onOpenUpdatePage: noop, onAcknowledge: noop,
        });
        expect(Boolean(item)).toBe(installedVersion !== latestVersion && !snoozed);
      }
    }), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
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
