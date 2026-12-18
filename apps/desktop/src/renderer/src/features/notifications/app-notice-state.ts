import {
  resolveCodexStreamNotice,
  type CodexStreamSignal,
} from "./codex-stream-notice";
import type { AppNoticeToastNotice } from "./AppNoticeToast";
import { turnFailureNoticeId } from "./turn-failure-acknowledgements";
import {
  recoveryNoticeId,
  resolveBackendErrorNotice,
  systemErrorNoticeId,
  type BackendErrorSignal,
} from "./backend-error-notice";

export type AppNoticeState = {
  durable: AppNoticeToastNotice[];
  transient: AppNoticeToastNotice[];
};

export type UncoalescedDurableNotice = AppNoticeToastNotice & {
  autoDismiss: false;
  coalescing?: never;
};

export type AppNoticeAction =
  | ({ type: "codex-stream-event" } & CodexStreamSignal)
  | { type: "show"; notice: AppNoticeToastNotice }
  | { type: "show-durable-batch"; notices: readonly UncoalescedDurableNotice[] }
  | { type: "update-durable"; notice: AppNoticeToastNotice }
  | { type: "backend-error"; signal: BackendErrorSignal }
  | { type: "dismiss"; id: string }
  | { type: "dismiss-notice"; notice: AppNoticeToastNotice }
  | { type: "dismiss-ids"; ids: readonly string[] }
  | { type: "dismiss-prefix"; prefix: string; exceptId?: string };

export function syncAppNoticeFamily(
  dispatch: (action: AppNoticeAction) => void,
  prefixes: readonly string[],
  notice: AppNoticeToastNotice | undefined,
): void {
  for (const prefix of prefixes) {
    dispatch({ type: "dismiss-prefix", prefix, exceptId: notice?.id });
  }
  if (notice) dispatch({ type: "show", notice });
}

export const INITIAL_APP_NOTICE_STATE: AppNoticeState = {
  durable: [],
  transient: [],
};

// The reducer replaces each changed queue. Stream deltas and repeated
// statuses can reuse its index until the next change, including on replay.
type NoticeIndex = {
  byId: Map<string, AppNoticeToastNotice>;
  latestDetail: Map<string, AppNoticeToastNotice>;
};
const indexes = new WeakMap<readonly AppNoticeToastNotice[], NoticeIndex>();

function noticeIndex(queue: readonly AppNoticeToastNotice[]): NoticeIndex {
  const cached = indexes.get(queue);
  if (cached) return cached;
  const index: NoticeIndex = { byId: new Map(), latestDetail: new Map() };
  for (const notice of queue) {
    index.byId.set(notice.id, notice);
    if (notice.backendErrorScope) index.latestDetail.set(notice.backendErrorScope, notice);
  }
  indexes.set(queue, index);
  return index;
}

export function appNoticeReducer(
  state: AppNoticeState,
  action: AppNoticeAction,
): AppNoticeState {
  if (action.type === "codex-stream-event") {
    // Only a durable stream error can be cleared by progress or completion.
    const result = resolveCodexStreamNotice(action, noticeIndex(state.durable).byId);
    if (!result) return state;
    return appNoticeReducer(state, "notice" in result
      ? { type: "show", notice: result.notice }
      : { type: "dismiss", id: result.dismissId });
  }

  if (action.type === "show") {
    return showNotice(state, action.notice);
  }
  if (action.type === "show-durable-batch") {
    if (action.notices.length === 0) return state;
    const pending = new Map(action.notices.map((notice) => [notice.id, notice]));
    const transient = state.transient.filter((notice) => !pending.has(notice.id));
    const durable = state.durable.map((notice) => {
      const id = notice.id;
      const replacement = pending.get(id);
      if (!replacement) return notice;
      pending.delete(id);
      return replacement;
    });
    return { durable: [...durable, ...pending.values()], transient };
  }

  if (action.type === "update-durable") {
    const index = state.durable.findIndex((notice) => notice.id === action.notice.id);
    return index < 0 ? state : { ...state, durable: state.durable.with(index, action.notice) };
  }

  if (action.type === "backend-error") {
    const { signal } = action;
    const current = signal.kind === "system-error" ? findRelatedBackendNotice(state, signal) : undefined;
    const notice = resolveBackendErrorNotice(signal, current);
    if (!notice || notice === current) return state;
    if (signal.kind === "codex-invalid-id-recovery") {
      return showNotice(dismissSupersededRecoveryNotices(state, signal), notice);
    }
    if (signal.kind === "turn-failed") {
      // The status can arrive first, even long before the failed turn on a
      // remote viewer. Upgrade its queue slot and keep the turn's dismissal ID.
      const fallback = systemErrorNoticeId(signal);
      const scoped = systemErrorNoticeId(signal, signal.turnId);
      const index = state.durable.findIndex((entry) => entry.id === scoped || entry.id === fallback);
      if (index >= 0) return { ...state, durable: state.durable.with(index, notice) };
    }
    return showNotice(state, notice);
  }

  let keep: (notice: AppNoticeToastNotice) => boolean;
  if (action.type === "dismiss-ids") {
    const ids = new Set(action.ids);
    keep = (notice) => !ids.has(notice.id);
  } else if (action.type === "dismiss") {
    keep = (notice) => notice.id !== action.id;
  } else if (action.type === "dismiss-notice") {
    // An asynchronous dismissal is only valid for the warning that initiated it.
    keep = (notice) => notice.id !== action.notice.id
      || notice.warningSuppressionId !== action.notice.warningSuppressionId
      || notice.skillQuestionsWarning !== action.notice.skillQuestionsWarning;
  } else {
    keep = (notice) => notice.id === action.exceptId || !notice.id.startsWith(action.prefix);
  }
  const durable = state.durable.filter(keep);
  const transient = state.transient.filter(keep);
  if (
    durable.length === state.durable.length
    && transient.length === state.transient.length
  ) return state;
  return { durable, transient };
}

