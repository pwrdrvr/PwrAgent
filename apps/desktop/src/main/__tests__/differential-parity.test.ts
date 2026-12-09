// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractThreadReplayFromReadResult } from "@pwragent/owner-core/codex-app-server/client";
import { mainBoundaryTripwire } from "@pwragent/shared/boundary-tripwire";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  FederationCapability,
  FederationInstanceId,
  FederationProtocolEnvelope,
} from "@pwragent/shared/contracts/federation";
import type {
  AppServerReadThreadResponse,
  AppServerThreadEntry,
  AppServerThreadImagePart,
} from "@pwragent/shared/contracts/normalized-app-server";

const announcer = vi.hoisted(() => ({ setWatched: vi.fn(), observe: vi.fn() }));
vi.mock("../app-server/navigation-query-source", async (importOriginal) => ({
  ...await importOriginal<typeof import("../app-server/navigation-query-source")>(),
  getNavigationDirectorySetAnnouncer: () => announcer,
}));

import { projectThreadDisplayEvent } from "../app-server/thread-display-events";
import { FederationRouter } from "../federation/federation-router";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import {
  decodeFederatedTranscriptImageProtocolRequest,
  materializeTranscriptImageEventForRenderer,
  materializeTranscriptImageUrlsForRenderer,
  shouldMaterializeLiveTranscriptImageEvent,
  TRANSCRIPT_IMAGE_PROTOCOL_SCHEME,
} from "../transcript-images";
import { ThreadMarkdown } from "../../renderer/src/features/thread-detail/ThreadMarkdown";
import { buildLiveToolDetails } from "../../renderer/src/features/thread-detail/live-transcript-activity";
import { rendererBoundaryTripwire } from "../../renderer/src/lib/boundary-tripwire";
import { projectCompletedAssistantMessageEntry } from "../../renderer/src/lib/useThreadSessionState";
import {
  compareParityRecords,
  describeParityBaselineChange,
  type ParityBaseline,
} from "./helpers/differential-parity";

// Valid 1x1 transparent PNG so `readImageDimensions` parses header size 1x1.
const ONE_BY_ONE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const OWNER_ID: FederationInstanceId = "owner_alpha";
const GATEWAY_ID: FederationInstanceId = "gateway_alpha";
const VIEWER_ID: FederationInstanceId = "viewer_alpha";

type RuntimeHarness = Pick<
  DesktopFederationRuntime,
  "setRendererEventSubscriptions" | "setAgentEventPublisher"
> & {
  localInstanceId: string;
  router: FederationRouter;
  gatewayInstanceId?: string;
  visiblePeers: () => unknown[];
  applyEventSubscription: (envelope: FederationProtocolEnvelope, peerId: string) => boolean;
  publishRemoteBackendEvent: (envelope: FederationProtocolEnvelope, peerId: string) => boolean;
  forwardLocalBackendEvent: (event: AgentEvent) => void;
};

const BASE_CAPABILITIES: FederationCapability[] = [
  "gateway_relay",
  "thread_navigation",
  "thread_detail",
  "event_subscriptions",
];

function createRuntime(id: string): RuntimeHarness {
  const instance = new DesktopFederationRuntime() as unknown as RuntimeHarness;
  instance.localInstanceId = id;
  instance.router = new FederationRouter({ localInstanceId: id });
  return instance;
}

function makeConnection(
  peerId: string,
  capabilities: FederationCapability[],
  sendEnvelope: (envelope: FederationProtocolEnvelope) => void,
) {
  return {
    peerId,
    sessionId: `session:${peerId}`,
    capabilities,
    sendEnvelope,
    close: () => undefined,
  };
}

type FederationTopology = "direct-sequenced" | "direct-unsequenced" | "gateway-sequenced";

/**
 * Wires real `DesktopFederationRuntime` instances in-memory (no SQLite, no
 * sockets) for Direct Sequenced, Direct Unsequenced, or Gateway-Relayed delivery.
 */
