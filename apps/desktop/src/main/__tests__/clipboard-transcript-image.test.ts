import { beforeEach, expect, it, vi } from "vitest";
import {
  copyTranscriptImagePreviewOriginal,
  registerClipboardIpcHandlers,
} from "../shell/ipc/clipboard";

const mocks = vi.hoisted(() => ({ write: vi.fn(), isEmpty: vi.fn(() => false) }));

vi.mock("electron", () => ({
  clipboard: { write: mocks.write },
  ClipboardItem: class { constructor(public data: Record<string, Blob>) {} },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeAllListeners: vi.fn(), removeHandler: vi.fn() },
  nativeImage: { createFromBuffer: (bytes: Buffer) => ({ isEmpty: mocks.isEmpty, toPNG: () => bytes }) },
  protocol: {},
  webContents: {},
}));
vi.mock("../log", () => ({ getMainLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }));

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tAAAAABJRU5ErkJggg==",
  "base64",
);
const OWNER_URL = "pwragent-image://file/shot.png";
const ORIGINAL = `pwragent-image://federation/owner/${encodeURIComponent(OWNER_URL)}`;
const resolveFederatedImage = vi.fn();

beforeEach(() => {
  mocks.write.mockReset();
  mocks.isEmpty.mockReturnValue(false);
  resolveFederatedImage.mockReset().mockResolvedValue({ dataBase64: PNG.toString("base64"), mimeType: "image/png" });
  registerClipboardIpcHandlers({ resolveFederatedImage });
});

it("requests the original, not the preview, and puts its bytes on the clipboard", async () => {
  expect(await copyTranscriptImagePreviewOriginal(`${ORIGINAL}?preview=1`)).toBe(true);
  expect(resolveFederatedImage).toHaveBeenCalledExactlyOnceWith({ instanceId: "owner", url: OWNER_URL });
  const item = mocks.write.mock.calls[0]?.[0]?.[0] as { data: Record<string, Blob> };
  expect(Buffer.from(await item.data["image/png"].arrayBuffer())).toEqual(PNG);
});

it("leaves the copy to the caller when the pixels on screen are already the original", async () => {
  expect(await copyTranscriptImagePreviewOriginal(ORIGINAL)).toBe(false);
  expect(resolveFederatedImage).not.toHaveBeenCalled();
  mocks.isEmpty.mockReturnValue(true);
  expect(await copyTranscriptImagePreviewOriginal(`${ORIGINAL}?preview=1`)).toBe(false);
  expect(mocks.write).not.toHaveBeenCalled();
});

it("copies the cached preview when the peer cannot send the original", async () => {
  resolveFederatedImage.mockImplementation(async ({ preview }) => {
    if (!preview) throw new Error("peer offline");
    return { dataBase64: PNG.toString("base64"), mimeType: "image/png" };
  });
  expect(await copyTranscriptImagePreviewOriginal(`${ORIGINAL}?preview=1`)).toBe(true);
  expect(mocks.write).toHaveBeenCalledOnce();
  // With neither, nothing is copied: the transcript may have scrolled since the click.
  mocks.write.mockReset();
  resolveFederatedImage.mockRejectedValue(new Error("peer offline"));
  expect(await copyTranscriptImagePreviewOriginal(`${ORIGINAL}?preview=1`)).toBe(true);
  expect(mocks.write).not.toHaveBeenCalled();
});
