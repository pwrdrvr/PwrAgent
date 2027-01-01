import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerNotification,
  AppServerThreadActivityEntry,
  AppServerThreadImagePart,
  AppServerThreadMessage,
  AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import { tailCandidate, selectTail } from "@pwragent/owner-core/history-tail";
import { projectHistoryWindow } from "@pwragent/owner-core/history-window";
import { messageOrigin as messageOriginWireSchema } from "@pwragent/shared/contracts/pwf3-history-entry";
import {
  pickWindowMessageOrigin,
  richSummaryWindowReply,
  validWindowReply,
  WINDOW_MESSAGE_ORIGIN_POLICY,
  type WindowMessageOriginFieldPolicy,
  type WindowRequest,
} from "@pwragent/shared/contracts/pwf3-history-window";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import {
  AGENT_EVENT_FEDERATION_POLICY,
  FederationAccountingStream,
  pickFederatedAgentEventFields,
  type AgentEventFederationPolicy,
} from "../federation/federation-event-stream";
import {
  pickTurnAssistantReplyMessage,
  readThreadForPeer,
  TURN_ASSISTANT_REPLY_MESSAGE_POLICY,
  type FederationOwnerThreadReadRegistry,
  type TurnAssistantReplyMessageFieldPolicy,
} from "../federation/federation-owner-thread-reads";
import {
  projectLocalEventForFederation,
  unsequencedFederationEventPayload,
} from "../federation/federation-runtime";
import {
  FEDERATION_THREAD_READ_REQUEST_POLICY,
  federationReadThreadDedupKey,
  pickRegistryReadThreadRequest,
  pickRemoteReadThreadRequest,
  type FederationThreadReadRequest,
  type FederationThreadReadRequestFieldPolicy,
} from "../federation/federation-thread-read";
import {
  APP_SERVER_THREAD_IMAGE_PART_SANITIZE_POLICY,
  decodeFederatedTranscriptImageProtocolRequest,
  rewriteFederatedTranscriptImageUrlsForRenderer,
  sanitizeFederatedNotificationImageContent,
  sanitizeFederatedRendererImageParts,
  toFederatedTranscriptImageProtocolUrl,
  toTranscriptImageProtocolUrl,
  type AppServerThreadImagePartSanitizePolicy,
} from "../transcript-images";
import {
  schemaCompleteRecord,
  type SchemaArbitrary,
} from "./helpers/schema-arbitrary";

const OWNER_ID = "owner_peer_1";
const arbBackend: fc.Arbitrary<AppServerBackendKind> = fc.constantFrom(
  "codex",
  "claude",
  "acp:antigravity",
);
const arbSafeSegment = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,15}$/);

const IMAGE_PART_SCHEMA_ARBITRARY: SchemaArbitrary<AppServerThreadImagePart> = {
  type: fc.constant("image" as const),
  url: arbSafeSegment.map((name) =>
    toTranscriptImageProtocolUrl(`file:///tmp/pwragent-images/${name}.png`),
  ),
  alt: fc.string({ minLength: 1, maxLength: 32 }),
  sourceUrl: arbSafeSegment.map((name) => `file:///tmp/pwragent-images/${name}.png`),
  width: fc.integer({ min: 1, max: 4096 }),
  height: fc.integer({ min: 1, max: 4096 }),
  unavailableReason: fc.string({ minLength: 1, maxLength: 48 }),
};

const arbLiveImagePart: fc.Arbitrary<AppServerThreadImagePart> =
  schemaCompleteRecord(IMAGE_PART_SCHEMA_ARBITRARY, {
    alwaysPopulate: true,
  });

const arbNotification: fc.Arbitrary<AppServerNotification> = fc.oneof(
  fc.record({
    method: fc.constant("item/completed" as const),
    params: fc.record({
      threadId: arbSafeSegment,
      turnId: arbSafeSegment,
      item: fc.record({
        id: arbSafeSegment,
        type: fc.constant("agentMessage" as const),
        text: fc.string({ minLength: 1, maxLength: 64 }),
      }),
    }),
  }),
  fc.record({
    method: fc.constant("thread/tokenUsage/updated" as const),
    params: fc.record({
      threadId: arbSafeSegment,
      turnId: arbSafeSegment,
      tokenUsage: fc.record({
        last: fc.record({
          inputTokens: fc.integer({ min: 1, max: 50_000 }),
          outputTokens: fc.integer({ min: 1, max: 10_000 }),
          totalTokens: fc.integer({ min: 2, max: 60_000 }),
        }),
      }),
    }),
  }),
) as fc.Arbitrary<AppServerNotification>;

const arbRendererActivityEntry: fc.Arbitrary<AppServerThreadActivityEntry> = fc.record({
  type: fc.constant("activity" as const),
  id: arbSafeSegment,
  summary: fc.string({ minLength: 1, maxLength: 24 }),
  status: fc.constantFrom("completed" as const, "in_progress" as const),
  details: fc.constant([]),
});