function deliverThroughFederationRuntime(
  ownerEvents: readonly AgentEvent[],
  topology: FederationTopology,
): AgentEvent[] {
  const viewer = createRuntime(VIEWER_ID);
  const owner = createRuntime(OWNER_ID);
  const delivered: AgentEvent[] = [];

  viewer.setAgentEventPublisher((event) => {
    if (event.notification.method !== "federation/eventStream/changed") {
      delivered.push(event);
    }
  });
  viewer.visiblePeers = () => [
    {
      id: OWNER_ID,
      label: "Owner",
      role: "client",
      status: "connected",
      capabilities: BASE_CAPABILITIES,
    },
  ];

  if (topology === "gateway-sequenced") {
    const gateway = createRuntime(GATEWAY_ID);
    viewer.gatewayInstanceId = GATEWAY_ID;
    owner.gatewayInstanceId = GATEWAY_ID;

    viewer.router.registerConnection(
      makeConnection(GATEWAY_ID, BASE_CAPABILITIES, (envelope) => {
        gateway.applyEventSubscription(envelope, VIEWER_ID);
      }),
    );
    gateway.router.registerConnection(
      makeConnection(VIEWER_ID, BASE_CAPABILITIES, (envelope) => {
        viewer.publishRemoteBackendEvent(
          JSON.parse(JSON.stringify(envelope)) as FederationProtocolEnvelope,
          GATEWAY_ID,
        );
      }),
    );
    gateway.router.registerConnection(
      makeConnection(OWNER_ID, BASE_CAPABILITIES, (envelope) => {
        owner.applyEventSubscription(envelope, GATEWAY_ID);
      }),
    );
    owner.router.registerConnection(
      makeConnection(GATEWAY_ID, BASE_CAPABILITIES, (envelope) => {
        gateway.publishRemoteBackendEvent(
          JSON.parse(JSON.stringify(envelope)) as FederationProtocolEnvelope,
          OWNER_ID,
        );
      }),
    );
  } else {
    viewer.router.registerConnection(
      makeConnection(OWNER_ID, BASE_CAPABILITIES, (envelope) => {
        const maybeUnsequenced =
          topology === "direct-unsequenced" && envelope.kind === "notification"
            ? {
                ...envelope,
                params: {
                  ...(envelope.params as Record<string, unknown>),
                  eventStream: undefined,
                },
              }
            : envelope;
        owner.applyEventSubscription(
          maybeUnsequenced as FederationProtocolEnvelope,
          VIEWER_ID,
        );
      }),
    );
    owner.router.registerConnection(
      makeConnection(VIEWER_ID, BASE_CAPABILITIES, (envelope) => {
        viewer.publishRemoteBackendEvent(
          JSON.parse(JSON.stringify(envelope)) as FederationProtocolEnvelope,
          OWNER_ID,
        );
      }),
    );
  }

  viewer.setRendererEventSubscriptions(1, "thread-view", [
    {
      sourceInstanceId: OWNER_ID,
      eventClasses: ["transcript"],
      threadSelection: { kind: "all" },
    },
  ]);

  for (const event of ownerEvents) {
    owner.forwardLocalBackendEvent(event);
  }
  return delivered;
}

function classifyImageTransport(
  url: string,
  expected:
    | { transport: "local-file" }
    | { transport: "federated"; ownerInstanceId: FederationInstanceId },
): { valid: boolean; canonicalUrl: string } {
  if (expected.transport === "local-file") {
    const valid = url.startsWith(`${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://file/`);
    return { valid, canonicalUrl: valid ? "pwragent-image://<expected>" : url };
  }
  const federated = decodeFederatedTranscriptImageProtocolRequest(url);
  const valid = Boolean(federated && federated.instanceId === expected.ownerInstanceId);
  return { valid, canonicalUrl: valid ? "pwragent-image://<expected>" : url };
}

