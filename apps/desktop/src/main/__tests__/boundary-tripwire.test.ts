import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BoundaryTripwireError, mainBoundaryTripwire } from "@pwragent/shared/boundary-tripwire";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import {
  FederationAccountingStream,
  pickFederatedAgentEventFields,
} from "../federation/federation-event-stream";
import { sanitizeFederatedRendererImageParts } from "../transcript-images";

describe("main boundary tripwires", () => {
  beforeEach(() => {
    mainBoundaryTripwire.clear();
    mainBoundaryTripwire.setStrict(false);
  });

  afterEach(() => {
    mainBoundaryTripwire.setStrict(false);
    mainBoundaryTripwire.clear();
  });

  it("stays silent on valid federated AgentEvents and stream frames, and catches unclassified runtime keys", () => {
    const stream = new FederationAccountingStream();
    const validEvent: AgentEvent = {
      backend: "codex",
      notification: {
        method: "item/completed",
        params: { threadId: "t-1", item: { id: "i-1", type: "agentMessage", text: "ok" } },
      },
      rendererImageParts: [{ type: "image", url: "pwragent-image://file/a.png" }],
      usagePricingAt: 1_700_000_000_000,
    };

    const encoded = stream.encode(validEvent, { epoch: "ep-1", sequence: 1 });
    const decoded = stream.decode(encoded);
    expect(decoded).toBeDefined();
    expect(mainBoundaryTripwire.snapshot().total).toBe(0);

    // Simulate a future unmodeled field sneaking past TypeScript via cast or peer skew.
    const drifted = {
      ...validEvent,
      unmodeledPreviewHint: "secret-path:/Users/operator/x",
    } as unknown as AgentEvent;
    pickFederatedAgentEventFields(drifted);

    const snap = mainBoundaryTripwire.snapshot();
    expect(snap.countsByKind["federated-agent-event-key-drift"]).toBe(1);
    expect(snap.events[0]).toMatchObject({
      kind: "federated-agent-event-key-drift",
      surface: "main",
      reason: "unclassified-event-key",
      detailCode: "unmodeledPreviewHint",
    });
    expect(JSON.stringify(snap)).not.toContain("secret-path");
  });

  it("records content-free drop counts when sanitizeFederatedRendererImageParts rejects entries", async () => {
    const clean = sanitizeFederatedRendererImageParts(
      [{ type: "image", url: "pwragent-image://file/shot.png", sourceUrl: "/private/shot.png" }],
      "owner_one",
    );
    expect(clean).toHaveLength(1);
    expect(mainBoundaryTripwire.snapshot().total).toBe(0);

    const mixed = sanitizeFederatedRendererImageParts(
      [
        { type: "image", url: "pwragent-image://file/good.png" },
        { type: "image", url: "file:///Users/operator/secret.png" },
        { type: "image", url: "pwragent-image://federation/wrong_peer/pwragent-image%3A%2F%2Ffile%2Fbad.png" },
      ],
      "owner_one",
    );
    expect(mixed).toHaveLength(1);
    const snap = mainBoundaryTripwire.snapshot();
    expect(snap.countsByKind["federated-image-parts-dropped"]).toBe(1);
    expect(snap.events[0]).toMatchObject({
      kind: "federated-image-parts-dropped",
      surface: "main",
      reason: "sanitized-entries-dropped",
      count: 2,
    });
    expect(JSON.stringify(snap)).not.toContain("secret.png");
    expect(JSON.stringify(snap)).not.toContain("wrong_peer");

    await expect(
      mainBoundaryTripwire.withStrict(() =>
        sanitizeFederatedRendererImageParts(
          [{ type: "image", url: "file:///Users/operator/secret.png" }],
          "owner_one",
        ),
      ),
    ).rejects.toBeInstanceOf(BoundaryTripwireError);
  });
});