const AGENT_EVENT_SCHEMA_ARBITRARY: SchemaArbitrary<AgentEvent> = {
  backend: arbBackend,
  federationTarget: fc.oneof(
    fc.constant({ scope: "local" as const }),
    arbSafeSegment.map((instanceId) => ({
      scope: "remote" as const,
      instanceId,
    })),
  ),
  notification: arbNotification,
  relatedReviewTurnId: arbSafeSegment,
  navigationDirectoryScope: fc.record({
    version: fc.constant(1 as const),
    directoryKeys: fc.array(arbSafeSegment, { minLength: 1, maxLength: 3 }),
  }),
  navigationPullRequestKeyAliases: fc.array(arbSafeSegment, {
    minLength: 1,
    maxLength: 3,
  }),
  federationLocalOnly: fc.constant(true as const),
  errorNoticeContext: fc.record({
    backend: arbBackend,
    threadId: arbSafeSegment,
    title: fc.string({ minLength: 1, maxLength: 32 }),
  }),
  rendererActivityEntry: arbRendererActivityEntry,
  usagePricingAt: fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
  rendererImageParts: fc.array(arbLiveImagePart, { minLength: 1, maxLength: 2 }),
};

const arbFullyPopulatedAgentEvent: fc.Arbitrary<AgentEvent> =
  schemaCompleteRecord(AGENT_EVENT_SCHEMA_ARBITRARY, { alwaysPopulate: true });

const ALL_AGENT_EVENT_KEYS = Object.keys(AGENT_EVENT_FEDERATION_POLICY) as Array<keyof AgentEvent>;
const FEDERATED_KEYS = ALL_AGENT_EVENT_KEYS.filter(
  (key) => AGENT_EVENT_FEDERATION_POLICY[key] === "federated",
);
const NON_FEDERATED_KEYS = ALL_AGENT_EVENT_KEYS.filter(
  (key) =>
    AGENT_EVENT_FEDERATION_POLICY[key] === "local_only"
    || AGENT_EVENT_FEDERATION_POLICY[key] === "viewer_attached",
);

// Compile-time proofs (checked on every `pnpm typecheck`):
type AgentEventWithExtraField = AgentEvent & { hypotheticalNewField?: string };

const _missingPolicyKeyFails = {
  ...AGENT_EVENT_FEDERATION_POLICY,
  // @ts-expect-error Adding a field to AgentEvent fails until classified in the policy table.
} satisfies Record<keyof AgentEventWithExtraField, AgentEventFederationPolicy>;

// @ts-expect-error Adding a field to AgentEvent fails until SchemaArbitrary populates it.
const _missingArbitraryKeyFails: SchemaArbitrary<AgentEventWithExtraField> =
  AGENT_EVENT_SCHEMA_ARBITRARY;

type ImagePartWithExtraField = AppServerThreadImagePart & { hypotheticalBadge?: string };

const _missingImagePartSanitizePolicyFails = {
  ...APP_SERVER_THREAD_IMAGE_PART_SANITIZE_POLICY,
  // @ts-expect-error Adding a field to AppServerThreadImagePart fails until classified in sanitize policy.
} satisfies Record<
  keyof ImagePartWithExtraField,
  AppServerThreadImagePartSanitizePolicy
>;

void _missingPolicyKeyFails;
void _missingArbitraryKeyFails;
void _missingImagePartSanitizePolicyFails;

