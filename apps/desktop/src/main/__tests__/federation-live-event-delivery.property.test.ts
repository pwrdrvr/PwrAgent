import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  FederationCapability,
  FederationInstanceId,
  FederationProtocolEnvelope,
} from "@pwragent/shared/contracts/federation";
import type {
  AppServerBackendKind,
  AppServerThreadImagePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  AGENT_EVENT_FEDERATION_POLICY,
  FederationAccountingStream,
  pickFederatedAgentEventFields,
} from "../federation/federation-event-stream";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { FederationRouter } from "../federation/federation-router";
import type { FederationGatewayConnection } from "../federation/federation-transport";
import {
  decodeFederatedTranscriptImageProtocolRequest,
  materializeTranscriptImageEventForRenderer,
  shouldMaterializeLiveTranscriptImageEvent,
  toFederatedTranscriptImageProtocolUrl,
  toTranscriptImageProtocolUrl,
  type TranscriptImageMaterializerDependencies,
} from "../transcript-images";

vi.mock("../acp/acp-instance-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/acp-instance-discovery")>()),
  discoverLocalAcpAgentRecords: vi.fn(async () => []),
}));

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tAAAAABJRU5ErkJggg==";
const ONE_PIXEL_PNG = Buffer.from(ONE_PIXEL_PNG_BASE64, "base64");
const CACHE_ROOT = path.resolve(path.sep, "virtual-cache");
const OWNER_ID: FederationInstanceId = "owner_one";
const VIEWER_ID: FederationInstanceId = "viewer_one";
const GATEWAY_ID: FederationInstanceId = "gateway_one";

let fixtureDir = "";
let fixtureWorktree = "";
let fixtureImagePath = "";

type RuntimeHarness = {
  localInstanceId?: FederationInstanceId;
  gatewayInstanceId?: FederationInstanceId;
  router?: FederationRouter;
  localEventStream: { flush: () => void };
  remoteThreadSummaryCache?: { invalidate: (instanceId?: string) => void };
  setAgentEventPublisher: (publisher: (event: AgentEvent, ownerFlushed?: boolean) => void) => void;
  setRendererEventSubscriptions: (
    webContentsId: number,
    consumerId: "remote-window" | "star-map" | "thread-view",
    subscriptions: readonly {
      sourceInstanceId: FederationInstanceId;
      eventClasses: readonly ("transcript" | "navigation" | "pending_requests")[];
      threadSelection: { kind: "all" } | { kind: "threads"; threads: { backend: AppServerBackendKind; threadId: string }[] };
    }[],
  ) => void;
  applyEventSubscription: (envelope: FederationProtocolEnvelope, sourcePeerId: FederationInstanceId) => boolean;
  forwardLocalBackendEvent: (event: AgentEvent) => void;
  publishRemoteBackendEvent: (envelope: FederationProtocolEnvelope, sourcePeerId: FederationInstanceId) => boolean;
};

type LiveScenarioKind =
  | "markdown-agent-message"
  | "content-only-agent-message"
  | "codex-image-view"
  | "codex-image-generation-saved-path"
  | "codex-image-generation-unsafe-saved-path"
  | "codex-image-generation-result"
  | "mcp-pwrsnap-tool"
  | "acp-command-images"
  | "user-message-image"
  | "token-usage-pricing"
  | "turn-completed-review"
  | "error-notice-context";

type RunStep = {
  kind: LiveScenarioKind;
  backend: AppServerBackendKind;
  duplicate: boolean;
  withLocalOnlyAliases: boolean;
  federationLocalOnly: boolean;
  dropBefore: boolean;
  pricingAt: number;
};

function createConnection(params: {
  peerId: FederationInstanceId;
  capabilities: FederationCapability[];
  sendEnvelope: (envelope: FederationProtocolEnvelope) => void;
}): FederationGatewayConnection {
  return {
    peerId: params.peerId,
    sessionId: `session:${params.peerId}`,
    capabilities: params.capabilities,
    sendEnvelope: params.sendEnvelope,
    close: () => undefined,
  };
}

function createInMemoryImageDeps(files: Map<string, Buffer>, pwrSnapMedia: Map<string, Buffer>) {
  const deps: Partial<TranscriptImageMaterializerDependencies> = {
    resolveRoot: ({ backend, threadId }) => path.join(CACHE_ROOT, encodeURIComponent(backend), threadId),
    resolveSiblingRoots: async () => [],
    mkdir: async () => undefined,
    writeFile: async (filePath, bytes) => {
      files.set(path.resolve(filePath), Buffer.from(bytes));
    },
    retainLocalImage: async () => undefined,
    readPwrSnapMedia: async ({ uri }) => {
      const bytes = pwrSnapMedia.get(uri);
      if (!bytes) return { ok: false, reason: "failed" };
      return { ok: true, dataBase64: bytes.toString("base64"), mimeType: "image/png" };
    },
    readImageDimensions: async () => ({ width: 1, height: 1 }),
  };
  return deps;
}

