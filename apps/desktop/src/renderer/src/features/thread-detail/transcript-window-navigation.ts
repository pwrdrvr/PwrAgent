import type { TranscriptRowPosition } from "../../lib/useThreadSessionState";

export type TranscriptWindowRow = {
  id: string;
  key: string;
  searchIdentity: unknown;
  entryId?: string;
  turnId?: string;
  turnTime?: number;
};

// Controlled disclosure keys can affect a row while it is outside the DOM.
export type TranscriptSearchPresentation = {
  context: object;
  groups: ReadonlySet<string>;
  activities?: ReadonlySet<string>;
  replies?: ReadonlyMap<string, string>;
  sentAnswers?: ReadonlyMap<string, string>;
  dismissed?: ReadonlySet<string>;
  keys: (index: number) => readonly string[];
};

export type TranscriptIndexedMatch = { rowId: string; occurrence: number };

export type TranscriptSearchResults = {
  complete: boolean;
  ordinalOf: (hit: TranscriptIndexedMatch) => number | undefined;
  length: number;
  range: (rowId: string, occurrence: number) => Range | undefined;
  tailCount: number;
  tailRange: (ordinal: number) => Range | undefined;
  at: (ordinal: number) => TranscriptIndexedMatch | undefined;
  hasTurn: (turnId: string) => boolean;
  firstInTurn: (turnId: string) => TranscriptIndexedMatch | undefined;
};

export type TranscriptWindowSearch = {
  query: string;
  container?: HTMLElement;
  highlight?: Highlight;
  report: (results: TranscriptSearchResults) => void;
};

// Scoped to a mounted transcript, including when several viewers are open.
export type TranscriptWindowNavigation = {
  rows: readonly TranscriptWindowRow[];
  reveal: (id: string, landed: (row: HTMLElement) => void) => void;
  capture: () => TranscriptRowPosition | undefined;
  restore: (position: TranscriptRowPosition) => boolean;
  search: (request?: TranscriptWindowSearch) => void;
};
const windows = new WeakMap<Element, TranscriptWindowNavigation>();

const registrationEvent = "pwragent-transcript-window-change";

export function subscribeTranscriptWindow(container: Element | null, listener: () => void) {
  container?.addEventListener(registrationEvent, listener);
  return () => container?.removeEventListener(registrationEvent, listener);
}

export function registerTranscriptWindow(content: Element, navigation: TranscriptWindowNavigation) {
  windows.set(content, navigation);
  // The row model can be replaced in one commit. Notify after cleanup and
  // registration so subscribers observe the final search owner for that commit.
  const parent = content.parentElement;
  const notify = () => parent?.dispatchEvent(new Event(registrationEvent, { bubbles: true }));
  notify();
  return () => {
    windows.delete(content);
    queueMicrotask(notify);
  };
}

export function transcriptWindowIn(container: Element | null) {
  const content = container?.querySelector(".transcript-list__content");
  return content ? windows.get(content) : undefined;
}
