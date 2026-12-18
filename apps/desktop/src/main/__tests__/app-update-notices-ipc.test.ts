import { beforeEach, describe, expect, it, vi } from "vitest";

const noticeService = vi.hoisted(() => ({
  listAgentUpdateNoticeSettings: vi.fn(),
  setAgentUpdateNoticeSetting: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn(),
  },
}));

vi.mock("../messaging/agent-update-notices", () => noticeService);

vi.mock("../shell/window", () => ({
  isFederationWindowWebContents: vi.fn(),
}));

import { ipcMain, type WebContents } from "electron";
import {
  APP_UPDATE_NOTICE_AGENTS_CHANNEL,
  APP_UPDATE_NOTICE_AGENT_SET_CHANNEL,
} from "../../shared/ipc";
import { isFederationWindowWebContents } from "../shell/window";
import {
  disposeAppUpdateNoticeIpcHandlers,
  registerAppUpdateNoticeIpcHandlers,
} from "../shell/ipc/app-update-notices";

type Handler = (event: { sender: WebContents }, ...args: unknown[]) => unknown;

function handlerFor(channel: string): Handler {
  const call = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel);
  if (!call) throw new Error(`no handler for ${channel}`);
  return call[1] as unknown as Handler;
}

describe("app update notices IPC", () => {
  const local = { id: 1 } as unknown as WebContents;
  const peer = { id: 2 } as unknown as WebContents;

  beforeEach(() => {
    disposeAppUpdateNoticeIpcHandlers();
    vi.clearAllMocks();
    noticeService.listAgentUpdateNoticeSettings.mockReturnValue([
      { backend: "codex", threadId: "t1", name: "Ops Agent", enabled: true, conversations: [] },
    ]);
    noticeService.setAgentUpdateNoticeSetting.mockReturnValue({
      backend: "codex",
      threadId: "t1",
      name: "Ops Agent",
      enabled: false,
      conversations: [],
    });
    vi.mocked(isFederationWindowWebContents).mockImplementation((sender) => sender === peer);
    registerAppUpdateNoticeIpcHandlers();
  });

  it("reads and updates local agent update notices for local windows", () => {
    expect(handlerFor(APP_UPDATE_NOTICE_AGENTS_CHANNEL)({ sender: local })).toHaveLength(1);
    expect(
      handlerFor(APP_UPDATE_NOTICE_AGENT_SET_CHANNEL)(
        { sender: local },
        { backend: "codex", threadId: "t1", enabled: false },
      ),
    ).toMatchObject({ backend: "codex", threadId: "t1", enabled: false });
    expect(noticeService.setAgentUpdateNoticeSetting).toHaveBeenCalledTimes(1);
  });

  it("hides local agent update notices and refuses mutations from federation viewer windows", () => {
    expect(handlerFor(APP_UPDATE_NOTICE_AGENTS_CHANNEL)({ sender: peer })).toEqual([]);
    expect(noticeService.listAgentUpdateNoticeSettings).not.toHaveBeenCalled();

    expect(() =>
      handlerFor(APP_UPDATE_NOTICE_AGENT_SET_CHANNEL)(
        { sender: peer },
        { backend: "codex", threadId: "t1", enabled: false },
      ),
    ).toThrow("remote window");
    expect(noticeService.setAgentUpdateNoticeSetting).not.toHaveBeenCalled();
  });
});
