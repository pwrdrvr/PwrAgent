import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BoundaryTripwireError,
  BoundaryTripwireRegistry,
  mainBoundaryTripwire,
} from "@pwragent/shared/boundary-tripwire";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  FederationInstanceId,
  FederationProtocolEnvelope,
} from "@pwragent/shared/contracts/federation";

const announcer = vi.hoisted(() => ({ setWatched: vi.fn(), observe: vi.fn() }));
vi.mock("../app-server/navigation-query-source", async (importOriginal) => ({
  ...await importOriginal<typeof import("../app-server/navigation-query-source")>(),
  getNavigationDirectorySetAnnouncer: () => announcer,
}));

import { FederationRouter } from "../federation/federation-router";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { observeFederatedCompletedItemRendererImageParts } from "../transcript-images";

const OWNER_ID: FederationInstanceId = "owner_alpha";
const VIEWER_ID: FederationInstanceId = "viewer_alpha";

function makeRemoteCompletedEvent(
  item: Record<string, unknown>,
  options: {
    backend?: AgentEvent["backend"];
    rendererImageParts?: AgentEvent["rendererImageParts"];
    local?: boolean;
  } = {},
): AgentEvent {
  return {
    backend: options.backend ?? "codex",
    ...(options.local ? {} : { federationTarget: { scope: "remote" as const, instanceId: OWNER_ID } }),
    notification: {
      method: "item/completed",
      params: {
        threadId: "thread-secret-99",
        turnId: "turn-1",
        item,
      },
    },
    ...(options.rendererImageParts !== undefined
      ? { rendererImageParts: options.rendererImageParts }
      : {}),
  } as AgentEvent;
}

