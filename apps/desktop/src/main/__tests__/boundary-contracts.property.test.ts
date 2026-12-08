import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerNotification,
  AppServerThreadActivityEntry,
  AppServerThreadImagePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  AGENT_EVENT_FEDERATION_POLICY,
  FederationAccountingStream,
  pickFederatedAgentEventFields,
  type AgentEventFederationPolicy,
} from "../federation/federation-event-stream";
import {
  projectLocalEventForFederation,
  unsequencedFederationEventPayload,
} from "../federation/federation-runtime";
import {
  decodeFederatedTranscriptImageProtocolRequest,
  sanitizeFederatedRendererImageParts,
  toTranscriptImageProtocolUrl,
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

void _missingPolicyKeyFails;
void _missingArbitraryKeyFails;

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
});
