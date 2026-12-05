import type { WebContents } from "electron";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { isOperatorFocusFactory } from "@pwragent/shared/contracts/factory-tools";
import { OPERATOR_FOCUS_VIEWS, type OperatorFocusFactory, type OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";

/**
 * Latest published operator focus, per local main window.
 *
 * In memory only: focus changes on every thread click, and nothing about it
 * needs to survive a restart. Reads serve the most recent publish, and a
 * window republishes when it gains focus, so the answer tracks the window the
 * operator last used rather than the one that changed last in the background.
 */
type Entry = { focus: OperatorFocusSnapshot; webContents: WebContents; receivedAt: number; seq: number };

const entries = new Map<number, Entry>();
const observers = new Set<(entry: Entry) => void>();
let publishSeq = 0;

/** Observe selection acknowledgements without polling or persisting UI state. */
export function observeOperatorFocus(observer: (entry: Entry) => void): () => void {
  observers.add(observer);
  return () => { observers.delete(observer); };
}

export function publishOperatorFocus(params: {
  focus: OperatorFocusSnapshot;
  webContents: WebContents;
  now?: number;
}): void {
  if (params.webContents.isDestroyed()) return;
  const id = params.webContents.id;
  if (!entries.has(id)) params.webContents.once("destroyed", () => { entries.delete(id); });
  const entry = {
    focus: copyOperatorFocus(params.focus),
    webContents: params.webContents,
    receivedAt: params.now ?? Date.now(),
    seq: ++publishSeq,
  };
  entries.set(id, entry);
  for (const observer of observers) observer(entry);
}

export function readOperatorFocus(): { focus: OperatorFocusSnapshot; receivedAt: number } | undefined {
  const latest = latestOperatorFocusEntry();
  return latest ? { focus: latest.focus, receivedAt: latest.receivedAt } : undefined;
}

/** Use the same local window for a navigation command as for "this thread". */
export function currentOperatorFocusWebContents(): WebContents | undefined {
  return latestOperatorFocusEntry()?.webContents;
}

/** Latest main-window (non-Factory) focus target, so `open_thread` never targets the Factory window. */
export function currentLocalMainOperatorFocusWebContents(): WebContents | undefined {
  return latestOperatorFocusEntry((entry) => entry.focus.view !== "factory")?.webContents;
}

function latestOperatorFocusEntry(predicate?: (entry: Entry) => boolean): Entry | undefined {
  let latest: Entry | undefined;
  for (const [id, entry] of entries) {
    if (entry.webContents.isDestroyed()) {
      entries.delete(id);
      continue;
    }
    if (predicate && !predicate(entry)) continue;
    if (
      !latest
      || entry.receivedAt > latest.receivedAt
      || (entry.receivedAt === latest.receivedAt && entry.seq > latest.seq)
    ) {
      latest = entry;
    }
  }
  return latest;
}

function copyFocusFactory(factory: OperatorFocusFactory): OperatorFocusFactory {
  return {
    mode: factory.mode,
    ...(factory.projectKey !== undefined ? { projectKey: factory.projectKey } : {}),
    ...(factory.repository !== undefined ? { repository: factory.repository } : {}),
    ...(factory.focusedTodoId !== undefined ? { focusedTodoId: factory.focusedTodoId } : {}),
    ...(factory.queuePrNumbers !== undefined ? { queuePrNumbers: [...factory.queuePrNumbers] } : {}),
    ...(factory.queueSummary
      ? {
          queueSummary: {
            readyCount: factory.queueSummary.readyCount,
            cantUndoCount: factory.queueSummary.cantUndoCount,
            blockedCount: factory.queueSummary.blockedCount,
            needsReviewCount: factory.queueSummary.needsReviewCount,
            backgroundCount: factory.queueSummary.backgroundCount,
            ...(factory.queueSummary.readyPrNumbers !== undefined
              ? { readyPrNumbers: [...factory.queueSummary.readyPrNumbers] }
              : {}),
            ...(factory.queueSummary.needsYouPrNumbers !== undefined
              ? { needsYouPrNumbers: [...factory.queueSummary.needsYouPrNumbers] }
              : {}),
          },
        }
      : {}),
    ...(factory.focusedPr
      ? {
          focusedPr: {
            number: factory.focusedPr.number,
            ...(factory.focusedPr.url !== undefined ? { url: factory.focusedPr.url } : {}),
            ...(factory.focusedPr.headSha !== undefined ? { headSha: factory.focusedPr.headSha } : {}),
            ...(factory.focusedPr.baseSha !== undefined ? { baseSha: factory.focusedPr.baseSha } : {}),
            ...(factory.focusedPr.title !== undefined ? { title: factory.focusedPr.title } : {}),
          },
        }
      : {}),
  };
}

/**
 * Only the validated fields, rebuilt: the validator checks the known keys and
 * ignores any others, and whatever is stored is served to a model verbatim.
 */
function copyOperatorFocus(focus: OperatorFocusSnapshot): OperatorFocusSnapshot {
  const pick = <T extends object>(source: T, keys: readonly (keyof T)[]): T =>
    Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]])) as T;
  return {
    view: focus.view,
    ...(focus.lens !== undefined ? { lens: focus.lens } : {}),
    ...(focus.thread
      ? { thread: pick(focus.thread, ["backend", "threadId", "title", "instanceId", "instanceLabel"]) }
      : {}),
    ...(focus.launchpad
      ? {
          launchpad: pick(focus.launchpad, [
            "projectKey", "projectLabel", "instanceId", "backend", "model", "reasoningEffort", "executionMode", "workMode",
          ]),
        }
      : {}),
    ...(focus.factory ? { factory: copyFocusFactory(focus.factory) } : {}),
  };
}

/** Test seam: drop every published focus. */
export function resetOperatorFocusRegistry(): void {
  entries.clear();
}

const MAX_TEXT = 500;

function boundedString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT;
}

/**
 * Validated rather than trusted: this lands in a tool result that a model
 * reads as the operator's screen.
 */
export function isOperatorFocusSnapshot(value: unknown): value is OperatorFocusSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const focus = value as Record<string, unknown>;
  if (!OPERATOR_FOCUS_VIEWS.includes(focus.view as OperatorFocusSnapshot["view"])) return false;
  if (focus.lens !== undefined && !boundedString(focus.lens)) return false;
  if (focus.view === "factory") {
    return focus.thread === undefined
      && focus.launchpad === undefined
      && isOperatorFocusFactory(focus.factory);
  }
  return focus.factory === undefined
    && (focus.thread === undefined || isFocusThread(focus.thread))
    && (focus.launchpad === undefined || isFocusLaunchpad(focus.launchpad));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value: unknown): boolean {
  return value === undefined || boundedString(value);
}

function isFocusThread(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.backend === "string" && isAppServerBackendKind(value.backend)
    && boundedString(value.threadId)
    && typeof value.title === "string" && value.title.length <= MAX_TEXT
    && optionalString(value.instanceId)
    && optionalString(value.instanceLabel);
}

function isFocusLaunchpad(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.backend === "string" && isAppServerBackendKind(value.backend)
    && boundedString(value.projectKey)
    && typeof value.projectLabel === "string" && value.projectLabel.length <= MAX_TEXT
    && optionalString(value.instanceId)
    && optionalString(value.model)
    && optionalString(value.reasoningEffort)
    && optionalString(value.executionMode)
    && optionalString(value.workMode);
}
