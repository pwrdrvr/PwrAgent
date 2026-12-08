import { afterEach, describe, expect, it, vi } from "vitest";
import { loadImageBlob } from "../load-image-blob";

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as Window & { pwragent?: unknown }).pwragent;
});

describe("loadImageBlob", () => {
  it("uses the scoped main-process read for a local transcript image", async () => {
    const bytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const dataBase64 = btoa(String.fromCharCode(...bytes));
    const readTranscriptImage = vi.fn().mockResolvedValue({
      dataBase64,
      mimeType: "image/svg+xml",
    });
    (window as Window & { pwragent?: unknown }).pwragent = { readTranscriptImage };
    const fetchImage = vi.fn();
    vi.stubGlobal("fetch", fetchImage);

    const blob = await loadImageBlob("pwragent-image://file/graph.svg");

    expect(readTranscriptImage).toHaveBeenCalledWith("pwragent-image://file/graph.svg");
    expect(fetchImage).not.toHaveBeenCalled();
    expect(blob.type).toBe("image/svg+xml");
    expect(await blob.text()).toBe('<svg xmlns="http://www.w3.org/2000/svg"/>');
  });

  it("uses the scoped main-process read for a federated transcript image without fetch fallback", async () => {
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const dataBase64 = btoa(String.fromCharCode(...bytes));
    const readTranscriptImage = vi.fn().mockResolvedValue({
      dataBase64,
      mimeType: "image/png",
    });
    (window as Window & { pwragent?: unknown }).pwragent = { readTranscriptImage };
    const fetchImage = vi.fn();
    vi.stubGlobal("fetch", fetchImage);

    const federatedUrl = "pwragent-image://federation/owner_one/pwragent-image%3A%2F%2Ffile%2Fshot.png";
    const blob = await loadImageBlob(federatedUrl);

    expect(readTranscriptImage).toHaveBeenCalledWith(federatedUrl);
    expect(fetchImage).not.toHaveBeenCalled();
    expect(blob.type).toBe("image/png");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  });

  it("routes malformed pwragent-image URLs through readTranscriptImage rather than fetch", async () => {
    const readTranscriptImage = vi.fn().mockRejectedValue(new Error("Invalid transcript image URL"));
    (window as Window & { pwragent?: unknown }).pwragent = { readTranscriptImage };
    const fetchImage = vi.fn();
    vi.stubGlobal("fetch", fetchImage);

    await expect(loadImageBlob("pwragent-image://unknown/secret")).rejects.toThrow("Invalid transcript image URL");
    expect(readTranscriptImage).toHaveBeenCalledWith("pwragent-image://unknown/secret");
    expect(fetchImage).not.toHaveBeenCalled();
  });

  it.each([
    "pwragent-image://file/shot.png",
    "pwragent-image://federation/owner_one/pwragent-image%3A%2F%2Ffile%2Fshot.png",
  ])("rejects immediately without IPC when AbortSignal is already aborted (%s)", async (url) => {
    const readTranscriptImage = vi.fn().mockResolvedValue({
      dataBase64: "AAAA",
      mimeType: "image/png",
    });
    (window as Window & { pwragent?: unknown }).pwragent = { readTranscriptImage };
    const controller = new AbortController();
    controller.abort();

    await expect(loadImageBlob(url, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(readTranscriptImage).not.toHaveBeenCalled();
  });
});