function createFederationHarness(params: { viaGateway: boolean; sequenced: boolean }) {
  const capabilities: FederationCapability[] = [
    "gateway_relay",
    "thread_navigation",
    "navigation_snapshot_deltas",
    "thread_detail",
    "pending_request_control",
    "event_subscriptions",
  ];
  const viewer = new DesktopFederationRuntime() as unknown as RuntimeHarness;
  const owner = new DesktopFederationRuntime() as unknown as RuntimeHarness;
  const gateway = new DesktopFederationRuntime() as unknown as RuntimeHarness;
  for (const [runtime, id] of [[viewer, VIEWER_ID], [owner, OWNER_ID], [gateway, GATEWAY_ID]] as const) {
    runtime.localInstanceId = id;
    runtime.router = new FederationRouter({ localInstanceId: id });
  }
  viewer.remoteThreadSummaryCache = { invalidate: vi.fn() };
  viewer.gatewayInstanceId = params.viaGateway ? GATEWAY_ID : undefined;
  owner.gatewayInstanceId = params.viaGateway ? GATEWAY_ID : undefined;

  const published: AgentEvent[] = [];
  const sentFrames: FederationProtocolEnvelope[] = [];
  let dropNextBackendEvent = false;
  viewer.setAgentEventPublisher((event) => published.push(event));

  viewer.router!.registerConnection(createConnection({
    peerId: params.viaGateway ? GATEWAY_ID : OWNER_ID,
    capabilities,
    sendEnvelope: (envelope) => {
      const wire = JSON.parse(JSON.stringify(envelope)) as FederationProtocolEnvelope;
      // Simulate an older viewer that subscribes without `eventStream`, exercising
      // `unsequencedFederationEventPayload` on the owner and the unsequenced
      // branch of `publishRemoteBackendEvent` on the viewer.
      if (
        !params.sequenced
        && wire.kind === "notification"
        && wire.method === "federation.eventSubscription"
        && wire.params
        && typeof wire.params === "object"
      ) {
        delete (wire.params as Record<string, unknown>).eventStream;
      }
      if (params.viaGateway) gateway.applyEventSubscription(wire, VIEWER_ID);
      else owner.applyEventSubscription(wire, VIEWER_ID);
    },
  }));
  owner.router!.registerConnection(createConnection({
    peerId: params.viaGateway ? GATEWAY_ID : VIEWER_ID,
    capabilities,
    sendEnvelope: (envelope) => {
      sentFrames.push(envelope);
      if (dropNextBackendEvent && envelope.kind === "notification" && envelope.method === "backend.event") {
        dropNextBackendEvent = false;
        return;
      }
      const wire = JSON.parse(JSON.stringify(envelope)) as FederationProtocolEnvelope;
      if (params.viaGateway) gateway.publishRemoteBackendEvent(wire, OWNER_ID);
      else viewer.publishRemoteBackendEvent(wire, OWNER_ID);
    },
  }));
  gateway.router!.registerConnection(createConnection({
    peerId: OWNER_ID,
    capabilities,
    sendEnvelope: (envelope) => {
      const wire = JSON.parse(JSON.stringify(envelope)) as FederationProtocolEnvelope;
      owner.applyEventSubscription(wire, GATEWAY_ID);
    },
  }));
  gateway.router!.registerConnection(createConnection({
    peerId: VIEWER_ID,
    capabilities,
    sendEnvelope: (envelope) => {
      const wire = JSON.parse(JSON.stringify(envelope)) as FederationProtocolEnvelope;
      viewer.publishRemoteBackendEvent(wire, GATEWAY_ID);
    },
  }));

  viewer.setRendererEventSubscriptions(7, "thread-view", [{
    sourceInstanceId: OWNER_ID,
    eventClasses: ["transcript", "pending_requests", "navigation"],
    threadSelection: { kind: "all" },
  }]);

  return {
    owner,
    viewer,
    gateway,
    published,
    sentFrames,
    dropNextEvent: () => {
      dropNextBackendEvent = true;
    },
  };
}

function assertFederatedImageBytesMatch(
  image: AppServerThreadImagePart,
  files: Map<string, Buffer>,
  expectedBytes: Buffer,
): void {
  expect(image.url.startsWith(`pwragent-image://federation/${OWNER_ID}/`)).toBe(true);
  expect(image.url.startsWith("pwragent-image://file/")).toBe(false);
  expect(image.url.startsWith("file://")).toBe(false);
  const decoded = decodeFederatedTranscriptImageProtocolRequest(image.url);
  expect(decoded).toBeDefined();
  expect(decoded?.instanceId).toBe(OWNER_ID);
  expect(decoded!.url.startsWith("pwragent-image://file/")).toBe(true);
  const ownerFilePath = fileURLToPath(decodeURIComponent(decoded!.url.slice("pwragent-image://file/".length)));
  expect(files.get(path.resolve(ownerFilePath))).toEqual(expectedBytes);
}

