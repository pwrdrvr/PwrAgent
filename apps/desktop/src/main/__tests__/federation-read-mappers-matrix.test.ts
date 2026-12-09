import { promises as fsPromises } from "node:fs";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppServerReadThreadResponse,
  AppServerThreadMessageOrigin,
  AppServerThreadSummary,
  AppServerTurnInputItem,
  LinkedDirectorySummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  NavigationSnapshot,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  FEDERATION_THREAD_READ_REQUEST_POLICY,
  federationReadThreadDedupKey,
  materializeFederationThreadRead,
  pickRegistryReadThreadRequest,
  pickRemoteReadThreadRequest,
  projectFederationThreadRead,
  type FederationThreadReadRequest,
  type FederationThreadReadResponse,
} from "../federation/federation-thread-read";
import {
  FEDERATION_ARCHIVED_THREAD_SUMMARY_POLICY,
  FEDERATION_COLLECTION_PAGE_BYTES,
  partitionFederationCollection,
  projectFederationArchivedThreads,
  projectFederationProjectPage,
  validateArchivedThreadLookup,
  type FederationArchivedThreadLookupRequest,
} from "../federation/federation-collection-reads";
import {
  FEDERATION_FORK_THREAD_INGRESS_POLICY,
  FEDERATION_REPLACE_QUEUED_MESSAGE_INGRESS_POLICY,
  FEDERATION_START_THREAD_INGRESS_POLICY,
  FEDERATION_START_TURN_INGRESS_POLICY,
  FEDERATION_STEER_TURN_INGRESS_POLICY,
  pickFederatedForkThreadIngress,
  pickFederatedReplaceQueuedMessageIngress,
  pickFederatedStartThreadIngress,
  pickFederatedStartTurnIngress,
  pickFederatedSteerTurnIngress,
} from "../federation/federation-turn-ingress";
import {
  compactNavigationSearchResult,
  NAVIGATION_SEARCH_AGENT_POLICY,
  NAVIGATION_SEARCH_LINKED_DIRECTORY_POLICY,
  NAVIGATION_SEARCH_PR_POLICY,
  NAVIGATION_SEARCH_RESULT_POLICY,
} from "../federation/navigation-search-result";
import {
  createdThreadViewersToMount,
  mountCreatedThreadOnTurnViewers,
  startTurnInputOutcome,
  steerInputOutcome,
  TurnInputViewers,
} from "../federation/turn-input-viewers";
import { hydrateFederatedThreadMessageOrigins } from "../federation/federated-thread-origin-hydrator";
import { checkReceivingFolder, resolveReceivingFolder } from "../federation/receiving-folder-access";

const wire = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

function baseReadThreadResponse(): AppServerReadThreadResponse {
  const longText = "line of output\n".repeat(40);
  const message = {
    id: "m-1",
    role: "user" as const,
    text: longText,
    parts: [{ type: "text" as const, text: longText }],
  };
  return {
    backend: "codex",
    threadId: "thread-1",
    fetchedAt: 100,
    replay: {
      entries: [
        { ...message, type: "message", phase: "final", turn: { id: "turn-1" } },
        {
          type: "activity",
          id: "act-1",
          summary: "Ran test",
          status: "completed",
          details: [],
        },
      ],
      messages: [message],
      lastUserMessage: longText,
      lastAssistantMessage: longText,
      pagination: { supportsPagination: true, hasPreviousPage: false },
    },
  };
}