function normalizeEventForParity(
  event: AgentEvent,
  expected:
    | { transport: "local-file" }
    | { transport: "federated"; ownerInstanceId: FederationInstanceId },
): Record<string, unknown> {
  const {
    federationTarget: _target,
    federationLocalOnly: _localOnly,
    navigationPullRequestKeyAliases: _aliases,
    rendererActivityEntry: _activity,
    ...rest
  } = event;
  return {
    ...rest,
    ...(rest.rendererImageParts
      ? {
          rendererImageParts: rest.rendererImageParts.map((part) => ({
            ...part,
            url: classifyImageTransport(part.url, expected).canonicalUrl,
          })),
        }
      : {}),
  };
}

function renderMarkdownImageParity(
  text: string,
  imageParts: AppServerThreadImagePart[] | undefined,
  expectedTransport:
    | { transport: "local-file" }
    | { transport: "federated"; ownerInstanceId: FederationInstanceId },
) {
  const { container, unmount } = render(
    createElement(ThreadMarkdown, {
      text,
      imageParts,
    }),
  );
  const imgs = [...container.querySelectorAll("img")];
  const literals = [...container.querySelectorAll(".thread-markdown__image-literal")];
  const firstImg = imgs[0];
  const tileButton = container.querySelector<HTMLButtonElement>("button");
  const transportCheck = firstImg
    ? classifyImageTransport(firstImg.getAttribute("src") ?? "", expectedTransport)
    : undefined;
  const summary = {
    imgCount: imgs.length,
    imageLiteralCount: literals.length,
    renderedAlt: firstImg?.getAttribute("alt") ?? null,
    transportValid: transportCheck?.valid ?? false,
    hasReservedIntrinsicSize: Boolean(firstImg?.style.containIntrinsicSize),
    hasTileButton: Boolean(tileButton),
  };
  unmount();
  return summary;
}

function summarizeEntryImages(entry: AppServerThreadEntry | undefined) {
  if (!entry) {
    return { present: false, images: [] as Array<Record<string, unknown>> };
  }
  const rawImages: AppServerThreadImagePart[] =
    entry.type === "message"
      ? (entry.parts ?? []).filter((part): part is AppServerThreadImagePart => part.type === "image")
      : entry.type === "activity"
        ? entry.details.flatMap((detail) => detail.images ?? [])
        : [];
  return {
    present: true,
    entryType: entry.type,
    images: rawImages.map((image) => ({
      isLocalProtocol: image.url.startsWith(`${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://file/`),
      hasDimensions: image.width !== undefined && image.height !== undefined,
      width: image.width,
      height: image.height,
      hasAlt: Boolean(image.alt),
    })),
  };
}

const tempDirs: string[] = [];

async function createTempImageFixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-parity-")));
  tempDirs.push(root);
  const cacheRoot = path.join(root, "cache");
  const imagePath = path.join(root, "diagram.png");
  await writeFile(imagePath, ONE_BY_ONE_PNG);
  return {
    root,
    cacheRoot,
    imagePath,
    imageFileUrl: pathToFileURL(imagePath).toString(),
  };
}