async function runLiveFederationSequence(params: {
  viaGateway: boolean;
  sequenced: boolean;
  steps: readonly RunStep[];
}): Promise<void> {
  const files = new Map<string, Buffer>();
  const pwrSnapMedia = new Map<string, Buffer>();
  const imageDeps = createInMemoryImageDeps(files, pwrSnapMedia);
  const harness = createFederationHarness({
    viaGateway: params.viaGateway,
    sequenced: params.sequenced,
  });

  let counter = 0;
  for (const step of params.steps) {
    counter += 1;
    const threadId = `thread-${step.backend}`;
    const turnId = `turn-${counter}`;
    const itemId = `item-${counter}`;
    const effectiveBackend: AppServerBackendKind =
      step.kind === "codex-image-view"
      || step.kind === "codex-image-generation-saved-path"
      || step.kind === "codex-image-generation-unsafe-saved-path"
      || step.kind === "codex-image-generation-result"
        ? "codex"
        : step.backend;
    const localOnly = {
      ...(step.withLocalOnlyAliases ? { navigationPullRequestKeyAliases: [`owner/repo#${counter}`] } : {}),
      ...(step.federationLocalOnly ? { federationLocalOnly: true as const } : {}),
    };
    const imageFilePath = fixtureImagePath;
    const pwrSnapUri = `pwrsnap://session-1/media/shot-${counter}.png`;
    let expectsRendererImages = false;
    let expectsEmptyRendererImages = false;
    let expectsUserImageUrl: string | undefined;
    let emitDeltaBefore = false;
    let rawEvent: AgentEvent;

    switch (step.kind) {
      case "markdown-agent-message": {
        files.set(imageFilePath, ONE_PIXEL_PNG);
        expectsRendererImages = true;
        emitDeltaBefore = true;
        rawEvent = {
          backend: effectiveBackend,
          ...localOnly,
          notification: {
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: itemId,
                type: "agentMessage",
                text: `Preview ready:\n\n![Preview ${counter}](${imageFilePath})`,
              },
            },
          },
        };
        break;
      }
      case "content-only-agent-message": {
        expectsRendererImages = true;
        rawEvent = {
          backend: effectiveBackend,
          ...localOnly,
          notification: {
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: itemId,
                type: "agentMessage",
                content: [
                  { type: "image", url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`, alt: `Attachment ${counter}` },
                ],
              },
            },
          },
        } as AgentEvent;
        break;
      }
      case "codex-image-view": {
        files.set(imageFilePath, ONE_PIXEL_PNG);
        expectsRendererImages = true;
        rawEvent = {
          backend: "codex",
          ...localOnly,
          notification: {
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: { id: itemId, type: "imageView", path: imageFilePath },
            },
          },
        };
        break;
      }
      case "codex-image-generation-saved-path": {
        files.set(imageFilePath, ONE_PIXEL_PNG);
        expectsRendererImages = true;
        rawEvent = {
          backend: "codex",
          ...localOnly,
          notification: {
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: itemId,
                type: "imageGeneration",
                status: "completed",
                savedPath: imageFilePath,
                revisedPrompt: `Generated scene ${counter}`,
              },
            },
          },
        } as AgentEvent;
        break;
      }
      case "codex-image-generation-unsafe-saved-path": {
        expectsEmptyRendererImages = true;
        rawEvent = {
          backend: "codex",
          ...localOnly,
          notification: {
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: itemId,
                type: "imageGeneration",
                status: "completed",
                savedPath: path.join(fixtureDir, "outside-approved-root.png"),
                revisedPrompt: `Blocked scene ${counter}`,
              },
            },
          },
        } as AgentEvent;
        break;
      }
      case "codex-image-generation-result": {
        expectsRendererImages = true;
        rawEvent = {
          backend: "codex",
          ...localOnly,
          notification: {
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: itemId,
                type: "imageGeneration",
                status: "completed",
                result: ONE_PIXEL_PNG_BASE64,
                revisedPrompt: `Inline scene ${counter}`,
              },
            },
          },
        } as AgentEvent;
        break;
      }
      case "mcp-pwrsnap-tool": {
        pwrSnapMedia.set(pwrSnapUri, ONE_PIXEL_PNG);
        expectsRendererImages = true;
        rawEvent = {
          backend: effectiveBackend,
          ...localOnly,
          notification: {
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: itemId,
                type: "mcpToolCall",
                server: "pwrsnap",
                tool: "capture",
                status: "completed",
                result: {
                  content: [
                    { type: "resource_link", uri: pwrSnapUri, mimeType: "image/png", name: `snap-${counter}.png` },
                  ],
                },
              },
            },
          },
        } as AgentEvent;
        break;
      }
      case "acp-command-images": {
        expectsRendererImages = true;
        rawEvent = {
          backend: effectiveBackend,
          ...localOnly,
          notification: {
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: itemId,
                type: "commandExecution",
                command: "screenshot",
                status: "completed",
                images: [
                  { type: "image", url: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`, alt: `Tool shot ${counter}` },
                ],
              },
            },
          },
        } as AgentEvent;
        break;
      }
      case "user-message-image": {
        const userAssetPath = path.join(CACHE_ROOT, encodeURIComponent(effectiveBackend), threadId, `user-${counter}.png`);
        files.set(userAssetPath, ONE_PIXEL_PNG);
        expectsUserImageUrl = toTranscriptImageProtocolUrl(pathToFileURL(userAssetPath).toString());
        rawEvent = {
          backend: effectiveBackend,
          ...localOnly,
          notification: {
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                id: itemId,
                type: "userMessage",
                content: [
                  { type: "text", text: `Look at image ${counter}` },
                  { type: "image", url: expectsUserImageUrl },
                ],
              },
            },
          },
        } as AgentEvent;
        break;
      }
      case "token-usage-pricing": {
        rawEvent = {
          backend: effectiveBackend,
          usagePricingAt: step.pricingAt,
          ...localOnly,
          notification: {
            method: "thread/tokenUsage/updated",
            params: {
              threadId,
              turnId,
              tokenUsage: {
                total: { inputTokens: counter * 100, outputTokens: counter * 25, totalTokens: counter * 125 },
                last: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
              },
            },
          },
        } as AgentEvent;
        break;
      }
      case "turn-completed-review": {
        rawEvent = {
          backend: effectiveBackend,
          relatedReviewTurnId: `review-${counter}`,
          navigationDirectoryScope: { version: 1, directoryKeys: [`directory:${fixtureWorktree}`] },
          ...localOnly,
          notification: {
            method: "turn/completed",
            params: {
              threadId,
              turnId,
              turn: { id: turnId, status: "completed", output: [] },
            },
          },
        };
        break;
      }
      case "error-notice-context": {
        rawEvent = {
          backend: effectiveBackend,
          errorNoticeContext: {
            backend: effectiveBackend,
            threadId,
            title: `Owner thread ${counter}`,
            taskMonitor: counter % 2 === 0,
          },
          ...localOnly,
          notification: {
            method: "error",
            params: {
              threadId,
              turnId,
              willRetry: true,
              error: { message: `Temporary failure ${counter}` },
            },
          },
        };
        break;
      }
    }

    const materialized = shouldMaterializeLiveTranscriptImageEvent(rawEvent)
      ? await materializeTranscriptImageEventForRenderer(rawEvent, imageDeps, {
          approvedLocalImageRoots: [fixtureWorktree],
          includeTemporaryImageRoots: true,
        })
      : rawEvent;

    if (expectsRendererImages) {
      expect(materialized.rendererImageParts?.length ?? 0).toBeGreaterThan(0);
    } else if (expectsEmptyRendererImages) {
      expect(materialized.rendererImageParts).toEqual([]);
    }

    if (step.dropBefore && params.sequenced && !step.federationLocalOnly) {
      // Drop one frame and follow it with a gap-triggering frame so the viewer
      // re-subscribes and establishes a fresh epoch before this step's event.
      harness.dropNextEvent();
      harness.owner.forwardLocalBackendEvent({
        backend: effectiveBackend,
        notification: {
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId: `${itemId}-lost`, delta: "dropped" },
        },
      });
      harness.owner.localEventStream.flush();
      harness.owner.forwardLocalBackendEvent({
        backend: effectiveBackend,
        notification: {
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId: `${itemId}-gap`, delta: "gap" },
        },
      });
      harness.owner.localEventStream.flush();
    }

    if (emitDeltaBefore && !step.federationLocalOnly) {
      harness.owner.forwardLocalBackendEvent({
        backend: effectiveBackend,
        notification: {
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId, delta: "Preview ready:\n\n" },
        },
      });
    }

    // Emit an earlier baseline on the same thread before the step's update.
    if (step.kind === "token-usage-pricing" && !step.federationLocalOnly) {
      harness.owner.forwardLocalBackendEvent({
        backend: effectiveBackend,
        usagePricingAt: step.pricingAt - 5_000,
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId,
            turnId,
            tokenUsage: {
              total: { inputTokens: counter * 50, outputTokens: counter * 10, totalTokens: counter * 60 },
              last: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
            },
          },
        },
      } as AgentEvent);
      harness.owner.localEventStream.flush();
    }

    const countBefore = harness.published.length;
    const framesBefore = harness.sentFrames.length;
    harness.owner.forwardLocalBackendEvent(materialized);
    harness.owner.localEventStream.flush();

    if (step.federationLocalOnly) {
      // federationLocalOnly events must never be broadcast to remote peers.
      expect(harness.published.length).toBe(countBefore);
      continue;
    }

    const delivered = harness.published
      .slice(countBefore)
      .filter((event) => event.notification.method === materialized.notification.method);
    expect(delivered).toHaveLength(1);
    const received = delivered[0]!;

    expect(received.backend).toBe(materialized.backend);
    expect(received.federationTarget).toEqual({ scope: "remote", instanceId: OWNER_ID });
    expect(received.navigationPullRequestKeyAliases).toBeUndefined();
    expect(received.federationLocalOnly).toBeUndefined();

    // Every federable AgentEvent metadata field must survive across both
    // direct and gateway-relayed, sequenced and unsequenced transports.
    expect(received.relatedReviewTurnId).toEqual(materialized.relatedReviewTurnId);
    expect(received.navigationDirectoryScope).toEqual(materialized.navigationDirectoryScope);
    expect(received.errorNoticeContext).toEqual(materialized.errorNoticeContext);
    expect(received.usagePricingAt).toEqual(materialized.usagePricingAt);

    if (expectsRendererImages) {
      expect(received.rendererImageParts).toHaveLength(materialized.rendererImageParts!.length);
      for (const image of received.rendererImageParts ?? []) {
        assertFederatedImageBytesMatch(image, files, ONE_PIXEL_PNG);
      }
    } else if (expectsEmptyRendererImages) {
      expect(received.rendererImageParts).toEqual([]);
    } else {
      expect(received.rendererImageParts).toBeUndefined();
    }

    if (expectsUserImageUrl) {
      const receivedItem = (received.notification.params as { item?: { content?: Array<{ type: string; url?: string }> } }).item;
      const imagePart = receivedItem?.content?.find((part) => part.type === "image");
      expect(imagePart?.url).toBeDefined();
      assertFederatedImageBytesMatch({ type: "image", url: imagePart!.url! }, files, ONE_PIXEL_PNG);
    }

    if (step.duplicate && params.sequenced) {
      const lastFrame = harness.sentFrames
        .slice(framesBefore)
        .find((frame) => frame.kind === "notification" && frame.method === "backend.event");
      if (lastFrame) {
        const beforeDup = harness.published.length;
        harness.viewer.publishRemoteBackendEvent(
          JSON.parse(JSON.stringify(lastFrame)) as FederationProtocolEnvelope,
          params.viaGateway ? GATEWAY_ID : OWNER_ID,
        );
        expect(harness.published.length).toBe(beforeDup);
      }
    }
  }
}

