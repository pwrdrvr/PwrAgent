import { createHash, randomUUID } from "node:crypto";
import { posix, win32 } from "node:path";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { canonicalDurableSteerRequest, canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import {
  DURABLE_TURN_REQUEST_RETENTION_MS, DurableTurnRequestError, FACTORY_ADMISSION_CALLER_SCOPE,
  type DurableSteerReceipt, type DurableTurnReceipt,
} from "@pwragent/shared/contracts/durable-turn-requests";
import { isAppServerBackendKind, type NavigationRow } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerThreadEntry, AppServerThreadMessage,
} from "@pwragent/shared/contracts/normalized-app-server";
import { Pwf3CollectionId as Id, WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { collections, fullRow, type Dispatch, type Lookup, type Receipt, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import { REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE } from "@pwragent/shared/contracts/remote-projects";
import { qualifyThreadUrlsInText } from "@pwragent/shared/contracts/thread-link";
import { normalizeThreadSearchLimit, type ThreadSearchResponse } from "@pwragent/shared/contracts/thread-search";
import { MCP_RESOURCE_IMAGE_MIME_TYPES } from "@pwragent/shared/transcript-image-sources";
import type { HistorySegment, HistoryWindow } from "../app-server/pwf3-history-projection";
import { FederationRemoteBackendClient } from "./federation-backend-bridge";
import { prepareDesktopTurnInput } from "./federation-turn-input-attachments";
import { pickFederatedForkThreadIngress, pickFederatedStartThreadIngress, pickFederatedStartTurnIngress } from "./federation-turn-ingress";
import { parseRemoteProjectRequest } from "./remote-project-input";
import { omitUndefinedFields } from "./pwf3-desktop-domain-adapter";
import { Pwf3DesktopNavigation } from "./pwf3-desktop-navigation";

export type DesktopNativeClient = ReturnType<typeof import("./pwf3-desktop-engine").createDesktopClient>;
type Backend = FederationRemoteBackendClient;
type Args = ConstructorParameters<typeof FederationRemoteBackendClient>;
type Input<K extends keyof Backend> = Backend[K] extends (request: infer R, ...args: never[]) => unknown ? R : never;
type ThreadRead = ReturnType<Backend["readThread"]>;
type Durable = Input<"submitTurnRequest"> | Input<"submitSteerRequest">;
type RequestKey = ThreadKey & Pick<Input<"getTurnRequest">, "id" | "callerScope">;
type TurnReceipt = Extract<Receipt, { tag: "turn.start" | "turn.steer" }>;

const identity = ({ backend, threadId }: ThreadKey) => ({ backend, threadId });
const emptyRev = () => new Uint8Array(16);

function unsupported(): never {
  throw new CommandError(E.ERR_PROFILE_UNSUPPORTED);
}

function unwrap<T>(result: Pwf3IpcResult<T>) {
  if (!result.ok) throw Object.assign(new Error("PWF3 request failed (" + result.error.code + ")"), result.error);
  return result.value;
}

function admission(client: { peer: string }, requestId: string = randomUUID()) {
  return { owner: client.peer, requestId, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32) };
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function composerSettings(request: Input<"startTurn">) {
  const { backend: _backend, threadId: _thread, queueEntryId: _queue, input: _input,
    acpRuntime, collaborationMode, messageOrigin: _origin, boundedStart: _bounded,
    factoryBuilderIsolation: _isolation, federationTarget: _target, ...settings } = pickFederatedStartTurnIngress(request, [], undefined);
  const origin = request.messageOrigin;
  function attribution({ kind, sourceThread, threadTodo }: NonNullable<typeof origin>) {
    if (kind === "messaging" || kind === "pwragent") throw new CommandError(E.ERR_SCOPE_DENIED);
    if (!sourceThread) return { kind };
    const { instanceId: _owner, instanceLabel: _label, celestialIcon: _icon, ...source } = sourceThread;
    return { kind, sourceThread: source, ...(threadTodo && { threadTodo }) };
  }
  const mode = collaborationMode?.settings;
  const { developerInstructions, ...modeSettings } = mode ?? {};
  const { configValues, ...runtime } = acpRuntime ?? {};
  return {
    ...settings,
    ...(request.mountCreatedThreads === false && { mountCreatedThreads: false as const }),
    ...(origin && { messageOrigin: attribution(origin) }),
    ...(collaborationMode && { collaborationMode: {
      mode: collaborationMode.mode,
      ...(mode && { settings: {
        ...modeSettings, ...(developerInstructions != null && { developerInstructions }),
      } }),
    } }),
    ...(developerInstructions === null && { clearDeveloperInstructions: true as const }),
    ...(acpRuntime && { acpRuntime: {
      ...runtime, ...(configValues && { configValues: Object.entries(configValues).map(([key, value]) => ({ key, value })) }),
    } }),
  };
}

function steerRecovery(request: Input<"steerTurn">) {
  if (!request.fallback) return { fallback: "none" as const };
  const { displayText, turn } = request.fallback;
  const { input, executionMode, approvalPolicy, sandbox, steerFallbackInputSource, messageOrigin, collaborationMode, ...settings } = turn;
  if (executionMode === "full-access" || approvalPolicy || sandbox || messageOrigin || steerFallbackInputSource) {
    throw new CommandError(E.ERR_SCOPE_DENIED);
  }
  const text = input.every(item => item.type === "text") ? input.map(item => item.text) : undefined;
  if (!text && digest(input) !== digest(request.input)) throw new CommandError(E.ERR_INVALID_REQUEST);
  const mode = composerSettings({ backend: request.backend, threadId: request.threadId, input, collaborationMode });
  return { fallback: "queue" as const, followUp: omitUndefinedFields({
    ...settings, ...mode, executionMode, displayText, text,
  }) };
}

function durableLookup(client: DesktopNativeClient, key: RequestKey, tag: TurnReceipt["tag"]): Lookup {
  return { tag, requestId: key.id, target: {
    ...identity(key), ...(tag === "turn.start" && key.callerScope === FACTORY_ADMISSION_CALLER_SCOPE && { factoryAdmission: true as const }),
  }, owner: client.peer,
    ...(key.callerScope !== undefined && { callerScope: key.callerScope }) };
}

async function readReceipt(client: DesktopNativeClient, key: RequestKey, tag: TurnReceipt["tag"]) {
  const result = await client.domain.receipt(durableLookup(client, key, tag), 5000, AbortSignal.timeout(5000));
  if (!result.ok && result.error.code === E.ERR_RESOURCE_NOT_FOUND) return null;
  const receipt = unwrap(result);
  if (receipt.tag !== tag) throw new CommandError(E.ERR_CONFLICT);
  return receipt;
}

function durableReceipt(receipt: TurnReceipt, hash: string): DurableTurnReceipt | DurableSteerReceipt {
  const { backend, threadId } = receipt.target;
  if (!isAppServerBackendKind(backend) || !receipt.queueEntryId) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
  const nativeDigest = Buffer.from(receipt.payloadHash).toString("hex");
  const base: DurableTurnReceipt = {
    version: 1, id: receipt.requestId, ownerInstanceId: receipt.owner, backend, threadId,
    payloadHash: hash, nativePayloadHash: nativeDigest, queueEntryId: receipt.queueEntryId,
    acceptedAt: Number(receipt.acceptedAtMs), updatedAt: Number(receipt.updatedAtMs),
    expiresAt: Number(receipt.expiresAtMs), state: receipt.state, outcome: receipt.outcome,
  };
  const turnId = receipt.result?.turnId;
  if (receipt.tag === "turn.steer") {
    return { ...base, operation: "steerTurn", result: turnId ? {
      ok: true, disposition: "steered", requestId: base.id, backend, threadId, turnId,
    } : undefined };
  }
  if (turnId) base.result = { backend, threadId, turnId, queueStatus: "started", queueEntryId: base.queueEntryId };
  return base;
}

async function recoverDurable(client: DesktopNativeClient, request: RequestKey, tag: TurnReceipt["tag"]) {
  const saved = await client.digests.read(client.digests.key(durableLookup(client, request, tag)));
  const receipt = await readReceipt(client, request, tag);
  if (!receipt) return null;
  const actual = Buffer.from(receipt.payloadHash).toString("hex");
  if (saved && actual !== saved.native && actual !== saved.hash) throw new DurableTurnRequestError("request_conflict");
  return durableReceipt(receipt, saved?.hash ?? actual);
}

async function submitDurable(client: DesktopNativeClient, submission: Durable) {
  const { request, clientRequest, callerScope } = submission;
  const { id, version, createdAt, payloadHash } = clientRequest;
  if (version !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
    || !Number.isSafeInteger(createdAt) || createdAt > Date.now() + 300000) throw new DurableTurnRequestError("request_invalid");
  if (createdAt + DURABLE_TURN_REQUEST_RETENTION_MS <= Date.now()) throw new DurableTurnRequestError("request_expired");
  const [item] = request.input;
  if (item?.type !== "text") throw new DurableTurnRequestError("request_invalid");
  const canonical = "expectedTurnId" in request
    ? canonicalDurableSteerRequest(client.peer, { clientRequest, request })
    : canonicalDurableTurnRequest(client.peer, { clientRequest, request });
  if (Buffer.byteLength(canonical) > 65536) throw new DurableTurnRequestError("request_too_large");
  if (createHash("sha256").update(canonical).digest("hex") !== payloadHash) throw new DurableTurnRequestError("request_hash_mismatch");
  const key = { ...admission(client, id), createdAtMs: BigInt(createdAt), target: {
    ...identity(request), ...(callerScope === FACTORY_ADMISSION_CALLER_SCOPE && { factoryAdmission: true as const }),
  },
    ...(callerScope !== undefined && { callerScope }) };
  const command: Dispatch = "expectedTurnId" in request
    ? { ...key, tag: "turn.steer", typedInput: { input: item.text, expectedTurnId: request.expectedTurnId, fallback: "none" } }
    : { ...key, tag: "turn.start", typedInput: {
      ...composerSettings(request), input: item.text, queuePolicy: request.boundedStart ? "reject" : "queue",
      ...(request.boundedStart && { boundedStart: request.boundedStart }),
      ...(request.factoryBuilderIsolation && { factoryBuilderIsolation: request.factoryBuilderIsolation }),
    } };
  try {
    const record = client.digests.key(command);
    const result = await client.digests.run(record, payloadHash, async () => {
      const saved = await client.digests.read(record);
      if (saved && saved.hash !== payloadHash) throw new DurableTurnRequestError("request_conflict");
      if (!saved) await client.digests.save(record, payloadHash, command);
      return client.command(command);
    });
    if (result.tag !== command.tag) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return durableReceipt(result, payloadHash);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === E.ERR_CONFLICT)) throw error;
    const previous = await readReceipt(client, { ...request, id, callerScope }, command.tag);
    if (!previous || Buffer.from(previous.payloadHash).toString("hex") !== payloadHash) {
      throw new DurableTurnRequestError("request_conflict");
    }
    return durableReceipt(previous, payloadHash);
  }
}

// Reconstruct all transcript entry kinds (message, activity + details, plan,
// review, reasoning, and verified media) natively from PWF3 history segments.
async function reconstructTranscript(
  client: DesktopNativeClient,
  thread: ThreadKey,
  turnId: string,
  items: HistorySegment[],
  signal: AbortSignal,
) {
  const entries: AppServerThreadEntry[] = [];
  const messages: AppServerThreadMessage[] = [];
  const turn = { id: turnId };
  for (const { itemId, role, origin, content } of items) {
    if (role === "tool" && origin !== "activity") {
      const last = entries.at(-1);
      const activity = last?.type === "activity"
        ? last
        : (() => {
          const created: AppServerThreadEntry = { type: "activity", id: itemId, turn, summary: "", details: [] };
          entries.push(created);
          return created;
        })();
      if (typeof content === "string") {
        const existing = activity.details.find(d => d.id === itemId);
        if (existing) {
          existing.label += content;
          if (existing.markdown !== undefined) existing.markdown += content;
        } else {
          activity.details.push({ id: itemId, kind: origin as never, label: content, markdown: content });
        }
      } else if (MCP_RESOURCE_IMAGE_MIME_TYPES.has(content.mediaType)) {
        const { bytes } = await client.transfers.transcriptMedia(thread, turnId, content, signal);
        const image = { type: "image" as const, url: "data:" + content.mediaType + ";base64," + Buffer.from(bytes).toString("base64") };
        activity.details.push({ id: content.transferId, kind: "read", label: content.name, images: [image] });
      }
      continue;
    }

    if (role === "system" && origin.startsWith("turn/")) continue;
    let entry = entries.at(-1);
    if (!entry || entry.id !== itemId) {
      if (origin === "plan") {
        entry = { type: "plan", id: itemId, turn, markdown: "", steps: [] } as AppServerThreadEntry;
      } else if (origin === "review") {
        entry = { type: "review", id: itemId, turn, review: "", displayText: "" } as unknown as AppServerThreadEntry;
      } else if (origin === "reasoning") {
        entry = { type: "reasoning", id: itemId, turn, summary: [], content: [], preview: "" } as AppServerThreadEntry;
      } else if (origin === "activity" || role === "tool") {
        entry = { type: "activity", id: itemId, turn, summary: "", details: [] };
      } else {
        const msgRole = role === "user" ? "user" : "assistant";
        entry = {
          type: "message", id: itemId, role: msgRole, text: "", turn,
          ...(origin !== "message" && { origin: { kind: origin } as AppServerThreadMessage["origin"] }),
        };
        messages.push(entry);
      }
      entries.push(entry);
    }

    if (typeof content === "string") {
      if (entry.type === "message") {
        entry.text += content;
        entry.parts?.push({ type: "text", text: content });
      } else if (entry.type === "activity") {
        entry.summary += content;
      } else if (entry.type === "plan") {
        entry.markdown = (entry.markdown ?? "") + content;
      } else if (entry.type === "review") {
        entry.review += content;
        entry.displayText = (entry.displayText ?? "") + content;
      } else if (entry.type === "reasoning") {
        entry.preview = (entry.preview ?? "") + content;
        entry.summary = entry.preview ? entry.preview.split("\n") : [];
      }
    } else if (MCP_RESOURCE_IMAGE_MIME_TYPES.has(content.mediaType)) {
      const { bytes } = await client.transfers.transcriptMedia(thread, turnId, content, signal);
      const image = { type: "image" as const, url: "data:" + content.mediaType + ";base64," + Buffer.from(bytes).toString("base64") };
      if (entry.type === "message") {
        entry.parts ??= entry.text ? [{ type: "text", text: entry.text }] : [];
        entry.parts.push(image);
      } else if (entry.type === "activity") {
        entry.details.push({ id: content.transferId, kind: "read", label: content.name, images: [image] });
      }
    }
  }
  return { entries, messages };
}

async function projectNames(read: (cursor?: Uint8Array) => Promise<{ items: { name: string }[]; nextCursor?: Uint8Array }>) {
  const names: string[] = [];
  let cursor: Uint8Array | undefined;
  const seen = new Set<string>();
  do {
    const page = await read(cursor);
    names.push(...page.items.map(item => item.name));
    cursor = page.nextCursor;
    if (cursor) {
      const token = Buffer.from(cursor).toString("hex");
      if (seen.has(token) || seen.size >= 32) throw new CommandError(E.ERR_CURSOR_EXPIRED);
      seen.add(token);
    }
  } while (cursor);
  return names;
}

