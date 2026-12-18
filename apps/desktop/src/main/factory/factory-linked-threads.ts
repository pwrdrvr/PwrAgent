import { buildThreadIdentityKey, type PrSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind, AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryLinkedThreadInfo } from "@pwragent/shared/factory-autopilot";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { pullRequestRepositoryKey } from "@pwragent/shared/pull-request-review";

type ThreadIdentity = { backend: AppServerBackendKind; threadId: string };
export type FactoryLinkedThreadRef = ThreadIdentity & Pick<FactoryLinkedThreadInfo, "threadRef">;

interface LocalThreadAttachmentRow extends ThreadIdentity {
  title?: string;
  snoozedUntil?: number;
  settledAt?: number;
  lockedAt?: number;
  updatedAt?: number;
  prs: PrSummary[];
}

interface IndexedAttachment {
  row: LocalThreadAttachmentRow;
  prs: Array<{ key: string; pr: PrSummary }>;
}

interface AttachmentIndex {
  byPr: Map<string, IndexedAttachment[]>;
  byRepo: Map<string, Set<string>>;
  byThread: Map<string, IndexedAttachment>;
}

function indexAttachments(rows: readonly LocalThreadAttachmentRow[]): AttachmentIndex {
  const byPr = new Map<string, IndexedAttachment[]>();
  const byRepo = new Map<string, Set<string>>();
  const byThread = new Map<string, IndexedAttachment>();
  for (const row of rows) {
    const attachment: IndexedAttachment = { row, prs: [] };
    byThread.set(buildThreadIdentityKey(row.backend, row.threadId), attachment);
    const seen = new Set<string>();
    for (const pr of row.prs) {
      const key = typeof pr?.url === "string" ? normalizeFactoryPrUrl(pr.url) : undefined;
      if (!key) continue;
      attachment.prs.push({ key, pr });
      if (seen.has(key)) continue;
      seen.add(key);
      let candidates = byPr.get(key);
      if (!candidates) {
        candidates = [];
        byPr.set(key, candidates);
        const repo = pullRequestRepositoryKey({ url: key });
        if (repo) {
          let urls = byRepo.get(repo);
          if (!urls) byRepo.set(repo, urls = new Set());
          urls.add(key);
        }
      }
      candidates.push(attachment);
    }
  }
  return { byPr, byRepo, byThread };
}

function threadRef(row: ThreadIdentity): FactoryLinkedThreadRef {
  return {
    backend: row.backend,
    threadId: row.threadId,
    threadRef: buildThreadUrl({ backend: row.backend, threadId: row.threadId }),
  };
}

