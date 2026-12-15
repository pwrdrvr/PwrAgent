import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BackendErrorSignal } from "./backend-error-notice";
import { findRelatedBackendNotice, type AppNoticeState } from "./app-notice-state";
import { createCodexSystemErrorGate } from "./codex-system-error";

type SystemErrorSignal = Extract<BackendErrorSignal, { kind: "system-error" }>;

/**
 * The window's Codex system-error gate, disposed with the window. `status`
 * reads the notices the operator can see when the status arrives, so a
 * dismissal during the pairing delay does not resurrect the incident.
 */
export function useCodexSystemErrorGate(notices: AppNoticeState) {
  const visibleNotices = useRef(notices);
  useLayoutEffect(() => {
    visibleNotices.current = notices;
  }, [notices]);
  const [gate] = useState(() => {
    const inner = createCodexSystemErrorGate();
    return {
      ...inner,
      status(scope: string, signal: SystemErrorSignal, show: () => void) {
        if (findRelatedBackendNotice(visibleNotices.current, signal)) return;
        inner.status(scope, show);
      },
    };
  });
  useEffect(() => () => gate.dispose(), [gate]);
  return gate;
}