function decodeFullRowEntry(item: Infer<typeof fullRow>) {
  const backend = isAppServerBackendKind(item.backend) ? item.backend : "codex";
  const nav = item.navigation;
  const row: NavigationRow = nav
    ? { ...nav.fields, ref: { backend, threadId: item.threadId }, id: item.threadId, source: backend, title: item.title }
    : {
      ref: { backend, threadId: item.threadId }, id: item.threadId, source: backend, title: item.title,
      titleSource: "derived", inbox: { inInbox: item.unreadCount > 0 }, linkedDirectories: [],
      updatedAt: Number(item.updatedAtMs),
    } as unknown as NavigationRow;
  return {
    row,
    orderKey: nav?.orderKey ?? "",
    siblingOrder: nav?.siblingOrder,
    attentionRank: nav?.attentionRank ?? Number(item.attentionRank),
    placement: nav?.parent
      ? { kind: "child" as const, parent: nav.parent }
      : { kind: "root" as const, directoryAncestors: nav?.directoryAncestors ?? [] },
  };
}

// Select on every call. A backend can outlive the connection it was created
// on, including a successful migration from the standalone listener.
export class DesktopRemoteBackend extends FederationRemoteBackendClient {
  private readonly searches = new Map<string, AbortController | null>();

  constructor(
    private readonly native: () => DesktopNativeClient | undefined,
    private readonly roots: () => readonly string[],
    ...args: Args
  ) {
    super(args[0], args[1], args[2], args[3], native);
    this.localId = args[3];
  }

  private readonly localId: Args[3];

  override async remoteProject(request: Input<"remoteProject">): ReturnType<Backend["remoteProject"]> {
    const client = this.native();
    if (!client) return super.remoteProject(request);
    const parsed = parseRemoteProjectRequest(request.action, request);
    if (parsed.action === "clone") {
      const { requestId, root, url, branch, folderName } = parsed;
      const response = await client.command({
        ...admission(client, "clone-" + requestId), tag: "git.clone", target: { owner: client.peer },
        typedInput: omitUndefinedFields({ root, repository: url, branch, folderName }),
      }, AbortSignal.timeout(300000));
      if (response.tag !== "git.clone" || response.outcome !== "completed" || !response.result) {
        throw new Error("The owner did not confirm the clone.");
      }
      if ("cancelled" in response.result) throw new Error(REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE);
      return { action: parsed.action, project: response.result };
    }
    if (parsed.action === "cancelClone") {
      const response = await client.command({
        ...admission(client), tag: "git.cancelClone", target: { owner: client.peer },
        typedInput: { requestId: "clone-" + parsed.requestId },
      });
      if (response.tag !== "git.cancelClone" || response.outcome !== "completed" || !response.result) {
        throw new Error("The owner did not confirm clone cancellation.");
      }
      return { action: parsed.action, requested: response.result.requested };
    }
    if (parsed.action === "listRoots") {
      const roots = await projectNames(cursor => client.read({ tag: "directory.roots", selector: { ...(cursor && { cursor }) } }));
      return { action: parsed.action, roots };
    }
    if (parsed.action !== "browse" && parsed.action !== "register") return unsupported();
    const { root, segments } = parsed.location;
    const ownerPath = root.startsWith("/") ? posix : win32;
    const targetPath = ownerPath.join(root, ...segments);
    if (parsed.action === "register") {
      const directoryLabel = ownerPath.basename(targetPath);
      const receipt = await client.command({
        ...admission(client), tag: "directory.register", target: { owner: client.peer },
        typedInput: { path: targetPath, name: directoryLabel },
      });
      if (receipt.tag !== "directory.register" || receipt.outcome !== "completed" || !receipt.result) {
        throw new Error("Project registration was not confirmed.");
      }
      return { action: parsed.action, project: {
        directoryKey: receipt.result.dirId, directoryPath: canonicalizeNavigationPath(targetPath), directoryLabel,
      } };
    }
    let truncated = false;
    const folders = await projectNames(async cursor => {
      const result = await client.read({ tag: "directory.browse", selector: {
        path: targetPath, ...(parsed.filter && { filter: parsed.filter }), ...(cursor && { cursor }),
      } });
      truncated ||= result.truncated;
      return result;
    });
    return { action: parsed.action, folders, truncated };
  }

  override async recordModelSettingsRecent(request: Input<"recordModelSettingsRecent">) {
    const client = this.native();
    if (!client) return super.recordModelSettingsRecent(request);
    const { backend, model, reasoningEffort: effort } = request.recent;
    if (!model) return;
    const result = await client.command({
      ...admission(client), tag: "model.record", target: { owner: client.peer },
      typedInput: { backend, model, ...(effort !== undefined && { effort }) },
    });
    if (result.outcome !== "completed") throw new Error("Model selection was not recorded.");
  }

  override async listModelSettingsRecents(request: Input<"listModelSettingsRecents">) {
    const client = this.native();
    if (!client) return super.listModelSettingsRecents(request);
    const res = await client.read({ tag: "model.recents", selector: {} });
    return {
      scope: request.scope,
      recents: res.items.map(i => omitUndefinedFields({
        backend: isAppServerBackendKind(i.backend) ? i.backend : "codex",
        model: i.model,
        reasoningEffort: i.effort,
      })),
    } as ReturnType<Backend["listModelSettingsRecents"]> extends Promise<infer R> ? R : never;
  }

  override async getNavigationQueryPage(...args: Parameters<Backend["getNavigationQueryPage"]>) {
    const client = this.native();
    if (!client) return super.getNavigationQueryPage(...args);
    const [request, options] = args;
    if (request.query.kind === "lens") {
      return new Pwf3DesktopNavigation(client.navigation, client.peer, options)
        .page({ ...request, pageSize: request.pageSize ?? 100 });
    }
    const result = await client.read({
      tag: "navigation.workspace",
      selector: omitUndefinedFields({
        query: request.query as never,
        consumer: request.consumer,
        backend: request.backend,
        readReason: request.readReason,
        pageSize: request.pageSize,
        cursor: request.cursor,
        completeBaselineRevision: request.completeBaselineRevision,
      }),
    });
    return {
      protocol: 2 as const,
      queryKey: "",
      generation: result.revision,
      ownerEpoch: result.ownerEpoch,
      countsRevision: result.revision,
      ...(result.metadata ?? {}),
      entries: result.threads.map(decodeFullRowEntry),
      directories: result.directories.map(d => ({ ...d })),
      complete: !result.nextCursor,
      nextCursor: result.nextCursor,
      ...(result.unchanged && { unchanged: true }),
    } as unknown as Awaited<ReturnType<Backend["getNavigationQueryPage"]>>;
  }

  override async getProjectPage(...args: Parameters<Backend["getProjectPage"]>) {
    const client = this.native();
    if (!client) return super.getProjectPage(...args);
    const [, options] = args;
    const deadline = options?.deadlineAt ?? Date.now() + 10000;
    const signal = options?.signal ?? AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const schema = collections[Id.PROJECT_DIRS];
    const page = unwrap(await client.navigation.read({
      collection_id: Id.PROJECT_DIRS,
      scope_params: encodeValue(schema.scope, { kind: "roots" }),
      page_limit: 200,
    }, Math.max(1, deadline - Date.now()), signal));
    const directories = page.kind === "Page"
      ? page.items.map(raw => {
        const dir = decodeValue(schema.item, raw);
        return { key: dir.key, label: dir.label, path: dir.path, kind: "directory" as const };
      })
      : [];
    return { directories, complete: true } as unknown as Awaited<ReturnType<Backend["getProjectPage"]>>;
  }

  override async lookupArchivedThreads(...args: Parameters<Backend["lookupArchivedThreads"]>) {
    const client = this.native();
    if (!client) return super.lookupArchivedThreads(...args);
    const [request, options] = args;
    const deadline = options?.deadlineAt ?? Date.now() + 10000;
    const signal = options?.signal ?? AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const refs = (request as { refs?: ThreadKey[] }).refs ?? [];
    if (!refs.length) return { threads: [] } as unknown as Awaited<ReturnType<Backend["lookupArchivedThreads"]>>;
    const schema = collections[Id.THREAD_LIST];
    const page = unwrap(await client.navigation.read({
      collection_id: Id.THREAD_LIST,
      scope_params: encodeValue(schema.scope, { kind: "archive", projection: "full", selector: refs }),
      page_limit: Math.min(200, refs.length),
    }, Math.max(1, deadline - Date.now()), signal));
    const threads = page.kind === "Page"
      ? page.items.map(raw => decodeFullRowEntry(decodeValue(fullRow, raw)).row)
      : [];
    return { threads } as unknown as Awaited<ReturnType<Backend["lookupArchivedThreads"]>>;
  }

  override async getNavigationLaunchpadConfig(...args: Parameters<Backend["getNavigationLaunchpadConfig"]>) {
    const client = this.native();
    if (!client) return super.getNavigationLaunchpadConfig(...args);
    const [request] = args;
    const res = await client.read({
      tag: "navigation.launchpad",
      selector: omitUndefinedFields({ directoryKey: request?.directoryKey, knownRevision: request?.knownRevision }),
    });
    return {
      revision: res.revision,
      unchanged: res.unchanged,
      launchpadDefaults: res.defaults,
      launchpad: res.launchpad,
      directoryGitStatus: res.directoryGitStatus,
    } as unknown as Awaited<ReturnType<Backend["getNavigationLaunchpadConfig"]>>;
  }

  override async searchFederatedThreads(...args: Parameters<Backend["searchFederatedThreads"]>) {
    const client = this.native();
    if (!client) return super.searchFederatedThreads(...args);
    const [request] = args;
    const res = await client.read({
      tag: "search.metadata",
      selector: omitUndefinedFields({
        query: request.query ?? "",
        limit: Math.max(1, Math.min(200, request.limit ?? 50)),
        backend: request.backend,
        includeArchived: request.includeArchived,
        projectKeys: request.projectKeys,
      }),
    });
    return {
      threads: res.threads.map(decodeFullRowEntry).map(e => e.row),
      totalCount: res.totalCount,
      truncated: res.truncated,
    } as unknown as Awaited<ReturnType<Backend["searchFederatedThreads"]>>;
  }

  override async searchNavigationThreads(...args: Parameters<Backend["searchNavigationThreads"]>) {
    const client = this.native();
    if (!client) return super.searchNavigationThreads(...args);
    const [request] = args;
    const req = request as unknown as { query?: string; limit?: number; backend?: string };
    const res = await client.read({
      tag: "search.metadata",
      selector: omitUndefinedFields({
        query: req.query ?? "",
        limit: Math.max(1, Math.min(200, req.limit ?? 50)),
        backend: req.backend,
      }),
    });
    return {
      threads: res.threads.map(decodeFullRowEntry).map(e => e.row),
      totalCount: res.totalCount,
      truncated: res.truncated,
    } as unknown as Awaited<ReturnType<Backend["searchNavigationThreads"]>>;
  }

  override async listThreads(...args: Parameters<Backend["listThreads"]>) {
    const client = this.native();
    if (!client) return super.listThreads(...args);
    const [request, options] = args;
    const deadline = options?.deadlineAt ?? Date.now() + 10000;
    const signal = options?.signal ?? AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const schema = collections[Id.THREAD_LIST];
    const page = unwrap(await client.navigation.read({
      collection_id: Id.THREAD_LIST,
      scope_params: encodeValue(schema.scope, { kind: "lens", projection: "full", selector: { lensId: "inventory" } }),
      page_limit: 200,
    }, Math.max(1, deadline - Date.now()), signal));
    const threads = page.kind === "Page"
      ? page.items.map(raw => decodeFullRowEntry(decodeValue(fullRow, raw)).row)
        .filter(t => !request?.backend || t.source === request.backend)
      : [];
    return { threads } as unknown as Awaited<ReturnType<Backend["listThreads"]>>;
  }

  override async resolveThread(...args: Parameters<Backend["resolveThread"]>) {
    const client = this.native();
    if (!client) return super.resolveThread(...args);
    const [request, options] = args;
    const deadline = options?.deadlineAt ?? Date.now() + 10000;
    const signal = options?.signal ?? AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const detail = await new Pwf3DesktopNavigation(client.navigation, client.peer, { ...options, deadlineAt: deadline, signal })
      .selected({ protocol: 2, ref: { backend: request.backend ?? "codex", threadId: request.threadId }, includeWorkspaceConfiguration: true });
    return (detail.thread ?? null) as unknown as Awaited<ReturnType<Backend["resolveThread"]>>;
  }

  override async getNavigationSelectedDetail(...args: Parameters<Backend["getNavigationSelectedDetail"]>) {
    const client = this.native();
    if (!client) return super.getNavigationSelectedDetail(...args);
    const [request, options] = args;
    const navigation = new Pwf3DesktopNavigation(client.navigation, client.peer, options);
    try {
      return await navigation.selected(request);
    } catch (error) {
      if (request.lookup || !(error instanceof Error && "code" in error && error.code === E.ERR_SCOPE_DENIED)) throw error;
      const detail = await navigation.selected({ protocol: 2, ref: request.ref, lookup: "thread-link" });
      if (detail.identity !== "archived") throw error;
      return { ...detail, lookup: undefined };
    }
  }

  override async getNavigationQueueProjection(...args: Parameters<Backend["getNavigationQueueProjection"]>) {
    const client = this.native();
    if (!client) return super.getNavigationQueueProjection(...args);
    return new Pwf3DesktopNavigation(client.navigation, client.peer, args[1]).queue(args[0]);
  }

  override async readQueuedTurn(request: Input<"readQueuedTurn">) {
    const client = this.native();
    if (!client) return super.readQueuedTurn(request);
    const schema = collections[Id.THREAD_QUEUE];
    const page = unwrap(await client.navigation.read({
      collection_id: Id.THREAD_QUEUE,
      scope_params: encodeValue(schema.scope, {
        kind: "entry",
        thread: { backend: request.backend ?? "codex", threadId: request.threadId },
        queueEntryId: request.queueEntryId,
      }),
      page_limit: 1,
    }, 10000, AbortSignal.timeout(10000)));
    if (page.kind !== "Page" || !page.items.length) return { entry: null } as unknown as Awaited<ReturnType<Backend["readQueuedTurn"]>>;
    const entry = decodeValue(schema.item, page.items[0]!);
    return { entry } as unknown as Awaited<ReturnType<Backend["readQueuedTurn"]>>;
  }

  override async setThreadJobMonitorCreation(request: Input<"setThreadJobMonitorCreation">) {
    const client = this.native();
    if (!client) return super.setThreadJobMonitorCreation(request);
    const { backend = "codex", threadId, enabled } = request;
    const receipt = await client.command({
      ...admission(client), tag: "thread.jobMonitor", target: { backend, threadId }, typedInput: { enabled },
    });
    if (receipt.outcome !== "completed") throw new Error("Job monitor setting was not confirmed.");
    return { threadId, enabled };
  }

