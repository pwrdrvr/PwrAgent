import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { DismissOperatorQuestionRequest } from "@pwragent/shared/contracts/operator-requests";
import type { TodoUnavailableInstance } from "@pwragent/shared/contracts/thread-todos";
import { operatorQuestionItemKey, parseRemoteOperatorItemKey } from "@pwragent/shared/contracts/operator-requests";
import { useThreadItemGroups } from "../../lib/thread-item-groups";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ThreadDependencyOperatorRequest } from "@pwragent/shared/contracts/thread-dependencies";
import { dependencyRequestKeysToSettle, dependencyRequestWaits } from "@pwragent/shared/dependency-request-waits";
import { buildOperatorWaits, compareOperatorWaits, type OperatorWait } from "@pwragent/shared/operator-waits";

export type OperatorRequestsController = {
  ready: boolean;
  error?: string;
  unavailableInstances: TodoUnavailableInstance[];
  /** Local and mounted threads' waits, most urgent first. */
  waits: OperatorWait[];
  /** Waits per owner-qualified thread key, most urgent first. */
  waitsByThreadKey: ReadonlyMap<string, OperatorWait[]>;
  /** Item keys the operator has had on screen, to-dos included. */
  seenKeys: ReadonlySet<string>;
  /**
   * Reads the owner queue again. Resolves once a read that started after the
   * call has landed, so a caller can tell whether a request is still open.
   */
  refresh: () => Promise<void>;
  /** Records items as seen. Calls in one tick go out as one write. */
  markSeen: (keys: readonly string[]) => void;
  dismissQuestion: (target: OperatorQuestionTarget) => Promise<void>;
  /** Question item keys dismissed from this window. */
  dismissedQuestionKeys: ReadonlySet<string>;
};

export type OperatorQuestionTarget = Pick<
  DismissOperatorQuestionRequest,
  "backend" | "threadId" | "messageId" | "federationTarget"
>;

type OperatorRequestsApi = Pick<
  DesktopApi,
  | "listOperatorRequests"
  | "markOperatorItemsSeen"
  | "dismissOperatorQuestion"
  | "onOperatorRequestsChanged"
>;

const EMPTY_WAITS: OperatorWait[] = [];
const EMPTY_REQUESTS: readonly ThreadDependencyOperatorRequest[] = [];
const waitThreadKey = (wait: OperatorWait): string => wait.threadKey;
const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_UNAVAILABLE: TodoUnavailableInstance[] = [];

/**
 * The owner-backed queue for local and mounted threads, or a remote window.
 *
 * The change event is a marker: each one triggers one list call, and events
 * that arrive while a list is in flight collapse into one follow-up.
 */
