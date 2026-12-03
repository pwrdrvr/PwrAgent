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
  length: number;
  at: (ordinal: number) => TranscriptIndexedMatch | undefined;
  hasTurn: (turnId: string) => boolean;
  firstInTurn: (turnId: string) => TranscriptIndexedMatch | undefined;
};

export type TranscriptWindowSearch = {
  query: string;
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

export function registerTranscriptWindow(content: Element, navigation: TranscriptWindowNavigation) {
  windows.set(content, navigation);
  return () => { windows.delete(content); };
}

export function transcriptWindowIn(container: Element | null) {
  const content = container?.querySelector(".transcript-list__content");
  return content ? windows.get(content) : undefined;
}