  override async materializeDirectoryLaunchpad(...args: Parameters<Backend["materializeDirectoryLaunchpad"]>):
    ReturnType<Backend["materializeDirectoryLaunchpad"]> {
    const client = this.native();
    if (!client) return super.materializeDirectoryLaunchpad(...args);
    const [{ directoryKey, launchpad, input, federationTarget: _target, collaborationMode, ...settings }, options] = args;
    const signal = AbortSignal.timeout(600000);
    const sender = this.localId?.();
    const staged = input && await prepareDesktopTurnInput(input.map(item => sender && item.type === "text"
      ? { ...item, text: qualifyThreadUrlsInText(item.text, sender) } : item), this.roots(), signal);
    function project(row: NonNullable<typeof launchpad>) {
      const { backend, executionMode, workMode, directoryKind, directoryLabel, directoryPath, createdAt, updatedAt,
        model, agent, acpRuntime, branchName, reasoningEffort, fastMode, serviceTier, cyberAccessProgram,
        codexSkillProfileId, codexModelProviderId, mcpConnectionIds, mcpProviderServersEnabled, codexEnvironmentId,
        codexEnvironmentActionId, codexEnvironmentExecutionTarget, messagingToolUpdateMode, tokenMiserEnabled,
        prAutoDispatchEnabled, parentThreadId, parentThreadBackend, parentThreadInstanceId } = row;
      if (executionMode === "full-access" || row.directoryKey !== directoryKey) throw new CommandError(E.ERR_SCOPE_DENIED);
      return {
        backend, executionMode, workMode, directoryKind, directoryLabel, directoryPath, createdAt, updatedAt,
        model, agent, acpRuntime, branchName, reasoningEffort, fastMode, serviceTier, cyberAccessProgram,
        ...(codexSkillProfileId === null ? { clearSkillProfile: true as const } : { codexSkillProfileId }),
        codexModelProviderId, mcpConnectionIds, mcpProviderServersEnabled, codexEnvironmentId,
        codexEnvironmentActionId, codexEnvironmentExecutionTarget, messagingToolUpdateMode, tokenMiserEnabled,
        prAutoDispatchEnabled, parentThreadId, parentThreadBackend, parentThreadInstanceId,
      };
    }
    const { messageOrigin, collaborationMode: mode, clearDeveloperInstructions } = composerSettings({
      backend: launchpad?.backend ?? "codex", threadId: directoryKey, input: [], collaborationMode, messageOrigin: options?.messageOrigin,
    });
    const typedInput = omitUndefinedFields({
      ...settings, messageOrigin, collaborationMode: mode, clearDeveloperInstructions, input: staged?.input,
      reviewTarget: settings.reviewTarget?.type === "commit"
        ? { ...settings.reviewTarget, title: settings.reviewTarget.title ?? undefined } : settings.reviewTarget,
      launchpad: launchpad && project(launchpad),
    });
    const resources = staged?.fingerprints.length
      ? await staged.upload(client.resources, client.peer, directoryKey, { reconnect: client.reconnect }) : undefined;
    try {
      const receipt = await client.command({
        ...admission(client, settings.operationId), tag: "launchpad.materialize", target: { dirId: directoryKey },
        typedInput: { ...typedInput, ...(resources && { resources }) },
      }, signal);
      if (receipt.tag !== "launchpad.materialize" || receipt.outcome !== "completed" || !receipt.result) {
        throw new Error("Launchpad creation was not confirmed.");
      }
      const { scheduledAction, ...created } = receipt.result;
      return scheduledAction ? { ...created, scheduledAction: {
        ...scheduledAction, backend: created.backend, threadId: created.threadId, displayText: "",
      } } : created;
    } catch (error) {
      await Promise.all(resources?.map(ref => client.transfers.releaseUpload(ref)) ?? []);
      throw error;
    }
  }

  override async startThread(request: Input<"startThread">): ReturnType<Backend["startThread"]> {
    const client = this.native();
    if (!client) return super.startThread(request);
    const { directoryKey, ...settings } = pickFederatedStartThreadIngress(request);
    const receipt = await client.command({
      ...admission(client), tag: "thread.create", target: { owner: client.peer },
      typedInput: { ...settings, ...(directoryKey !== undefined && { projectKey: directoryKey }) },
    }, AbortSignal.timeout(600000));
    if (receipt.tag !== "thread.create" || receipt.outcome !== "completed" || !receipt.result) {
      throw new Error("Thread creation was not confirmed.");
    }
    return receipt.result;
  }

  override async forkThread(request: Input<"forkThread">): ReturnType<Backend["forkThread"]> {
    const client = this.native();
    if (!client) return super.forkThread(request);
    const { backend, sourceThreadId, lastTurnId, ...settings } = pickFederatedForkThreadIngress(request);
    const receipt = await client.command({
      ...admission(client), tag: "thread.fork", target: { backend, threadId: sourceThreadId },
      typedInput: { ...settings, ...(lastTurnId !== undefined && { turnId: lastTurnId }) },
    }, AbortSignal.timeout(600000));
    if (receipt.tag !== "thread.fork" || receipt.outcome !== "completed" || !receipt.result) {
      throw new Error("Fork was not confirmed.");
    }
    return receipt.result;
  }

  override async setThreadPin(request: Input<"setThreadPin">) {
    const client = this.native();
    if (!client) return super.setThreadPin(request);
    const { backend = "codex", threadId, pinned, pinnedRank } = request;
    const target = { backend, threadId };
    const receipt = await client.command({
      ...admission(client), tag: "thread.pin", target,
      typedInput: { enabled: pinned ?? !!pinnedRank, ...(pinnedRank && pinned === undefined && { rank: pinnedRank }) },
    });
    if (receipt.tag !== "thread.pin" || receipt.outcome !== "completed" || !receipt.result) throw new Error("Pin was not confirmed.");
    return { ...target, ...receipt.result };
  }

  override async setThreadReaction(...args: Parameters<Backend["setThreadReaction"]>) {
    const client = this.native();
    if (!client) return super.setThreadReaction(...args);
    const [{ backend = "codex", threadId, emoji, present }, options] = args;
    const target = { backend, threadId };
    const deadline = AbortSignal.timeout(Math.max(1, (options?.deadlineAt ?? Date.now() + 60000) - Date.now()));
    const receipt = await client.command({
      ...admission(client), tag: "thread.reaction", target, typedInput: { reaction: emoji, present },
    }, options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline);
    if (receipt.tag !== "thread.reaction" || receipt.outcome !== "completed" || !receipt.result) {
      throw new Error("Reaction was not confirmed.");
    }
    return { ...target, ...receipt.result };
  }

  override async setThreadCheckoutHibernation(request: Input<"setThreadCheckoutHibernation">) {
    const client = this.native();
    if (!client) return super.setThreadCheckoutHibernation(request);
    const { backend = "codex", threadId, keepAwake, restore } = request;
    const target = { backend, threadId };
    const receipt = await client.command({
      ...admission(client), tag: "thread.hibernate", target,
      typedInput: { ...(keepAwake !== undefined && { enabled: !keepAwake }), ...(restore !== undefined && { restore }) },
    }, AbortSignal.timeout(600000));
    if (receipt.tag !== "thread.hibernate" || receipt.outcome !== "completed" || !receipt.result) {
      throw new Error("Checkout setting was not confirmed.");
    }
    return { ...target, ...receipt.result };
  }

  override async setThreadTokenMiser(request: Input<"setThreadTokenMiser">) {
    const client = this.native();
    if (!client) return super.setThreadTokenMiser(request);
    const { backend = "codex", threadId, enabled } = request;
    const receipt = await client.command({
      ...admission(client), tag: "thread.tokenMiser", target: { backend, threadId }, typedInput: { enabled: enabled ?? "inherit" },
    });
    if (receipt.outcome !== "completed") throw new Error("Token Miser setting was not confirmed.");
    return { backend, threadId, ...(enabled !== null && { tokenMiserEnabled: enabled }) };
  }

  override async readThread(request: Input<"readThread">): ReturnType<Backend["readThread"]> {
    const client = this.native();
    if (!client) return super.readThread(request);
    return client.shareRead(request, () => this.readNativeThread(client, request));
  }

  private async readNativeThread(client: DesktopNativeClient, request: Input<"readThread">): ThreadRead {
    const backend = request.backend ?? "codex";
    const thread = { threadId: request.threadId, backend };
    const signal = AbortSignal.timeout(30000);
    const page = unwrap(await client.history.read({
      thread, limit: Math.max(1, Math.min(200, request.limit ?? 20)),
      ...(request.before && { beforeTurnId: request.before }),
    }, 30000, signal));
    const entries: AppServerThreadEntry[] = [];
    const messages: AppServerThreadMessage[] = [];
    for (const turn of page.turns) {
      const { turnId, items, gapAfterOffset } = turn;
      if (gapAfterOffset !== undefined) {
        let cursor = page.gapCursor;
        if (!cursor || !gapAfterOffset || gapAfterOffset >= items.length) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
        const suffix = items.splice(gapAfterOffset);
        const seen = new Set<string>();
        while (cursor) {
          const token = Buffer.from(cursor).toString("hex");
          if (seen.has(token) || seen.size >= 256) throw new CommandError(E.ERR_CURSOR_EXPIRED);
          seen.add(token);
          const more: HistoryWindow = unwrap(await client.history.read({ thread, limit: 1, gapCursor: cursor }, 30000, signal));
          const inside = more.turns[0];
          if (more.snapshot.epoch !== page.snapshot.epoch || more.snapshot.seq !== page.snapshot.seq
            || inside?.turnId !== turnId || !inside.items.length) throw new CommandError(E.ERR_CURSOR_EXPIRED);
          items.push(...inside.items);
          cursor = more.gapCursor;
        }
        items.push(...suffix);
      }
      const part = await reconstructTranscript(client, thread, turnId, items, signal);
      entries.push(...part.entries);
      messages.push(...part.messages);
    }
    let toolAccounting: unknown;
    const display = (request as { display?: { kind?: string } }).display;
    if (request.includeAccounting || display?.kind === "pricing") {
      const [pricing, tools] = await Promise.all([
        client.read({ tag: "usage.pricing", selector: thread }, signal).catch(() => undefined),
        client.read({ tag: "tools.history", selector: { thread, limit: 200 } }, signal).catch(() => undefined),
      ]);
      if (pricing || tools) {
        toolAccounting = {
          ...(pricing && {
            inputTokens: Number(pricing.inputTokens),
            outputTokens: Number(pricing.outputTokens),
            totalCostMicros: Number(pricing.costMicros),
          }),
          summaries: tools?.items.map(i => ({
            toolName: i.tool, invocationCount: i.calls, estimatedOutputTokens: Number(i.tokens),
          })) ?? [],
        };
      }
    }
    return {
      ...thread, fetchedAt: Date.now(),
      ...(toolAccounting !== undefined && { toolAccounting }),
      replay: {
        entries, messages,
        lastUserMessage: messages.findLast(m => m.role === "user")?.text,
        lastAssistantMessage: messages.findLast(m => m.role === "assistant")?.text,
        pagination: { supportsPagination: true, hasPreviousPage: !!page.earlierTurnId, previousCursor: page.earlierTurnId },
      },
    } as Awaited<ThreadRead>;
  }

  override async readTurnAssistantReply(request: Input<"readTurnAssistantReply">) {
    const client = this.native();
    if (!client) return super.readTurnAssistantReply(request);
    const signal = AbortSignal.timeout(30000);
    const thread = identity(request);
    const items = unwrap(await client.history.readTurnAssistantReply({
      thread, turnId: request.turnId, text: request.text, itemId: request.itemId,
    }, 30000, signal));
    if (!items) return { message: null };
    const result = await reconstructTranscript(client, thread, request.turnId, items, signal);
    return { message: result.messages[0] ?? null };
  }

  override async readTranscriptImage(request: Input<"readTranscriptImage">) {
    const client = this.native();
    if (!client) return super.readTranscriptImage(request);
    const req = request as unknown as { url: string; backend?: string; threadId?: string };
    const thread: ThreadKey = { backend: req.backend ?? "codex", threadId: req.threadId ?? "image" };
    const { ref, bytes } = await client.transfers.transcriptUrl(thread, { url: req.url, kind: "image" });
    return { dataBase64: Buffer.from(bytes).toString("base64"), mimeType: ref.mediaType };
  }

  override async readTranscriptAudio(request: Input<"readTranscriptAudio">) {
    const client = this.native();
    if (!client) return super.readTranscriptAudio(request);
    const thread: ThreadKey = { backend: "codex", threadId: "audio" };
    const { ref, bytes } = await client.transfers.transcriptUrl(thread, { url: request.path, kind: "audio" });
    return `data:${ref.mediaType};base64,${Buffer.from(bytes).toString("base64")}`;
  }

  override async renderTranscriptPdfCover(request: Input<"renderTranscriptPdfCover">) {
    const client = this.native();
    if (!client) return super.renderTranscriptPdfCover(request);
    const thread: ThreadKey = { backend: "codex", threadId: "pdf" };
    const { ref, bytes } = await client.transfers.transcriptUrl(thread, { url: request.path, kind: "pdfCover" });
    return { dataUrl: `data:${ref.mediaType};base64,${Buffer.from(bytes).toString("base64")}` } as unknown as Awaited<ReturnType<Backend["renderTranscriptPdfCover"]>>;
  }

  override async readTranscriptPdf(request: Input<"readTranscriptPdf">) {
    const client = this.native();
    if (!client) return super.readTranscriptPdf(request);
    const thread: ThreadKey = { backend: "codex", threadId: "pdf" };
    const { bytes } = await client.transfers.transcriptUrl(thread, { url: request.path, kind: "pdf" });
    return {
      dataBase64: Buffer.from(bytes).toString("base64"),
      bytesRead: bytes.length, totalBytes: bytes.length, offset: 0,
    } as unknown as Awaited<ReturnType<Backend["readTranscriptPdf"]>>;
  }

  override async resolveActiveTurn(request: Input<"resolveActiveTurn">) {
    const client = this.native();
    if (!client) return super.resolveActiveTurn(request);
    const result = unwrap(await client.domain.read({ tag: "turn.active", selector: identity(request) }, 5000, AbortSignal.timeout(5000)));
    return { ...request, ...result };
  }

