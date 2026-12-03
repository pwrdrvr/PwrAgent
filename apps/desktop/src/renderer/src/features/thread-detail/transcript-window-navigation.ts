import type { TranscriptRowPosition } from "../../lib/useThreadSessionState";

export type TranscriptWindowRow = {
  id: string;
  key: string;
  presentation: object;
  searchIdentity: unknown;
  entryId?: string;
  turnId?: string;
  turnTime?: number;
};

export type TranscriptWindowSearch = {
  query: string;
  report: (counts: ReadonlyMap<string, number>) => void;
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
