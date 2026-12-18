import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CodexTokenMiserHookConsent } from "@pwragent/shared/contracts/agent";
import type { ComposerTokenMiserSend } from "@pwragent/shared/contracts/composer-drafts";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { DesktopApi } from "../../lib/desktop-api";
import { TokenMiserHookConsentCard } from "./TokenMiserHookConsentCard";
import { sameComposerSendDraft, type ComposerDraftSnapshot, type ComposerDraftStore } from "./useComposerDraftStore";

export function useTokenMiserComposerConsent(
  props: {
    desktopApi?: DesktopApi;
    launchpad?: { backend?: string; tokenMiserEnabled?: boolean } | null;
    thread?: { source?: string; tokenMiserEnabled?: boolean } | null;
    tokenMiserCaptureEnabled?: boolean;
    tokenMiserEnabled?: boolean;
    tokenMiserDefaultEnabled?: boolean;
    composerCovered?: boolean;
  },
  scope: string,
  target: FederationTarget | undefined,
  draftSnapshot: { current: { snapshot: ComposerDraftSnapshot } },
  store: ComposerDraftStore,
  isLiveScope: (scope: string) => boolean,
  resume: (send: ComposerTokenMiserSend, release: () => boolean) => void,
) {
  const { readCodexTokenMiserHookConsent: read, decideCodexTokenMiserHookConsent: decide } = props.desktopApi ?? {};
  const localCodex = (props.launchpad?.backend ?? props.thread?.source) === "codex"
    && target?.scope !== "remote";
  const visible = localCodex && !props.composerCovered;
  const enabled = Boolean(visible && read && decide
    && (props.tokenMiserCaptureEnabled || props.tokenMiserEnabled)
    && (props.launchpad?.tokenMiserEnabled ?? props.thread?.tokenMiserEnabled ?? props.tokenMiserDefaultEnabled));
  const subscribe = useCallback((listener: () => void) =>
    (visible ? store.subscribeDraft?.(scope, listener) : undefined) ?? (() => {}),
    [scope, store, visible],
  );
  const readHeld = useCallback(() => visible ? store.get(scope)?.tokenMiserSend : undefined, [scope, store, visible]);
  const held = useSyncExternalStore(subscribe, readHeld);
  const [review, setReview] = useState<{
    held: ComposerTokenMiserSend;
    consent: CodexTokenMiserHookConsent | null;
    error?: boolean;
  }>();
  const [check, setCheck] = useState(0);
  const inspection = useRef<symbol | undefined>(undefined);
  const freshlyHeld = useRef<ComposerTokenMiserSend | undefined>(undefined);
  const rechecking = useRef<ComposerTokenMiserSend | undefined>(undefined);
  const scopeGeneration = useRef(0);
  const resumeRef = useRef(resume);

  useEffect(() => {
    if (!held) return;
    if (freshlyHeld.current === held) {
      // A newly held send already has the result of its first inspection.
      freshlyHeld.current = undefined;
      return;
    }
    let current = true;
    setReview(undefined);
    const pending = enabled && read ? read() : Promise.resolve(null);
    void pending.then((consent) => {
      if (current) setReview({ held, consent });
    }).catch(() => {
      if (current) setReview({ held, consent: null, error: true });
    });
    return () => { current = false; };
  }, [check, enabled, held, read]);

  useLayoutEffect(() => () => {
    inspection.current = undefined;
    freshlyHeld.current = undefined;
    rechecking.current = undefined;
    scopeGeneration.current += 1;
  }, [enabled, scope, visible]);
  useLayoutEffect(() => {
    resumeRef.current = resume;
  }, [resume]);

  const sendHeld = () => Boolean(localCodex && (store.get(scope)?.tokenMiserSend || inspection.current));

  const confirmSend = (send: ComposerTokenMiserSend): Promise<boolean> | undefined => {
    if (sendHeld()) return Promise.resolve(false);
    if (!enabled || !read) return undefined;
    const before = draftSnapshot.current.snapshot;
    const request = Symbol();
    inspection.current = request;
    return read().catch(() => null).then((consent) => {
      if (inspection.current !== request) return false;
      inspection.current = undefined;
      const current = draftSnapshot.current.snapshot;
      if (!isLiveScope(scope) || !sameComposerSendDraft(before, current)) return false;
      if (!consent) return true;
      freshlyHeld.current = send;
      setReview({ held: send, consent });
      store.set(scope, { ...current, tokenMiserSend: send });
      return false;
    });
  };

  const release = (): boolean => {
    const snapshot = store.get(scope);
    if (!held || !snapshot || snapshot.tokenMiserSend !== held || !isLiveScope(scope)) return false;
    store.set(scope, { ...snapshot, tokenMiserSend: null });
    return true;
  };
  const canResume = (): boolean => {
    const snapshot = store.get(scope);
    return Boolean(snapshot && snapshot.tokenMiserSend === held && isLiveScope(scope)
      && sameComposerSendDraft(snapshot, draftSnapshot.current.snapshot));
  };
  const resumeHeld = () => {
    if (held && canResume()) resumeRef.current(held, release);
  };
  const recheckAndSend = async () => {
    if (!held || rechecking.current === held || !canResume()) return;
    if (!enabled || !read) {
      resumeHeld();
      return;
    }
    const generation = scopeGeneration.current;
    rechecking.current = held;
    setReview(undefined);
    try {
      const consent = await read();
      if (scopeGeneration.current !== generation || !canResume()) return;
      setReview({ held, consent });
      if (!consent) resumeHeld();
    } catch {
      if (scopeGeneration.current === generation && canResume()) setReview({ held, consent: null, error: true });
    } finally {
      if (scopeGeneration.current === generation && rechecking.current === held) rechecking.current = undefined;
    }
  };
  const onDecide = async (decision: "approve" | "continue") => {
    if (!decide || !review?.consent || review.held !== held || !canResume()) return null;
    const generation = scopeGeneration.current;
    const next = await decide(review.consent.id, decision);
    // Consent belongs to Codex. Navigating or changing the draft while the RPC
    // settles can still revoke this renderer's authority to send the message.
    if (scopeGeneration.current !== generation || !canResume()) return next;
    setReview({ held: review.held, consent: next });
    if (!next) resumeHeld();
    return next;
  };

  const current = review?.held === held ? review : undefined;
  if (held && current?.consent) {
    return {
      confirmSend,
      sendHeld,
      card: (
        <TokenMiserHookConsentCard
          consent={current.consent}
          heldSummary={held.kind === "review" ? held.command.displayText : undefined}
          sending
          onDismiss={release}
          onDecide={onDecide}
        />
      ),
    };
  }
  return {
    confirmSend,
    sendHeld,
    card: held ? (
      <div className="transcript-request" role="group" aria-label="Held Codex draft">
        <div className="transcript-request__header">
          <span className="transcript-request__title">
            {current?.error ? "Could not check Token Miser hooks" : current ? "Draft ready to send" : "Checking Token Miser hooks…"}
          </span>
        </div>
        {held.kind === "review" ? <p className="transcript-request__prompt">{held.command.displayText}</p> : null}
        <div className="transcript-request__actions">
          {current?.error ? (
            <button type="button" className="button button--primary" onClick={() => setCheck((count) => count + 1)}>Check again</button>
          ) : current ? (
            <button type="button" className="button button--primary" onClick={() => void recheckAndSend()}>Send draft</button>
          ) : null}
          <button type="button" className="button button--ghost" onClick={release}>Keep draft</button>
        </div>
      </div>
    ) : null,
  };
}
