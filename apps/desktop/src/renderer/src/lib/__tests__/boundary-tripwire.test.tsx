import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoundaryTripwireError } from "@pwragent/shared/boundary-tripwire";
import { ThreadMarkdown } from "../../features/thread-detail/ThreadMarkdown";
import { TranscriptImageTile } from "../../features/thread-detail/TranscriptImageTile";
import { rendererBoundaryTripwire } from "../boundary-tripwire";
import { copyImage } from "../copy-image";
import { loadImageBlob } from "../load-image-blob";

describe("renderer boundary tripwires", () => {
  beforeEach(() => {
    rendererBoundaryTripwire.clear();
    rendererBoundaryTripwire.setStrict(false);
  });

  afterEach(() => {
    cleanup();
    rendererBoundaryTripwire.setStrict(false);
    rendererBoundaryTripwire.clear();
    vi.unstubAllGlobals();
    delete (window as Window & { pwragent?: unknown }).pwragent;
    delete (navigator as { clipboard?: unknown }).clipboard;
  });

  it("records and throws in strict mode when pwragent-image:// escapes to fetch without readTranscriptImage", async () => {
    const fetchImage = vi.fn().mockRejectedValue(new TypeError("CORS blocked"));
    vi.stubGlobal("fetch", fetchImage);
    const federatedUrl = "pwragent-image://federation/owner_one/pwragent-image%3A%2F%2Ffile%2Fshot.png";

    await expect(loadImageBlob(federatedUrl)).rejects.toThrow("CORS blocked");
    const snap = rendererBoundaryTripwire.snapshot();
    expect(snap.countsByKind["image-protocol-fetch-escape"]).toBe(1);
    expect(snap.events[0]).toMatchObject({
      kind: "image-protocol-fetch-escape",
      surface: "renderer",
      reason: "missing-ipc-bridge",
      detailCode: "federated",
    });
    expect(JSON.stringify(snap)).not.toContain("owner_one");
    expect(JSON.stringify(snap)).not.toContain("shot.png");

    await expect(
      rendererBoundaryTripwire.withStrict(() => loadImageBlob(federatedUrl)),
    ).rejects.toBeInstanceOf(BoundaryTripwireError);
  });

  it("stays silent on normal scoped protocol reads via readTranscriptImage", async () => {
    const readTranscriptImage = vi.fn().mockResolvedValue({
      dataBase64: btoa("png"),
      mimeType: "image/png",
    });
    (window as Window & { pwragent?: unknown }).pwragent = { readTranscriptImage };

    await loadImageBlob("pwragent-image://file/shot.png");
    expect(rendererBoundaryTripwire.snapshot().total).toBe(0);
  });

  it("records markdown-image-literal-fallback via effect without render duplicates or false positives on unmaterialized local paths", () => {
    const materializedPart = {
      type: "image" as const,
      url: "pwragent-image://federation/owner_one/pwragent-image%3A%2F%2Ffile%2Fdiagram.png",
      sourceUrl: "/workspace/diagram.png",
    };

    // 1. Unrelated plain remote markdown image with no materialized parts -> 0 tripwires.
    render(<ThreadMarkdown text="![logo](https://example.com/logo.png)" />);
    expect(rendererBoundaryTripwire.snapshot().total).toBe(0);
    cleanup();

    // 2. Properly matched materialized image -> 0 tripwires.
    render(
      <ThreadMarkdown
        text="![diagram](/workspace/diagram.png)"
        imageParts={[materializedPart]}
      />,
    );
    expect(rendererBoundaryTripwire.snapshot().total).toBe(0);
    cleanup();

    // 3. Message combining a materialized screenshot with a non-image local path and
    //    an unrelated unmaterialized local image path -> 0 false positives.
    render(
      <ThreadMarkdown
        text={"![diagram](/workspace/diagram.png)\n![notes](/workspace/README.md)\n![example](/example/missing.png)"}
        imageParts={[materializedPart]}
      />,
    );
    expect(rendererBoundaryTripwire.snapshot().total).toBe(0);
    cleanup();

    // 4. Genuine path-normalization mismatch colliding with materialized basename ->
    //    fires once even across rerenders (no render-phase duplicates).
    const { rerender } = render(
      <ThreadMarkdown
        text="![diagram](/private/workspace/diagram.png)"
        imageParts={[materializedPart]}
      />,
    );
    rerender(
      <ThreadMarkdown
        text="![diagram](/private/workspace/diagram.png)\nstreaming chunk"
        imageParts={[materializedPart]}
      />,
    );
    const snapAfterMismatch = rendererBoundaryTripwire.snapshot();
    expect(snapAfterMismatch.countsByKind["markdown-image-literal-fallback"]).toBe(1);
    expect(snapAfterMismatch.events[0]).toMatchObject({
      kind: "markdown-image-literal-fallback",
      surface: "renderer",
      reason: "materialized-path-unmatched",
      count: 1,
    });
    expect(JSON.stringify(snapAfterMismatch)).not.toContain("/workspace/");
    cleanup();

    // 5. Raw pwragent-image:// URL falling back to literal markdown -> fires tripwire
    //    (and under StrictMode does not duplicate during pure render phase).
    render(
      <StrictMode>
        <ThreadMarkdown text="![shot](pwragent-image://federation/owner_one/shot.png)" />
      </StrictMode>,
    );
    const snapAfterProtocol = rendererBoundaryTripwire.snapshot();
    expect(snapAfterProtocol.countsByKind["markdown-image-literal-fallback"]).toBeGreaterThanOrEqual(2);
    expect(snapAfterProtocol.events.at(-1)).toMatchObject({
      kind: "markdown-image-literal-fallback",
      surface: "renderer",
      reason: "protocol-url-unmatched",
    });
  });

  it("guards malformed protocol URLs in TranscriptImageTile without rendering an img element or leaking content", () => {
    const validLocalUrl = `pwragent-image://file/${encodeURIComponent("file:///tmp/valid.png")}`;
    render(
      <TranscriptImageTile
        imageNumber={1}
        imagePart={{ type: "image", url: validLocalUrl, alt: "Valid local" }}
      />,
    );
    expect(rendererBoundaryTripwire.snapshot().total).toBe(0);
    cleanup();

    const malformedUrl = "pwragent-image://unknown/owner-secret.png";
    const { container } = render(
      <StrictMode>
        <TranscriptImageTile
          imageNumber={1}
          imagePart={{ type: "image", url: malformedUrl, alt: "Broken protocol" }}
        />
      </StrictMode>,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".transcript-message__image-fallback")).not.toBeNull();
    const snap = rendererBoundaryTripwire.snapshot();
    expect(snap.countsByKind["image-protocol-fetch-escape"]).toBeGreaterThanOrEqual(1);
    expect(snap.events.at(-1)).toMatchObject({
      kind: "image-protocol-fetch-escape",
      surface: "renderer",
      reason: "malformed-protocol-url",
      detailCode: "malformed-protocol",
    });
    expect(JSON.stringify(snap)).not.toContain("owner-secret.png");
    cleanup();

    rendererBoundaryTripwire.clear();
    const malformedFederated = "pwragent-image://federation/peer_secret/not-a-valid-owner-url";
    const { container: fedContainer } = render(
      <TranscriptImageTile
        imageNumber={2}
        imagePart={{ type: "image", url: malformedFederated, alt: "Malformed federated" }}
      />,
    );
    expect(fedContainer.querySelector("img")).toBeNull();
    expect(fedContainer.querySelector(".transcript-message__image-fallback")).not.toBeNull();
    const fedSnap = rendererBoundaryTripwire.snapshot();
    expect(fedSnap.countsByKind["image-protocol-fetch-escape"]).toBe(1);
    expect(fedSnap.events[0]).toMatchObject({
      kind: "image-protocol-fetch-escape",
      surface: "renderer",
      reason: "malformed-protocol-url",
      detailCode: "federated",
    });
    expect(JSON.stringify(fedSnap)).not.toContain("peer_secret");
  });

  it("blocks malformed protocol URLs and raw file:// URLs in copyImage and records malformed protocol URLs in loadImageBlob", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } });
    vi.stubGlobal("ClipboardItem", class { constructor(public data: Record<string, Blob>) {} });
    const readTranscriptImage = vi.fn().mockRejectedValue(new Error("Invalid transcript image URL"));
    (window as Window & { pwragent?: unknown }).pwragent = { readTranscriptImage };
    const fetchImage = vi.fn();
    vi.stubGlobal("fetch", fetchImage);

    // 1. copyImage rejects malformed protocol URLs and raw file:// before IPC/fetch.
    await expect(copyImage("pwragent-image://unknown/secret.png")).rejects.toThrow("Invalid transcript image URL");
    await expect(copyImage("pwragent-image://federation/owner_secret/bad")).rejects.toThrow("Invalid transcript image URL");
    await expect(copyImage("file:///Users/owner/secret.png")).rejects.toThrow("Unsupported transcript image URL");
    expect(readTranscriptImage).not.toHaveBeenCalled();
    expect(fetchImage).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();

    const copySnap = rendererBoundaryTripwire.snapshot();
    expect(copySnap.countsByKind["image-protocol-fetch-escape"]).toBe(3);
    expect(copySnap.events.map((e) => e.detailCode)).toEqual(["malformed-protocol", "federated", "file"]);
    expect(JSON.stringify(copySnap)).not.toContain("secret.png");
    expect(JSON.stringify(copySnap)).not.toContain("owner_secret");

    await expect(
      rendererBoundaryTripwire.withStrict(() => copyImage("file:///Users/owner/secret.png")),
    ).rejects.toBeInstanceOf(BoundaryTripwireError);

    // 2. loadImageBlob records malformed protocol URLs even when readTranscriptImage is present.
    rendererBoundaryTripwire.clear();
    await expect(
      rendererBoundaryTripwire.withStrict(() => loadImageBlob("pwragent-image://unknown/secret.png")),
    ).rejects.toBeInstanceOf(BoundaryTripwireError);
    expect(rendererBoundaryTripwire.snapshot().events[0]).toMatchObject({
      kind: "image-protocol-fetch-escape",
      surface: "renderer",
      reason: "malformed-protocol-url",
      detailCode: "malformed-protocol",
    });
  });

  it("exposes the frozen global diagnostic surface", () => {
    const view = (globalThis as unknown as {
      __pwragentBoundaryTripwires?: { snapshot: () => { total: number }; clear: () => void };
    }).__pwragentBoundaryTripwires;
    expect(view).toBeDefined();
    expect(Object.isFrozen(view)).toBe(true);
    expect(view?.snapshot().total).toBe(0);
  });
});
