// Where a passage quoted from the transcript goes: the composer that shows
// the same thread in this window.
//
// A composer registers itself for its thread once its editor shows that
// thread, and the transcript's Quote button looks the thread up. Inserting
// is synchronous, so a quote never waits for a composer and can never land
// in a draft later. With no composer for the thread (a recovery card in its
// place, or a view without one), there is nothing to quote into, and the
// button does not show. Drafts are this window's own, so the registry is too.

import { useEffect, useSyncExternalStore, type RefObject } from "react";
import type { ComposerInputHandle } from "./ComposerInputTypes";

/** Adds a `> ` quote to the draft; false when the editor refused it. */
export type ComposerQuoteTarget = (quote: string) => boolean;

// Per thread, newest last: the most recently mounted composer takes quotes.
const targets = new Map<string, ComposerQuoteTarget[]>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The composer target for `threadKey`, or undefined when none is mounted. */
export function readComposerQuoteTarget(threadKey: string | undefined): ComposerQuoteTarget | undefined {
  return threadKey === undefined ? undefined : targets.get(threadKey)?.at(-1);
}

/** Registers this composer for `threadKey` while it is defined. */
export function registerComposerQuoteTarget(threadKey: string, target: ComposerQuoteTarget): () => void {
  targets.set(threadKey, [...(targets.get(threadKey) ?? []), target]);
  notify();
  return () => {
    const remaining = (targets.get(threadKey) ?? []).filter((entry) => entry !== target);
    if (remaining.length > 0) targets.set(threadKey, remaining);
    else targets.delete(threadKey);
    notify();
  };
}

/**
 * Makes this composer the quote target for `threadKey`, the thread its editor
 * shows, or for none while it is undefined.
 */
export function useComposerQuoteTarget(
  threadKey: string | undefined,
  inputRef: RefObject<ComposerInputHandle | null>,
): void {
  useEffect(() => {
    if (threadKey === undefined) return;
    return registerComposerQuoteTarget(threadKey, (quote) => inputRef.current?.appendQuote(quote) === true);
  }, [threadKey, inputRef]);
}

/** The target for the thread a transcript shows; it updates as composers come and go. */
export function useQuoteTargetForThread(threadKey: string | undefined): ComposerQuoteTarget | undefined {
  return useSyncExternalStore(subscribe, () => readComposerQuoteTarget(threadKey));
}