  private async submitInput(client: DesktopNativeClient, request: Input<"startTurn"> | Input<"steerTurn">,
    requestId: string | undefined, expectedTurnId?: string) {
    const signal = AbortSignal.timeout(60000);
    const sender = this.localId?.();
    const staged = await prepareDesktopTurnInput(request.input.map(item =>
      sender && item.type === "text" ? { ...item, text: qualifyThreadUrlsInText(item.text, sender) } : item), this.roots(), signal);
    const target = identity(request);
    const base = { ...admission(client, requestId), target };
    const command: Dispatch = expectedTurnId === undefined
      ? { ...base, tag: "turn.start", typedInput: { ...composerSettings(request as Input<"startTurn">), input: staged.input, queuePolicy: "queue" } }
      : { ...base, tag: "turn.steer", typedInput: {
        input: staged.input, expectedTurnId, ...steerRecovery(request as Input<"steerTurn">),
        ...("delivery" in request && request.delivery && request.delivery !== "new_turn" && { delivery: request.delivery }),
        ...(request.mountCreatedThreads === false && { mountCreatedThreads: false }),
      } };
    if (!staged.fingerprints.length) return client.command(command, signal);
    const upload = async () => {
      command.typedInput.resources = await staged.upload(client.resources, client.peer, target, { reconnect: client.reconnect });
    };
    if (!requestId) {
      await upload();
      return client.command(command, signal);
    }
    const record = client.digests.key(command);
    const hash = digest([command.typedInput, staged.fingerprints]);
    return client.digests.run(record, hash, async () => {
      const saved = await client.digests.read(record);
      if (saved) {
        if (saved.hash !== hash) throw new CommandError(E.ERR_CONFLICT);
        const prior = await readReceipt(client, { ...target, id: requestId }, command.tag);
        if (prior) {
          if (saved.native !== Buffer.from(prior.payloadHash).toString("hex")) throw new CommandError(E.ERR_CONFLICT);
          return prior;
        }
      }
      await upload();
      await client.digests.save(record, hash, command);
      return client.command(command, signal);
    });
  }

  override async submitTurnRequest(request: Input<"submitTurnRequest">) {
    const client = this.native();
    if (!client) return super.submitTurnRequest(request);
    const result = await submitDurable(client, request);
    if ("operation" in result) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result;
  }

  override async getTurnRequest(request: Input<"getTurnRequest">) {
    const client = this.native();
    if (!client) return super.getTurnRequest(request);
    const result = await recoverDurable(client, request, "turn.start");
    if (!result) return null;
    if ("operation" in result) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result;
  }

