import { beforeEach, describe, expect, it, vi } from "vitest";

type FakeContents = { send: ReturnType<typeof vi.fn>; federation: boolean };

const mocks = vi.hoisted(() => ({
  focused: null as null | { isDestroyed: () => boolean; show: () => void; webContents: unknown },
  subscribers: [] as FakeContents[],
}));

vi.mock("electron", () => ({
  BrowserWindow: {
    getFocusedWindow: () => mocks.focused,
    fromWebContents: () => ({ isDestroyed: () => false, show: vi.fn() }),
  },
}));
vi.mock("../shell/window-channels", () => ({
  subscribersForChannel: () => mocks.subscribers,
}));
vi.mock("../shell/window", () => ({
  isFederationWindowWebContents: (contents: FakeContents) => contents.federation,
}));

import { WINDOW_OPEN_SETTINGS_CHANNEL } from "../../shared/ipc";
import { registerSettingsWindowOpener, requestOpenSettings } from "../shell/window-open-settings";

function contents(federation: boolean): FakeContents {
  return { send: vi.fn(), federation };
}

describe("requestOpenSettings", () => {
  const opener = vi.fn();

  beforeEach(() => {
    mocks.focused = null;
    mocks.subscribers = [];
    opener.mockReset();
    registerSettingsWindowOpener(opener);
  });

  // The rule: a Settings request always lands in a LOCAL main window. Before
  // the fix, a request with no local main window (only a federation window,
  // or none at all) was silently dropped.
  it("opens a main window showing Settings when no window is open", () => {
    requestOpenSettings("providers", "codex");

    expect(opener).toHaveBeenCalledTimes(1);
    expect(opener).toHaveBeenCalledWith({ section: "providers", subsection: "codex" });
  });

  it("opens a local main window rather than using a federation window", () => {
    const federation = contents(true);
    mocks.subscribers = [federation];

    requestOpenSettings("providers");

    expect(opener).toHaveBeenCalledWith({ section: "providers" });
    expect(federation.send).not.toHaveBeenCalled();
  });

  it("uses the existing local main window without opening another", () => {
    const local = contents(false);
    mocks.subscribers = [contents(true), local];

    requestOpenSettings("providers", "codex");

    expect(opener).not.toHaveBeenCalled();
    expect(local.send).toHaveBeenCalledWith(WINDOW_OPEN_SETTINGS_CHANNEL, "providers", "codex");
  });
});