const BACKENDS = ["codex", "claude", "acp:antigravity", "acp:grok"] as const;
const SCENARIO_KINDS: readonly LiveScenarioKind[] = [
  "markdown-agent-message",
  "content-only-agent-message",
  "codex-image-view",
  "codex-image-generation-saved-path",
  "codex-image-generation-unsafe-saved-path",
  "codex-image-generation-result",
  "mcp-pwrsnap-tool",
  "acp-command-images",
  "user-message-image",
  "token-usage-pricing",
  "turn-completed-review",
  "error-notice-context",
];

const stepArbitrary: fc.Arbitrary<RunStep> = fc.record({
  kind: fc.constantFrom(...SCENARIO_KINDS),
  backend: fc.constantFrom(...BACKENDS),
  duplicate: fc.boolean(),
  withLocalOnlyAliases: fc.boolean(),
  federationLocalOnly: fc.boolean(),
  dropBefore: fc.boolean(),
  pricingAt: fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 }),
});

describe("federation live event and image delivery properties", () => {
  beforeAll(async () => {
    fixtureDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-fed-live-images-"));
    fixtureWorktree = path.join(fixtureDir, "worktree");
    await mkdir(fixtureWorktree, { recursive: true });
    fixtureImagePath = path.join(fixtureWorktree, "shot.png");
    await writeFile(fixtureImagePath, ONE_PIXEL_PNG);
  });

  afterAll(async () => {
    if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
  });

  it("copies every federated AgentEvent policy key and strips every local-only key", () => {
    const sampleEvent: AgentEvent = {
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: OWNER_ID },
      notification: { method: "thread/status/changed", params: { threadId: "t-1", status: { type: "idle" } } },
      relatedReviewTurnId: "review-1",
      navigationDirectoryScope: { version: 1, directoryKeys: ["directory:/tmp"] },
      navigationPullRequestKeyAliases: ["owner/repo#1"],
      federationLocalOnly: true,
      errorNoticeContext: { backend: "codex", threadId: "t-1", title: "Thread" },
      rendererActivityEntry: {
        type: "activity",
        id: "activity-1",
        summary: "Diff",
        status: "completed",
        details: [],
      },
      usagePricingAt: 0,
      rendererImageParts: [{ type: "image", url: "pwragent-image://federation/owner_one/x" }],
    };
    const picked = pickFederatedAgentEventFields(sampleEvent);
    for (const [key, policy] of Object.entries(AGENT_EVENT_FEDERATION_POLICY)) {
      if (policy === "federated") {
        expect(picked).toHaveProperty(key, sampleEvent[key as keyof AgentEvent]);
      } else {
        expect(picked).not.toHaveProperty(key);
      }
    }
  });

  it("preserves all federable AgentEvent fields and round-trips live images across transports", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          viaGateway: fc.boolean(),
          sequenced: fc.boolean(),
          steps: fc.array(stepArbitrary, { minLength: 1, maxLength: 6 }),
        }),
        async (scenario) => {
          await runLiveFederationSequence(scenario);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 12) },
    );
  });

  // Shrunk counterexamples pinned from model-based bug hunt.
  it.each([
    { viaGateway: false, sequenced: false },
    { viaGateway: false, sequenced: true },
    { viaGateway: true, sequenced: true },
  ])(
    "pinned: preserves live Markdown rendererImageParts through publishRemoteBackendEvent (gateway=$viaGateway sequenced=$sequenced)",
    async ({ viaGateway, sequenced }) => {
      await runLiveFederationSequence({
        viaGateway,
        sequenced,
        steps: [{
          kind: "markdown-agent-message",
          backend: "claude",
          duplicate: false,
          withLocalOnlyAliases: false,
          federationLocalOnly: false,
          dropBefore: false,
          pricingAt: 1_700_000_000_000,
        }],
      });
    },
  );

  it.each([false, true])(
    "pinned: preserves usagePricingAt across sequenced and unsequenced Federation transports (sequenced=%s)",
    async (sequenced) => {
      await runLiveFederationSequence({
        viaGateway: true,
        sequenced,
        steps: [{
          kind: "token-usage-pricing",
          backend: "codex",
          duplicate: false,
          withLocalOnlyAliases: false,
          federationLocalOnly: false,
          dropBefore: false,
          pricingAt: 1_750_000_000_000,
        }],
      });
    },
  );

  it("preserves federable AgentEvent metadata across FederationAccountingStream accountingPatch frames", () => {
    const encoder = new FederationAccountingStream();
    const decoder = new FederationAccountingStream();
    const baselineLines = Array.from({ length: 12 }, (_, index) => ({
      id: `line-${index}`,
      label: `Turn ${index} pricing summary with enough text to make delta patches smaller than full snapshots`,
      costUsd: index * 0.01,
    }));
    const first: AgentEvent = {
      backend: "codex",
      usagePricingAt: 1_750_000_000_000,
      navigationDirectoryScope: { version: 1, directoryKeys: ["directory:/tmp/proj"] },
      relatedReviewTurnId: "review-1",
      errorNoticeContext: { backend: "codex", threadId: "t-pricing", title: "Pricing thread" },
      notification: {
        method: "thread/pricing/updated",
        params: {
          threadId: "t-pricing",
          pricingHistoryRevision: "rev-1",
          triggeredSpendAlerts: [],
          pricing: { lines: baselineLines, summaries: [] },
        },
      } as unknown as AgentEvent["notification"],
    };
    const second: AgentEvent = {
      ...first,
      usagePricingAt: 1_750_000_060_000,
      notification: {
        method: "thread/pricing/updated",
        params: {
          threadId: "t-pricing",
          pricingHistoryRevision: "rev-2",
          triggeredSpendAlerts: [],
          pricing: { lines: baselineLines, summaries: [] },
        },
      } as unknown as AgentEvent["notification"],
    };

    const frame1 = encoder.encode(first, { epoch: "ep-1", sequence: 1 });
    expect(frame1.accountingPatch).toBeUndefined();
    const decoded1 = decoder.decode(JSON.parse(JSON.stringify(frame1)));
    expect(decoded1?.usagePricingAt).toBe(1_750_000_000_000);

    const frame2 = encoder.encode(second, { epoch: "ep-1", sequence: 2 });
    expect(frame2.accountingPatch).toBeDefined();
    const decoded2 = decoder.decode(JSON.parse(JSON.stringify(frame2)));
    expect(decoded2?.usagePricingAt).toBe(1_750_000_060_000);
    expect(decoded2?.navigationDirectoryScope).toEqual(second.navigationDirectoryScope);
    expect(decoded2?.relatedReviewTurnId).toBe("review-1");
    expect(decoded2?.errorNoticeContext).toEqual(second.errorNoticeContext);
    expect(decoded2?.notification).toEqual(second.notification);
  });

  it("validates and scopes peer-supplied rendererImageParts to sourceInstanceId in publishRemoteBackendEvent", () => {
    const harness = createFederationHarness({ viaGateway: false, sequenced: false });
    const ownerLocalUrl = toTranscriptImageProtocolUrl("file:///tmp/owner-shot.png");
    const samePeerUrl = toFederatedTranscriptImageProtocolUrl(OWNER_ID, ownerLocalUrl);
    const otherPeerUrl = toFederatedTranscriptImageProtocolUrl("other_peer", ownerLocalUrl);

    const deliverRaw = (rendererImageParts: unknown) => {
      const before = harness.published.length;
      harness.viewer.publishRemoteBackendEvent(
        {
          id: `raw-${before}`,
          kind: "notification",
          method: "backend.event",
          protocolVersion: 1,
          sourceInstanceId: OWNER_ID,
          targetInstanceId: VIEWER_ID,
          createdAt: Date.now(),
          params: {
            backend: "claude",
            rendererImageParts,
            notification: {
              method: "item/completed",
              params: {
                threadId: "thread-scope",
                turnId: "turn-1",
                item: { id: `msg-${before}`, type: "agentMessage", text: "Hi" },
              },
            },
          },
        } as unknown as FederationProtocolEnvelope,
        OWNER_ID,
      );
      return harness.published[before];
    };

    // Mixed peer-supplied parts: local URL is scoped to sourceInstanceId,
    // cross-peer/raw file/malformed entries are dropped, valid same-peer survives.
    const mixed = deliverRaw([
      { type: "image", url: ownerLocalUrl, alt: "Unrewritten owner" },
      { type: "image", url: samePeerUrl, alt: "Same peer", width: 100, height: 50 },
      { type: "image", url: otherPeerUrl, alt: "Spoofed peer" },
      { type: "image", url: "file:///etc/passwd", alt: "Raw file" },
      { type: "image", url: "pwragent-image://other/secret", alt: "Unknown host" },
      null,
      { type: "text", text: "not an image" },
      { type: "image", url: "" },
    ]);
    expect(mixed?.rendererImageParts).toEqual([
      { type: "image", url: samePeerUrl, alt: "Unrewritten owner" },
      { type: "image", url: samePeerUrl, alt: "Same peer", width: 100, height: 50 },
    ]);

    // Non-array wire payloads must never crash renderer spreads.
    expect(deliverRaw("not-an-array")?.rendererImageParts).toBeUndefined();
    expect(deliverRaw({ url: samePeerUrl })?.rendererImageParts).toBeUndefined();

    // Explicit empty array survives so blocked imageView/imageGeneration items still suppress fallback file:// URLs.
    expect(deliverRaw([])?.rendererImageParts).toEqual([]);
  });

  it("pinned: materializes live Codex imageGeneration savedPath and blocks unsafe savedPath over Federation", async () => {
    await runLiveFederationSequence({
      viaGateway: false,
      sequenced: true,
      steps: [
        {
          kind: "codex-image-generation-saved-path",
          backend: "codex",
          duplicate: false,
          withLocalOnlyAliases: false,
          federationLocalOnly: false,
          dropBefore: false,
          pricingAt: 1_700_000_000_000,
        },
        {
          kind: "codex-image-generation-unsafe-saved-path",
          backend: "codex",
          duplicate: false,
          withLocalOnlyAliases: false,
          federationLocalOnly: false,
          dropBefore: false,
          pricingAt: 1_700_000_000_000,
        },
      ],
    });
  });

  it("pinned: materializes image-only agentMessage items when text is omitted", async () => {
    await runLiveFederationSequence({
      viaGateway: false,
      sequenced: true,
      steps: [{
        kind: "content-only-agent-message",
        backend: "codex",
        duplicate: false,
        withLocalOnlyAliases: false,
        federationLocalOnly: false,
        dropBefore: false,
        pricingAt: 1_700_000_000_000,
      }],
    });
  });

  it.each([false, true])("proves owner-wide queue continuity only across a fully covered transcript switch (gateway=%s)", viaGateway => {
    const { viewer, owner, published, dropNextEvent } = createFederationHarness({ viaGateway, sequenced: true });
    const select = (threadId: string) => viewer.setRendererEventSubscriptions(7, "thread-view", [{
      sourceInstanceId: OWNER_ID, eventClasses: ["transcript", "navigation"],
      threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId }] },
    }]);
    const acks = () => published.flatMap(({ notification }) =>
      notification.method === "federation/eventStream/changed" ? [notification.params] : []);
    viewer.setRendererEventSubscriptions(8, "remote-window", [{
      sourceInstanceId: OWNER_ID, eventClasses: ["navigation"], threadSelection: { kind: "all" },
    }]);
    select("first");
    const change = () => {
      owner.forwardLocalBackendEvent({ backend: "codex", notification: {
        method: "thread/operatorRequests/changed", params: { reason: "questions", backend: "codex", threadId: "elsewhere" },
      } });
      owner.localEventStream.flush();
    };
    change();
    expect(published.at(-1)?.notification.method).toBe("thread/operatorRequests/changed");
    select("second");
    dropNextEvent();
    change();
    select("third");
    expect(acks().map(ack => ack.fullNavigationContinuous)).toEqual([undefined, true, true, undefined]);
    viewer.setRendererEventSubscriptions(8, "remote-window", []);
    select("fourth");
    expect(acks().length).toBeGreaterThan(4);
    for (const ack of acks().slice(4)) expect(ack.fullNavigationContinuous).toBeUndefined();
  });

  it("enforces epoch length bounds, navigationContinuous, unsequenced plan rejection, cache invalidation, and ownerFlushed on publishRemoteBackendEvent", () => {
    const harness = createFederationHarness({ viaGateway: false, sequenced: true });
    const flushedFlags: Array<{ method: string; ownerFlushed: boolean | undefined }> = [];
    harness.viewer.setAgentEventPublisher((event, ownerFlushed) => {
      harness.published.push(event);
      flushedFlags.push({ method: event.notification.method, ownerFlushed });
    });

    const desiredSubId = (
      harness.viewer as unknown as { desiredEventStreams: Map<string, { id: string }> }
    ).desiredEventStreams.get(OWNER_ID)!.id;

    // Epoch > 128 chars must be ignored; exact 128-char epoch is accepted.
    const countBeforeTooLong = harness.published.length;
    harness.viewer.publishRemoteBackendEvent(
      {
        id: "stream-too-long",
        kind: "notification",
        method: "backend.eventStream",
        sourceInstanceId: OWNER_ID,
        targetInstanceId: VIEWER_ID,
        protocolVersion: 1,
        createdAt: 1,
        params: { subscriptionId: desiredSubId, epoch: "e".repeat(129) },
      } as unknown as FederationProtocolEnvelope,
      OWNER_ID,
    );
    expect(harness.published.length).toBe(countBeforeTooLong);

    const epoch128 = "e".repeat(128);
    harness.viewer.publishRemoteBackendEvent(
      {
        id: "stream-128",
        kind: "notification",
        method: "backend.eventStream",
        sourceInstanceId: OWNER_ID,
        targetInstanceId: VIEWER_ID,
        protocolVersion: 1,
        createdAt: 2,
        params: { subscriptionId: desiredSubId, epoch: epoch128 },
      } as unknown as FederationProtocolEnvelope,
      OWNER_ID,
    );
    const firstChanged = harness.published.at(-1);
    expect(firstChanged?.notification.method).toBe("federation/eventStream/changed");
    expect((firstChanged?.notification.params as { navigationContinuous?: boolean } | undefined)?.navigationContinuous).toBeUndefined();

    // Matching previousNavigationCursor marks the new epoch navigationContinuous: true.
    harness.viewer.publishRemoteBackendEvent(
      {
        id: "stream-continuous",
        kind: "notification",
        method: "backend.eventStream",
        sourceInstanceId: OWNER_ID,
        targetInstanceId: VIEWER_ID,
        protocolVersion: 1,
        createdAt: 3,
        params: {
          subscriptionId: desiredSubId,
          epoch: "epoch-next",
          previousNavigationCursor: { epoch: epoch128, sequence: 0 },
        },
      } as unknown as FederationProtocolEnvelope,
      OWNER_ID,
    );
    const continuousChanged = harness.published.at(-1);
    expect(continuousChanged?.notification.method).toBe("federation/eventStream/changed");
    expect((continuousChanged?.notification.params as { navigationContinuous?: boolean } | undefined)?.navigationContinuous).toBe(true);

    // Unsequenced planRevision / planSplice frames must be dropped.
    const countBeforeUnsequencedPlan = harness.published.length;
    for (const extra of [{ planRevision: 1 }, { planSplice: { base: 0, index: 0, remove: 0 } }]) {
      harness.viewer.publishRemoteBackendEvent(
        {
          id: `unseq-plan-${Object.keys(extra)[0]}`,
          kind: "notification",
          method: "backend.event",
          sourceInstanceId: OWNER_ID,
          targetInstanceId: VIEWER_ID,
          protocolVersion: 1,
          createdAt: 4,
          params: {
            backend: "codex",
            notification: { method: "turn/plan/updated", params: { threadId: "thread-1", turnId: "t1", plan: [] } },
            ...extra,
          },
        } as unknown as FederationProtocolEnvelope,
        OWNER_ID,
      );
    }
    expect(harness.published.length).toBe(countBeforeUnsequencedPlan);

    // ownerFlushed: true passes through ONLY for streaming delta methods; false for non-deltas or omitted.
    harness.viewer.publishRemoteBackendEvent(
      {
        id: "delta-flushed",
        kind: "notification",
        method: "backend.event",
        sourceInstanceId: OWNER_ID,
        targetInstanceId: VIEWER_ID,
        protocolVersion: 1,
        createdAt: 5,
        params: {
          backend: "codex",
          ownerFlushed: true,
          notification: {
            method: "item/agentMessage/delta",
            params: { threadId: "thread-1", turnId: "t1", itemId: "m1", delta: "hi" },
          },
        },
      } as unknown as FederationProtocolEnvelope,
      OWNER_ID,
    );
    expect(flushedFlags.at(-1)).toEqual({ method: "item/agentMessage/delta", ownerFlushed: true });

    harness.viewer.publishRemoteBackendEvent(
      {
        id: "delta-unflushed",
        kind: "notification",
        method: "backend.event",
        sourceInstanceId: OWNER_ID,
        targetInstanceId: VIEWER_ID,
        protocolVersion: 1,
        createdAt: 6,
        params: {
          backend: "codex",
          notification: {
            method: "item/agentMessage/delta",
            params: { threadId: "thread-1", turnId: "t1", itemId: "m1", delta: "lo" },
          },
        },
      } as unknown as FederationProtocolEnvelope,
      OWNER_ID,
    );
    expect(flushedFlags.at(-1)).toEqual({ method: "item/agentMessage/delta", ownerFlushed: false });

    // navigation/invalidated must invalidate remoteThreadSummaryCache and keep ownerFlushed false.
    const invalidateMock = harness.viewer.remoteThreadSummaryCache!.invalidate as ReturnType<typeof vi.fn>;
    invalidateMock.mockClear();
    harness.viewer.publishRemoteBackendEvent(
      {
        id: "nav-inv",
        kind: "notification",
        method: "backend.event",
        sourceInstanceId: OWNER_ID,
        targetInstanceId: VIEWER_ID,
        protocolVersion: 1,
        createdAt: 7,
        params: {
          backend: "codex",
          ownerFlushed: true,
          notification: {
            method: "navigation/invalidated",
            params: { reason: "thread_updated" },
          },
        },
      } as unknown as FederationProtocolEnvelope,
      OWNER_ID,
    );
    expect(flushedFlags.at(-1)).toEqual({ method: "navigation/invalidated", ownerFlushed: false });
    expect(invalidateMock).toHaveBeenCalledTimes(1);
  });
});