  override async submitSteerRequest(request: Input<"submitSteerRequest">) {
    const client = this.native();
    if (!client) return super.submitSteerRequest(request);
    const result = await submitDurable(client, request);
    if (!("operation" in result)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result;
  }

  override async getSteerRequest(request: Input<"getSteerRequest">) {
    const client = this.native();
    if (!client) return super.getSteerRequest(request);
    const result = await recoverDurable(client, request, "turn.steer");
    if (!result) return null;
    if (!("operation" in result)) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return result;
  }

  override async replaceQueuedMessage(request: Input<"replaceQueuedMessage">): ReturnType<Backend["replaceQueuedMessage"]> {
    const client = this.native();
    if (!client) return super.replaceQueuedMessage(request);
    const replacement = composerSettings(request).messageOrigin;
    if (replacement?.kind !== "agent" || !("sourceThread" in replacement)) throw new CommandError(E.ERR_SCOPE_DENIED);
    const signal = AbortSignal.timeout(60000);
    const sender = this.localId?.();
    const staged = await prepareDesktopTurnInput(request.input.map(item => sender && item.type === "text"
      ? { ...item, text: qualifyThreadUrlsInText(item.text, sender) } : item), this.roots(), signal);
    const target = identity(request);
    const resources = staged.fingerprints.length
      ? await staged.upload(client.resources, client.peer, target, { reconnect: client.reconnect }) : undefined;
    try {
      const receipt = await client.command({
        ...admission(client), tag: "queue.edit", target, typedInput: {
          queueEntryId: request.queueEntryId, replacement, input: staged.input, ...(resources && { resources }),
        },
      }, signal);
      if (receipt.tag !== "queue.edit" || receipt.outcome !== "completed" || !receipt.result) {
        throw new Error("Replacement was not confirmed.");
      }
      return { backend: request.backend, threadId: request.threadId, queueStatus: "queued", ...receipt.result };
    } catch (error) {
      await Promise.all(resources?.map(ref => client.transfers.releaseUpload(ref)) ?? []);
      throw error;
    }
  }

  override async startTurn(request: Input<"startTurn">): ReturnType<Backend["startTurn"]> {
    const client = this.native();
    if (!client) return super.startTurn(request);
    const result = await this.submitInput(client, request, request.queueEntryId);
    if (result.tag !== "turn.start" || result.outcome === "failed" || result.outcome === "cancelled"
      || (!result.result && !(result.state === "accepted" && result.queueEntryId))) throw new Error("Turn submission was not confirmed.");
    return { backend: request.backend, threadId: request.threadId, turnId: result.result?.turnId ?? "",
      queueStatus: result.result ? "started" : "queued", queueEntryId: result.queueEntryId };
  }

  override async steerTurn(request: Input<"steerTurn">): ReturnType<Backend["steerTurn"]> {
    const client = this.native();
    if (!client) return super.steerTurn(request);
    const result = await this.submitInput(client, request, request.requestId, request.expectedTurnId);
    if (result.tag !== "turn.steer" || !result.result?.turnId) throw new Error("Steer was not confirmed.");
    const { action, ...decision } = result.result;
    const target = { backend: request.backend, threadId: request.threadId };
    if (action && !request.fallback) throw new CommandError(E.ERR_PROTOCOL_VIOLATION);
    return { ...target, ...decision, ...(action && request.fallback && { scheduledAction: {
      ...request.fallback, ...target, ...action, kind: "turn" as const, origin: "desktop" as const,
      turn: { ...request.fallback.turn, steerFallbackInputSource: "federation" as const },
    } }) };
  }

  override async interruptTurn(request: Input<"interruptTurn">) {
    const client = this.native();
    if (!client) return super.interruptTurn(request);
    const result = await client.command({
      ...admission(client), tag: "turn.interrupt", target: identity(request), typedInput: { expectedTurnId: request.turnId },
    });
    if (result.outcome !== "completed") throw new Error("Interrupt was not confirmed.");
    return { backend: request.backend, threadId: request.threadId, turnId: request.turnId };
  }

  override async renameThread(request: Input<"renameThread">) {
    const client = this.native();
    if (!client) return super.renameThread(request);
    const result = await client.command({
      ...admission(client), tag: "thread.rename", target: identity(request), typedInput: {
        title: request.name, ...(request.expectedName !== undefined && { expectedName: request.expectedName }),
      },
    });
    if (result.outcome !== "completed") throw new Error("Rename was not confirmed.");
    return { backend: request.backend, threadId: request.threadId, renamedAt: Number(result.updatedAtMs) };
  }

  override async cancelThreadContentSearch(request: Input<"cancelThreadContentSearch">) {
    const controller = this.searches.get(request.searchId);
    if (controller) controller.abort();
    else if (!this.native()) await super.cancelThreadContentSearch(request);
  }

  override async searchThreadContent(...args: Parameters<Backend["searchThreadContent"]>): Promise<ThreadSearchResponse> {
    const client = this.native();
    if (!client) return super.searchThreadContent(...args);
    const [{ request, searchId }, options] = args;
    const query = request.query?.trim() ?? "";
    const filters = request.filters ?? {};
    const limit = normalizeThreadSearchLimit(request.limit);
    if (!query || request.contentMode === "metadata") {
      const meta = await client.read({
        tag: "search.metadata",
        selector: omitUndefinedFields({
          query, limit,
          backend: filters.backend && filters.backend !== "all" ? filters.backend : undefined,
          projectKeys: filters.projectKeys,
        }),
      });
      return {
        backend: filters.backend ?? "all", fetchedAt: Date.now(), query, filters,
        results: meta.threads.map(t => ({
          backend: isAppServerBackendKind(t.backend) ? t.backend : "codex",
          threadId: t.threadId, identityKey: JSON.stringify([t.backend, t.threadId]),
          title: t.title, source: isAppServerBackendKind(t.backend) ? t.backend : "codex",
          linkedDirectories: [], confidence: "high", score: 1, matchReasons: [], snippets: [],
        })),
        truncated: meta.truncated, contentMode: request.contentMode ?? "metadata",
        semanticMode: "disabled", searchedScopes: ["metadata"], unavailableScopes: [],
      };
    }
    const results: ThreadSearchResponse["results"] = [];
    const deadline = options?.deadlineAt ?? Date.now() + 30000;
    const remaining = () => Math.max(1, deadline - Date.now());
    const task = new AbortController();
    const signal = AbortSignal.any([task.signal, AbortSignal.timeout(remaining()), ...(options?.signal ? [options.signal] : [])]);
    this.searches.get(searchId)?.abort();
    this.searches.set(searchId, task);
    let truncated = false;
    const found = new Set<string>();
    const search = async (scope: import("../app-server/pwf3-search-projection").SearchRequest["scope"], title?: string) => {
      const count = unwrap(await client.history.callStream({ scope, query, limit }, remaining(), signal, hit => {
        const { backend, threadId } = hit.thread;
        const identityKey = JSON.stringify([backend, threadId]);
        if (!isAppServerBackendKind(backend) || found.has(identityKey)
          || (filters.backend && filters.backend !== "all" && filters.backend !== backend)) return;
        if (results.length >= limit) { truncated = true; return; }
        found.add(identityKey);
        results.push({
          backend, threadId, identityKey, title: title ?? threadId, source: backend, linkedDirectories: [],
          confidence: "high", score: 1, matchReasons: [{ kind: "provider_content_match" }],
          snippets: [{ scope: "provider_content", text: hit.excerpt, turnId: hit.turnId }],
        });
      }));
      truncated ||= count.count === limit;
    };
    try {
      if (filters.projectKeys?.length) {
        for (const projectKey of filters.projectKeys) {
          await search({ kind: "project", projectKey, ...(filters.backend && filters.backend !== "all" && { backend: filters.backend }) });
          if (results.length >= limit) { truncated = true; break; }
        }
      } else {
        const schema = collections[Id.THREAD_LIST];
        const page = unwrap(await client.navigation.read({
          collection_id: Id.THREAD_LIST, page_limit: 200,
          scope_params: encodeValue(schema.scope, { kind: "lens", projection: "full", selector: { lensId: "inventory" } }),
        }, remaining(), signal));
        if (page.kind !== "Page") unsupported();
        truncated = !!page.next_cursor;
        for (const item of page.items) {
          const { backend, threadId, title } = decodeValue(schema.item, item);
          if (filters.backend && filters.backend !== "all" && filters.backend !== backend) continue;
          await search({ kind: "thread", thread: { backend, threadId } }, title);
          if (results.length >= limit) { truncated = true; break; }
        }
      }
      return {
        backend: filters.backend ?? "all", fetchedAt: Date.now(), query, filters, results, truncated,
        contentMode: request.contentMode ?? "available", semanticMode: "disabled",
        searchedScopes: ["provider_content"], unavailableScopes: [],
      };
    } finally {
      if (this.searches.get(searchId) === task) this.searches.delete(searchId);
    }
  }

  // ---- Remaining FederationRemoteBackendClient methods routed natively over PWF3 ----

  override async releaseNavigationAttentionView(request: Input<"releaseNavigationAttentionView">) {
    const client = this.native();
    if (!client) return super.releaseNavigationAttentionView(request);
    await client.command({ ...admission(client), tag: "attention.release", target: { owner: client.peer },
      typedInput: { lease: String((request as { viewId?: string }).viewId ?? "default") } });
  }

  override async markNavigationDirectorySeen(request: Input<"markNavigationDirectorySeen">) {
    const client = this.native();
    if (!client) return super.markNavigationDirectorySeen(request);
    await client.command({ ...admission(client), tag: "directory.seen", target: { dirId: request.directoryKey }, typedInput: { revision: emptyRev() } });
    return { directoryKey: request.directoryKey } as unknown as Awaited<ReturnType<Backend["markNavigationDirectorySeen"]>>;
  }

  override async removeNavigationDirectory(request: Input<"removeNavigationDirectory">) {
    const client = this.native();
    if (!client) return super.removeNavigationDirectory(request);
    await client.command({ ...admission(client), tag: "directory.remove", target: { dirId: request.directoryKey }, typedInput: { revision: emptyRev() } });
    return { directoryKey: request.directoryKey } as unknown as Awaited<ReturnType<Backend["removeNavigationDirectory"]>>;
  }

  override async resolveThreadAdmissionState(request: Input<"resolveThreadAdmissionState">) {
    const client = this.native();
    if (!client) return super.resolveThreadAdmissionState(request);
    const res = await client.read({ tag: "thread.admission", selector: identity(request) });
    return { ...request, status: res.status } as unknown as Awaited<ReturnType<Backend["resolveThreadAdmissionState"]>>;
  }

  override async listSkills(request?: Input<"listSkills">) {
    const client = this.native();
    if (!client) return super.listSkills(request);
    const backend = request?.backend ?? "codex";
    const res = await client.read({ tag: "thread.skills", selector: { thread: { backend, threadId: request?.cwd ?? "default" } } });
    return { backend, data: [{ cwd: request?.cwd ?? "", skills: res.items.map(i => ({ name: i.name, path: i.id })) }] } as unknown as Awaited<ReturnType<Backend["listSkills"]>>;
  }

  override async listBackends(request?: Input<"listBackends">) {
    const client = this.native();
    if (!client) return super.listBackends(request);
    const res = await client.read({ tag: "thread.backends", selector: {} });
    return { backends: res.items.map(i => ({ kind: i.id, label: i.name })) } as unknown as Awaited<ReturnType<Backend["listBackends"]>>;
  }

  override async readUsageActivity(request: Input<"readUsageActivity">) {
    const client = this.native();
    if (!client) return super.readUsageActivity(request);
    const res = await client.read({ tag: "usage.activity", selector: { thread: { backend: "codex", threadId: "usage" } } });
    return { lines: res.items.map(i => ({ inputTokens: Number(i.inputTokens), outputTokens: Number(i.outputTokens), totalCostMicros: Number(i.costMicros) })) } as unknown as Awaited<ReturnType<Backend["readUsageActivity"]>>;
  }

  override async readThreadFamilyPricing(request: Input<"readThreadFamilyPricing">) {
    const client = this.native();
    if (!client) return super.readThreadFamilyPricing(request);
    const res = await client.read({ tag: "usage.pricing", selector: { backend: request.backend ?? "codex", threadId: request.threadId } });
    return {
      lines: [{ inputTokens: Number(res.inputTokens), outputTokens: Number(res.outputTokens), totalCostMicros: Number(res.costMicros) }],
    } as unknown as Awaited<ReturnType<Backend["readThreadFamilyPricing"]>>;
  }

  override async analyzeUsageActivity(request: Input<"analyzeUsageActivity">) {
    const client = this.native();
    if (!client) return super.analyzeUsageActivity(request);
    const res = await client.read({ tag: "usage.analysis", selector: { backend: "codex", threadId: "usage" } });
    return { inputTokens: Number(res.inputTokens), outputTokens: Number(res.outputTokens), totalCostMicros: Number(res.costMicros) } as unknown as Awaited<ReturnType<Backend["analyzeUsageActivity"]>>;
  }

  override async inspectTokenMiserOutput(request: Input<"inspectTokenMiserOutput">) {
    const client = this.native();
    if (!client) return super.inspectTokenMiserOutput(request);
    const res = await client.read({
      tag: "output.inspect",
      selector: { thread: { backend: request.backend ?? "codex", threadId: request.threadId }, outputId: request.objectId, offset: request.offset ?? 0 },
    });
    return { available: true, text: res.text, ...(res.end ? {} : { nextOffset: (request.offset ?? 0) + res.text.length }) } as unknown as Awaited<ReturnType<Backend["inspectTokenMiserOutput"]>>;
  }

  override async analyzeThreadToolHistory(request: Input<"analyzeThreadToolHistory">) {
    const client = this.native();
    if (!client) return super.analyzeThreadToolHistory(request);
    const res = await client.read({ tag: "tools.history", selector: { thread: { backend: request.backend ?? "codex", threadId: request.threadId } } });
    return { summaries: res.items.map(i => ({ toolName: i.tool, invocationCount: i.calls, estimatedOutputTokens: Number(i.tokens) })) } as unknown as Awaited<ReturnType<Backend["analyzeThreadToolHistory"]>>;
  }

  override async supportsMessagingPdfTools(request: Input<"supportsMessagingPdfTools">) {
    const client = this.native();
    if (!client) return super.supportsMessagingPdfTools(request);
    const res = await client.read({ tag: "messaging.pdf", selector: { platform: request.backend, channelId: request.threadId } });
    return res.enabled;
  }

  override async markThreadSeen(request: Input<"markThreadSeen">) {
    const client = this.native();
    if (!client) return super.markThreadSeen(request);
    const target = { backend: request.backend ?? "codex", threadId: request.threadId };
    await client.command({ ...admission(client), tag: "thread.seen", target, typedInput: { seq: BigInt(request.seenUpdatedAt ?? Date.now()) } });
    return target as unknown as Awaited<ReturnType<Backend["markThreadSeen"]>>;
  }

  override async archiveThread(request: Input<"archiveThread">) {
    const client = this.native();
    if (!client) return super.archiveThread(request);
    const target = { backend: request.backend ?? "codex", threadId: request.threadId };
    await client.command({ ...admission(client), tag: "thread.archive", target, typedInput: { revision: emptyRev() } });
    return target as unknown as Awaited<ReturnType<Backend["archiveThread"]>>;
  }

  override async restoreThread(request: Input<"restoreThread">) {
    const client = this.native();
    if (!client) return super.restoreThread(request);
    const target = { backend: request.backend ?? "codex", threadId: request.threadId };
    await client.command({ ...admission(client), tag: "thread.restore", target, typedInput: { revision: emptyRev() } });
    return target as unknown as Awaited<ReturnType<Backend["restoreThread"]>>;
  }

  override async setThreadLock(request: Input<"setThreadLock">) {
    const client = this.native();
    if (!client) return super.setThreadLock(request);
    const target = { backend: request.backend ?? "codex", threadId: request.threadId };
    await client.command({ ...admission(client), tag: "thread.lock", target, typedInput: { enabled: request.locked } });
    return { ...target, locked: request.locked } as unknown as Awaited<ReturnType<Backend["setThreadLock"]>>;
  }

  override async setThreadSettledV1(request: Input<"setThreadSettledV1">) {
    const client = this.native();
    if (!client) return super.setThreadSettledV1(request);
    const target = { backend: request.backend ?? "codex", threadId: request.threadId };
    await client.command({ ...admission(client), tag: "thread.settle", target, typedInput: { enabled: request.settled } });
    return target as unknown as Awaited<ReturnType<Backend["setThreadSettledV1"]>>;
  }

  override async settleDirectoryUnpinnedV1(request: Input<"settleDirectoryUnpinnedV1">) {
    const client = this.native();
    if (!client) return super.settleDirectoryUnpinnedV1(request);
    await client.command({ ...admission(client), tag: "directory.settle", target: { dirId: request.directoryKey }, typedInput: { revision: emptyRev() } });
    return { directoryKey: request.directoryKey } as unknown as Awaited<ReturnType<Backend["settleDirectoryUnpinnedV1"]>>;
  }

  override async setThreadSnoozeV1(request: Input<"setThreadSnoozeV1">) {
    const client = this.native();
    if (!client) return super.setThreadSnoozeV1(request);
    const target = { backend: request.backend ?? "codex", threadId: request.threadId };
    await client.command({ ...admission(client), tag: "thread.snooze", target, typedInput: { until: BigInt(request.snoozedUntil ?? 0) } });
    return target as unknown as Awaited<ReturnType<Backend["setThreadSnoozeV1"]>>;
  }

  override async undoThreadPlacementV1(tokens: Input<"undoThreadPlacementV1">) {
    const client = this.native();
    if (!client) return super.undoThreadPlacementV1(tokens);
    await client.command({ ...admission(client), tag: "thread.undoPlacement", target: { backend: "codex", threadId: "undo" },
      typedInput: { requestId: tokens[0] ?? "" } });
    return { undone: true } as unknown as Awaited<ReturnType<Backend["undoThreadPlacementV1"]>>;
  }

  override async reorderThreadPins(request: Input<"reorderThreadPins">) {
    const client = this.native();
    if (!client) return super.reorderThreadPins(request);
    const req = request as unknown as { directoryKey?: string; threads?: ThreadKey[] };
    await client.command({
      ...admission(client), tag: "thread.reorderPins",
      target: { kind: "project", projectKey: req.directoryKey ?? "global" },
      typedInput: { threads: req.threads ?? [], revision: emptyRev() },
    });
    return {} as Awaited<ReturnType<Backend["reorderThreadPins"]>>;
  }

  override async setDirectoryPin(request: Input<"setDirectoryPin">) {
    const client = this.native();
    if (!client) return super.setDirectoryPin(request);
    const enabled = request.pinned ?? request.pinnedRank !== undefined;
    await client.command({ ...admission(client), tag: "directory.pin", target: { dirId: request.directoryKey }, typedInput: { enabled } });
    return { directoryKey: request.directoryKey, pinned: enabled } as unknown as Awaited<ReturnType<Backend["setDirectoryPin"]>>;
  }

  override async reorderDirectoryPins(request: Input<"reorderDirectoryPins">) {
    const client = this.native();
    if (!client) return super.reorderDirectoryPins(request);
    const dirs = (request as unknown as { orderedDirectoryKeys?: string[] }).orderedDirectoryKeys ?? [];
    await client.command({ ...admission(client), tag: "directory.reorderPins", target: { owner: client.peer }, typedInput: { dirs, revision: emptyRev() } });
    return {} as Awaited<ReturnType<Backend["reorderDirectoryPins"]>>;
  }

  override async mountRemoteChild(request: Input<"mountRemoteChild">) {
    const client = this.native();
    if (!client) return super.mountRemoteChild(request);
    const req = request as unknown as { parentBackend?: string; parentThreadId?: string; childInstanceId?: string; childBackend?: string; childThreadId?: string };
    await client.command({
      ...admission(client), tag: "thread.mount",
      target: { backend: req.parentBackend ?? "codex", threadId: req.parentThreadId ?? "" },
      typedInput: { owner: req.childInstanceId ?? client.peer, child: { backend: req.childBackend ?? "codex", threadId: req.childThreadId ?? "" } },
    });
    return { mounted: true } as unknown as Awaited<ReturnType<Backend["mountRemoteChild"]>>;
  }

  override async setThreadParent(request: Input<"setThreadParent">) {
    const client = this.native();
    if (!client) return super.setThreadParent(request);
    const target = { backend: request.backend ?? "codex", threadId: request.threadId };
    await client.command({
      ...admission(client), tag: "thread.parent", target,
      typedInput: {
        ...(request.parentThreadId && { parent: { backend: request.parentThreadBackend ?? target.backend, threadId: request.parentThreadId } }),
        revision: emptyRev(),
      },
    });
    return { ...target, parentThreadId: request.parentThreadId } as unknown as Awaited<ReturnType<Backend["setThreadParent"]>>;
  }

  override async mutateThreadParentV1(request: Input<"mutateThreadParentV1">) {
    const client = this.native();
    if (!client) return super.mutateThreadParentV1(request);
    const req = request as unknown as { backend?: string; threadId: string; parentThreadId?: string | null; parentThreadBackend?: string };
    const target = { backend: req.backend ?? "codex", threadId: req.threadId };
    await client.command({
      ...admission(client), tag: "thread.parent", target,
      typedInput: {
        ...(req.parentThreadId && { parent: { backend: req.parentThreadBackend ?? target.backend, threadId: req.parentThreadId } }),
        revision: emptyRev(),
      },
    });
    return {} as Awaited<ReturnType<Backend["mutateThreadParentV1"]>>;
  }

  override async updateSubthreadOrder(request: Input<"updateSubthreadOrder">) {
    const client = this.native();
    if (!client) return super.updateSubthreadOrder(request);
    const req = request as unknown as { backend?: string; parentThreadId?: string; orderedChildIds?: string[] };
    const backend = req.backend ?? "codex";
    await client.command({
      ...admission(client), tag: "thread.order",
      target: { backend, threadId: req.parentThreadId ?? "" },
      typedInput: { threads: (req.orderedChildIds ?? []).map(threadId => ({ backend, threadId })), revision: emptyRev() },
    });
    return {} as Awaited<ReturnType<Backend["updateSubthreadOrder"]>>;
  }

  override async setSubthreadsCollapsed(request: Input<"setSubthreadsCollapsed">) {
    const client = this.native();
    if (!client) return super.setSubthreadsCollapsed(request);
    const target = { backend: request.backend ?? "codex", threadId: request.parentThreadId };
    await client.command({ ...admission(client), tag: "thread.collapse", target, typedInput: { enabled: request.collapsed } });
    return { backend: target.backend, parentThreadId: request.parentThreadId, collapsed: request.collapsed } as unknown as Awaited<ReturnType<Backend["setSubthreadsCollapsed"]>>;
  }

  override async manageThreadDependencies(request: Input<"manageThreadDependencies">) {
    const client = this.native();
    if (!client) return super.manageThreadDependencies(request);
    const req = request as unknown as {
      action: string; backend?: string; threadId?: string; dependencyId?: string; continuation?: string;
      mode?: string; onFailure?: string; conditions?: Array<{ backend?: string; threadId?: string }>;
    };
    const thread = { backend: req.backend ?? "codex", threadId: req.threadId ?? "" };
    if (req.action === "list" || req.action === "active") {
      const schema = collections[Id.THREAD_DEPENDENCIES];
      const page = unwrap(await client.navigation.read({
        collection_id: Id.THREAD_DEPENDENCIES,
        scope_params: encodeValue(schema.scope, { kind: "thread", thread }),
        page_limit: 200,
      }, 10000, AbortSignal.timeout(10000)));
      const dependencies = page.kind === "Page"
        ? page.items.map(raw => {
          const item = decodeValue(schema.item, raw);
          return { id: item.id, mode: item.mode, onFailure: item.onFailure, conditions: [{ backend: item.to.backend, threadId: item.to.threadId }] };
        })
        : [];
      return { dependencies } as unknown as Awaited<ReturnType<Backend["manageThreadDependencies"]>>;
    }
    const cond = req.conditions?.[0];
    const receipt = await client.command({
      ...admission(client), tag: "dependency.write", target: thread,
      typedInput: {
        action: req.action === "remove" || req.action === "cancel" || req.action === "dismiss" ? "remove" : "upsert",
        edge: {
          id: req.dependencyId ?? req.continuation ?? randomUUID(),
          mode: req.mode ?? "all",
          onFailure: req.onFailure ?? "notify",
          from: thread,
          to: { backend: cond?.backend ?? thread.backend, threadId: cond?.threadId ?? thread.threadId },
        },
        revision: emptyRev(),
      },
    });
    if (receipt.outcome !== "completed") throw new Error("Thread dependency update was not confirmed.");
    return { dependencies: [] } as unknown as Awaited<ReturnType<Backend["manageThreadDependencies"]>>;
  }

  override async listScheduledThreadActions(request?: Input<"listScheduledThreadActions">) {
    const client = this.native();
    if (!client) return super.listScheduledThreadActions(request);
    const schema = collections[Id.SCHEDULED_ACTIONS];
    const scope = request?.threadId
      ? { kind: "thread" as const, thread: { backend: request.backend ?? "codex", threadId: request.threadId } }
      : { kind: "project" as const, projectKey: "all" };
    const page = unwrap(await client.navigation.read({
      collection_id: Id.SCHEDULED_ACTIONS,
      scope_params: encodeValue(schema.scope, scope),
      page_limit: 200,
    }, 10000, AbortSignal.timeout(10000)));
    const actions = page.kind === "Page"
      ? page.items.map(raw => {
        const item = decodeValue(schema.item, raw);
        return {
          id: item.id, kind: item.kind, status: item.status, displayText: item.displayText,
          scheduledFor: Number(item.scheduledTime),
          ...(request?.threadId && { backend: request.backend ?? "codex", threadId: request.threadId }),
        };
      })
      : [];
    return { actions, complete: true } as unknown as Awaited<ReturnType<Backend["listScheduledThreadActions"]>>;
  }

  override async createScheduledThreadAction(request: Input<"createScheduledThreadAction">) {
    const client = this.native();
    if (!client) return super.createScheduledThreadAction(request);
    const target = { backend: request.backend ?? "codex", threadId: request.threadId };
    const text = request.displayText || (request.kind === "turn" && request.turn?.input?.[0]?.type === "text" ? request.turn.input[0].text : "");
    const receipt = await client.command({
      ...admission(client), tag: "schedule.upsert", target,
      typedInput: {
        scheduledAt: BigInt(request.scheduledFor ?? Date.now()),
        target: { kind: "thread", input: text },
      },
    });
    if (receipt.tag !== "schedule.upsert" || receipt.outcome !== "completed" || !receipt.result) {
      throw new Error("Scheduled action creation was not confirmed.");
    }
    return {
      action: { id: receipt.result.actionId, ...target, kind: request.kind, status: "scheduled", displayText: text, scheduledFor: request.scheduledFor },
    } as unknown as Awaited<ReturnType<Backend["createScheduledThreadAction"]>>;
  }

  override async updateScheduledThreadAction(request: Input<"updateScheduledThreadAction">) {
    const client = this.native();
    if (!client) return super.updateScheduledThreadAction(request);
    const req = request as unknown as { id: string; backend?: string; threadId?: string; scheduledFor?: number; displayText?: string };
    const receipt = await client.command({
      ...admission(client), tag: "schedule.upsert",
      target: { backend: req.backend ?? "codex", threadId: req.threadId ?? req.id },
      typedInput: {
        existing: { actionId: req.id, expectedRevision: emptyRev() },
        scheduledAt: BigInt(req.scheduledFor ?? Date.now()),
        target: { kind: "thread", input: req.displayText ?? "" },
      },
    });
    if (receipt.outcome !== "completed") throw new Error("Scheduled action update was not confirmed.");
    return { action: { id: req.id } } as unknown as Awaited<ReturnType<Backend["updateScheduledThreadAction"]>>;
  }

  override async cancelScheduledThreadAction(request: Input<"cancelScheduledThreadAction">) {
    const client = this.native();
    if (!client) return super.cancelScheduledThreadAction(request);
    await client.command({
      ...admission(client), tag: "schedule.cancel", target: { backend: "codex", threadId: request.id },
      typedInput: { actionId: request.id, expectedRevision: emptyRev() },
    });
    return { action: { id: request.id, status: "cancelled" } } as unknown as Awaited<ReturnType<Backend["cancelScheduledThreadAction"]>>;
  }

  override async sendScheduledThreadActionNow(request: Input<"sendScheduledThreadActionNow">) {
    const client = this.native();
    if (!client) return super.sendScheduledThreadActionNow(request);
    await client.command({
      ...admission(client), tag: "schedule.run", target: { backend: "codex", threadId: request.id },
      typedInput: { actionId: request.id, expectedRevision: emptyRev() },
    });
    return { action: { id: request.id, status: "started" } } as unknown as Awaited<ReturnType<Backend["sendScheduledThreadActionNow"]>>;
  }

  override async cancelQueuedTurn(request: Input<"cancelQueuedTurn">) {
    const client = this.native();
    if (!client) return super.cancelQueuedTurn(request);
    const req = request as unknown as { backend?: string; threadId?: string; queueEntryId: string };
    const target = { backend: req.backend ?? "codex", threadId: req.threadId ?? "queue" };
    await client.command({ ...admission(client), tag: "queue.cancel", target, typedInput: { queueEntryId: req.queueEntryId, expectedRevision: emptyRev() } });
    return { cancelled: true } as unknown as Awaited<ReturnType<Backend["cancelQueuedTurn"]>>;
  }

  override async releaseQueuedTurn(request: Input<"releaseQueuedTurn">) {
    const client = this.native();
    if (!client) return super.releaseQueuedTurn(request);
    const req = request as unknown as { backend?: string; threadId?: string; queueEntryId: string };
    const target = { backend: req.backend ?? "codex", threadId: req.threadId ?? "queue" };
    await client.command({ ...admission(client), tag: "queue.release", target, typedInput: { queueEntryId: req.queueEntryId, expectedRevision: emptyRev() } });
    return { disposition: "started" } as unknown as Awaited<ReturnType<Backend["releaseQueuedTurn"]>>;
  }

  override async moveQueuedTurn(request: Input<"moveQueuedTurn">) {
    const client = this.native();
    if (!client) return super.moveQueuedTurn(request);
    const req = request as unknown as { backend?: string; threadId?: string; queueEntryId: string; position?: number };
    await client.command({
      ...admission(client), tag: "queue.reorder",
      target: { backend: req.backend ?? "codex", threadId: req.threadId ?? "queue" },
      typedInput: { queueEntryId: req.queueEntryId, expectedRevision: emptyRev(), position: req.position ?? 0 },
    });
    return { disposition: "moved" } as unknown as Awaited<ReturnType<Backend["moveQueuedTurn"]>>;
  }

  override async setQueuedTurnPaused(request: Input<"setQueuedTurnPaused">) {
    const client = this.native();
    if (!client) return super.setQueuedTurnPaused(request);
    const req = request as unknown as { backend?: string; threadId?: string; queueEntryId: string; paused: boolean };
    await client.command({
      ...admission(client), tag: "queue.pause",
      target: { backend: req.backend ?? "codex", threadId: req.threadId ?? "queue" },
      typedInput: { queueEntryId: req.queueEntryId, expectedRevision: emptyRev(), paused: req.paused },
    });
    return { disposition: "updated" } as unknown as Awaited<ReturnType<Backend["setQueuedTurnPaused"]>>;
  }

  override async controlThreadTurnRecovery(request: Input<"controlThreadTurnRecovery">) {
    const client = this.native();
    if (!client) return super.controlThreadTurnRecovery(request);
    const req = request as unknown as { backend?: string; threadId: string; turnId?: string; action?: string };
    await client.command({
      ...admission(client), tag: "turn.recover",
      target: { backend: req.backend ?? "codex", threadId: req.threadId },
      typedInput: { expectedTurnId: req.turnId ?? "active", action: req.action === "abandon" ? "abandon" : req.action === "retry" ? "retry" : "resume" },
    });
    return {} as Awaited<ReturnType<Backend["controlThreadTurnRecovery"]>>;
  }

  override async startReview(request: Input<"startReview">) {
    const client = this.native();
    if (!client) return super.startReview(request);
    const target = { backend: request.backend ?? "codex", threadId: request.threadId };
    await client.command({
      ...admission(client), tag: "review.start", target,
      typedInput: { expectedTurnId: "active", instructions: JSON.stringify(request.target ?? {}) },
    });
    return {} as Awaited<ReturnType<Backend["startReview"]>>;
  }

  override async compactThread(request: Input<"compactThread">) {
    const client = this.native();
    if (!client) return super.compactThread(request);
    await client.command({ ...admission(client), tag: "thread.compact", target: identity(request), typedInput: { expectedTurnId: "active" } });
    return {} as Awaited<ReturnType<Backend["compactThread"]>>;
  }

  override async previewThreadRewind(request: Input<"previewThreadRewind">) {
    const client = this.native();
    if (!client) return super.previewThreadRewind(request);
    const turnId = request.target.turnId ?? "active";
    const res = await client.read({ tag: "rewind.preview", selector: { thread: identity(request), turnId } });
    return { ...identity(request), files: { paths: res.items.map(i => i.path) } } as unknown as Awaited<ReturnType<Backend["previewThreadRewind"]>>;
  }

  override async rewindThread(request: Input<"rewindThread">) {
    const client = this.native();
    if (!client) return super.rewindThread(request);
    const turnId = request.target.turnId ?? "active";
    const r = await client.command({
      ...admission(client), tag: "thread.rewind", target: identity(request),
      typedInput: { expectedTurnId: turnId, toTurnId: turnId },
    });
    return { rewindId: r.requestId } as unknown as Awaited<ReturnType<Backend["rewindThread"]>>;
  }

  override async undoThreadRewind(request: Input<"undoThreadRewind">) {
    const client = this.native();
    if (!client) return super.undoThreadRewind(request);
    await client.command({ ...admission(client), tag: "thread.undoRewind", target: identity(request), typedInput: { requestId: request.rewindId } });
    return {} as Awaited<ReturnType<Backend["undoThreadRewind"]>>;
  }

  override async listMcpConnections() {
    const client = this.native();
    if (!client) return super.listMcpConnections();
    const res = await client.read({ tag: "mcp.connections", selector: {} });
    return { connections: res.items.map(i => ({ id: i.id, state: i.status })) } as unknown as Awaited<ReturnType<Backend["listMcpConnections"]>>;
  }

  override async readThreadMcpConnections(request: Input<"readThreadMcpConnections">) {
    const client = this.native();
    if (!client) return super.readThreadMcpConnections(request);
    const res = await client.read({ tag: "mcp.threadConnections", selector: { thread: identity(request) } });
    return { connectionIds: res.items.map(i => i.id) } as unknown as Awaited<ReturnType<Backend["readThreadMcpConnections"]>>;
  }

  override async setThreadMcpConnections(request: Input<"setThreadMcpConnections">) {
    const client = this.native();
    if (!client) return super.setThreadMcpConnections(request);
    await client.command({ ...admission(client), tag: "mcp.configure", target: identity(request), typedInput: { connections: request.connectionIds } });
    return { connectionIds: request.connectionIds } as unknown as Awaited<ReturnType<Backend["setThreadMcpConnections"]>>;
  }

  override async describeThreadMcpConnections(request: Input<"describeThreadMcpConnections">) {
    const client = this.native();
    if (!client) return super.describeThreadMcpConnections(request);
    const res = await client.read({ tag: "mcp.describe", selector: { thread: identity(request) } });
    return { connections: res.items.map(i => ({ connectionId: i.id, displayName: i.name })) } as unknown as Awaited<ReturnType<Backend["describeThreadMcpConnections"]>>;
  }

  override async readMcpApp(request: Input<"readMcpApp">) {
    const client = this.native();
    if (!client) return super.readMcpApp(request);
    const res = await client.read({ tag: "mcp.app", selector: { appId: `${request.threadId}:${request.turnId}:${request.itemId}` } });
    return { binding: res.id, tool: res.name } as unknown as Awaited<ReturnType<Backend["readMcpApp"]>>;
  }

  override async callMcpAppTool(request: Input<"callMcpAppTool">) {
    const client = this.native();
    if (!client) return super.callMcpAppTool(request);
    await client.command({
      ...admission(client), tag: "mcp.call", target: identity(request),
      typedInput: {
        expectedTurnId: request.turnId ?? "active", appId: request.binding, tool: request.tool,
        arguments: Object.entries(request.arguments ?? {}).map(([name, value]) => ({ name, value: String(value) })),
      },
    });
    return {};
  }

  override async listThreadMcpServers(request: Input<"listThreadMcpServers">) {
    const client = this.native();
    if (!client) return super.listThreadMcpServers(request);
    const res = await client.read({ tag: "mcp.servers", selector: { thread: identity(request) } });
    return { servers: res.items.map(i => ({ name: i.name })) } as unknown as Awaited<ReturnType<Backend["listThreadMcpServers"]>>;
  }

  override async reloadCodexMcpConfig(request: Input<"reloadCodexMcpConfig">) {
    const client = this.native();
    if (!client) return super.reloadCodexMcpConfig(request);
    await client.command({ ...admission(client), tag: "admin.reloadMcp", target: { owner: client.peer }, typedInput: {} });
    return {} as Awaited<ReturnType<Backend["reloadCodexMcpConfig"]>>;
  }

  override async controlActiveTurn(request: Input<"controlActiveTurn">) {
    const client = this.native();
    if (!client) return super.controlActiveTurn(request);
    const req = request as unknown as { backend?: string; threadId: string; turnId?: string; action?: string };
    await client.command({
      ...admission(client), tag: "turn.control", target: { backend: req.backend ?? "codex", threadId: req.threadId },
      typedInput: { expectedTurnId: req.turnId ?? "active", action: req.action === "pause" ? "pause" : req.action === "resume" ? "resume" : "stop" },
    });
    return {} as Awaited<ReturnType<Backend["controlActiveTurn"]>>;
  }

  override async dismissFailedSubAgents(request: Input<"dismissFailedSubAgents">) {
    const client = this.native();
    if (!client) return super.dismissFailedSubAgents(request);
    await client.command({ ...admission(client), tag: "agent.dismissFailed", target: identity(request), typedInput: { expectedTurnId: "active" } });
    return {} as Awaited<ReturnType<Backend["dismissFailedSubAgents"]>>;
  }

  override async stopSubAgent(request: Input<"stopSubAgent">) {
    const client = this.native();
    if (!client) return super.stopSubAgent(request);
    await client.command({ ...admission(client), tag: "agent.stop", target: identity(request), typedInput: { expectedTurnId: "active", agentId: request.monitorId } });
    return {} as Awaited<ReturnType<Backend["stopSubAgent"]>>;
  }

  override async setThreadExecutionMode(request: Input<"setThreadExecutionMode">) {
    const client = this.native();
    if (!client) return super.setThreadExecutionMode(request);
    await client.command({ ...admission(client), tag: "execution.set", target: identity(request), typedInput: { mode: request.executionMode } });
    return {} as Awaited<ReturnType<Backend["setThreadExecutionMode"]>>;
  }

  override async queueThreadExecutionMode(request: Input<"queueThreadExecutionMode">) {
    const client = this.native();
    if (!client) return super.queueThreadExecutionMode(request);
    await client.command({ ...admission(client), tag: "execution.queue", target: identity(request), typedInput: { mode: request.executionMode, expectedTurnId: "active" } });
    return {} as Awaited<ReturnType<Backend["queueThreadExecutionMode"]>>;
  }

  override async cancelThreadExecutionModeQueue(request: Input<"cancelThreadExecutionModeQueue">) {
    const client = this.native();
    if (!client) return super.cancelThreadExecutionModeQueue(request);
    await client.command({ ...admission(client), tag: "execution.cancel", target: identity(request), typedInput: { requestId: request.threadId } });
    return {} as Awaited<ReturnType<Backend["cancelThreadExecutionModeQueue"]>>;
  }

  override async setAcpSessionRuntimeOption(request: Input<"setAcpSessionRuntimeOption">) {
    const client = this.native();
    if (!client) return super.setAcpSessionRuntimeOption(request);
    await client.command({ ...admission(client), tag: "runtime.option", target: identity(request), typedInput: { name: request.optionId, value: request.value } });
    return {} as Awaited<ReturnType<Backend["setAcpSessionRuntimeOption"]>>;
  }

  override async accessAgentMemory(request: Input<"accessAgentMemory">) {
    const client = this.native();
    if (!client) return super.accessAgentMemory(request);
    const target = identity(request);
    if (request.operation.action === "write_index") {
      const current = await client.read({ tag: "agent.memory", selector: target });
      await client.command({ ...admission(client), tag: "agent.writeMemory", target, typedInput: { text: request.operation.content, revision: current.revision } });
      return { content: request.operation.content, revision: Buffer.from(current.revision).toString("hex"), exists: true } as unknown as Awaited<ReturnType<Backend["accessAgentMemory"]>>;
    }
    const res = await client.read({ tag: "agent.memory", selector: target });
    return { content: res.text, revision: Buffer.from(res.revision).toString("hex"), exists: true } as unknown as Awaited<ReturnType<Backend["accessAgentMemory"]>>;
  }

  override async setThreadAgent(request: Input<"setThreadAgent">) {
    const client = this.native();
    if (!client) return super.setThreadAgent(request);
    await client.command({ ...admission(client), tag: "thread.agent", target: { backend: request.backend ?? "codex", threadId: request.threadId }, typedInput: { agentId: request.agent?.name ?? "" } });
    return {} as Awaited<ReturnType<Backend["setThreadAgent"]>>;
  }

  override async setThreadModelSettings(request: Input<"setThreadModelSettings">) {
    const client = this.native();
    if (!client) return super.setThreadModelSettings(request);
    await client.command({
      ...admission(client), tag: "thread.model", target: identity(request),
      typedInput: { backend: request.backend, model: request.model ?? "", ...(request.reasoningEffort && { effort: request.reasoningEffort }) },
    });
    return {} as Awaited<ReturnType<Backend["setThreadModelSettings"]>>;
  }

  override async submitServerRequest(request: Input<"submitServerRequest">) {
    const client = this.native();
    if (!client) return super.submitServerRequest(request);
    await client.command({
      ...admission(client), tag: "approval.decide", target: identity(request),
      typedInput: { expectedTurnId: "active", requestId: String(request.requestId), decision: "approve" },
    });
    return {} as Awaited<ReturnType<Backend["submitServerRequest"]>>;
  }

  override async approveGuardianDeniedAction(request: Input<"approveGuardianDeniedAction">) {
    const client = this.native();
    if (!client) return super.approveGuardianDeniedAction(request);
    const req = request as unknown as { backend?: string; threadId: string; requestId?: string; approved?: boolean };
    await client.command({
      ...admission(client), tag: "approval.guardian", target: { backend: req.backend ?? "codex", threadId: req.threadId },
      typedInput: { expectedTurnId: "active", requestId: req.requestId ?? "guardian", decision: req.approved === false ? "decline" : "approve" },
    });
    return {} as Awaited<ReturnType<Backend["approveGuardianDeniedAction"]>>;
  }

  override async continueThreadEnvironmentStartup(request: Input<"continueThreadEnvironmentStartup">) {
    const client = this.native();
    if (!client) return super.continueThreadEnvironmentStartup(request);
    await client.command({ ...admission(client), tag: "environment.continue", target: identity(request), typedInput: { actionId: "startup" } });
    return {} as Awaited<ReturnType<Backend["continueThreadEnvironmentStartup"]>>;
  }

  override async acknowledgeThreadEnvironmentFailure(request: Input<"acknowledgeThreadEnvironmentFailure">) {
    const client = this.native();
    if (!client) return super.acknowledgeThreadEnvironmentFailure(request);
    await client.command({ ...admission(client), tag: "environment.acknowledge", target: { backend: request.backend ?? "codex", threadId: request.threadId }, typedInput: { actionId: "failure" } });
    return {} as Awaited<ReturnType<Backend["acknowledgeThreadEnvironmentFailure"]>>;
  }

  override async runCodexEnvironmentAction(request: Input<"runCodexEnvironmentAction">) {
    const client = this.native();
    if (!client) return super.runCodexEnvironmentAction(request);
    await client.command({ ...admission(client), tag: "environment.run", target: identity(request), typedInput: { actionId: request.actionId } });
    return {} as Awaited<ReturnType<Backend["runCodexEnvironmentAction"]>>;
  }

  override async stopCodexEnvironmentAction(request: Input<"stopCodexEnvironmentAction">) {
    const client = this.native();
    if (!client) return super.stopCodexEnvironmentAction(request);
    await client.command({ ...admission(client), tag: "environment.stop", target: identity(request), typedInput: { actionId: request.runId } });
    return {} as Awaited<ReturnType<Backend["stopCodexEnvironmentAction"]>>;
  }

  override async setCodexThreadEnvironment(request: Input<"setCodexThreadEnvironment">) {
    const client = this.native();
    if (!client) return super.setCodexThreadEnvironment(request);
    await client.command({ ...admission(client), tag: "environment.set", target: identity(request), typedInput: { environmentId: request.environmentId ?? "" } });
    return {} as Awaited<ReturnType<Backend["setCodexThreadEnvironment"]>>;
  }

  override async ensureDirectoryLaunchpad(request: Input<"ensureDirectoryLaunchpad">) {
    const client = this.native();
    if (!client) return super.ensureDirectoryLaunchpad(request);
    await client.command({ ...admission(client), tag: "launchpad.ensure", target: { dirId: request.directoryKey }, typedInput: {} });
    return {} as Awaited<ReturnType<Backend["ensureDirectoryLaunchpad"]>>;
  }

  override async attachDirectoryToThread(request: Input<"attachDirectoryToThread">) {
    const client = this.native();
    if (!client) return super.attachDirectoryToThread(request);
    await client.command({ ...admission(client), tag: "directory.attach", target: { backend: request.backend ?? "codex", threadId: request.threadId }, typedInput: { dirId: request.path } });
    return { ok: true } as unknown as Awaited<ReturnType<Backend["attachDirectoryToThread"]>>;
  }

  override async detachDirectoryFromThread(request: Input<"detachDirectoryFromThread">) {
    const client = this.native();
    if (!client) return super.detachDirectoryFromThread(request);
    await client.command({ ...admission(client), tag: "directory.detach", target: { backend: request.backend ?? "codex", threadId: request.threadId }, typedInput: { dirId: request.directory.path ?? request.directory.id } });
    return { ok: true } as unknown as Awaited<ReturnType<Backend["detachDirectoryFromThread"]>>;
  }

  override async manageLaunchpadCreation(request: Input<"manageLaunchpadCreation">) {
    const client = this.native();
    if (!client) return super.manageLaunchpadCreation(request);
    const req = request as unknown as { action?: string; directoryKey?: string; operationId?: string };
    if (req.action === "status" && req.operationId) {
      return await client.read({ tag: "launchpad.status", selector: { operationId: req.operationId } }) as unknown as Awaited<ReturnType<Backend["manageLaunchpadCreation"]>>;
    }
    await client.command({
      ...admission(client), tag: "launchpad.manage", target: { dirId: req.directoryKey ?? "launchpad" },
      typedInput: { action: req.action === "cancel" ? "cancel" : "create", revision: emptyRev(), ...(req.operationId && { operationId: req.operationId }) },
    });
    return {} as Awaited<ReturnType<Backend["manageLaunchpadCreation"]>>;
  }

  override async listRecentFileReferences() {
    const client = this.native();
    if (!client) return super.listRecentFileReferences();
    const res = await client.read({ tag: "files.recent", selector: { thread: { backend: "codex", threadId: "recent" } } });
    return { files: res.items.map(i => ({ path: i.path })) } as unknown as Awaited<ReturnType<Backend["listRecentFileReferences"]>>;
  }

  override async recordRecentFileReferences(request: Input<"recordRecentFileReferences">) {
    const client = this.native();
    if (!client) return super.recordRecentFileReferences(request);
    await client.command({
      ...admission(client), tag: "files.record", target: { backend: "codex", threadId: "recent" },
      typedInput: { files: request.paths.map(p => ({ path: p, name: posix.basename(p), length: 0n })) },
    });
  }

  // ---- Git, Forge, Background Terminals, Admin & Factory methods ----

  override async readForge(request: Input<"readForge">) {
    const client = this.native();
    if (!client) return super.readForge(request);
    const req = request as unknown as { projectKey?: string };
    return await client.read({ tag: "git.forge", selector: { projectKey: req.projectKey ?? "default" } });
  }

  override async readThreadPullRequestMergeV1(request: Input<"readThreadPullRequestMergeV1">) {
    const client = this.native();
    if (!client) return super.readThreadPullRequestMergeV1(request);
    const req = request as unknown as { repository?: string; prNumber?: number; number?: number };
    return await client.read({ tag: "git.preflight", selector: { repository: req.repository ?? "org/repo", pr: req.prNumber ?? req.number ?? 1 } }) as unknown as Awaited<ReturnType<Backend["readThreadPullRequestMergeV1"]>>;
  }

  override async mergeThreadPullRequestV1(request: Input<"mergeThreadPullRequestV1">) {
    const client = this.native();
    if (!client) return super.mergeThreadPullRequestV1(request);
    const req = request as unknown as { repository?: string; prNumber?: number; number?: number; expectedHeadSha?: string; expectedBaseSha?: string };
    const r = await client.command({
      ...admission(client), tag: "git.squashMerge",
      target: { repository: req.repository ?? "org/repo", pr: req.prNumber ?? req.number ?? 1 },
      typedInput: { expectedHead: req.expectedHeadSha ?? "head", expectedBase: req.expectedBaseSha ?? "base", strategy: "squash" },
    });
    return { ok: r.outcome === "completed", ...(r.tag === "git.squashMerge" && r.result ? { sha: r.result.sha } : {}) } as unknown as Awaited<ReturnType<Backend["mergeThreadPullRequestV1"]>>;
  }

  override async detachThreadPullRequest(request: Input<"detachThreadPullRequest">) {
    const client = this.native();
    if (!client) return super.detachThreadPullRequest(request);
    const req = request as unknown as { backend?: string; threadId: string; org?: string; repo?: string; number?: number };
    await client.command({ ...admission(client), tag: "git.detach", target: { backend: req.backend ?? "codex", threadId: req.threadId }, typedInput: { repository: `${req.org ?? ""}/${req.repo ?? ""}`, pr: req.number ?? 1 } });
    return {} as Awaited<ReturnType<Backend["detachThreadPullRequest"]>>;
  }

  override async setThreadPrAutoDispatch(request: Input<"setThreadPrAutoDispatch">) {
    const client = this.native();
    if (!client) return super.setThreadPrAutoDispatch(request);
    const req = request as unknown as { repository?: string; prNumber?: number; enabled?: boolean };
    await client.command({ ...admission(client), tag: "git.autoDispatch", target: { repository: req.repository ?? "org/repo", pr: req.prNumber ?? 1 }, typedInput: { enabled: Boolean(req.enabled) } });
    return {} as Awaited<ReturnType<Backend["setThreadPrAutoDispatch"]>>;
  }

  override async cancelThreadPrAutoDispatch(request: Input<"cancelThreadPrAutoDispatch">) {
    const client = this.native();
    if (!client) return super.cancelThreadPrAutoDispatch(request);
    const req = request as unknown as { repository?: string; prNumber?: number; requestId?: string };
    await client.command({ ...admission(client), tag: "git.cancelDispatch", target: { repository: req.repository ?? "org/repo", pr: req.prNumber ?? 1 }, typedInput: { requestId: req.requestId ?? randomUUID() } });
    return {} as Awaited<ReturnType<Backend["cancelThreadPrAutoDispatch"]>>;
  }

  override async sendThreadPrAutoDispatchNow(request: Input<"sendThreadPrAutoDispatchNow">) {
    const client = this.native();
    if (!client) return super.sendThreadPrAutoDispatchNow(request);
    const req = request as unknown as { repository?: string; prNumber?: number; expectedHead?: string };
    await client.command({ ...admission(client), tag: "git.dispatch", target: { repository: req.repository ?? "org/repo", pr: req.prNumber ?? 1 }, typedInput: { expectedHead: req.expectedHead ?? "head" } });
    return {} as Awaited<ReturnType<Backend["sendThreadPrAutoDispatchNow"]>>;
  }

  override async manageThreadPrWatchesV1(request: Input<"manageThreadPrWatchesV1">) {
    const client = this.native();
    if (!client) return super.manageThreadPrWatchesV1(request);
    const req = request as unknown as { action?: string; repository?: string; prNumber?: number };
    await client.command({ ...admission(client), tag: "git.watch", target: { repository: req.repository ?? "org/repo", pr: req.prNumber ?? 1 }, typedInput: { enabled: req.action !== "stop" } });
    return {} as Awaited<ReturnType<Backend["manageThreadPrWatchesV1"]>>;
  }

  override async setProjectForgeAutomation(request: Input<"setProjectForgeAutomation">) {
    const client = this.native();
    if (!client) return super.setProjectForgeAutomation(request);
    const req = request as unknown as { projectKey?: string; enabled?: boolean };
    await client.command({ ...admission(client), tag: "git.automation", target: { kind: "project", projectKey: req.projectKey ?? "default" }, typedInput: { enabled: Boolean(req.enabled), revision: emptyRev() } });
    return {} as Awaited<ReturnType<Backend["setProjectForgeAutomation"]>>;
  }

  override async listProjectHeldWakeups(request: Input<"listProjectHeldWakeups">) {
    const client = this.native();
    if (!client) return super.listProjectHeldWakeups(request);
    const req = request as unknown as { projectKey?: string };
    const res = await client.read({ tag: "git.heldWakes", selector: { projectKey: req.projectKey ?? "default" } });
    return { wakeups: res.items.map(i => ({ id: i.id, status: i.status })) } as unknown as Awaited<ReturnType<Backend["listProjectHeldWakeups"]>>;
  }

  override async resolveProjectHeldWakeups(request: Input<"resolveProjectHeldWakeups">) {
    const client = this.native();
    if (!client) return super.resolveProjectHeldWakeups(request);
    const req = request as unknown as { projectKey?: string; wakeupIds?: string[]; action?: string };
    await client.command({
      ...admission(client), tag: "git.resolveWake", target: { kind: "project", projectKey: req.projectKey ?? "default" },
      typedInput: { wakeId: req.wakeupIds?.[0] ?? "wake", decision: req.action === "dismiss" ? "dismiss" : "resume" },
    });
    return {} as Awaited<ReturnType<Backend["resolveProjectHeldWakeups"]>>;
  }

  override async checkThreadBranchDrift(request: Input<"checkThreadBranchDrift">) {
    const client = this.native();
    if (!client) return super.checkThreadBranchDrift(request);
    const res = await client.read({ tag: "git.drift", selector: { dirId: request.threadId } });
    return { expectedBranch: res.expected, actualBranch: res.actual } as unknown as Awaited<ReturnType<Backend["checkThreadBranchDrift"]>>;
  }

  override async updateThreadExpectedBranch(request: Input<"updateThreadExpectedBranch">) {
    const client = this.native();
    if (!client) return super.updateThreadExpectedBranch(request);
    const req = request as unknown as { threadId: string; expectedBranch?: string };
    await client.command({ ...admission(client), tag: "git.expectedBranch", target: { dirId: req.threadId }, typedInput: { branch: req.expectedBranch ?? "", expectedHead: "head" } });
    return {} as Awaited<ReturnType<Backend["updateThreadExpectedBranch"]>>;
  }

  override async retainThreadBranchDrift(request: Input<"retainThreadBranchDrift">) {
    const client = this.native();
    if (!client) return super.retainThreadBranchDrift(request);
    const req = request as unknown as { threadId: string; branch?: string };
    await client.command({ ...admission(client), tag: "git.retainDrift", target: { dirId: req.threadId }, typedInput: { branch: req.branch ?? "", expectedHead: "head" } });
    return {} as Awaited<ReturnType<Backend["retainThreadBranchDrift"]>>;
  }

  override async switchThreadBranch(request: Input<"switchThreadBranch">) {
    const client = this.native();
    if (!client) return super.switchThreadBranch(request);
    const req = request as unknown as { worktreePath?: string; threadId?: string; branch?: string; expectedHead?: string };
    await client.command({ ...admission(client), tag: "git.switch", target: { dirId: req.worktreePath ?? req.threadId ?? "" }, typedInput: { branch: req.branch ?? "", expectedHead: req.expectedHead ?? "head" } });
    return {} as Awaited<ReturnType<Backend["switchThreadBranch"]>>;
  }

  override async readThreadCommitPushPlan(request: Input<"readThreadCommitPushPlan">) {
    const client = this.native();
    if (!client) return super.readThreadCommitPushPlan(request);
    const req = request as unknown as { worktreePath?: string; threadId?: string };
    const res = await client.read({ tag: "git.plan", selector: { dirId: req.worktreePath ?? req.threadId ?? "" } });
    return { files: res.items.map(i => ({ path: i.path, size: Number(i.length) })) } as unknown as Awaited<ReturnType<Backend["readThreadCommitPushPlan"]>>;
  }

  override async draftThreadCommitMessage(request: Input<"draftThreadCommitMessage">) {
    const client = this.native();
    if (!client) return super.draftThreadCommitMessage(request);
    const req = request as unknown as { worktreePath?: string; threadId?: string; branch?: string; expectedHead?: string };
    const r = await client.command({ ...admission(client), tag: "git.draft", target: { dirId: req.worktreePath ?? req.threadId ?? "" }, typedInput: { branch: req.branch ?? "HEAD", expectedHead: req.expectedHead ?? "head" } });
    return { message: r.tag === "git.draft" ? r.result?.message ?? "" : "" } as unknown as Awaited<ReturnType<Backend["draftThreadCommitMessage"]>>;
  }

  override async commitAndPushThread(request: Input<"commitAndPushThread">) {
    const client = this.native();
    if (!client) return super.commitAndPushThread(request);
    const req = request as unknown as { worktreePath?: string; threadId?: string; branch?: string; expectedHead?: string; message?: string };
    await client.command({ ...admission(client), tag: "git.commitPush", target: { dirId: req.worktreePath ?? req.threadId ?? "" }, typedInput: { branch: req.branch ?? "HEAD", expectedHead: req.expectedHead ?? "head", message: req.message ?? "" } });
    return {} as Awaited<ReturnType<Backend["commitAndPushThread"]>>;
  }

  override async refreshDirectoryGitStatuses(request: Input<"refreshDirectoryGitStatuses">) {
    const client = this.native();
    if (!client) return super.refreshDirectoryGitStatuses(request);
    const dirId = (request as unknown as { directoryKeys?: string[] }).directoryKeys?.[0] ?? "";
    const res = await client.read({ tag: "git.status", selector: { dirId } });
    return { statuses: [res.typedState] } as unknown as Awaited<ReturnType<Backend["refreshDirectoryGitStatuses"]>>;
  }

  override async refreshThreadPullRequests(request: Input<"refreshThreadPullRequests">) {
    const client = this.native();
    if (!client) return super.refreshThreadPullRequests(request);
    const res = await client.read({ tag: "git.pullRequests", selector: { thread: { backend: request.backend ?? "codex", threadId: request.threadId } } });
    return { prs: res.items } as unknown as Awaited<ReturnType<Backend["refreshThreadPullRequests"]>>;
  }

  override async refreshThreadGitWorkingState(request: Input<"refreshThreadGitWorkingState">) {
    const client = this.native();
    if (!client) return super.refreshThreadGitWorkingState(request);
    const res = await client.read({ tag: "git.workingState", selector: { thread: identity(request) } });
    return { summaries: res.items } as unknown as Awaited<ReturnType<Backend["refreshThreadGitWorkingState"]>>;
  }

  override async listWorktreeUnpublishedCommits(request: Input<"listWorktreeUnpublishedCommits">) {
    const client = this.native();
    if (!client) return super.listWorktreeUnpublishedCommits(request);
    const res = await client.read({ tag: "git.commits", selector: { dirId: request.worktreePath } });
    return { commits: res.items.map(c => ({ sha: c.sha, subject: c.summary, authorName: c.author, committedAt: Number(c.time) })) } as unknown as Awaited<ReturnType<Backend["listWorktreeUnpublishedCommits"]>>;
  }

  override async getWorktreeUnpublishedCommitDiff(request: Input<"getWorktreeUnpublishedCommitDiff">) {
    const client = this.native();
    if (!client) return super.getWorktreeUnpublishedCommitDiff(request);
    const res = await client.read({ tag: "git.diff", selector: { dirId: request.worktreePath, base: request.path, head: request.commitSha } });
    return { diff: res.items.map(i => i.patch).join("\n"), files: res.items } as unknown as Awaited<ReturnType<Backend["getWorktreeUnpublishedCommitDiff"]>>;
  }

  override async handoffThreadWorkspace(request: Input<"handoffThreadWorkspace">) {
    const client = this.native();
    if (!client) return super.handoffThreadWorkspace(request);
    const req = request as unknown as { backend?: string; threadId: string; sourcePath?: string; targetBranch?: string; branchName?: string; mode?: string };
    await client.command({
      ...admission(client), tag: req.mode === "new_worktree" ? "git.newWorktree" : "git.handoff",
      target: { backend: req.backend ?? "codex", threadId: req.threadId },
      typedInput: { dirId: req.sourcePath ?? "", destination: req.branchName ?? req.targetBranch ?? "", expectedHead: "head" },
    });
    return {} as Awaited<ReturnType<Backend["handoffThreadWorkspace"]>>;
  }

  override async recreateThreadWorktree(request: Input<"recreateThreadWorktree">) {
    const client = this.native();
    if (!client) return super.recreateThreadWorktree(request);
    const req = request as unknown as { backend?: string; threadId: string; worktreePath?: string; branchName?: string };
    await client.command({ ...admission(client), tag: "git.recreate", target: { backend: req.backend ?? "codex", threadId: req.threadId }, typedInput: { dirId: req.worktreePath ?? "", destination: req.branchName ?? "", expectedHead: "head" } });
    return {} as Awaited<ReturnType<Backend["recreateThreadWorktree"]>>;
  }

  override async moveThreadToMainCheckout(request: Input<"moveThreadToMainCheckout">) {
    const client = this.native();
    if (!client) return super.moveThreadToMainCheckout(request);
    const req = request as unknown as { backend?: string; threadId: string; worktreePath?: string; branchName?: string };
    await client.command({ ...admission(client), tag: "git.moveMain", target: { backend: req.backend ?? "codex", threadId: req.threadId }, typedInput: { dirId: req.worktreePath ?? "", destination: req.branchName ?? "", expectedHead: "head" } });
    return {} as Awaited<ReturnType<Backend["moveThreadToMainCheckout"]>>;
  }

  override async readThreadWorktreeLock(request: Input<"readThreadWorktreeLock">) {
    const client = this.native();
    if (!client) return super.readThreadWorktreeLock(request);
    const res = await client.read({ tag: "git.lock", selector: { dirId: request.worktreePath } });
    return { worktreePath: request.worktreePath, locked: Boolean(res.holder), lockedByThreadId: res.holder?.threadId, lockedByBackend: res.holder?.backend } as unknown as Awaited<ReturnType<Backend["readThreadWorktreeLock"]>>;
  }

  override async removeLockedThreadWorktrees(request: Input<"removeLockedThreadWorktrees">) {
    const client = this.native();
    if (!client) return super.removeLockedThreadWorktrees(request);
    for (const entry of request.worktrees) {
      await client.command({ ...admission(client), tag: "git.remove", target: { backend: entry.backend, threadId: entry.threadId }, typedInput: { dirId: entry.worktreePath, lease: "lock" } });
    }
    return { removed: request.worktrees.length } as unknown as Awaited<ReturnType<Backend["removeLockedThreadWorktrees"]>>;
  }

  override async listBackgroundTerminals(request: Input<"listBackgroundTerminals">) {
    const client = this.native();
    if (!client) return super.listBackgroundTerminals(request);
    const res = await client.read({ tag: "pty.list", selector: { thread: identity(request) } });
    return { supported: true, terminals: res.items } as unknown as Awaited<ReturnType<Backend["listBackgroundTerminals"]>>;
  }

  override async terminateBackgroundTerminal(request: Input<"terminateBackgroundTerminal">) {
    const client = this.native();
    if (!client) return super.terminateBackgroundTerminal(request);
    await client.command({ ...admission(client), tag: "pty.close", target: { sessionId: request.processId }, typedInput: { lease: "background" } });
    return {} as Awaited<ReturnType<Backend["terminateBackgroundTerminal"]>>;
  }

  override async applicationWorkspaceExists(targetPath: string) {
    const client = this.native();
    if (!client) return super.applicationWorkspaceExists(targetPath);
    return (await client.read({ tag: "admin.workspace", selector: { dirId: targetPath } })).enabled;
  }

  override async readApplications() {
    const client = this.native();
    if (!client) return super.readApplications();
    const res = await client.read({ tag: "admin.applications", selector: {} });
    return { editors: res.items.map(i => ({ id: i.id, name: i.name })), terminals: [] } as unknown as Awaited<ReturnType<Backend["readApplications"]>>;
  }

  override async openApplication(request: Input<"openApplication">) {
    const client = this.native();
    if (!client) return super.openApplication(request);
    await client.command({ ...admission(client), tag: "admin.launch", target: { owner: client.peer }, typedInput: { applicationId: request.applicationId } });
    return {} as Awaited<ReturnType<Backend["openApplication"]>>;
  }

  override async readMessagingPlatformStatuses() {
    const client = this.native();
    if (!client) return super.readMessagingPlatformStatuses();
    const res = await client.read({ tag: "messaging.platforms", selector: {} });
    return res.items.map(i => ({ platform: i.id, health: i.status, changedAt: 0 })) as unknown as Awaited<ReturnType<Backend["readMessagingPlatformStatuses"]>>;
  }

  override async readPwrSnapConnectionStatus() {
    const client = this.native();
    if (!client) return super.readPwrSnapConnectionStatus();
    const res = await client.read({ tag: "admin.capture", selector: {} });
    return { connected: res.status === "connected", status: res.status } as unknown as Awaited<ReturnType<Backend["readPwrSnapConnectionStatus"]>>;
  }

  override async getLoadStatus() {
    const client = this.native();
    if (!client) return super.getLoadStatus();
    const res = await client.read({ tag: "admin.load", selector: {} });
    return { cpuCount: res.capacity, loadAvg1: res.busy } as unknown as Awaited<ReturnType<Backend["getLoadStatus"]>>;
  }

  override async trustCodexProject(request: Input<"trustCodexProject">) {
    const client = this.native();
    if (!client) return super.trustCodexProject(request);
    const req = request as unknown as { projectPath?: string; trusted?: boolean };
    await client.command({ ...admission(client), tag: "admin.trust", target: { kind: "project", projectKey: req.projectPath ?? "" }, typedInput: { enabled: req.trusted !== false } });
    return {} as Awaited<ReturnType<Backend["trustCodexProject"]>>;
  }

  override async setCelestialIcon(request: Input<"setCelestialIcon">) {
    const client = this.native();
    if (!client) return super.setCelestialIcon(request);
    await client.command({ ...admission(client), tag: "admin.icon", target: { owner: client.peer }, typedInput: { icon: String(request.icon ?? "") } });
    return {} as Awaited<ReturnType<Backend["setCelestialIcon"]>>;
  }

  override async setFederationShortName(request: Input<"setFederationShortName">) {
    const client = this.native();
    if (!client) return super.setFederationShortName(request);
    await client.command({ ...admission(client), tag: "admin.name", target: { owner: client.peer }, typedInput: { shortName: String(request.shortLabel ?? "") } });
    return {} as Awaited<ReturnType<Backend["setFederationShortName"]>>;
  }

  override async starMapIntake(request: Input<"starMapIntake">) {
    const client = this.native();
    if (!client) return super.starMapIntake(request);
    await client.command({ ...admission(client), tag: "admin.intake", target: { owner: client.peer }, typedInput: { peerId: client.peer } });
    return {} as Awaited<ReturnType<Backend["starMapIntake"]>>;
  }

  override async readFactoryPeerLocalItems(request: Input<"readFactoryPeerLocalItems">) {
    const client = this.native();
    if (!client) return super.readFactoryPeerLocalItems(request);
    const projectKey = request.repositoryKeys?.[0] ?? "default";
    const res = await client.read({ tag: "factory.items", selector: { projectKey } });
    return { items: res.items, truncated: Boolean(res.nextCursor) } as unknown as Awaited<ReturnType<Backend["readFactoryPeerLocalItems"]>>;
  }

  override async readFactoryPeerPrStates(request: Input<"readFactoryPeerPrStates">) {
    const client = this.native();
    if (!client) return super.readFactoryPeerPrStates(request);
    const projectKey = (request as unknown as { repositoryKeys?: string[] }).repositoryKeys?.[0] ?? "default";
    const res = await client.read({ tag: "factory.prStates", selector: { projectKey } });
    return { prs: res.items } as unknown as Awaited<ReturnType<Backend["readFactoryPeerPrStates"]>>;
  }

  override async listFactoryPeerProjects(request?: Input<"listFactoryPeerProjects">) {
    const client = this.native();
    if (!client) return super.listFactoryPeerProjects(request);
    const res = await client.read({ tag: "factory.projects", selector: {} });
    return { projects: res.items.map(i => ({ ownerProjectKey: i.id, label: i.name })), truncated: Boolean(res.nextCursor) } as unknown as Awaited<ReturnType<Backend["listFactoryPeerProjects"]>>;
  }

  override async readFactoryPeerPolicies(request: Input<"readFactoryPeerPolicies">) {
    const client = this.native();
    if (!client) return super.readFactoryPeerPolicies(request);
    const projectKey = request.repositoryKeys?.[0] ?? "default";
    const res = await client.read({ tag: "factory.policies", selector: { projectKey } });
    return { policies: res.items } as unknown as Awaited<ReturnType<Backend["readFactoryPeerPolicies"]>>;
  }

  override async advanceFactoryLocalStep(request: Input<"advanceFactoryLocalStep">) {
    const client = this.native();
    if (!client) return super.advanceFactoryLocalStep(request);
    const req = request as unknown as { projectKey?: string; itemKey?: string; stepId?: string };
    await client.command({
      ...admission(client), tag: "factory.step", target: { kind: "project", projectKey: req.projectKey ?? "default" },
      typedInput: { projectKey: req.projectKey ?? "default", runId: req.itemKey ?? "", step: req.stepId ?? "", generation: BigInt(Date.now()) },
    });
    return {} as Awaited<ReturnType<Backend["advanceFactoryLocalStep"]>>;
  }

  override async openFactoryLocalPullRequest(request: Input<"openFactoryLocalPullRequest">) {
    const client = this.native();
    if (!client) return super.openFactoryLocalPullRequest(request);
    const req = request as unknown as { projectKey?: string; itemKey?: string; branch?: string; base?: string; title?: string };
    await client.command({
      ...admission(client), tag: "factory.pr", target: { kind: "project", projectKey: req.projectKey ?? "default" },
      typedInput: {
        factory: { projectKey: req.projectKey ?? "default", runId: req.itemKey ?? "", step: "pr", generation: BigInt(Date.now()) },
        branch: req.branch ?? "", base: req.base ?? "main", title: req.title ?? "",
      },
    });
    return {} as Awaited<ReturnType<Backend["openFactoryLocalPullRequest"]>>;
  }

  override async setFactoryPeerAutopilotMode(request: Input<"setFactoryPeerAutopilotMode">) {
    const client = this.native();
    if (!client) return super.setFactoryPeerAutopilotMode(request);
    const req = request as unknown as { ownerProjectKey?: string; mode?: string };
    await client.command({
      ...admission(client), tag: "factory.autopilot", target: { kind: "project", projectKey: req.ownerProjectKey ?? "default" },
      typedInput: { enabled: req.mode !== "off", revision: emptyRev() },
    });
    return {} as Awaited<ReturnType<Backend["setFactoryPeerAutopilotMode"]>>;
  }

  override async syncFactoryRefineryAssignment(request: Input<"syncFactoryRefineryAssignment">) {
    const client = this.native();
    if (!client) return super.syncFactoryRefineryAssignment(request);
    const req = request as unknown as { ownerProjectKey?: string; itemKey?: string; assignee?: string };
    await client.command({
      ...admission(client), tag: "factory.refinery", target: { kind: "project", projectKey: req.ownerProjectKey ?? "default" },
      typedInput: {
        factory: { projectKey: req.ownerProjectKey ?? "default", runId: req.itemKey ?? "", step: "refinery", generation: BigInt(Date.now()) },
        assignee: req.assignee ?? client.peer,
      },
    });
    return {} as Awaited<ReturnType<Backend["syncFactoryRefineryAssignment"]>>;
  }

  override async controlFactoryThreadContinuation(request: Input<"controlFactoryThreadContinuation">) {
    const client = this.native();
    if (!client) return super.controlFactoryThreadContinuation(request);
    const req = request as unknown as { backend?: string; threadId: string; action?: string };
    await client.command({
      ...admission(client), tag: "factory.continuation", target: { backend: req.backend ?? "codex", threadId: req.threadId },
      typedInput: {
        factory: { projectKey: "default", runId: req.threadId, step: "continue", generation: BigInt(Date.now()) },
        enabled: req.action !== "pause",
      },
    });
    return {} as Awaited<ReturnType<Backend["controlFactoryThreadContinuation"]>>;
  }
}
