import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoundaryTripwireError } from "@pwragent/shared/boundary-tripwire";
import { ThreadMarkdown } from "../../features/thread-detail/ThreadMarkdown";
import { rendererBoundaryTripwire } from "../boundary-tripwire";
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

  it("records markdown-image-literal-fallback when a materialized image path fails to match or a protocol URL falls back", () => {
    // 1. Unrelated plain remote markdown image with no materialized parts -> 0 tripwires.
    render(<ThreadMarkdown text="![logo](https://example.com/logo.png)" />);
    expect(rendererBoundaryTripwire.snapshot().total).toBe(0);
    cleanup();

    // 2. Properly matched materialized image -> 0 tripwires.
    render(
      <ThreadMarkdown
        text="![diagram](/workspace/diagram.png)"
        imageParts={[
          {
            type: "image",
            url: "pwragent-image://federation/owner_one/pwragent-image%3A%2F%2Ffile%2Fdiagram.png",
            sourceUrl: "/workspace/diagram.png",
          },
        ]}
      />,
    );
    expect(rendererBoundaryTripwire.snapshot().total).toBe(0);
    cleanup();

    // 3. Simulated path normalization mismatch while imageParts were materialized -> fires tripwire.
    render(
      <ThreadMarkdown
        text="![diagram](/workspace/other-path.png)"
        imageParts={[
          {
            type: "image",
            url: "pwragent-image://federation/owner_one/pwragent-image%3A%2F%2Ffile%2Fdiagram.png",
            sourceUrl: "/workspace/diagram.png",
          },
        ]}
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

    // 4. Raw pwragent-image:// URL falling back to literal markdown -> fires tripwire.
    render(<ThreadMarkdown text="![shot](pwragent-image://federation/owner_one/shot.png)" />);
    const snapAfterProtocol = rendererBoundaryTripwire.snapshot();
    expect(snapAfterProtocol.countsByKind["markdown-image-literal-fallback"]).toBe(2);
    expect(snapAfterProtocol.events[1]).toMatchObject({
      kind: "markdown-image-literal-fallback",
      surface: "renderer",
      reason: "protocol-url-unmatched",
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
