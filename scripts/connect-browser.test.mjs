// @vitest-environment jsdom
import { expect, it, vi } from "vitest";

const viewer = vi.hoisted(() => ({
  deviceId: () => "device",
  fields: row => row,
  inventory: () => null,
  selectedRow: () => new Map([[4, "Selected"]]),
  transcriptItems: rows => rows,
  openViewer: vi.fn(),
  readHistory: vi.fn(),
}));
vi.mock("../packages/federation/relay/viewer", () => viewer);

it("keeps a reader's page and focus across live invalidation, including a scroll during recovery", async () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<h1 id="title" tabindex="-1"></h1><p id="status"></p><main id="content"></main>'
    + ["more", "refresh", "update", "back", "logout"].map(id => '<button id="' + id + '"></button>').join("");
  const content = document.getElementById("content");
  const refresh = document.getElementById("refresh");
  const scroll = vi.fn();
  vi.stubGlobal("scrollTo", scroll);
  vi.stubGlobal("BroadcastChannel", class {});
  vi.stubGlobal("crypto", { subtle: { generateKey: async () => ({}) } });
  vi.stubGlobal("indexedDB", { open() {
    const tx = { objectStore: () => ({ get: () => ({ result: {} }) }) };
    const request = { result: { transaction: () => tx, close() {} } };
    Promise.resolve().then(() => { request.onsuccess(); tx.oncomplete(); });
    return request;
  } });
  vi.stubGlobal("fetch", async () => ({ ok: true, json: () => ({
    account: "user", hosts: [{ label: "Owner", provisioned: true }], devices: [], until: Date.now() + 60000,
  }) }));
  let changed;
  viewer.openViewer.mockImplementation((_host, _pair, _signal, notify) => {
    changed = notify;
    return { read: () => new Map([[6, [new Map([[1, "id"], [17, "codex"]])]]]), followText() {} };
  });
  const page = text => new Map([[1, [new Map([[1, "message"], [2, "assistant"], [3, text]])]]]);
  viewer.readHistory.mockResolvedValue(page("original"));
  Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, value: 2000 });
  const edge = 2000 - window.innerHeight;
  try {
    await import("../packages/federation/relay/browser");
    await vi.advanceTimersByTimeAsync(0);
    content.querySelector("button").click();
    await vi.advanceTimersByTimeAsync(0);
    content.querySelector("button").click();
    await vi.advanceTimersByTimeAsync(0);
    const original = content.firstElementChild;
    expect(original.textContent).toContain("original");
    refresh.focus();
    scroll.mockClear();
    vi.stubGlobal("scrollY", 100);
    changed(true);
    await vi.advanceTimersByTimeAsync(401);
    expect(viewer.readHistory).toHaveBeenCalledOnce();
    expect(document.getElementById("update").hidden).toBe(false);
    // Explicit refresh reinstalls the retired feed.
    document.getElementById("update").click();
    await vi.advanceTimersByTimeAsync(0);
    const current = content.firstElementChild;
    refresh.focus();
    scroll.mockClear();
    const pending = Promise.withResolvers();
    viewer.readHistory.mockReturnValueOnce(pending.promise);
    vi.stubGlobal("scrollY", edge);
    changed(true);
    await vi.advanceTimersByTimeAsync(401);
    expect(viewer.readHistory).toHaveBeenCalledTimes(3);
    vi.stubGlobal("scrollY", 100);
    pending.resolve(page("replacement"));
    await vi.advanceTimersByTimeAsync(0);
    expect(content.firstElementChild).toBe(current);
    expect(document.activeElement).toBe(refresh);
    expect(scroll).not.toHaveBeenCalled();
    expect(document.getElementById("update").hidden).toBe(false);

    document.getElementById("update").click();
    await vi.advanceTimersByTimeAsync(0);
    refresh.focus();
    scroll.mockClear();
    vi.stubGlobal("scrollY", edge);
    viewer.readHistory.mockResolvedValue(page("new tail"));
    changed(true);
    await vi.advanceTimersByTimeAsync(401);
    expect(content.textContent).toContain("new tail");
    expect(document.activeElement).toBe(refresh);
    expect(scroll).toHaveBeenCalledExactlyOnceWith(0, 2000);
  } finally {
    window.dispatchEvent(new Event("pagehide"));
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