export function createFactoryLinkedThreadReader(ports: {
  readAttachments: () => readonly LocalThreadAttachmentRow[];
  isThreadRunning: (thread: ThreadIdentity) => boolean;
  isThreadArchived?: (thread: ThreadIdentity) => boolean;
  readThreadActivity?: (thread: ThreadIdentity) => Pick<AppServerThreadSummary, "title" | "updatedAt"> | undefined;
  readPrLifecycle?: (normalizedPrUrl: string) => "open" | "closed" | "merged" | undefined;
  now?: () => number;
}) {
  let indexed: { rows: readonly LocalThreadAttachmentRow[]; index: AttachmentIndex } | undefined;
  function readIndex(): AttachmentIndex {
    // The overlay owns same-connection and external-writer invalidation. The
    // index inherits exactly that lifetime. Live facts are read per request.
    const rows = ports.readAttachments();
    if (indexed?.rows !== rows) indexed = { rows, index: indexAttachments(rows) };
    return indexed.index;
  }

  function readOpenPrs(attachment: IndexedAttachment): Map<string, string> {
    const open = new Map<string, string>();
    for (const { key, pr } of attachment.prs) {
      const lifecycle = ports.readPrLifecycle?.(key) ?? pr.lifecycleState;
      if (lifecycle !== "merged" && lifecycle !== "closed" && !open.has(key)) open.set(key, pr.url);
    }
    return open;
  }

  function* select(index: AttachmentIndex, keys: Iterable<string>, includeRunning: boolean) {
    const runningByThread = new Map<IndexedAttachment, boolean>();
    const archivedByThread = new Map<IndexedAttachment, boolean>();
    const updatedAtByThread = new Map<IndexedAttachment, number>();
    const now = ports.now?.() ?? Date.now();

    function isRunning(attachment: IndexedAttachment): boolean {
      let running = runningByThread.get(attachment);
      if (running === undefined) {
        running = ports.isThreadRunning(attachment.row);
        runningByThread.set(attachment, running);
      }
      return running;
    }

    function isArchived(attachment: IndexedAttachment): boolean {
      if (!ports.isThreadArchived) return false;
      let archived = archivedByThread.get(attachment);
      if (archived === undefined) {
        archived = ports.isThreadArchived(attachment.row);
        archivedByThread.set(attachment, archived);
      }
      return archived;
    }

    function updatedAtOf(attachment: IndexedAttachment): number {
      let updatedAt = updatedAtByThread.get(attachment);
      if (updatedAt === undefined) {
        updatedAt = ports.readThreadActivity?.(attachment.row)?.updatedAt ?? attachment.row.updatedAt ?? 0;
        updatedAtByThread.set(attachment, updatedAt);
      }
      return updatedAt;
    }

    function tierOf(attachment: IndexedAttachment): number {
      if (attachment.row.settledAt !== undefined) return 3;
      if (isRunning(attachment)) return 0;
      const snoozed = attachment.row.snoozedUntil !== undefined
        && Number.isFinite(attachment.row.snoozedUntil)
        && now < attachment.row.snoozedUntil;
      return snoozed ? 2 : 1;
    }

    function outranks(candidate: IndexedAttachment, winner: IndexedAttachment): boolean {
      const candidateTier = tierOf(candidate);
      const winnerTier = tierOf(winner);
      if (candidateTier !== winnerTier) return candidateTier < winnerTier;
      const candidateUpdatedAt = updatedAtOf(candidate);
      const winnerUpdatedAt = updatedAtOf(winner);
      if (candidateUpdatedAt !== winnerUpdatedAt) return candidateUpdatedAt > winnerUpdatedAt;
      if (candidate.row.threadId !== winner.row.threadId) {
        return candidate.row.threadId > winner.row.threadId;
      }
      return candidate.row.backend < winner.row.backend;
    }

    for (const key of keys) {
      let winner: IndexedAttachment | undefined;
      for (const candidate of index.byPr.get(key) ?? []) {
        if (isArchived(candidate)) continue;
        // A locked idle thread has handed its PR off and must not mask active work.
        if (candidate.row.lockedAt !== undefined && !isRunning(candidate)) continue;
        if (!winner || outranks(candidate, winner)) {
          winner = candidate;
        }
      }
      if (winner) yield { key, winner, running: includeRunning && isRunning(winner) };
    }
  }

  function normalizedKeys(prUrls: readonly (string | undefined)[]): Set<string> {
    const keys = new Set<string>();
    for (const url of prUrls) {
      const key = normalizeFactoryPrUrl(url);
      if (key) keys.add(key);
    }
    return keys;
  }

  return {
    readSnapshot(this: void, repository: string | undefined, prUrls: readonly (string | undefined)[]): Record<string, FactoryLinkedThreadInfo> {
      const repo = repository?.trim().toLowerCase();
      const keys = normalizedKeys(prUrls);
      if (!repo && keys.size === 0) return {};
      const index = readIndex();
      // Factory's standalone inventory, branch and PR details are GitHub
      // repository-scoped. A run can carry its own URL across origin changes.
      const inventoryKeys = repo ? index.byRepo.get(`github.com/${repo}`) : undefined;
      for (const key of inventoryKeys ?? []) keys.add(key);

      const byPr: Record<string, FactoryLinkedThreadInfo> = Object.create(null);
      const evidenceByThread = new Map<IndexedAttachment, { info: Omit<FactoryLinkedThreadInfo, "canCloseAndSettle">; open: Map<string, string> }>();
      for (const { key, winner, running } of select(index, keys, true)) {
        let evidence = evidenceByThread.get(winner);
        if (!evidence) {
          const row = winner.row;
          const open = readOpenPrs(winner);
          const activity = ports.readThreadActivity?.(row);
          const title = row.title ?? activity?.title;
          const updatedAt = activity?.updatedAt;
          const info = {
            ...threadRef(row),
            running,
            ...(title ? { title } : {}),
            ...(updatedAt !== undefined ? { updatedAt } : {}),
            ...(row.snoozedUntil !== undefined ? { snoozedUntil: row.snoozedUntil } : {}),
            ...(row.settledAt !== undefined ? { settledAt: row.settledAt } : {}),
            openPrCount: open.size,
          };
          evidence = { info, open };
          evidenceByThread.set(winner, evidence);
        }
        const { info, open } = evidence;
        byPr[key] = {
          ...info,
          canCloseAndSettle: open.size === 1 && open.has(key) && info.settledAt === undefined && !info.running,
        };
      }
      return byPr;
    },
    readRefs(this: void, prUrls: readonly (string | undefined)[]): ReadonlyMap<string, FactoryLinkedThreadRef> {
      const keys = normalizedKeys(prUrls);
      const refs = new Map<string, FactoryLinkedThreadRef>();
      if (keys.size === 0) return refs;
      for (const { key, winner } of select(readIndex(), keys, false)) refs.set(key, threadRef(winner.row));
      return refs;
    },
    readOpenPrUrls(this: void, thread: ThreadIdentity): string[] {
      const attachment = readIndex().byThread.get(buildThreadIdentityKey(thread.backend, thread.threadId));
      return attachment ? [...readOpenPrs(attachment).values()] : [];
    },
  };
}
