import type {
  ClearComposerDraftRequest,
  ClearComposerDraftResponse,
  ListComposerDraftLatestRequest,
  ListComposerDraftLatestResponse,
  ListComposerDraftRecoveryCandidatesRequest,
  ListComposerDraftRecoveryCandidatesResponse,
  ListSentComposerDraftsRequest,
  ListSentComposerDraftsResponse,
  RecordComposerDraftHistoryRequest,
  RecordComposerDraftHistoryResponse,
  SaveComposerDraftRequest,
  SaveComposerDraftResponse,
} from "@pwragent/shared/contracts/composer-drafts";
import { createComposerDraftStorage } from "../storage/desktop-composer-draft-storage";
import { findWindowsDirectoryCaseAliases } from "../app-server/navigation-windows-directory-aliases";

export function saveComposerDraft(request: SaveComposerDraftRequest): SaveComposerDraftResponse {
  return { draft: createComposerDraftStorage().save(request) };
}

export function recordComposerDraftHistory(request: RecordComposerDraftHistoryRequest): RecordComposerDraftHistoryResponse {
  return { candidate: createComposerDraftStorage().recordHistory(request.draft) };
}

export function clearComposerDraft(request: ClearComposerDraftRequest): ClearComposerDraftResponse {
  createComposerDraftStorage().clear(request.scopeKey);
  return { scopeKey: request.scopeKey };
}

export async function listComposerDraftRecoveryCandidates(
  request?: ListComposerDraftRecoveryCandidatesRequest,
): Promise<ListComposerDraftRecoveryCandidatesResponse> {
  const storage = createComposerDraftStorage();
  const { directoryKey, scopeKey } = request ?? {};
  if (process.platform !== "win32" || !directoryKey?.startsWith("directory:")
    || (request?.includeUnsent === false && request.includeLiveDraftAliases !== true)
    || (scopeKey && scopeKey !== `launchpad:${directoryKey}`)) {
    return { candidates: storage.listCandidates(request) };
  }
  const aliases = await findWindowsDirectoryCaseAliases(directoryKey, storage.listUnsentProjectDraftKeys());
  return { candidates: storage.listCandidatesWithProjectAliases(request, aliases) };
}

export function listComposerDraftLatest(request?: ListComposerDraftLatestRequest): ListComposerDraftLatestResponse {
  const store = createComposerDraftStorage();
  if (request?.migrateKnownOwners === true) store.migrateKnownOwnerScopes();
  if (request?.migrateLegacyLaunchpads === true) store.migrateLegacyLaunchpadDrafts();
  return { drafts: store.listLatest() };
}

export function listSentComposerDrafts(request?: ListSentComposerDraftsRequest): ListSentComposerDraftsResponse {
  const limit = typeof request?.limit === "number" ? request.limit : undefined;
  const scope = parseSentScope(request?.scope);
  // The Recent tab needs text, chips, scope and time. Attachments (pasted
  // images can be data URLs) and the editor document stay in main.
  const drafts = createComposerDraftStorage().listSent({
    ...(limit !== undefined ? { limit } : {}),
    ...(scope ? { scope } : {}),
  }).map(({ sentText: _sentText, ...draft }) => ({
    ...draft,
    imageAttachments: [],
    fileAttachments: undefined,
    editorDocument: undefined,
  }));
  return { drafts };
}

/** The renderer's project scope, checked: strings only, and a bounded list. */
function parseSentScope(value: unknown): NonNullable<ListSentComposerDraftsRequest["scope"]> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { threads, directoryKeys } = value as { threads?: unknown; directoryKeys?: unknown };
  if (!Array.isArray(threads) || !Array.isArray(directoryKeys)) return undefined;
  return {
    threads: threads
      .filter((thread): thread is { backend: string; threadId: string } =>
        Boolean(thread) && typeof thread.backend === "string" && typeof thread.threadId === "string")
      .slice(0, SENT_SCOPE_MAX_ENTRIES)
      .map(({ backend, threadId }) => ({ backend, threadId })),
    directoryKeys: directoryKeys
      .filter((key): key is string => typeof key === "string")
      .slice(0, SENT_SCOPE_MAX_ENTRIES),
  };
}

/** More threads than any sidebar loads; bounds a malformed request. */
const SENT_SCOPE_MAX_ENTRIES = 5_000;
