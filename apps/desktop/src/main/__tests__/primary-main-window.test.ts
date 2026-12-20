import { beforeEach, describe, expect, it, vi } from "vitest";

type FakeContents = { send: ReturnType<typeof vi.fn>; isDestroyed: () => boolean; federation: boolean };

const mocks = vi.hoisted(() => ({
  subscribers: [] as FakeContents[],
}));

vi.mock("electron", () => ({
  BrowserWindow: {
    getFocusedWindow: () => null,
    fromWebContents: () => ({
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
    }),
  },
}));
vi.mock("../shell/window-channels", () => ({
  subscribersForChannel: () => mocks.subscribers,
}));
vi.mock("../shell/window", () => ({
  isFederationWindowWebContents: (contents: FakeContents) => contents.federation,
}));

import { WINDOW_SHOW_THREAD_CHANNEL } from "../../shared/ipc";
import {
  registerPrimaryMainWindowThreadOpener,
  requestShowThreadInPrimaryMainWindow,
} from "../shell/primary-main-window";

function contents(federation: boolean): FakeContents {
  return { send: vi.fn(), isDestroyed: () => false, federation };
}

describe("requestShowThreadInPrimaryMainWindow", () => {
  const opener = vi.fn();

  beforeEach(() => {
    mocks.subscribers = [];
    opener.mockReset();
    registerPrimaryMainWindowThreadOpener(opener);
  });

  it("opens a local main window targeting the thread when only a remote viewer is open", () => {
    const federation = contents(true);
    mocks.subscribers = [federation];

    requestShowThreadInPrimaryMainWindow({ backend: "codex", threadId: "local-1" });

    expect(opener).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "local-1" });
    expect(federation.send).not.toHaveBeenCalled();
  });

  it("uses the existing local main window without opening another", () => {
    const federation = contents(true);
    const local = contents(false);
    mocks.subscribers = [federation, local];

    requestShowThreadInPrimaryMainWindow({ backend: "codex", threadId: "local-1" });

    expect(opener).not.toHaveBeenCalled();
    expect(local.send).toHaveBeenCalledExactlyOnceWith(WINDOW_SHOW_THREAD_CHANNEL, {
      backend: "codex",
      threadId: "local-1",
    });
  });

  it("ignores requests missing a backend or threadId", () => {
    requestShowThreadInPrimaryMainWindow(undefined);
    expect(opener).not.toHaveBeenCalled();
  });
});
