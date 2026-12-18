import { afterEach, expect, it, vi } from "vitest";
import { RESEARCH_PREPARE_CHANNEL } from "../../shared/ipc";

const control = vi.hoisted(() => ({
  enabled: false,
  canStartCodexResearch: vi.fn(async (_threadId: string) => true),
  prepare: vi.fn(() => ({ intentId: "operator-request" })),
  handlers: new Map<string, (event: { sender: unknown }, request: unknown) => unknown>(),
}));
vi.mock("electron", () => ({ ipcMain: {
  handle: (name: string, handler: (event: { sender: unknown }, request: unknown) => unknown) => control.handlers.set(name, handler),
  removeHandler: (name: string) => control.handlers.delete(name),
}, shell: { openPath: vi.fn() } }));
vi.mock("../shell/window-channels", () => ({
  federationTargetForChannelSubscriber: () => undefined,
  isLocalMainWindowWebContents: () => true,
  isLocalResearchWebContents: () => true,
  isMainWindowWebContents: () => true,
}));
vi.mock("../settings/desktop-settings-singleton", () => ({ getDesktopSettingsService: () => ({ resolveResearchEnabled: () => control.enabled }) }));
vi.mock("../research/research-runtime", () => ({ getResearchService: () => ({ prepare: control.prepare }) }));
vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({ canStartCodexResearch: control.canStartCodexResearch }),
}));

import { registerResearchIpcHandlers, disposeResearchIpcHandlers } from "../shell/ipc/research-ipc";

afterEach(() => {
  disposeResearchIpcHandlers();
  control.enabled = false;
  control.canStartCodexResearch.mockReset();
  control.prepare.mockClear();
});

it("rejects a frozen Codex catalog without creating a pending Research request", async () => {
  registerResearchIpcHandlers();
  control.enabled = true;
  control.canStartCodexResearch.mockResolvedValueOnce(false);
  const handler = control.handlers.get(RESEARCH_PREPARE_CHANNEL)!;

  await expect(handler({ sender: {} }, { backend: "codex", threadId: "frozen" })).rejects.toThrow("Start a new Codex thread");
  expect(control.canStartCodexResearch).toHaveBeenCalledExactlyOnceWith("frozen");
  expect(control.prepare).not.toHaveBeenCalled();
});

it("rechecks Research enablement after waiting for the Codex catalog", async () => {
  registerResearchIpcHandlers();
  control.enabled = true;
  control.canStartCodexResearch.mockImplementationOnce(async () => {
    control.enabled = false;
    return true;
  });
  const handler = control.handlers.get(RESEARCH_PREPARE_CHANNEL)!;

  await expect(handler({ sender: {} }, { backend: "codex", threadId: "parent" })).rejects.toThrow("Research runs are disabled");
  expect(control.prepare).not.toHaveBeenCalled();
});

it("a stale renderer IPC handler consults the live default-off research gate before accessing research", async () => {
  registerResearchIpcHandlers();
  const handler = control.handlers.get(RESEARCH_PREPARE_CHANNEL)!;
  for (const enabled of [false, true, false]) {
    control.enabled = enabled;
    const calls = control.prepare.mock.calls.length;
    const call = () => Promise.resolve(handler({ sender: {} }, { backend: "codex", threadId: "parent" }));
    if (enabled) { expect(await call()).toEqual({ intentId: "operator-request" }); expect(control.prepare).toHaveBeenCalledTimes(calls + 1); }
    else { await expect(call()).rejects.toThrow("Research runs are disabled"); expect(control.prepare).toHaveBeenCalledTimes(calls); }
  }
});

it("the research window accepts a local thread of every backend and refuses anything that is not a backend", async () => {
  registerResearchIpcHandlers();
  const handler = control.handlers.get(RESEARCH_PREPARE_CHANNEL)!;
  control.enabled = true;
  for (const backend of ["codex", "claude", "acp:kimi", "acp:grok"]) {
    control.prepare.mockClear();
    expect(await handler({ sender: {} }, { backend, threadId: "parent" })).toEqual({ intentId: "operator-request" });
    expect(control.prepare).toHaveBeenCalledOnce();
  }
  for (const backend of ["", "Codex", "acp:", "openai", 7, undefined]) {
    control.prepare.mockClear();
    await expect(Promise.resolve(handler({ sender: {} }, { backend, threadId: "parent" }))).rejects.toThrow("Choose a local thread");
    expect(control.prepare).not.toHaveBeenCalled();
  }
});