export function useOperatorRequests(
  desktopApi: OperatorRequestsApi | undefined,
  /** Requests derived from Continue After waits, joined to the queue's own. */
  dependencyRequests: readonly ThreadDependencyOperatorRequest[] = EMPTY_REQUESTS,
): OperatorRequestsController {
  const api = desktopApi;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string>();
  const [unavailableInstances, setUnavailableInstances] = useState(EMPTY_UNAVAILABLE);
  const [queueWaits, setWaits] = useState<OperatorWait[]>(EMPTY_WAITS);
  const [seenKeys, setSeenKeys] = useState<ReadonlySet<string>>(EMPTY_SET);
  const loadingRef = useRef<Promise<void> | undefined>(undefined);
  // A full refresh supersedes any pending owner-specific invalidations.
  const queued = useRef<Set<string> | "all" | undefined>(undefined);
  const baseline = useRef(false);
  const pendingSeenRef = useRef(new Set<string>());
  // Viewing an item is a local fact even if saving it on the owner fails.
  // Keep it separate from confirmed storage so panel effects and refetches
  // cannot retry a rejected write. A new controller mount may try again.
  const viewedSeenRef = useRef(new Set<string>());
  // What is stored, read by markSeen so a mark already stored costs no write.
  const storedSeenRef = useRef<ReadonlySet<string>>(EMPTY_SET);
  const flushScheduledRef = useRef(false);

  const reload = useCallback((owners?: Set<string>): Promise<void> => {
    const list = api?.listOperatorRequests;
    if (!list) return Promise.resolve();
    if (!owners) queued.current = "all";
    else if (queued.current !== "all") {
      const pending = queued.current ?? new Set<string>();
      for (const owner of owners) pending.add(owner);
      queued.current = pending;
    }
    // A read in flight may predate the change, so it loops once more, and
    // the caller waits for that pass.
    if (loadingRef.current) return loadingRef.current;
    const run = (async (): Promise<void> => {
      do {
        const pending = queued.current;
        queued.current = undefined;
        try {
          const response = baseline.current && pending instanceof Set
            ? await list({ refreshOwners: [...pending].sort() }) : await list();
          baseline.current = !response.errors?.length;
          const changed = response.refreshedOwners && new Set(response.refreshedOwners);
          const retain = (id?: string) => changed && id && !changed.has(id);
          const next = buildOperatorWaits(response);
          setReady(true);
          setError(response.errors?.join("\n"));
          setUnavailableInstances(current => changed
            ? current.filter(peer => retain(peer.instanceId)).concat(response.unavailableInstances ?? [])
            : response.unavailableInstances ?? EMPTY_UNAVAILABLE);
          // A reload that changed no wait keeps the same array, so the
          // sidebar's rows, which read it through context, do not re-render.
          setWaits(current => {
            const merged = changed
              ? current.filter(wait => retain(wait.federationTarget?.instanceId)).concat(next).sort(compareOperatorWaits)
              : next;
            return sameWaits(current, merged) ? current : merged.length ? merged : EMPTY_WAITS;
          });
          const stored = new Set(response.seenKeys);
          if (changed) {
            for (const key of storedSeenRef.current) {
              if (retain(parseRemoteOperatorItemKey(key)?.target.instanceId)) stored.add(key);
            }
          }
          storedSeenRef.current = stored;
          // Preserve this window's observations across owner snapshots, including
          // failed saves, without treating them as confirmed owner state.
          const seen = new Set([...stored, ...viewedSeenRef.current]);
          setSeenKeys((current) =>
            current.size === seen.size && [...seen].every((key) => current.has(key))
              ? current
              : seen);
        } catch (error) {
          baseline.current = false;
          setError(error instanceof Error ? error.message : String(error));
        }
      } while (queued.current);
    })().finally(() => {
      loadingRef.current = undefined;
    });
    loadingRef.current = run;
    return run;
  }, [api]);

  useEffect(() => {
    // StrictMode can dispose this setup before the first read starts.
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void reload();
    });
    // A question can arrive via both the owner queue and the selected
    // thread feed. Collect both in one fixed window without delaying replies.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const dirty = new Set<string>();
    const unsubscribe = api?.onOperatorRequestsChanged?.(event => {
      if (event.mountsChanged || !event.federationTarget) {
        if (timer) clearTimeout(timer);
        timer = undefined;
        void reload(event.mountsChanged ? undefined : new Set(dirty));
        dirty.clear();
        return;
      }
      dirty.add(event.federationTarget.instanceId);
      timer ??= setTimeout(() => {
        timer = undefined;
        void reload(new Set(dirty));
        dirty.clear();
      }, 25);
    });
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      unsubscribe?.();
    };
  }, [api, reload]);

  const markSeen = useCallback((keys: readonly string[]): void => {
    const send = api?.markOperatorItemsSeen;
    if (!send) return;
    const fresh = keys.filter((key) =>
      !viewedSeenRef.current.has(key) && !storedSeenRef.current.has(key));
    if (fresh.length === 0) return;
    for (const key of fresh) {
      viewedSeenRef.current.add(key);
      pendingSeenRef.current.add(key);
    }
    setSeenKeys((current) => {
      if (fresh.every((key) => current.has(key))) return current;
      const next = new Set(current);
      for (const key of fresh) next.add(key);
      return next;
    });
    if (flushScheduledRef.current) return;
    flushScheduledRef.current = true;
    // One write per tick, however many surfaces marked items in it.
    queueMicrotask(() => {
      flushScheduledRef.current = false;
      const batch = [...pendingSeenRef.current];
      void send({ keys: batch }).then(() => {
        storedSeenRef.current = new Set([...storedSeenRef.current, ...batch]);
      }, (error: unknown) => {
        setError(error instanceof Error ? error.message : String(error));
      }).finally(() => {
        for (const key of batch) pendingSeenRef.current.delete(key);
      });
    });
  }, [api]);

  const [dismissedQuestionKeys, setDismissedQuestionKeys] =
    useState<ReadonlySet<string>>(EMPTY_SET);
  const dismissQuestion = useCallback(async (target: OperatorQuestionTarget): Promise<void> => {
    if (!api?.dismissOperatorQuestion) return;
    const key = operatorQuestionItemKey(target.backend, target.threadId, target.messageId, target.federationTarget);
    await api.dismissOperatorQuestion({
      backend: target.backend,
      threadId: target.threadId,
      messageId: target.messageId,
      federationTarget: target.federationTarget,
    });
    setDismissedQuestionKeys((current) => current.has(key) ? current : new Set([...current, key]));
  }, [api]);

  const waits = useMemo(() => dependencyRequests.length === 0 ? queueWaits
    : [...queueWaits, ...dependencyRequestWaits(dependencyRequests, seenKeys)].sort(compareOperatorWaits),
  [queueWaits, dependencyRequests, seenKeys]);
  useEffect(() => {
    if (!ready) return;
    const keys = dependencyRequestKeysToSettle(dependencyRequests, seenKeys);
    if (keys.length) markSeen(keys);
  }, [ready, dependencyRequests, seenKeys, markSeen]);
  const waitsByThreadKey = useThreadItemGroups(waits, waitThreadKey, sameWait);

  return useMemo(
    () => ({
      ready, error, unavailableInstances,
      waits,
      waitsByThreadKey,
      seenKeys,
      refresh: () => reload(),
      markSeen,
      dismissQuestion,
      dismissedQuestionKeys,
    }),
    [ready, error, unavailableInstances, waits, waitsByThreadKey, seenKeys, reload, markSeen, dismissQuestion, dismissedQuestionKeys],
  );
}

/** Request contents are immutable, but their owner-cached thread title can change. */
function sameWaits(left: readonly OperatorWait[], right: readonly OperatorWait[]): boolean {
  return left.length === right.length
    && left.every((wait, index) => sameWait(wait, right[index]!));
}

function sameWait(left: OperatorWait, right: OperatorWait): boolean {
  return left.key === right.key && left.threadTitle === right.threadTitle && left.title === right.title && left.detail === right.detail;
}

export type OperatorWaitsContextValue = {
  waitsByThreadKey: ReadonlyMap<string, OperatorWait[]>;
  seenKeys: ReadonlySet<string>;
  /** Shows a wait's thread, on its card for a question, as its To-dos row does. */
  openWait?: (wait: OperatorWait) => void;
};

/**
 * Waits per thread for the sidebar's chips, through context for the same
 * reason as the to-do counts: the chip sits several list components below
 * App. `undefined` means the initial queue read is unavailable, so rows
 * fall back to the session's own approval and input flags.
 */
export const OperatorWaitsContext = createContext<OperatorWaitsContextValue | undefined>(
  undefined,
);

export function useOperatorWaitsContext(): OperatorWaitsContextValue | undefined {
  return useContext(OperatorWaitsContext);
}