function dismissSupersededRecoveryNotices(
  state: AppNoticeState,
  signal: Extract<
    BackendErrorSignal,
    { kind: "codex-invalid-id-recovery" }
  >,
): AppNoticeState {
  // Recovery status becomes the live UI for this incident. The persisted
  // turn-failure and recovery audit remain in the thread transcript.
  const supersededIds = new Set([
    turnFailureNoticeId({ ...signal, backend: "codex" }),
    systemErrorNoticeId(signal),
    systemErrorNoticeId(signal, signal.turnId),
  ]);
  const durable = state.durable.filter(
    (notice) => !supersededIds.has(notice.id),
  );
  const transient = state.transient.filter(
    (notice) => !supersededIds.has(notice.id),
  );
  if (
    durable.length === state.durable.length
    && transient.length === state.transient.length
  ) return state;
  return { durable, transient };
}

function showNotice(
  state: AppNoticeState,
  notice: AppNoticeToastNotice,
): AppNoticeState {
  if (notice.autoDismiss !== false) {
    return {
      durable: state.durable.filter((entry) => entry.id !== notice.id),
      transient: upsertTransientNotice(state.transient, notice),
    };
  }

  return {
    durable: upsertNotice(state.durable, notice),
    transient: state.transient.filter((entry) => entry.id !== notice.id),
  };
}

function upsertTransientNotice(
  notices: readonly AppNoticeToastNotice[],
  notice: AppNoticeToastNotice,
): AppNoticeToastNotice[] {
  const index = notices.findIndex(
    (entry) =>
      entry.id === notice.id
      || (
        notice.transientSlot !== undefined
        && entry.transientSlot === notice.transientSlot
      ),
  );
  return index >= 0
    ? notices.map((entry, entryIndex) =>
        entryIndex === index ? notice : entry
      )
    : [...notices, notice];
}

function upsertNotice(
  notices: readonly AppNoticeToastNotice[],
  notice: AppNoticeToastNotice,
): AppNoticeToastNotice[] {
  const index = notice.coalescing
    ? notices.findIndex(
        (entry) => entry.coalescing?.key === notice.coalescing?.key,
      )
    : notices.findIndex((entry) => entry.id === notice.id);
  const current = notices[index];
  if (
    current?.coalescing
    && notice.coalescing
    && current.coalescing.priority > notice.coalescing.priority
  ) {
    return [...notices];
  }
  return index >= 0
    ? notices.map((entry, entryIndex) =>
        entryIndex === index ? notice : entry
      )
    : [...notices, notice];
}

export function findRelatedBackendNotice(
  state: AppNoticeState,
  signal: Extract<BackendErrorSignal, { kind: "system-error" }>,
): AppNoticeToastNotice | undefined {
  const { backend, threadId, instanceId, turnId } = signal;
  if (!turnId) {
    const scope = systemErrorNoticeId(signal);
    return noticeIndex(state.transient).latestDetail.get(scope)
      ?? noticeIndex(state.durable).latestDetail.get(scope);
  }
  const failed = turnFailureNoticeId({ backend, threadId, instanceId, turnId });
  const durable = noticeIndex(state.durable).byId;
  if (backend !== "codex") return durable.get(failed);
  const recovery = recoveryNoticeId(threadId, turnId, instanceId);
  return noticeIndex(state.transient).byId.get(recovery) ?? durable.get(recovery) ?? durable.get(failed);
}