afterEach(async () => {
  cleanup();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("differential parity: Axis 1 (Local Viewer vs. Federated Viewer)", () => {
  const topologies: FederationTopology[] = [
    "direct-sequenced",
    "direct-unsequenced",
    "gateway-sequenced",
  ];

  beforeEach(() => {
    mainBoundaryTripwire.clear();
    rendererBoundaryTripwire.clear();
  });

  afterEach(() => {
    mainBoundaryTripwire.clear();
    rendererBoundaryTripwire.clear();
  });

  it.each(topologies)(
    "preserves 0-diff vertical parity from owner main into jsdom <ThreadMarkdown> over %s",
    async (topology) => {
      await mainBoundaryTripwire.withStrict(() =>
        rendererBoundaryTripwire.withStrict(async () => {
          const fixture = await createTempImageFixture();
          const markdownText = `Preview:\n\n![Captured shot](${fixture.imageFileUrl})`;
          const materializedEvent = await materializeTranscriptImageEventForRenderer(
            {
              backend: "codex",
              notification: {
                method: "item/completed",
                params: {
                  threadId: "thread-1",
                  turnId: "turn-1",
                  item: { id: "msg-1", type: "agentMessage", text: markdownText },
                },
              },
            },
            { resolveRoot: () => fixture.cacheRoot },
            { approvedLocalImageRoots: [fixture.root] },
          );
          const usageEvent: AgentEvent = {
            backend: "codex",
            usagePricingAt: 1_770_000_000_123,
            notification: {
              method: "thread/tokenUsage/updated",
              params: {
                threadId: "thread-1",
                turnId: "turn-1",
                tokenUsage: {
                  last: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
                },
              },
            },
          };

          const localMessage = projectThreadDisplayEvent(materializedEvent);
          const localUsage = projectThreadDisplayEvent(usageEvent);
          const [federatedMessage, federatedUsage] = deliverThroughFederationRuntime(
            [materializedEvent, usageEvent],
            topology,
          );

          const localDom = renderMarkdownImageParity(markdownText, localMessage.rendererImageParts, {
            transport: "local-file",
          });
          const federatedDom = renderMarkdownImageParity(
            markdownText,
            federatedMessage!.rendererImageParts,
            { transport: "federated", ownerInstanceId: OWNER_ID },
          );

          const diffs = [
            ...compareParityRecords({
              scenario: `message:${topology}`,
              leftLabel: "local",
              rightLabel: "federated",
              left: {
                payload: normalizeEventForParity(localMessage, { transport: "local-file" }),
                values: localDom,
              },
              right: {
                payload: normalizeEventForParity(federatedMessage!, {
                  transport: "federated",
                  ownerInstanceId: OWNER_ID,
                }),
                values: federatedDom,
              },
            }),
            ...compareParityRecords({
              scenario: `usage:${topology}`,
              leftLabel: "local",
              rightLabel: "federated",
              left: {
                payload: normalizeEventForParity(localUsage, { transport: "local-file" }),
                values: { usagePricingAt: localUsage.usagePricingAt },
              },
              right: {
                payload: normalizeEventForParity(federatedUsage!, {
                  transport: "federated",
                  ownerInstanceId: OWNER_ID,
                }),
                values: { usagePricingAt: federatedUsage!.usagePricingAt },
              },
            }),
          ];

          expect(localDom.imgCount).toBe(1);
          expect(localDom.imageLiteralCount).toBe(0);
          expect(diffs).toEqual([]);
          expect(mainBoundaryTripwire.snapshot().total).toBe(0);
          expect(rendererBoundaryTripwire.snapshot().total).toBe(0);
        }),
      );
    },
  );

  it("reports actionable shape, DOM, and baseline diffs when a hop drops rendererImageParts or usagePricingAt", async () => {
    const fixture = await createTempImageFixture();
    const markdownText = `Preview:\n\n![Captured shot](${fixture.imageFileUrl})`;
    const materializedEvent = await materializeTranscriptImageEventForRenderer(
      {
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-2",
            turnId: "turn-2",
            item: { id: "msg-2", type: "agentMessage", text: markdownText },
          },
        },
      },
      { resolveRoot: () => fixture.cacheRoot },
      { approvedLocalImageRoots: [fixture.root] },
    );
    const localMessage = projectThreadDisplayEvent(materializedEvent);
    const [federatedMessage] = deliverThroughFederationRuntime(
      [materializedEvent],
      "direct-sequenced",
    );
    const { rendererImageParts: _dropped, ...preFixFederatedMessage } = federatedMessage!;

    const localDom = renderMarkdownImageParity(markdownText, localMessage.rendererImageParts, {
      transport: "local-file",
    });
    const degradedDom = renderMarkdownImageParity(
      markdownText,
      (preFixFederatedMessage as AgentEvent).rendererImageParts,
      { transport: "federated", ownerInstanceId: OWNER_ID },
    );
    const diffs = compareParityRecords({
      scenario: "message:direct-sequenced",
      leftLabel: "local",
      rightLabel: "federated",
      left: {
        payload: normalizeEventForParity(localMessage, { transport: "local-file" }),
        values: localDom,
      },
      right: {
        payload: normalizeEventForParity(preFixFederatedMessage as AgentEvent, {
          transport: "federated",
          ownerInstanceId: OWNER_ID,
        }),
        values: degradedDom,
      },
    });

    expect(diffs).toContain(
      "[message:direct-sequenced] shape $.rendererImageParts: local array, federated missing",
    );
    expect(diffs).toContain("[message:direct-sequenced] value imgCount: local 1, federated 0");
    expect(diffs).toContain(
      "[message:direct-sequenced] value imageLiteralCount: local 0, federated 1",
    );

    const baseline: ParityBaseline = { differences: [] };
    const message = describeParityBaselineChange(
      "Local vs. Federated parity",
      baseline,
      { differences: diffs },
      "UPDATE_PARITY_BASELINE=1 ...",
    );
    expect(message).toContain("new difference:");
    expect(message).toContain("rendererImageParts");
  });

  it("sanitizes peer-supplied userMessage.content image URLs on real DesktopFederationRuntime ingress", () => {
    const ownerLocalUrl = `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://file/${encodeURIComponent("file:///tmp/owner-shot.png")}`;
    const otherPeerUrl =
      `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://federation/other-peer/${encodeURIComponent(ownerLocalUrl)}`;
    const spoofedEvent: AgentEvent = {
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: "thread-spoof",
          turnId: "turn-spoof",
          item: {
            id: "user-msg-1",
            type: "userMessage",
            content: [
              { type: "text", text: "See screenshot" },
              { type: "image", url: otherPeerUrl },
              { type: "image", url: ` ${ownerLocalUrl}` },
              { type: "image_url", image_url: "file:///etc/passwd" },
              { type: "image", url: ownerLocalUrl },
            ],
          },
        },
      } as AgentEvent["notification"],
    };

    const [received] = deliverThroughFederationRuntime([spoofedEvent], "direct-sequenced");
    expect(received).toBeDefined();
    const item = (received!.notification.params as { item: { content: Array<Record<string, unknown>> } }).item;
    expect(item.content).toEqual([
      { type: "text", text: "See screenshot" },
      {
        type: "image",
        url: `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://federation/${encodeURIComponent(OWNER_ID)}/${encodeURIComponent(ownerLocalUrl)}`,
      },
    ]);
  });
});

