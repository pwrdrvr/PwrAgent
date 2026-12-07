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
  readThreadActivity?: (thread: ThreadIdentity) => Pick<AppServerThreadSummary, "title" | "updatedAt"> | undefined;
  readPrLifecycle?: (normalizedPrUrl: string) => "open" | "closed" | "merged" | undefined;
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
    function isRunning(attachment: IndexedAttachment): boolean {
      let running = runningByThread.get(attachment);
      if (running === undefined) {
        running = ports.isThreadRunning(attachment.row);
        runningByThread.set(attachment, running);
      }
      return running;
    }

    for (const key of keys) {
      let winner: IndexedAttachment | undefined;
      for (const candidate of index.byPr.get(key) ?? []) {
        const candidateSettled = candidate.row.settledAt !== undefined;
        const winnerSettled = winner?.row.settledAt !== undefined;
        if (!winner || (winnerSettled && !candidateSettled)
          || (winnerSettled === candidateSettled && !isRunning(winner) && isRunning(candidate))) {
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
