import { describe, expect, it, vi } from "vitest";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import {
  buildManagedGrokUpdateNotice,
  buildXaiGrokCliUpdateNotice,
} from "../GrokCliUpdateNotice";
import {
  grokRuntimeView,
  grokUpdateNoticeVersion,
} from "../../settings/grok-runtime-view";
import { XAI_GROK_UPDATE_URL } from "../../../lib/grok-build-channel";

function grokEntry(
  update: AcpAgentSettingsEntry["update"],
  overrides?: Partial<AcpAgentSettingsEntry>,
): AcpAgentSettingsEntry {
  return {
    backendId: "acp:grok",
    registryId: "grok",
    name: "Grok",
    authors: ["SpaceXAI"],
    distributionKind: "local",
    distributionSource: "grok agent stdio",
    installable: false,
    installed: true,
    enabled: true,
    installStatus: "installed",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    update,
    ...overrides,
  };
}

describe("buildXaiGrokCliUpdateNotice", () => {
  it.each([false, undefined])("hides vendor updates when enabled is %s", (enabled) => {
    expect(buildXaiGrokCliUpdateNotice({
      entry: grokEntry({
        status: "available",
        checkedAt: 100,
        currentVersion: "1.0.91",
        latestVersion: "1.0.92",
      }, { enabled }),
      now: 200,
      onOpenUpdatePage: vi.fn(),
      onDismiss: vi.fn(),
      onSnooze: vi.fn(),
    })).toBeUndefined();
  });

  it("builds a version-keyed durable update notice for a separate xAI CLI install", () => {
    const onOpenUpdatePage = vi.fn();
    const onDismiss = vi.fn();
    const notice = buildXaiGrokCliUpdateNotice({
      entry: grokEntry({
        status: "available",
        checkedAt: 100,
        currentVersion: "1.0.90",
        latestVersion: "1.0.92",
      }),
      now: 200,
      onOpenUpdatePage,
      onDismiss,
      onSnooze: vi.fn(),
    });

    expect(notice).toMatchObject({
      id: "acp-update:acp:grok:1.0.92",
      autoDismiss: false,
      title: "xAI Grok CLI update available",
      message: "xAI Grok 1.0.92 is available; your xAI install is 1.0.90.",
      detail:
        "PwrAgent does not update this install. Update it from x.ai/build, then"
        + " restart active Grok sessions.",
    });
    notice?.actions?.[0]?.onClick();
    expect(onOpenUpdatePage).toHaveBeenCalledWith(XAI_GROK_UPDATE_URL);
    notice?.onDismiss?.();
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("hides dismissed, snoozed, current, and failed checks", () => {
    const callbacks = {
      onOpenUpdatePage: vi.fn(),
      onDismiss: vi.fn(),
      onSnooze: vi.fn(),
    };
    const available = {
      status: "available" as const,
      checkedAt: 100,
      currentVersion: "1.0.90",
      latestVersion: "1.0.92",
    };
    expect(buildXaiGrokCliUpdateNotice({
      entry: grokEntry({ ...available, dismissedAt: 150 }),
      now: 200,
      ...callbacks,
    })).toBeUndefined();
    expect(buildXaiGrokCliUpdateNotice({
      entry: grokEntry({ ...available, snoozedUntil: 300 }),
      now: 200,
      ...callbacks,
    })).toBeUndefined();
    expect(buildXaiGrokCliUpdateNotice({
      entry: grokEntry({ ...available, snoozedUntil: 199 }),
      now: 200,
      ...callbacks,
    })).toBeDefined();
    expect(buildXaiGrokCliUpdateNotice({
      entry: grokEntry({ ...available, status: "up-to-date" }),
      now: 200,
      ...callbacks,
    })).toBeUndefined();
    expect(buildXaiGrokCliUpdateNotice({
      entry: grokEntry({ ...available, status: "failed" }),
      now: 200,
      ...callbacks,
    })).toBeUndefined();
  });

  it("hides the vendor update notice when PwrAgent's managed install is active", () => {
    const callbacks = {
      onOpenUpdatePage: vi.fn(),
      onDismiss: vi.fn(),
      onSnooze: vi.fn(),
    };
    const available = {
      status: "available" as const,
      checkedAt: 100,
      currentVersion: "1.0.90",
      latestVersion: "1.0.92",
    };

    expect(buildXaiGrokCliUpdateNotice({
      entry: grokEntry(available, {
        pwrAgentManagedRuntime: true,
        version: "1.0.90",
      }),
      now: 200,
      ...callbacks,
    })).toBeUndefined();
    expect(buildXaiGrokCliUpdateNotice({
      entry: grokEntry(available, { version: "1.0.92" }),
      now: 200,
      ...callbacks,
    })).toBeUndefined();
    expect(buildXaiGrokCliUpdateNotice({
      entry: grokEntry(available, { version: "1.0.90" }),
      now: 200,
      ...callbacks,
    })).toBeDefined();
  });
});

describe("buildManagedGrokUpdateNotice and grokRuntimeView", () => {
  const managedCommand = "/Users/me/.pwragent/agents/grok/versions/1.0.91-0123456789abcdef/grok";

  it("offers an update only when the managed Grok install is in use and behind npm latest", () => {
    const view = grokRuntimeView({
      runtime: { status: "installed", runtime: { command: managedCommand, version: "1.0.91" } },
      release: { latestVersion: "1.0.92", checkedAt: 5_000 },
      entry: { activeCommand: managedCommand, enabled: true, installed: true, version: "1.0.91" },
    });
    expect(view).toMatchObject({
      kind: "installed",
      version: "1.0.91",
      inUse: true,
      updateAvailable: true,
      latestVersion: "1.0.92",
    });
    expect(grokUpdateNoticeVersion(view)).toBe("1.0.92");
    expect(grokUpdateNoticeVersion(view, "1.0.92")).toBeUndefined();
    expect(grokUpdateNoticeVersion(view, "1.0.91")).toBe("1.0.92");

    // Another install active: do not interrupt to update a managed copy that isn't used.
    const otherActive = grokRuntimeView({
      runtime: { status: "installed", runtime: { command: managedCommand, version: "1.0.91" } },
      release: { latestVersion: "1.0.92", checkedAt: 5_000 },
      entry: { activeCommand: "/usr/local/bin/grok", enabled: true, installed: true, version: "1.0.92" },
    });
    expect(otherActive).toMatchObject({ kind: "installed", inUse: false, notInUseReason: "other-install" });
    expect(grokUpdateNoticeVersion(otherActive)).toBeUndefined();

    // Up to date: no notice.
    const current = grokRuntimeView({
      runtime: { status: "installed", runtime: { command: managedCommand, version: "1.0.92" } },
      release: { latestVersion: "1.0.92", checkedAt: 5_000 },
      entry: { activeCommand: managedCommand, enabled: true, installed: true, version: "1.0.92" },
    });
    expect(grokUpdateNoticeVersion(current)).toBeUndefined();
  });

  it("builds the in-app Grok Build update toast with Update and Open Grok settings actions", () => {
    const onUpdate = vi.fn();
    const onOpenSettings = vi.fn();
    const onDismiss = vi.fn();
    const notice = buildManagedGrokUpdateNotice({
      latestVersion: "1.0.92",
      currentVersion: "1.0.91",
      installing: false,
      onUpdate,
      onOpenSettings,
      onDismiss,
    });

    expect(notice).toMatchObject({
      id: "grok-update:1.0.92",
      autoDismiss: false,
      tone: "neutral",
      title: "Grok Build update available",
      message: "Grok Build 1.0.92 is available. PwrAgent's install is 1.0.91.",
      detail:
        "PwrAgent downloads SpaceXAI's release, verifies it, and uses it for new"
        + " threads. Running threads keep their version.",
    });
    expect(notice.actions?.map((action) => action.label)).toEqual([
      "Update to 1.0.92",
      "Open Grok settings",
    ]);
    notice.actions?.[0]?.onClick();
    expect(onUpdate).toHaveBeenCalledOnce();
    notice.actions?.[1]?.onClick();
    expect(onOpenSettings).toHaveBeenCalledOnce();
    notice.onDismiss?.();
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});
