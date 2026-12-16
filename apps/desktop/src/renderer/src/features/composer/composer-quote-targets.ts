// Where a passage quoted from the transcript goes: the composer that shows
// the same thread in this window.
//
// A composer registers itself for its thread once its editor shows that
// thread, and the transcript's Quote button looks the thread up. Inserting
// is synchronous, so a quote never waits for a composer and can never land
// in a draft later. With no composer for the thread (a recovery card in its
// place, or a view without one), there is nothing to quote into, and the
// button does not show. Drafts are this window's own, so the registry is too.

import { useCallback, useEffect, useSyncExternalStore, type RefObject } from "react";
import type { ComposerInputHandle } from "./ComposerInputTypes";

/** Adds a `> ` quote to the draft; false when the editor refused it. */
export type ComposerQuoteTarget = (quote: string) => boolean;

// Per thread, newest last: the most recently mounted composer takes quotes.
// Each registration is its own entry, so one target function registered
// twice leaves twice, and an unregister that runs again changes nothing.
type Registration = { target: ComposerQuoteTarget };
const registrations = new Map<string, Registration[]>();
// Per thread too: a composer coming or going wakes only the transcripts that
// show its thread, so N Star Map cards mounting cost N wakes, not N².
const listeners = new Map<string, Set<() => void>>();

function notify(threadKey: string): void {
  for (const listener of listeners.get(threadKey) ?? []) listener();
}

function subscribe(threadKey: string | undefined, listener: () => void): () => void {
  if (threadKey === undefined) return () => {};
  const forThread = listeners.get(threadKey) ?? new Set<() => void>();
  listeners.set(threadKey, forThread);
  forThread.add(listener);
  return () => {
    forThread.delete(listener);
    if (forThread.size === 0 && listeners.get(threadKey) === forThread) listeners.delete(threadKey);
  };
}

/** The composer target for `threadKey`, or undefined when none is mounted. */
export function readComposerQuoteTarget(threadKey: string | undefined): ComposerQuoteTarget | undefined {
  return threadKey === undefined ? undefined : registrations.get(threadKey)?.at(-1)?.target;
}

/** Registers `target` for `threadKey`; the returned function removes this registration once. */
export function registerComposerQuoteTarget(threadKey: string, target: ComposerQuoteTarget): () => void {
  const registration: Registration = { target };
  registrations.set(threadKey, [...(registrations.get(threadKey) ?? []), registration]);
  notify(threadKey);
  return () => {
    const current = registrations.get(threadKey) ?? [];
    if (!current.includes(registration)) return;
    const remaining = current.filter((entry) => entry !== registration);
    if (remaining.length > 0) registrations.set(threadKey, remaining);
    else registrations.delete(threadKey);
    notify(threadKey);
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
  const subscribeToThread = useCallback(
    (listener: () => void) => subscribe(threadKey, listener),
    [threadKey],
  );
  return useSyncExternalStore(subscribeToThread, () => readComposerQuoteTarget(threadKey));
}
