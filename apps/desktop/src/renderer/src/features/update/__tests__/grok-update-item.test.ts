import { describe, expect, it, vi } from "vitest";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import {
  grokRuntimeView,
  grokUpdateNoticeVersion,
} from "../../settings/grok-runtime-view";
import { buildXaiGrokUpdateItem } from "../GrokUpdateSource";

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

const AVAILABLE = {
  status: "available" as const,
  checkedAt: 100,
  currentVersion: "1.0.90",
  latestVersion: "1.0.92",
};

type Params = Parameters<typeof buildXaiGrokUpdateItem>[0];

function build(
  update: Partial<NonNullable<AcpAgentSettingsEntry["update"]>> = {},
  overrides: Partial<AcpAgentSettingsEntry> = {},
  params: Partial<Params> = {},
) {
  const handlers = {
    onUpdate: vi.fn(),
    onCopyCommand: vi.fn(),
    onOpenUpdatePage: vi.fn(),
    onAcknowledge: vi.fn(),
  };
  const item = buildXaiGrokUpdateItem({
    entry: grokEntry({ ...AVAILABLE, ...update }, overrides),
    now: 200,
    running: false,
    ...handlers,
    ...params,
  });
  return { handlers, item };
}

describe("buildXaiGrokUpdateItem", () => {
  it("offers x.ai for a separate xAI install PwrAgent has no plan for", () => {
    const { handlers, item } = build();
    expect(item).toMatchObject({
      state: "offer",
      title: "xAI Grok 1.0.92",
      fact: "You have 1.0.90",
      action: { kind: "releases", label: "x.ai" },
    });
    item?.action?.run();
    expect(handlers.onOpenUpdatePage).toHaveBeenCalledOnce();
    item?.dismiss?.();
    expect(handlers.onAcknowledge).toHaveBeenLastCalledWith("dismiss", "1.0.92");
    if (item?.link?.kind === "snooze") item.link.run();
    expect(handlers.onAcknowledge).toHaveBeenLastCalledWith("snooze", "1.0.92");
  });

  it.each([
    ["disabled", {}, { enabled: false }],
    ["not known to be enabled", {}, { enabled: undefined }],
    ["dismissed", { dismissedAt: 150 }, {}],
    ["snoozed", { snoozedUntil: 300 }, {}],
    ["up to date", { status: "up-to-date" }, {}],
    ["not checked", { status: "failed" }, {}],
    ["PwrAgent's own managed build", {}, { pwrAgentManagedRuntime: true, version: "1.0.90" }],
    ["already past the version the check saw", {}, { version: "1.0.92" }],
  ] as const)("offers nothing for a Grok that is %s", (_case, update, overrides) => {
    expect(build(update, overrides).item).toBeUndefined();
  });

  it("asks again once a snooze has passed", () => {
    expect(build({ snoozedUntil: 199 }).item?.state).toBe("offer");
  });

  it("leaves on the click, and returns if main refuses it", () => {
    expect(build({}, {}, { acknowledging: "1.0.92" }).item).toBeUndefined();
    // A newer release is not what the operator put away.
    expect(build({}, {}, { acknowledging: "1.0.91" }).item?.state).toBe("offer");
  });

  it("offers Update in place of x.ai when grok update owns the install", () => {
    const { handlers, item } = build({}, {}, { plan: { canRunUpdate: true, upgradeCommand: "grok update" } });
    expect(item?.action).toMatchObject({ kind: "update", label: "Update", name: "Update xAI Grok to 1.0.92" });
    item?.action?.run();
    expect(handlers.onUpdate).toHaveBeenCalledExactlyOnceWith("1.0.92");
  });

  it("copies a package manager's command and never offers Update for an install it owns", () => {
    const { handlers, item } = build({}, {}, {
      plan: { canRunUpdate: false, manager: "homebrew", upgradeCommand: "brew upgrade --cask grok" },
    });
    expect(item?.action).toMatchObject({ kind: "copy", label: "Copy" });
    expect(item?.action?.detail).toContain("brew upgrade --cask grok");
    item?.action?.run();
    expect(handlers.onCopyCommand).toHaveBeenCalledWith("brew upgrade --cask grok");
    expect(handlers.onUpdate).not.toHaveBeenCalled();
    expect(build({}, {}, { plan: { canRunUpdate: false, manager: "nix" } }).item?.action?.kind).toBe("releases");
  });

  it("shows a run with nothing to press, even for an offer that was put away", () => {
    const { item } = build({ dismissedAt: 150 }, {}, { running: true, error: "old" });
    expect(item).toMatchObject({ state: "running", strip: { eyebrow: "Updating xAI Grok", tag: "1.0.92" } });
    expect(item?.action).toBeUndefined();
    expect(item?.dismiss).toBeUndefined();
  });

  it("offers Try again under a failure", () => {
    const { handlers, item } = build({}, {}, { error: "grok update exited with code 1." });
    expect(item).toMatchObject({ state: "failed", strip: { line: "grok update exited with code 1." }, action: { kind: "retry" } });
    item?.action?.run();
    expect(handlers.onUpdate).toHaveBeenCalledExactlyOnceWith("1.0.92");
  });
});

describe("managed Grok Build offers", () => {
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
});