describe("federated missing-renderer-image-parts tripwire", () => {
  afterEach(() => {
    mainBoundaryTripwire.clear();
  });

  it("classifies missing rendererImageParts across item shapes without false positives on plain markdown paths or explicit []", () => {
    const scenarios = [
      {
        name: "codex imageView missing rendererImageParts",
        event: makeRemoteCompletedEvent({ id: "img-1", type: "imageView", path: "/secret/shot.png" }),
        expectedDetail: "image-view",
      },
      {
        name: "codex imageGeneration missing rendererImageParts",
        event: makeRemoteCompletedEvent({ id: "gen-1", type: "imageGeneration", result: "data:image/png;base64,AAAA" }),
        expectedDetail: "image-generation",
      },
      {
        name: "agentMessage with pwragent-image:// in text missing rendererImageParts",
        event: makeRemoteCompletedEvent({
          id: "msg-1",
          type: "agentMessage",
          text: "Here is ![shot](pwragent-image://federation/owner_alpha/pwragent-image%3A%2F%2Ffile%2Fsecret.png)",
        }),
        expectedDetail: "protocol-url",
      },
      {
        name: "agentMessage with reference-style pwragent-image:// destination missing rendererImageParts",
        event: makeRemoteCompletedEvent({
          id: "msg-ref-1",
          type: "agentMessage",
          text: "See ![shot][r1]\n\n[r1]: pwragent-image://federation/owner_alpha/pwragent-image%3A%2F%2Ffile%2Fsecret.png",
        }),
        expectedDetail: "protocol-url",
      },
      {
        name: "agentMessage mentioning pwragent-image:// in plain prose stays silent",
        event: makeRemoteCompletedEvent({
          id: "msg-prose-1",
          type: "agentMessage",
          text: "PwrAgent serves cached images under pwragent-image://file/... and pwragent-image://federation/owner_alpha/...",
        }),
        expectedDetail: undefined,
      },
      {
        name: "agentMessage mentioning pwragent-image:// in inline code stays silent",
        event: makeRemoteCompletedEvent({
          id: "msg-code-1",
          type: "agentMessage",
          text: "Inspect `![shot](pwragent-image://federation/owner_alpha/pwragent-image%3A%2F%2Ffile%2Fsecret.png)` in tests.",
        }),
        expectedDetail: undefined,
      },
      {
        name: "agentMessage mentioning pwragent-image:// in fenced code block stays silent",
        event: makeRemoteCompletedEvent({
          id: "msg-fence-1",
          type: "agentMessage",
          text: "```markdown\n![shot](pwragent-image://federation/owner_alpha/pwragent-image%3A%2F%2Ffile%2Fsecret.png)\n```",
        }),
        expectedDetail: undefined,
      },
      {
        name: "agentMessage with inline data image part missing rendererImageParts",
        event: makeRemoteCompletedEvent({
          id: "msg-2",
          type: "agentMessage",
          text: "Chart",
          content: [{ type: "image", url: "data:image/png;base64,AAAA" }],
        }),
        expectedDetail: "embedded-image",
      },
      {
        name: "mcpToolCall with embedded image result missing rendererImageParts",
        event: makeRemoteCompletedEvent({
          id: "tool-1",
          type: "mcpToolCall",
          tool: "render_chart",
          result: {
            content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
          },
        }),
        expectedDetail: "embedded-image",
      },
      {
        name: "explicit empty rendererImageParts on blocked imageView stays silent",
        event: makeRemoteCompletedEvent(
          { id: "img-2", type: "imageView", path: "/secret/blocked.png" },
          { rendererImageParts: [] },
        ),
        expectedDetail: undefined,
      },
      {
        name: "populated rendererImageParts stays silent",
        event: makeRemoteCompletedEvent(
          { id: "img-3", type: "imageView", path: "/secret/ok.png" },
          {
            rendererImageParts: [{
              type: "image",
              url: "pwragent-image://federation/owner_alpha/pwragent-image%3A%2F%2Ffile%2Fok.png",
            }],
          },
        ),
        expectedDetail: undefined,
      },
      {
        name: "plain markdown referencing unmaterialized local path stays silent",
        event: makeRemoteCompletedEvent({
          id: "msg-3",
          type: "agentMessage",
          text: "See ![missing](/tmp/does-not-exist.png)",
        }),
        expectedDetail: undefined,
      },
      {
        name: "local imageView event without federationTarget stays silent",
        event: makeRemoteCompletedEvent(
          { id: "img-4", type: "imageView", path: "/tmp/local.png" },
          { local: true },
        ),
        expectedDetail: undefined,
      },
    ] as const;

    fc.assert(
      fc.property(fc.constantFrom(...scenarios), (scenario) => {
        const registry = new BoundaryTripwireRegistry();
        observeFederatedCompletedItemRendererImageParts(scenario.event, registry);
        const snap = registry.snapshot();
        if (scenario.expectedDetail) {
          expect(snap.countsByKind["federated-image-parts-dropped"]).toBe(1);
          expect(snap.events[0]).toMatchObject({
            kind: "federated-image-parts-dropped",
            surface: "main",
            reason: "missing-renderer-image-parts",
            detailCode: scenario.expectedDetail,
          });
          expect(JSON.stringify(snap)).not.toContain("secret");
          expect(JSON.stringify(snap)).not.toContain(OWNER_ID);
          expect(JSON.stringify(snap)).not.toContain("thread-secret-99");
        } else {
          expect(snap.total).toBe(0);
        }
      }),
      { numRuns: 30 },
    );
  });

  it("fires mainBoundaryTripwire through DesktopFederationRuntime.publishRemoteBackendEvent when a peer drops rendererImageParts", async () => {
    mainBoundaryTripwire.clear();
    const viewer = new DesktopFederationRuntime() as unknown as Pick<
      DesktopFederationRuntime,
      "setRendererEventSubscriptions" | "setAgentEventPublisher"
    > & {
      localInstanceId: string;
      router: FederationRouter;
      visiblePeers: () => unknown[];
      publishRemoteBackendEvent: (envelope: FederationProtocolEnvelope, peerId: string) => boolean;
    };
    viewer.localInstanceId = VIEWER_ID;
    viewer.router = new FederationRouter({ localInstanceId: VIEWER_ID });
    viewer.setAgentEventPublisher(() => undefined);
    viewer.visiblePeers = () => [
      {
        id: OWNER_ID,
        label: "Owner",
        role: "client",
        status: "connected",
        capabilities: ["thread_detail", "event_subscriptions"],
      },
    ];
    viewer.setRendererEventSubscriptions(1, "thread-view", [
      {
        sourceInstanceId: OWNER_ID,
        eventClasses: ["transcript"],
        threadSelection: { kind: "all" },
      },
    ]);

    const envelope = {
      id: "env-missing-images-1",
      kind: "notification",
      method: "backend.event",
      sourceInstanceId: OWNER_ID,
      targetInstanceId: VIEWER_ID,
      params: {
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-secret-remote",
            turnId: "turn-1",
            item: {
              id: "img-view-1",
              type: "imageView",
              path: "/Users/owner/private/diagram.png",
            },
          },
        },
      },
    } as unknown as FederationProtocolEnvelope;

    await expect(
      mainBoundaryTripwire.withStrict(() => {
        viewer.publishRemoteBackendEvent(envelope, OWNER_ID);
      }),
    ).rejects.toBeInstanceOf(BoundaryTripwireError);

    const snap = mainBoundaryTripwire.snapshot();
    expect(snap.countsByKind["federated-image-parts-dropped"]).toBe(1);
    expect(snap.events[0]).toMatchObject({
      kind: "federated-image-parts-dropped",
      surface: "main",
      reason: "missing-renderer-image-parts",
      detailCode: "image-view",
    });
    expect(JSON.stringify(snap)).not.toContain("private/diagram.png");
    expect(JSON.stringify(snap)).not.toContain(OWNER_ID);
  });

  it("catches missing rendererImageParts on federated dynamicToolCall and commandExecution items after sanitization rewrites protocol URLs", async () => {
    const createViewer = () => {
      const viewer = new DesktopFederationRuntime() as unknown as Pick<
        DesktopFederationRuntime,
        "setRendererEventSubscriptions" | "setAgentEventPublisher"
      > & {
        localInstanceId: string;
        router: FederationRouter;
        visiblePeers: () => unknown[];
        publishRemoteBackendEvent: (envelope: FederationProtocolEnvelope, peerId: string) => boolean;
      };
      viewer.localInstanceId = VIEWER_ID;
      viewer.router = new FederationRouter({ localInstanceId: VIEWER_ID });
      viewer.setAgentEventPublisher(() => undefined);
      viewer.visiblePeers = () => [
        {
          id: OWNER_ID,
          label: "Owner",
          role: "client",
          status: "connected",
          capabilities: ["thread_detail", "event_subscriptions"],
        },
      ];
      viewer.setRendererEventSubscriptions(1, "thread-view", [
        {
          sourceInstanceId: OWNER_ID,
          eventClasses: ["transcript"],
          threadSelection: { kind: "all" },
        },
      ]);
      return viewer;
    };

    const ownerLocalProtocolUrl = `pwragent-image://file/${encodeURIComponent("file:///Users/owner/private/tool-shot.png")}`;

    // 1. dynamicToolCall with inputImage owner-local protocol URL rewritten to federated.
    mainBoundaryTripwire.clear();
    const viewerForDynamic = createViewer();
    const dynamicToolEnvelope = {
      id: "env-dynamic-tool-missing-images",
      kind: "notification",
      method: "backend.event",
      sourceInstanceId: OWNER_ID,
      targetInstanceId: VIEWER_ID,
      params: {
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-secret-dynamic",
            turnId: "turn-1",
            item: {
              id: "dyn-1",
              type: "dynamicToolCall",
              tool: "capture_view",
              contentItems: [
                { type: "inputImage", imageUrl: ownerLocalProtocolUrl },
              ],
            },
          },
        },
      },
    } as unknown as FederationProtocolEnvelope;

    await expect(
      mainBoundaryTripwire.withStrict(() => {
        viewerForDynamic.publishRemoteBackendEvent(dynamicToolEnvelope, OWNER_ID);
      }),
    ).rejects.toBeInstanceOf(BoundaryTripwireError);
    expect(mainBoundaryTripwire.snapshot().events[0]).toMatchObject({
      kind: "federated-image-parts-dropped",
      surface: "main",
      reason: "missing-renderer-image-parts",
      detailCode: "protocol-url",
    });

    // 2. commandExecution with item.images owner-local protocol URL rewritten to federated.
    mainBoundaryTripwire.clear();
    const viewerForCommand = createViewer();
    const commandEnvelope = {
      id: "env-command-missing-images",
      kind: "notification",
      method: "backend.event",
      sourceInstanceId: OWNER_ID,
      targetInstanceId: VIEWER_ID,
      params: {
        backend: "claude",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-secret-cmd",
            turnId: "turn-2",
            item: {
              id: "cmd-1",
              type: "commandExecution",
              images: [
                { type: "image", url: ownerLocalProtocolUrl, alt: "Tool output" },
              ],
            },
          },
        },
      },
    } as unknown as FederationProtocolEnvelope;

    await expect(
      mainBoundaryTripwire.withStrict(() => {
        viewerForCommand.publishRemoteBackendEvent(commandEnvelope, OWNER_ID);
      }),
    ).rejects.toBeInstanceOf(BoundaryTripwireError);
    expect(mainBoundaryTripwire.snapshot().events[0]).toMatchObject({
      kind: "federated-image-parts-dropped",
      surface: "main",
      reason: "missing-renderer-image-parts",
      detailCode: "protocol-url",
    });
  });
});
