import { useCallback, useRef, useState } from "react";
import type { AppNoticeToastNotice } from "./AppNoticeToast";

export type ClaudeSignInControls = {
  onSignIn?: () => void;
  onCancel?: () => void;
  signingIn: boolean;
  error?: string;
  cancelled?: boolean;
};

const DEFAULT_CLAUDE_SIGN_IN_ERROR =
  "Claude Code sign-in did not finish. Try again or run the sign-in command in your terminal.";

export function useClaudeSignIn(
  signIn: (() => Promise<void>) | undefined,
  openSettings: () => void,
  options?: {
    cancelSignIn?: () => Promise<void>;
    /** Suppress the floating "Open Claude settings" toast while an onboarding modal is open. */
    suppressToast?: boolean;
  },
) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [cancelled, setCancelled] = useState(false);
  const [notice, setNotice] = useState<AppNoticeToastNotice>();
  const running = useRef(false);
  const attemptRef = useRef(0);
  const suppressToastRef = useRef(options?.suppressToast === true);
  suppressToastRef.current = options?.suppressToast === true;
  const cancelSignIn = options?.cancelSignIn;
  const dismissNotice = useCallback(() => setNotice(undefined), []);

  const cancel = useCallback(() => {
    if (!running.current) return;
    attemptRef.current += 1;
    running.current = false;
    setPending(false);
    setError(undefined);
    setCancelled(true);
    setNotice(undefined);
    void cancelSignIn?.().catch(() => undefined);
  }, [cancelSignIn]);

  const start = useCallback(() => {
    if (!signIn || running.current) return;
    const attempt = ++attemptRef.current;
    running.current = true;
    setPending(true);
    setError(undefined);
    setCancelled(false);
    const id = "claude-sign-in";
    const actions = [{ label: "Open Claude settings", onClick: openSettings }];
    if (!suppressToastRef.current) {
      setNotice({
        id, title: "Claude Code sign-in", message: "Finish signing in through your browser.",
        tone: "neutral", autoDismiss: false, actions,
      });
    } else {
      setNotice(undefined);
    }
    void signIn().then(
      () => {
        if (attemptRef.current !== attempt) return;
        setError(undefined);
        setCancelled(false);
        if (!suppressToastRef.current) {
          setNotice({ id, title: "Signed in to Claude", message: "", tone: "success" });
        } else {
          setNotice(undefined);
        }
      },
      (caught: unknown) => {
        if (attemptRef.current !== attempt) return;
        const message = caught instanceof Error && caught.message.trim()
          ? caught.message.trim()
          : DEFAULT_CLAUDE_SIGN_IN_ERROR;
        setError(message);
        setCancelled(false);
        if (!suppressToastRef.current) {
          setNotice({
            id, title: "Claude Code sign-in did not finish",
            message: "Try again or run the sign-in command from Claude settings in your terminal.",
            tone: "error", autoDismiss: false, actions,
          });
        } else {
          setNotice(undefined);
        }
      },
    ).finally(() => {
      if (attemptRef.current !== attempt) return;
      running.current = false;
      setPending(false);
    });
  }, [signIn, openSettings]);

  const controls: ClaudeSignInControls = {
    onSignIn: signIn ? start : undefined,
    onCancel: signIn ? cancel : undefined,
    signingIn: pending,
    ...(error ? { error } : {}),
    ...(cancelled ? { cancelled } : {}),
  };
  return {
    controls,
    notice: options?.suppressToast ? undefined : notice,
    dismissNotice,
  };
}