describe("Federation read-thread, collection, ingress, search & origin mappers matrix", () => {
  describe("federation-thread-read policy, pickers, dedup keys & wire materialization", () => {
    it("enforces FEDERATION_THREAD_READ_REQUEST_POLICY across remote RPC, registry read, and dedup keys", () => {
      const fullRequest: FederationThreadReadRequest = {
        backend: "codex",
        threadId: "thread-42",
        display: { resource: "transcript" },
        countsAsActivity: false,
        readReason: "star-map-card",
        includeTurns: false,
        includeAccounting: true,
        includeAllToolInvocations: false,
        before: "cursor-1",
        limit: 0,
        viewOnly: false,
        knownRevision: "rev-7",
        knownPrefixes: { head: "p1" } as unknown as FederationThreadReadRequest["knownPrefixes"],
        includeEvaluation: true,
        federationTarget: { scope: "remote", instanceId: "owner_one" },
      };
      const withExtraAndProto = Object.assign(
        Object.create({
          backend: "claude",
          threadId: "proto-thread",
          knownRevision: "proto-rev",
          includeEvaluation: true,
        }) as Record<string, unknown>,
        fullRequest,
        { spoofedExtra: "must-strip" },
      ) as unknown as FederationThreadReadRequest;

      const remotePicked = pickRemoteReadThreadRequest(withExtraAndProto);
      const registryPicked = pickRegistryReadThreadRequest(withExtraAndProto);

      let forwardCount = 0;
      let conditionalCount = 0;
      let ownerEvalCount = 0;
      let viewerRoutingCount = 0;

      for (const [key, policy] of Object.entries(FEDERATION_THREAD_READ_REQUEST_POLICY)) {
        if (policy === "forward") {
          forwardCount += 1;
          expect(remotePicked, `remote forward ${key}`).toHaveProperty(key);
          expect(registryPicked, `registry forward ${key}`).toHaveProperty(key);
        } else if (policy === "conditional") {
          conditionalCount += 1;
          expect(remotePicked, `remote conditional ${key}`).toHaveProperty(key);
          expect(registryPicked, `registry strips conditional ${key}`).not.toHaveProperty(key);
        } else if (policy === "owner_evaluation") {
          ownerEvalCount += 1;
          expect(remotePicked, `remote owner_evaluation ${key}`).toHaveProperty(key);
          expect(registryPicked, `registry strips owner_evaluation ${key}`).not.toHaveProperty(key);
        } else if (policy === "viewer_routing") {
          viewerRoutingCount += 1;
          expect(remotePicked, `remote strips viewer_routing ${key}`).not.toHaveProperty(key);
          expect(registryPicked, `registry strips viewer_routing ${key}`).not.toHaveProperty(key);
        }
      }

      expect(forwardCount).toBeGreaterThan(0);
      expect(conditionalCount).toBeGreaterThan(0);
      expect(ownerEvalCount).toBeGreaterThan(0);
      expect(viewerRoutingCount).toBeGreaterThan(0);
      expect(remotePicked).not.toHaveProperty("spoofedExtra");
      expect(registryPicked).not.toHaveProperty("spoofedExtra");
      expect(registryPicked.countsAsActivity).toBe(false);
      expect(registryPicked.limit).toBe(0);

      // Explicit own `undefined` values must NOT become own keys in picked objects.
      const withExplicitUndefined: FederationThreadReadRequest = {
        backend: "codex",
        threadId: "t-undef",
        before: undefined,
        knownRevision: undefined,
      };
      expect("before" in pickRemoteReadThreadRequest(withExplicitUndefined)).toBe(false);
      expect("knownRevision" in pickRemoteReadThreadRequest(withExplicitUndefined)).toBe(false);
      expect("before" in pickRegistryReadThreadRequest(withExplicitUndefined)).toBe(false);

      // Prototype-only fields are ignored by both pickers and dedup key.
      const emptyWithProto = Object.create({
        backend: "claude",
        threadId: "proto-thread",
        knownRevision: "proto-rev",
        includeEvaluation: true,
      }) as FederationThreadReadRequest;
      expect(pickRemoteReadThreadRequest(emptyWithProto)).toEqual({});
      expect(pickRegistryReadThreadRequest(emptyWithProto)).toEqual({});
      expect(federationReadThreadDedupKey(emptyWithProto)).toBe(
        federationReadThreadDedupKey({} as FederationThreadReadRequest),
      );

      // Dedup key ignores viewer_routing (federationTarget) and reacts to every non-routing field.
      const baseKey = federationReadThreadDedupKey(fullRequest);
      expect(
        federationReadThreadDedupKey({
          ...fullRequest,
          federationTarget: { scope: "remote", instanceId: "other_owner" },
        }),
      ).toBe(baseKey);
      expect(
        federationReadThreadDedupKey({ ...fullRequest, knownRevision: "rev-8" }),
      ).not.toBe(baseKey);
      expect(
        federationReadThreadDedupKey({ ...fullRequest, includeEvaluation: undefined }),
      ).not.toBe(baseKey);
      expect(
        federationReadThreadDedupKey({ ...fullRequest, limit: 20 }),
      ).not.toBe(baseKey);
    });

    it("rejects every malformed wire reference class in materializeFederationThreadRead without TypeError", () => {
      const validProjected = projectFederationThreadRead(baseReadThreadResponse());
      expect(materializeFederationThreadRead(wire(validProjected))).toEqual(baseReadThreadResponse());

      // Absent lastUserMessage / lastAssistantMessage stay absent after round-trip.
      const withoutLast = baseReadThreadResponse();
      delete withoutLast.replay.lastUserMessage;
      delete withoutLast.replay.lastAssistantMessage;
      const projectedWithoutLast = projectFederationThreadRead(withoutLast);
      expect("lastUserMessage" in projectedWithoutLast.replay).toBe(false);
      expect("lastAssistantMessage" in projectedWithoutLast.replay).toBe(false);
      expect(materializeFederationThreadRead(wire(projectedWithoutLast))).toEqual(withoutLast);

      const badMessages: unknown[] = [
        null,
        undefined,
        "string-message",
        42,
        [],
        { entryIndex: -1, fields: ["id", "role", "text"] },
        { entryIndex: 0.5, fields: ["id", "role", "text"] },
        { entryIndex: Number.NaN, fields: ["id", "role", "text"] },
        { entryIndex: 99, fields: ["id", "role", "text"] },
        { entryIndex: 1, fields: ["id", "role", "text"] }, // activity entry, not message
        { entryIndex: 0, fields: "not-an-array" },
        { entryIndex: 0, fields: ["id", "role"] }, // missing text
        { entryIndex: 0, fields: ["id", "text"] }, // missing role
        { entryIndex: 0, fields: ["role", "text"] }, // missing id
        { entryIndex: 0, fields: ["id", "role", "text", "__proto__"] },
        { entryIndex: 0, fields: ["id", "role", "text", "constructor"] },
        { entryIndex: 0, fields: ["id", "role", "text", "prototype"] },
        { entryIndex: 0, fields: ["id", "role", "text", "nonExistentOwnField"] },
        { entryIndex: 0, fields: ["id", "role", "text", 123] },
      ];

      for (const badMessage of badMessages) {
        const tampered = wire(validProjected) as FederationThreadReadResponse;
        tampered.replay.messages = [badMessage as never];
        expect(() => materializeFederationThreadRead(tampered), JSON.stringify(badMessage)).toThrow(
          "Invalid federation transcript message reference.",
        );
      }

      const badTextRefs: unknown[] = [
        null,
        42,
        true,
        [],
        { messageIndex: -1 },
        { messageIndex: 0.5 },
        { messageIndex: 5 },
        { messageIndex: "0" },
      ];
      for (const badRef of badTextRefs) {
        const tamperedUser = wire(validProjected) as FederationThreadReadResponse;
        tamperedUser.replay.lastUserMessage = badRef as never;
        expect(() => materializeFederationThreadRead(tamperedUser), `user ${JSON.stringify(badRef)}`).toThrow(
          "Invalid federation transcript text reference.",
        );

        const tamperedAssistant = wire(validProjected) as FederationThreadReadResponse;
        tamperedAssistant.replay.lastAssistantMessage = badRef as never;
        expect(() => materializeFederationThreadRead(tamperedAssistant), `assistant ${JSON.stringify(badRef)}`).toThrow(
          "Invalid federation transcript text reference.",
        );
      }

      // Inherited entryIndex on prototype must not hijack an inline message.
      const inlineWithProtoEntryIndex = Object.assign(
        Object.create({ entryIndex: 999, fields: ["bogus"] }) as Record<string, unknown>,
        { id: "m-inline", role: "user", text: "short" },
      );
      const inlineResp = wire(validProjected) as FederationThreadReadResponse;
      inlineResp.replay.messages = [inlineWithProtoEntryIndex as never];
      inlineResp.replay.lastUserMessage = "short";
      inlineResp.replay.lastAssistantMessage = undefined;
      expect(materializeFederationThreadRead(inlineResp).replay.messages[0]).toBe(inlineWithProtoEntryIndex);
    });
  });

  describe("federation-collection-reads exhaustive policy & pagination matrix", () => {
    it("enforces FEDERATION_ARCHIVED_THREAD_SUMMARY_POLICY across every AppServerThreadSummary field", () => {
      const fullThread: Record<string, unknown> = {};
      for (const key of Object.keys(FEDERATION_ARCHIVED_THREAD_SUMMARY_POLICY)) {
        fullThread[key] = key === "id"
          ? "archived-1"
          : key === "source"
            ? "codex"
            : key === "linkedDirectories"
              ? []
              : `value-${key}`;
      }
      fullThread.spoofedExtra = "drop-me";

      const protoThread = Object.assign(
        Object.create({ title: "inherited-title", projectKey: "inherited-project" }) as Record<string, unknown>,
        { id: "archived-proto", source: "codex", linkedDirectories: [] },
      );

      const projected = projectFederationArchivedThreads(
        [
          fullThread as unknown as AppServerThreadSummary,
          protoThread as unknown as AppServerThreadSummary,
          { id: "archived-1", source: "claude", linkedDirectories: [] } as unknown as AppServerThreadSummary,
          { id: "archived-1", source: "codex", title: "duplicate-id", linkedDirectories: [] } as unknown as AppServerThreadSummary,
        ],
        { backend: "codex", threadIds: ["archived-1", "archived-proto"] },
      );

      expect(projected.threads).toHaveLength(2);
      const first = projected.threads[0] as unknown as Record<string, unknown>;
      let forwarded = 0;
      let stripped = 0;
      for (const [key, policy] of Object.entries(FEDERATION_ARCHIVED_THREAD_SUMMARY_POLICY)) {
        if (policy === "forward") {
          forwarded += 1;
          expect(first[key], `forward ${key}`).toEqual(fullThread[key]);
        } else {
          stripped += 1;
          expect(first, `strip ${key}`).not.toHaveProperty(key);
        }
      }
      expect(first).not.toHaveProperty("spoofedExtra");
      expect(forwarded).toBeGreaterThan(0);
      expect(stripped).toBeGreaterThan(0);

      // Prototype-inherited fields and explicit undefined fields must not leak.
      const second = projected.threads[1] as unknown as Record<string, unknown>;
      expect(second.id).toBe("archived-proto");
      expect(second).not.toHaveProperty("title");
      expect(second).not.toHaveProperty("projectKey");

      const withExplicitUndef = projectFederationArchivedThreads(
        [{ id: "archived-undef", source: "codex", title: undefined, linkedDirectories: [] } as unknown as AppServerThreadSummary],
        { backend: "codex", threadIds: ["archived-undef"] },
      );
      expect("title" in (withExplicitUndef.threads[0] as unknown as Record<string, unknown>)).toBe(false);

      // Oversized archived thread response exceeds byte budget and throws explicitly.
      expect(() =>
        projectFederationArchivedThreads(
          [{ id: "archived-huge", source: "codex", title: "x".repeat(FEDERATION_COLLECTION_PAGE_BYTES), linkedDirectories: [] } as unknown as AppServerThreadSummary],
          { backend: "codex", threadIds: ["archived-huge"] },
        ),
      ).toThrow("byte budget");
    });

    it("validates archived thread lookup boundaries and project pagination/partitioning limits", () => {
      expect(validateArchivedThreadLookup({ backend: "codex", threadIds: ["t1"], includeParent: true })).toEqual(
        new Set(["t1"]),
      );
      expect(validateArchivedThreadLookup({ backend: "acp:antigravity", threadIds: ["t1"] })).toEqual(
        new Set(["t1"]),
      );
      // Exact upper bounds (100 IDs, 1024-char ID) are accepted.
      expect(
        validateArchivedThreadLookup({
          backend: "codex",
          threadIds: Array.from({ length: 100 }, (_, i) => (i === 0 ? "x".repeat(1024) : `t-${i}`)),
        }).size,
      ).toBe(100);

      const invalidLookups: unknown[] = [
        null,
        { backend: "unknown-backend", threadIds: ["t1"] },
        { backend: "codex", threadIds: ["t1"], includeParent: false },
        { backend: "codex", threadIds: "not-array" },
        { backend: "codex", threadIds: [""] },
        { backend: "codex", threadIds: [123] },
        { backend: "codex", threadIds: ["x".repeat(1025)] },
        { backend: "codex", threadIds: Array.from({ length: 101 }, (_, i) => `t-${i}`) },
      ];
      for (const invalid of invalidLookups) {
        expect(
          () => validateArchivedThreadLookup(invalid as FederationArchivedThreadLookupRequest),
          JSON.stringify(invalid).slice(0, 80),
        ).toThrow("Archived lookup");
      }

      const snap: NavigationSnapshot = {
        backend: "all",
        fetchedAt: 10,
        unchanged: false,
        threads: [],
        inboxThreadKeys: ["codex:secret"],
        directories: [
          { key: "proj-b", kind: "directory", label: "Beta", threadKeys: ["codex:secret"], needsAttentionCount: 0 },
          { key: "proj-a", kind: "directory", label: "Alpha", threadKeys: ["codex:secret"], needsAttentionCount: 1 },
        ],
        launchpadDefaults: { backend: "codex", executionMode: "default" },
      };

      expect(projectFederationProjectPage(snap, {}).directories.map((d) => d.key)).toEqual(["proj-a", "proj-b"]);
      expect(projectFederationProjectPage(snap, { projectKey: "proj-b" }).directories.map((d) => d.key)).toEqual(["proj-b"]);
      expect(projectFederationProjectPage(snap, { projectKey: "missing" }).directories).toEqual([]);
      expect(projectFederationProjectPage(snap, { afterKey: "proj-b" }).directories).toEqual([]);
      const pageAfterA = projectFederationProjectPage(snap, { afterKey: "proj-a" });
      expect(pageAfterA).toMatchObject({
        directories: [{ key: "proj-b", threadKeys: [] }],
      });
      expect(pageAfterA).not.toHaveProperty("inboxThreadKeys");
      expect(pageAfterA).not.toHaveProperty("threads");

      const rowSplit = partitionFederationCollection(Array.from({ length: 105 }, (_, i) => i));
      expect(rowSplit.map((page) => page.length)).toEqual([100, 5]);
      expect(partitionFederationCollection([])).toEqual([]);
      expect(() => partitionFederationCollection(["x".repeat(FEDERATION_COLLECTION_PAGE_BYTES)])).toThrow("exceeds");
    });
  });

  describe("federation-turn-ingress exhaustive 5-policy matrix", () => {
    it("enforces forward/strip/resolve_input/authenticate_origin across all 5 ingress pickers", () => {
      const resolvedInput: AppServerTurnInputItem[] = [{ type: "text", text: "resolved" }];
      const authOrigin: AppServerThreadMessageOrigin = { kind: "pwragent" };

      const populateAll = (policy: Record<string, string>) => {
        const raw: Record<string, unknown> = { spoofedKey: "drop-me" };
        for (const key of Object.keys(policy)) {
          raw[key] = `raw-${key}`;
        }
        return Object.assign(
          Object.create({ threadId: "proto-thread", backend: "proto-backend", model: "proto-model" }) as Record<string, unknown>,
          raw,
        );
      };

      // 1. startTurn
      const startTurnRaw = populateAll(FEDERATION_START_TURN_INGRESS_POLICY);
      const startTurnPicked = pickFederatedStartTurnIngress(startTurnRaw, resolvedInput, authOrigin) as unknown as Record<string, unknown>;
      for (const [key, policy] of Object.entries(FEDERATION_START_TURN_INGRESS_POLICY)) {
        if (policy === "forward") expect(startTurnPicked[key], `startTurn forward ${key}`).toBe(`raw-${key}`);
        else if (policy === "resolve_input") expect(startTurnPicked[key]).toBe(resolvedInput);
        else if (policy === "authenticate_origin") expect(startTurnPicked[key]).toBe(authOrigin);
        else expect(startTurnPicked, `startTurn strip ${key}`).not.toHaveProperty(key);
      }
      expect(startTurnPicked).not.toHaveProperty("spoofedKey");
      expect(pickFederatedStartTurnIngress(startTurnRaw, resolvedInput, undefined)).not.toHaveProperty("messageOrigin");
      expect(pickFederatedStartTurnIngress(null, resolvedInput, undefined)).toEqual({ input: resolvedInput });
      expect(pickFederatedStartTurnIngress([], resolvedInput, undefined)).toEqual({ input: resolvedInput });

      // 2. replaceQueuedMessage
      const replaceRaw = populateAll(FEDERATION_REPLACE_QUEUED_MESSAGE_INGRESS_POLICY);
      const replacePicked = pickFederatedReplaceQueuedMessageIngress(replaceRaw, resolvedInput, authOrigin) as unknown as Record<string, unknown>;
      for (const [key, policy] of Object.entries(FEDERATION_REPLACE_QUEUED_MESSAGE_INGRESS_POLICY)) {
        if (policy === "forward") expect(replacePicked[key], `replace forward ${key}`).toBe(`raw-${key}`);
        else if (policy === "resolve_input") expect(replacePicked[key]).toBe(resolvedInput);
        else if (policy === "authenticate_origin") expect(replacePicked[key]).toBe(authOrigin);
      }
      expect(replacePicked).not.toHaveProperty("spoofedKey");
      expect(pickFederatedReplaceQueuedMessageIngress(replaceRaw, resolvedInput, undefined)).not.toHaveProperty("messageOrigin");

      // 3. steerTurn, startThread, forkThread
      const simplePolicies: Array<{
        name: string;
        policy: Record<string, string>;
        pick: (raw: unknown) => unknown;
      }> = [
        { name: "steerTurn", policy: FEDERATION_STEER_TURN_INGRESS_POLICY, pick: pickFederatedSteerTurnIngress },
        { name: "startThread", policy: FEDERATION_START_THREAD_INGRESS_POLICY, pick: pickFederatedStartThreadIngress },
        { name: "forkThread", policy: FEDERATION_FORK_THREAD_INGRESS_POLICY, pick: pickFederatedForkThreadIngress },
      ];

      let totalForward = 0;
      let totalStrip = 0;
      for (const { name, policy, pick } of simplePolicies) {
        const picked = pick(populateAll(policy)) as Record<string, unknown>;
        for (const [key, disposition] of Object.entries(policy)) {
          if (disposition === "forward") {
            totalForward += 1;
            expect(picked[key], `${name} forward ${key}`).toBe(`raw-${key}`);
          } else {
            totalStrip += 1;
            expect(picked, `${name} strip ${key}`).not.toHaveProperty(key);
          }
        }
        expect(picked, `${name} spoofed`).not.toHaveProperty("spoofedKey");
        expect(pick(Object.create({ backend: "codex", threadId: "proto" }))).toEqual({});
        expect(pick({ backend: "codex", model: undefined })).toEqual({ backend: "codex" });
        expect("model" in (pick({ backend: "codex", model: undefined }) as Record<string, unknown>)).toBe(false);
        expect(pick(null)).toEqual({});
        expect(pick("not-an-object")).toEqual({});
        expect(pick(["bad"])).toEqual({});
      }
      expect(totalForward).toBeGreaterThan(0);
      expect(totalStrip).toBeGreaterThan(0);
    });
  });

  describe("navigation-search-result 4-policy compaction matrix", () => {
    it("enforces thread, linkedDirectory, agent, and PR policies with excerpting, sorting, limits, and prototype isolation", () => {
      const longTitle = `${"a".repeat(200)}TARGET_TOKEN${"b".repeat(500)}`;
      const longInstructions = `${"x".repeat(100)}needleOne${"y".repeat(200)}needleTwo${"z".repeat(100)}`;

      const makeDir = (id: string, label: string): Record<string, unknown> => {
        const dir: Record<string, unknown> = { spoofedDir: "drop" };
        for (const key of Object.keys(NAVIGATION_SEARCH_LINKED_DIRECTORY_POLICY)) {
          dir[key] = key === "id" ? id : key === "label" ? label : `dir-${key}`;
        }
        return dir;
      };

      const makePr = (num: number): Record<string, unknown> => {
        const pr: Record<string, unknown> = { spoofedPr: "drop" };
        for (const key of Object.keys(NAVIGATION_SEARCH_PR_POLICY)) {
          pr[key] = key === "number" ? num : `pr-${key}-${num}`;
        }
        return pr;
      };

      const agentObj: Record<string, unknown> = { spoofedAgent: "drop" };
      for (const key of Object.keys(NAVIGATION_SEARCH_AGENT_POLICY)) {
        agentObj[key] = key === "instructions" ? longInstructions : `agent-${key}`;
      }

      const fullThread: Record<string, unknown> = Object.assign(
        Object.create({ projectKey: "proto-project", gitBranch: "proto-branch" }) as Record<string, unknown>,
        { spoofedThread: "drop" },
      );
      for (const key of Object.keys(NAVIGATION_SEARCH_RESULT_POLICY)) {
        if (key === "title") fullThread[key] = longTitle;
        else if (key === "linkedDirectories") {
          fullThread[key] = [
            makeDir("d1", "Other 1"),
            makeDir("d2", "Other 2"),
            makeDir("d3", "Other 3"),
            makeDir("d4", "Matches needleOne needleTwo"),
          ];
        } else if (key === "inbox") {
          fullThread[key] = { inInbox: true, reason: "new-thread", unreadCount: 5 };
        } else if (key === "agent") {
          fullThread[key] = agentObj;
        } else if (key === "prs") {
          fullThread[key] = [
            makePr(10),
            makePr(11),
            makePr(12),
            makePr(13),
            makePr(14),
            makePr(15),
            makePr(16),
            makePr(17),
            makePr(1234),
            makePr(123),
          ];
        } else {
          fullThread[key] = `val-${key}`;
        }
      }

      const compacted = compactNavigationSearchResult(
        fullThread as unknown as NavigationThreadSummary,
        "  needleOne needleTwo  ",
      ) as unknown as Record<string, unknown>;

      for (const [key, policy] of Object.entries(NAVIGATION_SEARCH_RESULT_POLICY)) {
        if (policy === "strip") {
          expect(compacted, `thread strip ${key}`).not.toHaveProperty(key);
        } else {
          expect(compacted, `thread keep ${key}`).toHaveProperty(key);
        }
      }
      expect(compacted).not.toHaveProperty("spoofedThread");
      expect((compacted.title as string).length).toBeLessThanOrEqual(512);
      expect(compacted.inbox).toEqual({ inInbox: true });

      // Exact 512-char title stays intact; 600-char title with target at offset 300 excerpts around target
      const exact512 = "m".repeat(512);
      expect(
        compactNavigationSearchResult(
          { ...fullThread, title: exact512 } as unknown as NavigationThreadSummary,
          "target",
        ).title,
      ).toBe(exact512);
      const centeredTitle = `${"a".repeat(300)}FINDME${"b".repeat(300)}`;
      const excerptedTitle = compactNavigationSearchResult(
        { ...fullThread, title: centeredTitle } as unknown as NavigationThreadSummary,
        "FINDME",
      ).title;
      expect(excerptedTitle).toBe(centeredTitle.slice(220, 220 + 512));

      // Instruction match at index 0 + multiple whitespace + unmatched token
      const startMatch = compactNavigationSearchResult(
        {
          ...fullThread,
          agent: { ...agentObj, instructions: "alpha at start and rest" },
          prs: undefined,
        } as unknown as NavigationThreadSummary,
        "alpha   unmatchedToken",
      );
      expect(startMatch.agent?.instructions).toBe("alpha at start and rest");
      expect(startMatch.prs).toEqual([]);

      // Linked directories: matched label sorted first, capped at 3, stripped fields absent
      const dirs = compacted.linkedDirectories as Array<Record<string, unknown>>;
      expect(dirs).toHaveLength(3);
      expect(dirs[0]?.id).toBe("d4");
      for (const [key, policy] of Object.entries(NAVIGATION_SEARCH_LINKED_DIRECTORY_POLICY)) {
        if (policy === "strip") expect(dirs[0], `dir strip ${key}`).not.toHaveProperty(key);
        else expect(dirs[0], `dir keep ${key}`).toHaveProperty(key);
      }
      expect(dirs[0]).not.toHaveProperty("spoofedDir");

      // Agent: instructions excerpted around matching tokens, stripped fields absent
      const compactedAgent = compacted.agent as Record<string, unknown>;
      expect(compactedAgent.instructions).toContain("needleOne");
      expect(compactedAgent.instructions).toContain("needleTwo");
      expect((compactedAgent.instructions as string).length).toBeLessThan(longInstructions.length);
      for (const [key, policy] of Object.entries(NAVIGATION_SEARCH_AGENT_POLICY)) {
        if (policy === "strip") expect(compactedAgent, `agent strip ${key}`).not.toHaveProperty(key);
        else expect(compactedAgent, `agent keep ${key}`).toHaveProperty(key);
      }

      // PR query sorting: exact #123 first, partial 1234 second, capped at 8, stripped fields absent
      const prSearch = compactNavigationSearchResult(
        fullThread as unknown as NavigationThreadSummary,
        "#123",
      );
      expect(prSearch.prs).toHaveLength(8);
      expect(prSearch.prs?.[0]?.number).toBe(123);
      expect(prSearch.prs?.[1]?.number).toBe(1234);
      const firstPr = prSearch.prs?.[0] as unknown as Record<string, unknown>;
      for (const [key, policy] of Object.entries(NAVIGATION_SEARCH_PR_POLICY)) {
        if (policy === "strip") expect(firstPr, `pr strip ${key}`).not.toHaveProperty(key);
        else expect(firstPr, `pr keep ${key}`).toHaveProperty(key);
      }

      // Explicit undefined properties are not emitted as own keys
      const explicitUndefThread = {
        id: "t-undef",
        source: "codex",
        title: "Short",
        titleSource: "explicit",
        projectKey: undefined,
        gitBranch: undefined,
        linkedDirectories: [] as LinkedDirectorySummary[],
        inbox: { inInbox: false },
      } as unknown as NavigationThreadSummary;
      const compactedUndef = compactNavigationSearchResult(explicitUndefThread, "short");
      expect("projectKey" in compactedUndef).toBe(false);
      expect("gitBranch" in compactedUndef).toBe(false);

      // Prototype-only properties are NOT copied by applySimplePolicy.
      const minimalWithProto = Object.assign(
        Object.create({ projectKey: "leaked-proto", gitBranch: "leaked-branch" }) as Record<string, unknown>,
        {
          id: "t-min",
          source: "codex",
          title: "Short",
          titleSource: "explicit",
          linkedDirectories: [] as LinkedDirectorySummary[],
          inbox: { inInbox: false },
        },
      ) as unknown as NavigationThreadSummary;
      const compactedMinimal = compactNavigationSearchResult(minimalWithProto, "short");
      expect(compactedMinimal).not.toHaveProperty("projectKey");
      expect(compactedMinimal).not.toHaveProperty("gitBranch");
      expect(compactedMinimal).not.toHaveProperty("agent");
    });
  });

  describe("turn-input-viewers outcome, queue binding, LRU & mount filtering matrix", () => {
    it("classifies startTurn and steerTurn outcomes exhaustively", () => {
      expect(startTurnInputOutcome({ queueStatus: "queued", queueEntryId: "q1" })).toEqual({ kind: "queued", queueEntryId: "q1" });
      expect(startTurnInputOutcome({ queueStatus: "queued" })).toEqual({ kind: "none" });
      expect(startTurnInputOutcome({ turnId: "t1" })).toEqual({ kind: "turn", turnId: "t1" });
      expect(startTurnInputOutcome({})).toEqual({ kind: "none" });

      expect(steerInputOutcome({ ok: false, turnId: "t1" })).toEqual({ kind: "none" });
      expect(steerInputOutcome({ disposition: "scheduled", turnId: "t1" })).toEqual({ kind: "none" });
      expect(steerInputOutcome({ disposition: "interrupted", turnId: "t1" })).toEqual({ kind: "none" });
      expect(steerInputOutcome({ disposition: "queued", queueEntryId: "q1" })).toEqual({ kind: "queued", queueEntryId: "q1" });
      expect(steerInputOutcome({ disposition: "queued", requestId: "r1" })).toEqual({ kind: "queued", queueEntryId: "r1" });
      expect(steerInputOutcome({ disposition: "queued" })).toEqual({ kind: "none" });
      expect(steerInputOutcome({ turnId: "t2" })).toEqual({ kind: "turn", turnId: "t2" });
      expect(steerInputOutcome({})).toEqual({ kind: "none" });
    });

    it("tracks queued->turn promotion, thread isolation, terminal drops, LRU eviction, and best-effort mounts", async () => {
      const tracker = new TurnInputViewers(2);
      const thread = { backend: "codex" as const, threadId: "th-1" };

      tracker.accepted("viewer-a", thread, { kind: "queued", queueEntryId: "q-1" });
      tracker.accepted("viewer-b", thread, { kind: "queued", queueEntryId: "q-1" });
      // Mismatched thread does not promote or consume the queue entry.
      tracker.queueEntryChanged({ backend: "claude", threadId: "th-1", queueEntryId: "q-1", status: "started", turnId: "turn-1" });
      expect(tracker.viewers({ ...thread, turnId: "turn-1" })).toEqual([]);
      // Missing turnId on started event does not promote or consume entry.
      tracker.queueEntryChanged({ ...thread, queueEntryId: "q-1", status: "started" });
      expect(tracker.viewers({ ...thread, turnId: "turn-1" })).toEqual([]);
      // Matching thread promotes all queued viewers and deletes queue entry so it cannot re-promote.
      tracker.queueEntryChanged({ ...thread, queueEntryId: "q-1", status: "started", turnId: "turn-1" });
      expect(tracker.viewers({ ...thread, turnId: "turn-1" })).toEqual(["viewer-a", "viewer-b"]);
      tracker.queueEntryChanged({ ...thread, queueEntryId: "q-1", status: "started", turnId: "turn-1-dup" });
      expect(tracker.viewers({ ...thread, turnId: "turn-1-dup" })).toEqual([]);
      expect(tracker.viewers({ ...thread, turnId: "   " })).toEqual([]);
      expect(tracker.viewers({ ...thread })).toEqual([]);

      // Cancelled/failed/terminal entries are dropped cleanly.
      for (const status of ["cancelled", "failed", "terminal"] as const) {
        tracker.accepted("viewer-x", thread, { kind: "queued", queueEntryId: `q-${status}` });
        tracker.queueEntryChanged({ ...thread, queueEntryId: `q-${status}`, status });
        tracker.queueEntryChanged({ ...thread, queueEntryId: `q-${status}`, status: "started", turnId: `turn-${status}` });
        expect(tracker.viewers({ ...thread, turnId: `turn-${status}` })).toEqual([]);
      }

      // LRU eviction respects limit=2 and touch refreshes recency
      tracker.accepted("v1", thread, { kind: "turn", turnId: "turn-2" });
      tracker.accepted("v-refresh", thread, { kind: "turn", turnId: "turn-1" }); // refreshes turn-1 past turn-2
      tracker.accepted("v2", thread, { kind: "turn", turnId: "turn-3" }); // evicts turn-2, keeps turn-1 & turn-3
      expect(tracker.viewers({ ...thread, turnId: "turn-2" })).toEqual([]);
      expect(tracker.viewers({ ...thread, turnId: "turn-1" })).toEqual(["viewer-a", "viewer-b", "v-refresh"]);
      expect(tracker.viewers({ ...thread, turnId: "turn-3" })).toEqual(["v2"]);

      expect(
        createdThreadViewersToMount({
          viewers: ["owner", "created-on", "already", "target-1", "target-1", "target-2"],
          createdOn: "created-on",
          localInstanceId: "owner",
          alreadyMountedOn: "already",
        }),
      ).toEqual(["target-1", "target-2"]);

      // Best-effort mount isolates per-viewer errors
      const mountTracker = new TurnInputViewers();
      mountTracker.accepted("ok-viewer", thread, { kind: "turn", turnId: "t-mount" });
      mountTracker.accepted("fail-viewer", thread, { kind: "turn", turnId: "t-mount" });
      mountTracker.accepted("local-owner", thread, { kind: "turn", turnId: "t-mount" });

      const onError = vi.fn();
      const mount = vi.fn(async (viewer: string, _request: { summary: { title: string } }) => {
        if (viewer === "fail-viewer") throw new Error("offline");
      });
      const mounted = await mountCreatedThreadOnTurnViewers({
        viewers: mountTracker,
        turn: { ...thread, turnId: "t-mount" },
        created: {
          backend: "codex",
          threadId: "child-1",
          instanceId: "local-owner",
          instanceLabel: "Owner",
          parent: { backend: "codex", threadId: "th-1", instanceId: "local-owner" },
        },
        localInstanceId: "local-owner",
        mount,
        onError,
      });
      expect(mounted).toEqual(["ok-viewer"]);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(mount).toHaveBeenCalledTimes(2);
      expect(mount).toHaveBeenCalledWith("ok-viewer", {
        ref: { backend: "codex", target: { scope: "remote", instanceId: "local-owner" }, threadId: "child-1" },
        instanceLabel: "Owner",
        summary: {
          source: "codex",
          id: "child-1",
          title: "child-1",
          titleSource: "fallback",
          linkedDirectories: [],
          inbox: { inInbox: false },
          parentThreadId: "th-1",
          parentThreadBackend: "codex",
          parentThreadInstanceId: "local-owner",
        },
      });

      // Explicit title + alreadyMountedOn skips that viewer
      mount.mockClear();
      const mountedSecond = await mountCreatedThreadOnTurnViewers({
        viewers: mountTracker,
        turn: { ...thread, turnId: "t-mount" },
        created: {
          backend: "codex",
          threadId: "child-2",
          instanceId: "local-owner",
          instanceLabel: "Owner",
          title: "Explicit Child Title",
        },
        localInstanceId: "local-owner",
        alreadyMountedOn: "fail-viewer",
        mount,
      });
      expect(mountedSecond).toEqual(["ok-viewer"]);
      expect(mount).toHaveBeenCalledTimes(1);
      expect(mount.mock.calls[0]?.[1]?.summary.title).toBe("Explicit Child Title");
    });
  });

  describe("federated-thread-origin-hydrator collision safety & normalization matrix", () => {
    it("isolates colon-containing backend/instance/thread keys and normalizes local vs remote origins", async () => {
      const empty = baseReadThreadResponse();
      const resolveThreadEmpty = vi.fn();
      expect(
        await hydrateFederatedThreadMessageOrigins({
          localInstanceId: "viewer",
          ownerInstanceId: "owner",
          response: empty,
          resolveThread: resolveThreadEmpty,
          resolveInstance: () => undefined,
        }),
      ).toBe(empty);
      expect(resolveThreadEmpty).not.toHaveBeenCalled();

      // Two distinct (instanceId, backend, threadId) tuples that produce the exact
      // same colon-joined key ("peer:codex:a:codex:b") under the legacy `:` format:
      // ("peer:codex:a", "codex", "b") and ("peer", "codex", "a:codex:b").
      const response: AppServerReadThreadResponse = {
        backend: "codex",
        threadId: "dest",
        fetchedAt: 1,
        replay: {
          entries: [
            {
              type: "message",
              id: "e1",
              role: "user",
              text: "from colon instance",
              origin: {
                kind: "agent",
                sourceThread: {
                  backend: "codex",
                  instanceId: "peer:codex:a",
                  threadId: "b",
                  messageId: "src-msg-1",
                  turnId: "src-turn-1",
                  rootTurnId: "src-root-1",
                  title: "Fallback A",
                },
              },
            },
            {
              type: "message",
              id: "e1b",
              role: "user",
              text: "from colon threadId colliding under legacy colon join",
              origin: {
                kind: "agent",
                sourceThread: {
                  backend: "codex",
                  instanceId: "peer",
                  threadId: "a:codex:b",
                },
              },
            },
            {
              type: "message",
              id: "e2",
              role: "user",
              text: "from acp backend with colon",
              origin: {
                kind: "agent",
                sourceThread: {
                  backend: "acp:antigravity",
                  instanceId: "peer",
                  threadId: "a:t1",
                },
              },
            },
            {
              type: "message",
              id: "e3",
              role: "user",
              text: "local viewer thread",
              origin: {
                kind: "agent",
                sourceThread: {
                  backend: "codex",
                  instanceId: "viewer",
                  threadId: "local-t",
                  instanceLabel: "Should Strip",
                  celestialIcon: "moon",
                },
              },
            },
            {
              type: "message",
              id: "e4",
              role: "user",
              text: "legacy record without instanceId",
              origin: {
                kind: "agent",
                sourceThread: {
                  backend: "codex",
                  threadId: "legacy-t",
                  instanceLabel: "   ",
                  title: "   ",
                },
              },
            },
            {
              type: "message",
              id: "e5",
              role: "user",
              text: "pwragent message without sourceThread",
              origin: { kind: "pwragent" },
            },
            {
              type: "activity",
              id: "act-origin",
              summary: "Activity",
              status: "completed",
              details: [],
            },
          ],
          messages: [
            {
              id: "e1",
              role: "user",
              text: "from colon instance",
              origin: {
                kind: "agent",
                sourceThread: {
                  backend: "codex",
                  instanceId: "peer:codex:a",
                  threadId: "b",
                  messageId: "src-msg-copy",
                },
              },
            },
          ],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      };

      const resolveThread = vi.fn(async (ref) => {
        if (ref.instanceId === "peer:codex:a" && ref.backend === "codex" && ref.threadId === "b") {
          return {
            instanceId: "peer:codex:a",
            thread: { id: "b", source: "codex", title: "Fallback from peer", titleSource: "fallback", linkedDirectories: [] } as AppServerThreadSummary,
          };
        }
        if (ref.instanceId === "peer" && ref.backend === "codex" && ref.threadId === "a:codex:b") {
          return {
            instanceId: "peer",
            thread: { id: "a:codex:b", source: "codex", title: "Distinct Colliding Thread", titleSource: "explicit", linkedDirectories: [] } as AppServerThreadSummary,
          };
        }
        if (ref.instanceId === "peer" && ref.backend === "acp:antigravity" && ref.threadId === "a:t1") {
          return {
            instanceId: "peer",
            thread: { id: "a:t1", source: "acp:antigravity", title: "Antigravity Title", titleSource: "explicit", linkedDirectories: [] } as AppServerThreadSummary,
          };
        }
        if (ref.threadId === "legacy-t") {
          return {
            instanceId: "owner",
            thread: { id: "legacy-t", source: "codex", title: "Resolved Fallback", titleSource: "fallback", linkedDirectories: [] } as AppServerThreadSummary,
          };
        }
        throw new Error("unavailable");
      });

      const hydrated = await hydrateFederatedThreadMessageOrigins({
        localInstanceId: "viewer",
        ownerInstanceId: "owner",
        response,
        resolveThread,
        resolveInstance: (id) =>
          id === "peer:codex:a"
            ? { label: "Peer A", celestialIcon: "moon" }
            : id === "peer"
              ? { label: "Peer ACP" }
              : undefined,
      });

      expect(resolveThread).toHaveBeenCalledTimes(5);
      expect(resolveThread).toHaveBeenCalledWith({
        backend: "codex",
        discoverAcrossInstances: false,
        instanceId: "peer:codex:a",
        threadId: "b",
      });
      expect(resolveThread).toHaveBeenCalledWith({
        backend: "codex",
        discoverAcrossInstances: false,
        instanceId: "peer",
        threadId: "a:codex:b",
      });
      expect(resolveThread).toHaveBeenCalledWith({
        backend: "codex",
        discoverAcrossInstances: true,
        instanceId: "owner",
        threadId: "legacy-t",
      });
      const entry0 = hydrated.replay.entries[0]!;
      const entryColliding = hydrated.replay.entries[1]!;
      const entry1 = hydrated.replay.entries[2]!;
      const entry2 = hydrated.replay.entries[3]!;
      const entry3 = hydrated.replay.entries[4]!;
      const entry4 = hydrated.replay.entries[5]!;
      const entry5 = hydrated.replay.entries[6]!;
      expect(entry0.type === "message" && entry0.origin?.sourceThread).toEqual({
        backend: "codex",
        instanceId: "peer:codex:a",
        instanceLabel: "Peer A",
        celestialIcon: "moon",
        threadId: "b",
        title: "Fallback A", // fallback title preserved when resolved.titleSource === "fallback"
        messageId: "src-msg-1",
        turnId: "src-turn-1",
        rootTurnId: "src-root-1",
      });
      expect(entryColliding.type === "message" && entryColliding.origin?.sourceThread).toEqual({
        backend: "codex",
        instanceId: "peer",
        instanceLabel: "Peer ACP",
        threadId: "a:codex:b",
        title: "Distinct Colliding Thread",
      });
      expect(entry1.type === "message" && entry1.origin?.sourceThread).toEqual({
        backend: "acp:antigravity",
        instanceId: "peer",
        instanceLabel: "Peer ACP",
        threadId: "a:t1",
        title: "Antigravity Title",
      });
      // Local instance omits instanceId/instanceLabel/celestialIcon
      expect(entry2.type === "message" && entry2.origin?.sourceThread).toEqual({
        backend: "codex",
        threadId: "local-t",
      });
      // Legacy record without fallback title uses resolved fallback title, omits blank instanceLabel
      expect(entry3.type === "message" && entry3.origin?.sourceThread).toEqual({
        backend: "codex",
        instanceId: "owner",
        threadId: "legacy-t",
        title: "Resolved Fallback",
      });
      expect(entry4.type === "message" && entry4.origin).toEqual({ kind: "pwragent" });
      expect(entry5.type).toBe("activity");
      // Per-message messageId is preserved independently on messages[0]
      expect(hydrated.replay.messages[0]?.origin?.sourceThread?.messageId).toBe("src-msg-copy");
    });
  });

  describe("receiving-folder-access validation and probe cleanup matrix", () => {
    let dir: string;

    beforeEach(async () => {
      dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "recv-folder-matrix-")));
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it("resolves absolute folders, rejects relative/NUL paths, and cleans up probe files", async () => {
      expect(resolveReceivingFolder(`  ${dir}  `, path.join(dir, "dl"))).toBe(dir);
      expect(resolveReceivingFolder("   ", dir)).toBe(dir);
      expect(() => resolveReceivingFolder("relative/folder", dir)).toThrow("absolute path");
      expect(() => resolveReceivingFolder(`${dir}\0evil`, dir)).toThrow("absolute path");

      expect(await checkReceivingFolder(dir)).toEqual({
        status: "writable",
        message: "Wrote and removed a test file.",
      });
      expect(await readdir(dir)).toEqual([]);

      const regularFile = path.join(dir, "file.txt");
      await writeFile(regularFile, "x");
      expect(await checkReceivingFolder(regularFile)).toEqual({
        status: "failed",
        message: "This path is not a folder. Use Browse to choose a folder.",
      });

      const missing = await checkReceivingFolder(path.join(dir, "does-not-exist"));
      expect(missing.status).toBe("failed");
      expect(missing.message).toContain("ENOENT");

      // Classify ENOSPC, EDQUOT, EACCES, and non-errno errors cleanly, plus failed probe cleanup
      for (const [code, expectedSnippet] of [
        ["ENOSPC", "disk is full (ENOSPC)"],
        ["EDQUOT", "disk is full (EDQUOT)"],
        ["EACCES", "Cannot write to this folder (EACCES)"],
      ] as const) {
        const openSpy = vi.spyOn(fsPromises, "open").mockRejectedValueOnce(
          Object.assign(new Error(code), { code }),
        );
        try {
          const failed = await checkReceivingFolder(dir);
          expect(failed.status).toBe("failed");
          expect(failed.message).toContain(expectedSnippet);
        } finally {
          openSpy.mockRestore();
        }
      }

      const plainSpy = vi.spyOn(fsPromises, "open").mockRejectedValueOnce(new Error("custom failure"));
      try {
        expect(await checkReceivingFolder(dir)).toEqual({ status: "failed", message: "custom failure" });
      } finally {
        plainSpy.mockRestore();
      }

      // If readFile fails and probe cleanup unlink also fails, report leftover probe path
      const readSpy = vi.spyOn(fsPromises, "readFile").mockRejectedValueOnce(
        Object.assign(new Error("EIO"), { code: "EIO" }),
      );
      const unlinkSpy = vi.spyOn(fsPromises, "unlink").mockRejectedValueOnce(new Error("unlink failed"));
      try {
        const failed = await checkReceivingFolder(dir);
        expect(failed.status).toBe("failed");
        expect(failed.message).toContain("Cannot write to this folder (EIO)");
        expect(failed.message).toContain("The temporary check file could not be removed");
      } finally {
        readSpy.mockRestore();
        unlinkSpy.mockRestore();
      }
      // Clean up the probe file that our mocked unlink intentionally skipped
      for (const entry of await readdir(dir)) {
        if (entry.startsWith(".pwragent-access-check-")) {
          await rm(path.join(dir, entry), { force: true });
        }
      }
    });
  });
});