describe("differential parity: Axis 2 (Live Event Stream vs. Hydrated readThread)", () => {
  type LiveVsHydratedCase = {
    name: string;
    threadId: string;
    turnId: string;
    makeRawItem: (fixture: { imagePath: string; imageFileUrl: string }) => Record<string, unknown>;
    kind: "assistantMessage" | "toolActivity";
    expectDimensions?: boolean;
  };

  const cases: LiveVsHydratedCase[] = [
    {
      name: "agentMessage with Markdown local image",
      threadId: "t-live-1",
      turnId: "turn-1",
      kind: "assistantMessage",
      makeRawItem: ({ imageFileUrl }) => ({
        id: "msg-md-1",
        type: "agentMessage",
        text: `See ![Chart](${imageFileUrl})`,
      }),
    },
    {
      name: "image-only agentMessage without text field",
      threadId: "t-live-2",
      turnId: "turn-2",
      kind: "assistantMessage",
      makeRawItem: () => ({
        id: "msg-img-only-1",
        type: "agentMessage",
        content: [
          {
            type: "image",
            url: `data:image/png;base64,${ONE_BY_ONE_PNG.toString("base64")}`,
            alt: "Only image",
          },
        ],
      }),
    },
    {
      name: "Codex imageView item",
      threadId: "t-live-3",
      turnId: "turn-3",
      kind: "toolActivity",
      makeRawItem: ({ imagePath }) => ({
        id: "view-1",
        type: "imageView",
        path: imagePath,
      }),
    },
    {
      name: "Codex imageGeneration item with savedPath",
      threadId: "t-live-4",
      turnId: "turn-4",
      kind: "toolActivity",
      makeRawItem: ({ imagePath }) => ({
        id: "img-gen-1",
        type: "imageGeneration",
        status: "completed",
        savedPath: imagePath,
        revisedPrompt: "Blue circle",
      }),
    },
    {
      name: "Codex mcpToolCall item with inline base64 image and server name",
      threadId: "t-live-5",
      turnId: "turn-5",
      kind: "toolActivity",
      makeRawItem: () => ({
        id: "mcp-img-1",
        type: "mcpToolCall",
        server: "browser",
        tool: "screenshot",
        status: "completed",
        result: {
          content: [
            {
              type: "image",
              mimeType: "image/png",
              data: ONE_BY_ONE_PNG.toString("base64"),
            },
          ],
        },
      }),
    },
    {
      name: "Codex mcpToolCall item with inline base64 image without server name",
      threadId: "t-live-6",
      turnId: "turn-6",
      kind: "toolActivity",
      makeRawItem: () => ({
        id: "mcp-img-2",
        type: "mcpToolCall",
        tool: "screenshot",
        status: "completed",
        result: {
          content: [
            {
              type: "image",
              mimeType: "image/png",
              data: ONE_BY_ONE_PNG.toString("base64"),
            },
          ],
        },
      }),
    },
    {
      name: "Codex mcpToolCall item with JSON-wrapped CallToolResult inline image",
      threadId: "t-live-7",
      turnId: "turn-7",
      kind: "toolActivity",
      makeRawItem: () => ({
        id: "mcp-img-json-1",
        type: "mcpToolCall",
        server: "browser",
        tool: "capture",
        status: "completed",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                content: [
                  {
                    type: "image",
                    mimeType: "image/png",
                    data: ONE_BY_ONE_PNG.toString("base64"),
                  },
                ],
              }),
            },
          ],
        },
      }),
    },
    {
      name: "Codex dynamicToolCall item with inputImage data URL",
      threadId: "t-live-8",
      turnId: "turn-8",
      kind: "toolActivity",
      makeRawItem: () => ({
        id: "dyn-img-1",
        type: "dynamicToolCall",
        tool: "render_chart",
        status: "completed",
        contentItems: [
          {
            type: "inputImage",
            imageUrl: `data:image/png;base64,${ONE_BY_ONE_PNG.toString("base64")}`,
          },
        ],
      }),
    },
    {
      name: "Codex dynamic_tool_call item with snake_case input_image file URL",
      threadId: "t-live-9",
      turnId: "turn-9",
      kind: "toolActivity",
      expectDimensions: false,
      makeRawItem: ({ imageFileUrl }) => ({
        id: "dyn-img-file-1",
        type: "dynamic_tool_call",
        tool_name: "render_chart",
        status: "completed",
        content_items: [
          {
            type: "input_image",
            image_url: imageFileUrl,
          },
        ],
      }),
    },
    {
      name: "Codex dynamicToolCall item with absolute path inputImage",
      threadId: "t-live-10",
      turnId: "turn-10",
      kind: "toolActivity",
      expectDimensions: false,
      makeRawItem: ({ imagePath }) => ({
        id: "dyn-img-path-1",
        type: "dynamicToolCall",
        tool: "render_chart",
        status: "completed",
        contentItems: [
          {
            type: "inputImage",
            imageUrl: imagePath,
          },
        ],
      }),
    },
  ];

  function projectLiveEntry(
    testCase: LiveVsHydratedCase,
    event: AgentEvent,
  ): AppServerThreadEntry | undefined {
    if (event.notification.method !== "item/completed") return undefined;
    if (testCase.kind === "assistantMessage") {
      return projectCompletedAssistantMessageEntry({
        itemParams: event.notification.params,
        rendererImageParts: event.rendererImageParts,
        turn: { id: testCase.turnId, status: "completed" },
      });
    }
    const item = event.notification.params.item as Record<string, unknown>;
    const details = buildLiveToolDetails(item, event.rendererImageParts, "item/completed");
    return {
      type: "activity",
      id: String(item.id),
      summary: details[0]?.label ?? "Activity",
      status: "completed",
      details,
    };
  }

  it.each(cases)(
    "matches hydrated readThread with 0 diffs for live $name through production gate, replay normalizer, and projection",
    async (testCase) => {
      await mainBoundaryTripwire.withStrict(async () => {
        const fixture = await createTempImageFixture();
        const deps = { resolveRoot: () => fixture.cacheRoot };
        const options = { approvedLocalImageRoots: [fixture.root] };

        const rawItem = testCase.makeRawItem(fixture);
        const rawEvent: AgentEvent = {
          backend: "codex",
          notification: {
            method: "item/completed",
            params: {
              threadId: testCase.threadId,
              turnId: testCase.turnId,
              item: rawItem as { id: string; type: string },
            },
          },
        };

        // Hydrated path: run the real Codex `thread/read` replay normalizer on the exact
        // same raw item, then materialize transcript images for the renderer.
        const replayResponse: AppServerReadThreadResponse = {
          backend: "codex",
          threadId: testCase.threadId,
          fetchedAt: 0,
          replay: extractThreadReplayFromReadResult(
            {
              thread: {
                id: testCase.threadId,
                turns: [{ id: testCase.turnId, status: "completed", items: [rawItem] }],
              },
            },
            { threadId: testCase.threadId },
          ),
        };
        const hydrated = await materializeTranscriptImageUrlsForRenderer(
          replayResponse,
          deps,
          options,
        );

        // Live path: must pass through production `shouldMaterializeLiveTranscriptImageEvent`
        // gate before calling `materializeTranscriptImageEventForRenderer`.
        expect(shouldMaterializeLiveTranscriptImageEvent(rawEvent)).toBe(true);
        const liveEvent = shouldMaterializeLiveTranscriptImageEvent(rawEvent)
          ? await materializeTranscriptImageEventForRenderer(rawEvent, deps, options)
          : rawEvent;

        const liveSummary = summarizeEntryImages(projectLiveEntry(testCase, liveEvent));
        const hydratedSummary = summarizeEntryImages(hydrated.replay.entries[0]);

        expect(
          compareParityRecords({
            scenario: `live-vs-hydrated:${testCase.name}`,
            leftLabel: "live",
            rightLabel: "hydrated",
            left: { payload: liveSummary, values: liveSummary },
            right: { payload: hydratedSummary, values: hydratedSummary },
          }),
        ).toEqual([]);
        expect(liveSummary.present).toBe(true);
        expect(liveSummary.images).toHaveLength(1);
        expect(liveSummary.images[0]!.isLocalProtocol).toBe(true);
        expect(liveSummary.images[0]!.hasDimensions).toBe(testCase.expectDimensions ?? true);

        // Guardrail: skipping live materialization must produce a non-empty diff.
        const unmaterializedLive = summarizeEntryImages(projectLiveEntry(testCase, rawEvent));
        const regressionDiffs = compareParityRecords({
          scenario: `unmaterialized:${testCase.name}`,
          leftLabel: "live",
          rightLabel: "hydrated",
          left: { payload: unmaterializedLive, values: unmaterializedLive },
          right: { payload: hydratedSummary, values: hydratedSummary },
        });
        expect(regressionDiffs.length).toBeGreaterThan(0);
      });
    },
  );
});