describe("AgentEvent Federation boundary contracts", () => {
  it("preserves every federated field (including all image part fields through ingress sanitization) and strips every local_only/viewer_attached field across all hops", () => {
    fc.assert(
      fc.property(arbFullyPopulatedAgentEvent, (ownerEvent) => {
        // Test `unsequencedFederationEventPayload` directly on the raw ownerEvent
        // so its own allowlist stripping is not shadowed by `projectLocalEventForFederation`.
        const unsequencedDirect = unsequencedFederationEventPayload(ownerEvent);
        for (const key of NON_FEDERATED_KEYS) {
          expect(unsequencedDirect[key]).toBeUndefined();
        }
        for (const key of FEDERATED_KEYS) {
          expect(unsequencedDirect[key]).toEqual(ownerEvent[key]);
        }

        const projected = projectLocalEventForFederation(ownerEvent, OWNER_ID);
        const unsequenced = unsequencedFederationEventPayload(projected);

        const senderStream = new FederationAccountingStream();
        const receiverStream = new FederationAccountingStream();
        const encoded = senderStream.encode(projected, { epoch: "ep-1", sequence: 1 }, false);
        // Dynamically spoof every non-federated key derived from policy so future
        // `local_only` / `viewer_attached` keys are automatically tested on ingress.
        const wireWithSpoofedLocals: Record<string, unknown> = {
          ...(JSON.parse(JSON.stringify(encoded)) as Record<string, unknown>),
        };
        for (const key of NON_FEDERATED_KEYS) {
          wireWithSpoofedLocals[key] = ownerEvent[key];
        }
        const sequencedDecoded = receiverStream.decode(
          wireWithSpoofedLocals as typeof encoded,
        );
        expect(sequencedDecoded).toBeDefined();

        // Egress never leaks local_only or viewer_attached fields.
        for (const key of NON_FEDERATED_KEYS) {
          expect(projected[key]).toBeUndefined();
          expect(unsequenced[key]).toBeUndefined();
          expect(sequencedDecoded![key]).toBeUndefined();
        }

        // Every federated field survives both unsequenced and sequenced hops,
        // and every AppServerThreadImagePart field survives ingress sanitization.
        for (const hop of [unsequenced, sequencedDecoded!]) {
          expect(hop.backend).toBe(ownerEvent.backend);
          expect(hop.notification).toEqual(ownerEvent.notification);
          for (const key of FEDERATED_KEYS) {
            expect(hop[key]).toBeDefined();
            if (key === "rendererImageParts") {
              const sanitized = sanitizeFederatedRendererImageParts(
                hop.rendererImageParts,
                OWNER_ID,
              );
              expect(sanitized?.length).toBe(ownerEvent.rendererImageParts?.length);
              for (const [index, part] of (sanitized ?? []).entries()) {
                const parsed = decodeFederatedTranscriptImageProtocolRequest(part.url);
                expect(parsed).toEqual({
                  instanceId: OWNER_ID,
                  url: ownerEvent.rendererImageParts![index]!.url,
                });
                expect({ ...part, url: parsed?.url }).toEqual(
                  ownerEvent.rendererImageParts![index],
                );
              }
            } else {
              expect(hop[key]).toEqual(ownerEvent[key]);
            }
          }
        }
      }),
    );
  });

  it("derives pickFederatedAgentEventFields directly from AGENT_EVENT_FEDERATION_POLICY and preserves falsy defined values like 0", () => {
    const sample = fc.sample(arbFullyPopulatedAgentEvent, 1)[0]!;
    const picked = pickFederatedAgentEventFields({
      ...sample,
      usagePricingAt: 0,
      rendererImageParts: [],
    });

    expect(Object.keys(picked).sort()).toEqual([...FEDERATED_KEYS].sort());
    expect(picked.usagePricingAt).toBe(0);
    expect(picked.rendererImageParts).toEqual([]);
    for (const key of NON_FEDERATED_KEYS) {
      expect((picked as Record<string, unknown>)[key]).toBeUndefined();
    }
  });

  it("drops spoofed, cross-peer, whitespace/C0/tab-obfuscated, and file URLs uniformly across all federated image ingress surfaces", () => {
    const localOwnerUrl = toTranscriptImageProtocolUrl("file:///tmp/secret.png");
    const otherPeerUrl =
      `pwragent-image://federation/other-peer/${encodeURIComponent(localOwnerUrl)}`;
    const ownScopedUrl = toFederatedTranscriptImageProtocolUrl(OWNER_ID, localOwnerUrl);
    const unsafeUrls = [
      otherPeerUrl,
      ` ${localOwnerUrl}`,
      `\u0000${localOwnerUrl}`,
      ` ${otherPeerUrl}`,
      `pwr\tagent-image://file/${encodeURIComponent("file:///tmp/secret.png")}`,
      `pwr\r\nagent-image://federation/other-peer/${encodeURIComponent(localOwnerUrl)}`,
      `${localOwnerUrl} `,
      `pwragent-image://unknown/secret`,
      `pwragent-image://federation/${OWNER_ID}/${encodeURIComponent(` ${localOwnerUrl}`)}`,
      "file:///etc/passwd",
      " file:///etc/passwd",
      "FILE:///etc/passwd",
      "fi\tle:///etc/passwd",
    ];
    const unsafeParts = unsafeUrls.map((url) => ({ type: "image" as const, url }));
    const validParts = [
      { type: "image" as const, url: localOwnerUrl, alt: "owner" },
      { type: "image" as const, url: ownScopedUrl, alt: "already-scoped" },
      { type: "image" as const, url: "https://example.test/ok.png", alt: "remote" },
    ];
    const expectedValidUrls = [ownScopedUrl, ownScopedUrl, "https://example.test/ok.png"];

    // 1. Live `event.rendererImageParts` & `readQueuedTurn.imageParts`
    expect(sanitizeFederatedRendererImageParts(unsafeParts, OWNER_ID)).toEqual([]);
    expect(
      sanitizeFederatedRendererImageParts([...unsafeParts, ...validParts], OWNER_ID)?.map((p) => p.url),
    ).toEqual(expectedValidUrls);

    // 2. Hydrated `readThread` & `readTurnAssistantReply` entries, activity details, and messages
    //    (including non-string/null URLs and unexpected extra fields from a hostile peer).
    const malformedParts = [
      { type: "image", url: null } as unknown as AppServerThreadImagePart,
      { type: "image", url: 123 } as unknown as AppServerThreadImagePart,
    ];
    const validPartsWithExtraField = validParts.map((part) => ({
      ...part,
      spoofedExtra: "drop-me",
    })) as unknown as AppServerThreadImagePart[];
    const rewrittenRead = rewriteFederatedTranscriptImageUrlsForRenderer(
      {
        backend: "codex",
        fetchedAt: 1,
        threadId: "thread-sanitized",
        replay: {
          entries: [
            {
              type: "message",
              id: "msg-1",
              role: "assistant",
              text: "Shown",
              parts: [
                { type: "text", text: "Shown" },
                ...malformedParts,
                ...unsafeParts,
                ...validPartsWithExtraField,
              ],
            },
            {
              type: "activity",
              id: "act-1",
              summary: "Tool",
              status: "completed",
              details: [
                {
                  id: "det-1",
                  kind: "command",
                  label: "Tool",
                  images: [...malformedParts, ...unsafeParts, ...validPartsWithExtraField],
                },
              ],
            },
          ],
          messages: [
            {
              id: "msg-1",
              role: "assistant",
              text: "Shown",
              parts: [
                { type: "text", text: "Shown" },
                ...malformedParts,
                ...unsafeParts,
                ...validPartsWithExtraField,
              ],
            },
          ],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      },
      OWNER_ID,
    );
    const entryMsg = rewrittenRead.replay.entries[0]!;
    const entryMsgImages = entryMsg.type === "message"
      ? entryMsg.parts?.filter((p): p is AppServerThreadImagePart => p.type === "image") ?? []
      : [];
    expect(entryMsgImages.map((p) => p.url)).toEqual(expectedValidUrls);
    expect(entryMsgImages.every((p) => !("spoofedExtra" in p))).toBe(true);
    const entryAct = rewrittenRead.replay.entries[1]!;
    const entryActImages = entryAct.type === "activity" ? entryAct.details[0]?.images ?? [] : [];
    expect(entryActImages.map((p) => p.url)).toEqual(expectedValidUrls);
    expect(entryActImages.every((p) => !("spoofedExtra" in p))).toBe(true);
    expect(rewrittenRead.replay.messages[0]?.parts?.filter((p) => p.type === "image").map((p) => p.url))
      .toEqual(expectedValidUrls);

    // 3. Live `item/completed` `userMessage.content` (url + image_url) and `item.images`
    const sanitizedNotif = sanitizeFederatedNotificationImageContent(
      {
        method: "item/completed",
        params: {
          threadId: "thread-sanitized",
          turnId: "turn-1",
          item: {
            id: "item-1",
            type: "userMessage",
            content: [
              { type: "text", text: "Hello" },
              ...unsafeUrls.map((url) => ({ type: "image", url })),
              { type: "image_url", image_url: otherPeerUrl },
              { type: "input_image", image_url: ` ${localOwnerUrl}` },
              { type: "image", url: localOwnerUrl },
              { type: "image_url", image_url: localOwnerUrl },
            ],
            images: [...unsafeParts, ...validParts],
          },
        },
      } as AgentEvent["notification"],
      OWNER_ID,
    );
    const sanitizedItem = (sanitizedNotif.params as { item: { content: Array<Record<string, unknown>>; images: AppServerThreadImagePart[] } }).item;
    expect(sanitizedItem.content).toEqual([
      { type: "text", text: "Hello" },
      { type: "image", url: ownScopedUrl },
      { type: "image_url", image_url: ownScopedUrl },
    ]);
    expect(sanitizedItem.images.map((p) => p.url)).toEqual(expectedValidUrls);
  });
});

const THREAD_READ_REQUEST_SCHEMA_ARBITRARY: SchemaArbitrary<FederationThreadReadRequest> = {
  backend: arbBackend,
  threadId: arbSafeSegment,
  display: fc.record({
    resource: fc.constantFrom("transcript" as const, "accounting" as const, "pricing" as const),
    limit: fc.integer({ min: 1, max: 200 }),
  }),
  countsAsActivity: fc.boolean(),
  allowProviderWake: fc.boolean(),
  readReason: fc.constantFrom("thread-view" as const, "star-map-card" as const),
  knownRevision: arbSafeSegment,
  knownPrefixes: fc.array(
    fc.record({
      count: fc.integer({ min: 1, max: 50 }),
      lastEntryId: arbSafeSegment,
      hash: arbSafeSegment,
    }),
    { minLength: 1, maxLength: 2 },
  ),
  federationTarget: fc.oneof(
    fc.constant({ scope: "local" as const }),
    arbSafeSegment.map((instanceId) => ({
      scope: "remote" as const,
      instanceId,
    })),
  ),
  includeTurns: fc.boolean(),
  before: arbSafeSegment,
  limit: fc.integer({ min: 0, max: 200 }),
  includeAllToolInvocations: fc.boolean(),
  viewOnly: fc.boolean(),
  includeAccounting: fc.boolean(),
  includeEvaluation: fc.constant(true as const),
};

const arbFullyPopulatedThreadReadRequest: fc.Arbitrary<FederationThreadReadRequest> =
  schemaCompleteRecord(THREAD_READ_REQUEST_SCHEMA_ARBITRARY, { alwaysPopulate: true });

const ALL_THREAD_READ_KEYS = Object.keys(
  FEDERATION_THREAD_READ_REQUEST_POLICY,
) as Array<keyof FederationThreadReadRequest>;
const REGISTRY_FORWARD_KEYS = ALL_THREAD_READ_KEYS.filter(
  (key) => FEDERATION_THREAD_READ_REQUEST_POLICY[key] === "forward",
);
const REMOTE_RPC_KEYS = ALL_THREAD_READ_KEYS.filter(
  (key) => FEDERATION_THREAD_READ_REQUEST_POLICY[key] !== "viewer_routing",
);
const VIEWER_ROUTING_KEYS = ALL_THREAD_READ_KEYS.filter(
  (key) => FEDERATION_THREAD_READ_REQUEST_POLICY[key] === "viewer_routing",
);

// Compile-time proofs for FederationThreadReadRequest:
type ThreadReadRequestWithExtraField = FederationThreadReadRequest & {
  hypotheticalNewFlag?: boolean;
};

const _missingThreadReadPolicyFails = {
  ...FEDERATION_THREAD_READ_REQUEST_POLICY,
  // @ts-expect-error Adding a field to FederationThreadReadRequest fails until classified in policy.
} satisfies Record<
  keyof ThreadReadRequestWithExtraField,
  FederationThreadReadRequestFieldPolicy
>;

// @ts-expect-error Adding a field to FederationThreadReadRequest fails until SchemaArbitrary populates it.
const _missingThreadReadArbitraryFails: SchemaArbitrary<ThreadReadRequestWithExtraField> =
  THREAD_READ_REQUEST_SCHEMA_ARBITRARY;

void _missingThreadReadPolicyFails;
void _missingThreadReadArbitraryFails;

describe("FederationThreadReadRequest boundary contracts", () => {
  it("forwards every declared policy field across remote RPC and registry reads, and includes every non-routing field in dedup keys", () => {
    fc.assert(
      fc.property(arbFullyPopulatedThreadReadRequest, (request) => {
        const remote = pickRemoteReadThreadRequest(request);
        const registry = pickRegistryReadThreadRequest(request);

        for (const key of REMOTE_RPC_KEYS) {
          expect((remote as Partial<FederationThreadReadRequest>)[key]).toEqual(request[key]);
        }
        for (const key of VIEWER_ROUTING_KEYS) {
          expect((remote as Record<string, unknown>)[key]).toBeUndefined();
        }

        for (const key of REGISTRY_FORWARD_KEYS) {
          expect((registry as Partial<FederationThreadReadRequest>)[key]).toEqual(request[key]);
        }
        for (const key of ALL_THREAD_READ_KEYS) {
          if (FEDERATION_THREAD_READ_REQUEST_POLICY[key] !== "forward") {
            expect((registry as Record<string, unknown>)[key]).toBeUndefined();
          }
        }

        // Dedup key is invariant to viewer_routing (`federationTarget`)...
        const withOtherTarget: FederationThreadReadRequest = {
          ...request,
          federationTarget: { scope: "remote", instanceId: "other-peer-target" },
        };
        expect(federationReadThreadDedupKey(withOtherTarget)).toBe(
          federationReadThreadDedupKey(request),
        );

        // ...and changes when `countsAsActivity`, `includeAccounting`, or `readReason` changes.
        expect(
          federationReadThreadDedupKey({
            ...request,
            countsAsActivity: !request.countsAsActivity,
          }),
        ).not.toBe(federationReadThreadDedupKey(request));
        expect(
          federationReadThreadDedupKey({
            ...request,
            includeAccounting: !request.includeAccounting,
          }),
        ).not.toBe(federationReadThreadDedupKey(request));
        expect(
          federationReadThreadDedupKey({
            ...request,
            readReason: request.readReason === "thread-view" ? "star-map-card" : "thread-view",
          }),
        ).not.toBe(federationReadThreadDedupKey(request));
      }),
    );
  });

  it("forwards readReason, countsAsActivity, and includeAccounting through readThreadForPeer", async () => {
    const readThread = vi.fn<FederationOwnerThreadReadRegistry["readThread"]>(
      async (req) => ({
        backend: req.backend ?? "codex",
        fetchedAt: 1_700_000_000_000,
        threadId: req.threadId,
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      }),
    );
    const registry: FederationOwnerThreadReadRegistry = {
      readThread,
      readThreadTurnReplay: vi.fn(async () => undefined),
      getThreadTranscriptImageRoots: vi.fn(async () => []),
      getThreadTranscriptRelativeLinkBase: vi.fn(async () => undefined),
    };

    await readThreadForPeer(registry, {
      backend: "codex",
      threadId: "thread-1",
      countsAsActivity: false,
      readReason: "star-map-card",
      includeAccounting: false,
      knownRevision: "rev-1",
      federationTarget: { scope: "remote", instanceId: OWNER_ID },
    });

    expect(readThread).toHaveBeenCalledTimes(1);
    const forwarded = readThread.mock.calls[0]![0];
    expect(forwarded).toMatchObject({
      backend: "codex",
      threadId: "thread-1",
      countsAsActivity: false,
      readReason: "star-map-card",
      includeAccounting: false,
    });
    expect((forwarded as Record<string, unknown>).knownRevision).toBeUndefined();
    expect((forwarded as Record<string, unknown>).federationTarget).toBeUndefined();
  });
});

const THREAD_MESSAGE_SCHEMA_ARBITRARY: SchemaArbitrary<AppServerThreadMessage> = {
  id: arbSafeSegment,
  role: fc.constantFrom("user" as const, "assistant" as const),
  text: fc.string({ minLength: 1, maxLength: 64 }),
  parts: fc.array(arbLiveImagePart, { minLength: 1, maxLength: 2 }),
  delivery: fc.constant("async" as const),
  questions: fc.array(
    fc.record({
      title: fc.string({ minLength: 1, maxLength: 24 }),
      options: fc.constant(null),
    }),
    { minLength: 1, maxLength: 2 },
  ),
  origin: fc.record({
    kind: fc.constant("pwragent" as const),
    instanceId: arbSafeSegment,
  }),
  createdAt: fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
  memoryCitation: fc.record({
    entries: fc.constant([]),
    threadIds: fc.array(arbSafeSegment, { minLength: 1, maxLength: 2 }),
  }),
  startedAtMs: fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
  completedAtMs: fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
};

const arbFullyPopulatedThreadMessage: fc.Arbitrary<AppServerThreadMessage> =
  schemaCompleteRecord(THREAD_MESSAGE_SCHEMA_ARBITRARY, { alwaysPopulate: true });

const ALL_THREAD_MESSAGE_KEYS = Object.keys(
  TURN_ASSISTANT_REPLY_MESSAGE_POLICY,
) as Array<keyof AppServerThreadMessage>;

// Compile-time proofs for AppServerThreadMessage turn-reply projection:
type ThreadMessageWithExtraField = AppServerThreadMessage & {
  hypotheticalAttachment?: string;
};

const _missingTurnReplyPolicyFails = {
  ...TURN_ASSISTANT_REPLY_MESSAGE_POLICY,
  // @ts-expect-error Adding a field to AppServerThreadMessage fails until classified in policy.
} satisfies Record<
  keyof ThreadMessageWithExtraField,
  TurnAssistantReplyMessageFieldPolicy
>;

// @ts-expect-error Adding a field to AppServerThreadMessage fails until SchemaArbitrary populates it.
const _missingTurnReplyArbitraryFails: SchemaArbitrary<ThreadMessageWithExtraField> =
  THREAD_MESSAGE_SCHEMA_ARBITRARY;

void _missingTurnReplyPolicyFails;
void _missingTurnReplyArbitraryFails;

describe("TurnAssistantReplyMessage boundary contract", () => {
  it("projects every included field and omits every omitted field from TURN_ASSISTANT_REPLY_MESSAGE_POLICY", () => {
    fc.assert(
      fc.property(arbFullyPopulatedThreadMessage, (message) => {
        const projected = pickTurnAssistantReplyMessage(message);
        for (const key of ALL_THREAD_MESSAGE_KEYS) {
          if (TURN_ASSISTANT_REPLY_MESSAGE_POLICY[key] === "include") {
            expect(projected[key]).toEqual(message[key]);
          } else {
            expect((projected as Record<string, unknown>)[key]).toBeUndefined();
          }
        }
      }),
    );
  });
});

const arbBaseMessageOriginLeaf: fc.Arbitrary<AppServerThreadMessageOrigin> = fc.record({
  kind: fc.constantFrom("agent" as const, "automation" as const, "messaging" as const, "pwragent" as const, "sub-agent" as const),
  fullAccessCleared: fc.constant(true as const),
  dependencyId: arbSafeSegment,
  systemReason: fc.constantFrom(
    "monitor-job-suggestion" as const,
    "thread-correspondence" as const,
    "app-restart" as const,
    "compaction-recovery" as const,
    "stack-notice" as const,
    "auto-compaction" as const,
    "turn-recovery" as const,
    "thread-handoff" as const,
    "dependency-notice" as const,
  ),
});

const MESSAGE_ORIGIN_SCHEMA_ARBITRARY: SchemaArbitrary<AppServerThreadMessageOrigin> = {
  kind: fc.constantFrom("agent" as const, "automation" as const, "messaging" as const, "pwragent" as const, "sub-agent" as const),
  causalMessagingSource: fc.record({
    ownerId: arbSafeSegment,
    requestId: arbSafeSegment,
    connectionId: arbSafeSegment,
    surfaceSelector: arbSafeSegment,
    instanceId: arbSafeSegment,
  }),
  causalMessagingAmbiguous: fc.boolean(),
  fullAccessCleared: fc.constant(true as const),
  dependencyId: arbSafeSegment,
  stackNotice: fc.record({
    opId: arbSafeSegment,
    kind: fc.constantFrom("restack" as const, "sync" as const, "add_branch" as const, "adopt" as const, "remove" as const, "undo" as const),
    stack: arbSafeSegment,
    by: fc.record({
      threadId: arbSafeSegment,
      actor: fc.constantFrom("agent" as const, "automation" as const, "operator" as const),
    }),
    branch: arbSafeSegment,
    from: fc.oneof(fc.constant(null), arbSafeSegment),
    to: fc.oneof(fc.constant(null), arbSafeSegment),
    parent: arbSafeSegment,
    position: fc.tuple(fc.integer({ min: 1, max: 10 }), fc.integer({ min: 1, max: 10 })),
    changedFiles: fc.array(arbSafeSegment, { minLength: 1, maxLength: 2 }),
    proof: fc.record({
      patchIdsMatch: fc.constant(true as const),
      dropped: fc.array(arbSafeSegment, { minLength: 0, maxLength: 1 }),
    }),
    below: fc.array(
      fc.record({
        branch: arbSafeSegment,
        added: fc.integer({ min: 0, max: 50 }),
        removed: fc.integer({ min: 0, max: 50 }),
        files: fc.array(arbSafeSegment, { minLength: 0, maxLength: 1 }),
      }),
      { minLength: 1, maxLength: 1 },
    ),
    staleReads: fc.array(arbSafeSegment, { minLength: 0, maxLength: 1 }),
    worktree: fc.record({
      followed: fc.constantFrom("reset --keep" as const, "not checked out" as const),
      keptDirty: fc.array(arbSafeSegment, { minLength: 0, maxLength: 1 }),
    }),
    interruptedBy: fc.constant("operator" as const),
    completion: fc.record({
      child: arbSafeSegment,
      provisioningAbandoned: fc.boolean(),
      provisioningIssue: arbSafeSegment,
    }),
    undo: arbSafeSegment,
  }),
  systemReason: fc.constantFrom(
    "monitor-job-suggestion" as const,
    "thread-correspondence" as const,
    "app-restart" as const,
    "compaction-recovery" as const,
    "stack-notice" as const,
    "auto-compaction" as const,
    "turn-recovery" as const,
    "thread-handoff" as const,
    "dependency-notice" as const,
  ),
  correspondenceRevision: fc.integer({ min: 1, max: 100 }),
  operatorApproved: fc.boolean(),
  sourceThread: fc.record({
    messageId: arbSafeSegment,
    turnId: arbSafeSegment,
    rootTurnId: arbSafeSegment,
    backend: arbBackend,
    instanceId: arbSafeSegment,
    instanceLabel: arbSafeSegment,
    celestialIcon: fc.constantFrom("sun" as const, "moon" as const, "ringed-planet" as const),
    threadId: arbSafeSegment,
    title: arbSafeSegment,
  }),
  threadTodo: fc.record({
    id: arbSafeSegment,
    title: arbSafeSegment,
  }),
  messaging: fc.record({
    platform: fc.constantFrom("slack" as const, "discord" as const, "telegram" as const),
    sourceUrl: arbSafeSegment.map((seg) => `https://example.invalid/${seg}`),
    surface: fc.record({
      id: arbSafeSegment,
      kind: fc.constantFrom("dm" as const, "channel" as const, "thread" as const, "topic" as const),
      title: arbSafeSegment,
      parentTitle: arbSafeSegment,
      ancestorTitle: arbSafeSegment,
    }),
    actor: fc.record({
      platformUserId: arbSafeSegment,
      displayName: arbSafeSegment,
      phoneNumber: arbSafeSegment,
      username: arbSafeSegment,
    }),
  }),
  subAgent: fc.record({
    kind: fc.constant("monitor" as const),
    monitorId: arbSafeSegment,
    task: arbSafeSegment,
    outcome: fc.constantFrom("success" as const, "failure" as const, "cancelled" as const),
    summary: arbSafeSegment,
  }),
  reviewAutoFix: fc.record({
    reviewId: arbSafeSegment,
    title: arbSafeSegment,
    findingCount: fc.integer({ min: 1, max: 20 }),
  }),
  deliveredMessages: fc.array(
    fc.record({
      origin: arbBaseMessageOriginLeaf,
      receivedAt: fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
      inputItemCount: fc.integer({ min: 1, max: 5 }),
    }),
    { minLength: 2, maxLength: 2 },
  ),
  prAutomation: fc.record({
    kind: fc.constantFrom("auto-fix" as const, "watch" as const),
    prKey: arbSafeSegment.map((seg) => `owner/repo#${seg}`),
    prNumber: fc.integer({ min: 1, max: 9999 }),
    prTitle: arbSafeSegment,
    failedCheckUrl: arbSafeSegment.map((seg) => `https://github.com/owner/repo/actions/runs/${seg}`),
    headSha: arbSafeSegment,
    eventKinds: fc.array(fc.constantFrom("ci-failure" as const, "merge-conflict" as const), { minLength: 1, maxLength: 2 }),
    outcome: fc.constantFrom("success" as const, "failure" as const, "merged" as const, "closed" as const, "dequeued" as const),
  }),
};

const arbFullyPopulatedMessageOrigin: fc.Arbitrary<AppServerThreadMessageOrigin> =
  schemaCompleteRecord(MESSAGE_ORIGIN_SCHEMA_ARBITRARY, { alwaysPopulate: true });

const ALL_MESSAGE_ORIGIN_KEYS = Object.keys(
  WINDOW_MESSAGE_ORIGIN_POLICY,
) as Array<keyof AppServerThreadMessageOrigin>;

type MessageOriginWithExtraField = AppServerThreadMessageOrigin & {
  hypotheticalOriginField?: string;
};

const _missingWindowOriginPolicyFails = {
  ...WINDOW_MESSAGE_ORIGIN_POLICY,
  // @ts-expect-error Adding a field to AppServerThreadMessageOrigin fails until classified in WINDOW_MESSAGE_ORIGIN_POLICY.
} satisfies Record<keyof MessageOriginWithExtraField, WindowMessageOriginFieldPolicy>;

// @ts-expect-error Adding a field to AppServerThreadMessageOrigin fails until SchemaArbitrary populates it.
const _missingWindowOriginArbitraryFails: SchemaArbitrary<MessageOriginWithExtraField> =
  MESSAGE_ORIGIN_SCHEMA_ARBITRARY;

void _missingWindowOriginPolicyFails;
void _missingWindowOriginArbitraryFails;

describe("PWF3 thread.window messageOrigin boundary contract", () => {
  it("matches the shared pwf3-history-entry messageOrigin wire schema fields exactly", () => {
    const described = messageOriginWireSchema.describe();
    expect(described.kind).toBe("recursive");
    if (described.kind !== "recursive" || described.type.kind !== "record") {
      throw new Error("Expected recursive record descriptor for messageOrigin");
    }
    const wireFields = described.type.fields.map((field) => field.name).sort();
    const policyForwarded = ALL_MESSAGE_ORIGIN_KEYS
      .filter((key) => WINDOW_MESSAGE_ORIGIN_POLICY[key] === "forward")
      .sort();
    expect(wireFields).toEqual(policyForwarded);
  });

  it("preserves every forwarded AppServerThreadMessageOrigin field across tail, window projection, and wire round-trip while stripping local-only fields", () => {
    const signal = new AbortController().signal;
    const windowReq: WindowRequest = {
      thread: { threadId: "t-origin", backend: "acp:antigravity" },
      screen: "wide",
      summaries: true,
      messageOrigins: true,
    };
    fc.assert(
      fc.property(arbFullyPopulatedMessageOrigin, (rawOrigin) => {
        const origin = JSON.parse(JSON.stringify(rawOrigin)) as AppServerThreadMessageOrigin;
        const candidate = tailCandidate({
          type: "message",
          id: "u-1",
          role: "user",
          text: "Injected message",
          origin,
          turn: { id: "turn-1", status: "completed" },
        });
        const tail = selectTail(
          { backend: "acp:antigravity", threadId: "t-origin", items: 8, bytes: 32 * 1024, signal },
          { source: "replay", length: 1, at: () => candidate, before: () => undefined },
        );
        expect(tail.kind).toBe("page");
        if (tail.kind !== "page") return;
        const reply = projectHistoryWindow(
          windowReq,
          { entries: tail.entries },
          { snapshot: { epoch: 1n, seq: 1n }, working: false },
        );
        const wire = encodeValue(richSummaryWindowReply, reply);
        const decoded = decodeValue(richSummaryWindowReply, wire);
        expect(validWindowReply(windowReq, decoded)).toBe(true);
        const decodedItem = decoded.entries[0];
        expect(decodedItem?.type).toBe("message");
        if (!decodedItem || decodedItem.type !== "message") return;
        const expected = pickWindowMessageOrigin(origin);
        expect(decodedItem.origin).toBe(origin.kind);
        expect(decodedItem.messageOrigin).toEqual(expected);
        for (const key of ALL_MESSAGE_ORIGIN_KEYS) {
          if (WINDOW_MESSAGE_ORIGIN_POLICY[key] === "forward") {
            if (key === "deliveredMessages") {
              expect(decodedItem.messageOrigin?.deliveredMessages).toEqual(
                origin.deliveredMessages?.map((item) => ({
                  ...item,
                  origin: pickWindowMessageOrigin(item.origin),
                })),
              );
              for (const nested of decodedItem.messageOrigin?.deliveredMessages ?? []) {
                expect((nested.origin as Record<string, unknown>).fullAccessCleared).toBeUndefined();
              }
            } else {
              expect(decodedItem.messageOrigin?.[key]).toEqual(origin[key]);
            }
          } else {
            expect((decodedItem.messageOrigin as Record<string, unknown>)?.[key]).toBeUndefined();
          }
        }
      }),
      { numRuns: 50 },
    );
  });
});
