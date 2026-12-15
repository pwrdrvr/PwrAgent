import { describeProviderResponseBlock } from "@pwragent/shared/provider-response-block";
import { isCodexAuthenticationFailure, isCodexHardwareKeyReauthenticationRequired } from "@pwragent/shared/codex-authentication";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  ProviderResponseBlock,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationInstanceId } from "@pwragent/shared/contracts/federation";
import type { AppNoticeToastNotice } from "./AppNoticeToast";
import { turnFailureNoticeId } from "./turn-failure-acknowledgements";
import { createElement } from "react";
import { CodexInstallGuideLink, isCodexLaunchFailureReason } from "./CodexLaunchNotice";

/**
 * A backend failure signal worth surfacing as a sticky toast. Either a
 * `turn/failed` (carries the real error text) or a
 * `thread/status/changed` → systemError (generic). `threadLabel` is a
 * human-readable name for the originating thread (its title, or a backend
 * fallback) so a mid-outage toast says *which* thread broke.
 */
export type BackendErrorSignal = (
  | {
      kind: "codex-invalid-id-recovery";
      status: "waiting" | "repairing" | "succeeded" | "failed";
      /** Other threads whose running Codex turns the repair waits for. */
      waitingForThreadCount?: number;
      threadId: string;
      turnId: string;
      failureMessage: string;
      recoveryError?: string;
      instanceId?: FederationInstanceId;
      threadLabel: string;
    }
  | {
      kind: "turn-failed";
      onDismiss?: () => void;
      onCodexLogin?: () => void;
      /** Starts a fresh sign-in for the Codex profile this window owns. */
      onCodexReauthenticate?: () => void;
      onClaudeLogin?: () => void;
      onOpenCodexSettings?: () => void;
      /** Offered when the turn's error says Claude deleted the thread's session. */
      onContinueClaudeSession?: () => void;
      recovery?: "claudeSessionGone" | "claudeSignIn" | "codexHardwareKeySignIn";
      /** The provider refused the response; name the block, not a fault. */
      block?: ProviderResponseBlock;
      backend: AppServerBackendKind;
      threadId: string;
      turnId: string;
      errorMessage: string;
      codexErrorInfo?: unknown;
      instanceId?: FederationInstanceId;
      threadLabel: string;
    }
  | {
      kind: "system-error";
      backend: AppServerBackendKind;
      /** Turn running when this thread-level status arrived, if observed. */
      turnId?: string;
      instanceId?: FederationInstanceId;
      threadId: string;
      threadLabel: string;
    }
) & {
  errorNoticeContext?: AgentEvent["errorNoticeContext"];
  originLabel?: string;
};

export function systemErrorNoticeId(signal: BackendErrorSignal, turnId?: string): string {
  const backend = signal.kind === "codex-invalid-id-recovery" ? "codex" : signal.backend;
  const id = `system-error:${backend}:${signal.threadId}` + (turnId ? `:turn:${turnId}` : "");
  return signal.instanceId ? `${id}:instance:${signal.instanceId}` : id;
}

export function recoveryNoticeId(threadId: string, turnId: string, instanceId?: FederationInstanceId): string {
  return `codex-invalid-id-recovery:codex:${threadId}:${turnId}` + (instanceId ? `:instance:${instanceId}` : "");
}

function matchesBackendDetail(
  signal: Extract<BackendErrorSignal, { kind: "system-error" }>,
  notice: AppNoticeToastNotice,
): boolean {
  if (notice.threadLink?.instanceId !== signal.instanceId) return false;
  const { backend, threadId, turnId, instanceId } = signal;
  if (turnId) {
    return notice.id === turnFailureNoticeId({ backend, threadId, turnId, instanceId })
      || (backend === "codex" && notice.id === recoveryNoticeId(threadId, turnId, instanceId));
  }
  return notice.id.startsWith(`turn-failed:${backend}:${threadId}:`)
    || (backend === "codex" && notice.id.startsWith(`codex-invalid-id-recovery:codex:${threadId}:`));
}

/** A thread status is a fallback. A failed turn has its own acknowledgement. */
export function resolveBackendErrorNotice(
  signal: BackendErrorSignal,
  current: AppNoticeToastNotice | undefined,
): AppNoticeToastNotice | undefined {
  if (signal.kind === "codex-invalid-id-recovery") {
    const baseNotice = {
      backendErrorScope: systemErrorNoticeId(signal),
      detail: signal.threadLabel,
      id: recoveryNoticeId(signal.threadId, signal.turnId, signal.instanceId),
      message: signal.failureMessage,
      threadLink: {
        backend: "codex" as const,
        ...(signal.instanceId ? { instanceId: signal.instanceId } : {}),
        threadId: signal.threadId,
        title: signal.threadLabel,
      },
    };
    if (signal.status === "waiting") {
      // The repair restarts Codex, which would end every running turn.
      const others = signal.waitingForThreadCount === 1
        ? "another thread finishes its turn"
        : signal.waitingForThreadCount
          ? `${signal.waitingForThreadCount} other threads finish their turns`
          : "other threads finish their turns";
      return {
        ...baseNotice,
        autoDismiss: false,
        status: {
          label:
            `Repairing the saved thread history restarts Codex, so PwrAgent is waiting until ${others}. Your message will be retried after the repair.`,
          state: "progress",
        },
        title: "Known Codex issue",
        tone: "warning",
      };
    }
    if (signal.status === "repairing") {
      return {
        ...baseNotice,
        autoDismiss: false,
        status: {
          label:
            "PwrAgent is repairing the saved thread history and will retry your message.",
          state: "progress",
        },
        title: "Known Codex issue",
        tone: "warning",
      };
    }
    if (signal.status === "succeeded") {
      return {
        ...baseNotice,
        autoDismiss: true,
        status: {
          label: "Saved history repaired. Your message was retried.",
          state: "success",
        },
        title: "Codex thread repaired",
        tone: "success",
      };
    }
    return {
      ...baseNotice,
      autoDismiss: false,
      status: {
        label: signal.recoveryError
          ? `Automatic repair failed: ${signal.recoveryError}`
          : "PwrAgent could not complete the automatic repair.",
        state: "error",
      },
      title: "Codex repair failed",
      tone: "error",
    };
  }

  if (signal.kind === "turn-failed") {
    const context = signal.errorNoticeContext;
    const codexHardwareKeySignIn = signal.backend === "codex"
      && signal.recovery === "codexHardwareKeySignIn";
    // Hardware-key challenges also use cyberPolicy. Older peers may forward
    // just the refusal text, so accept the specific provider wording too.
    const cyberRefusal = signal.backend === "codex" && !signal.recovery
      && (signal.codexErrorInfo === "cyberPolicy"
        ? !isCodexHardwareKeyReauthenticationRequired({
            codexErrorInfo: signal.codexErrorInfo,
            message: signal.errorMessage,
          })
        : /^This content was flagged for possible cybersecurity risk\b/i.test(signal.errorMessage.trim()));
    const originLabel = context?.automationName
      ? `Automation: ${context.automationName}${signal.originLabel ? ` · ${signal.originLabel}` : ""}`
      : signal.originLabel;
    return {
      autoDismiss: false,
      id: turnFailureNoticeId(signal),
      backendErrorScope: systemErrorNoticeId(signal),
      ...(signal.onDismiss ? { onDismiss: signal.onDismiss } : {}),
      title: context?.automationName
        ? "Automation failed"
        : context?.taskMonitor
          ? "Task monitor failed"
          : signal.block
            ? "Turn blocked by content filter"
            : codexHardwareKeySignIn ? "Codex sign-in required"
              : cyberRefusal ? "Codex refused this turn" : "Turn failed",
      ...(originLabel
        ? { status: { label: originLabel, state: "error" as const } }
        : {}),
      ...(signal.backend === "codex" && !signal.instanceId
        && signal.onCodexLogin && isCodexAuthenticationFailure(signal.errorMessage)
        ? { actions: [{ label: "Login", onClick: signal.onCodexLogin }] }
        : {}),
      // The message is the provider's instruction. A peer's window cannot
      // sign in to the owner's Codex profile, so it shows only the text.
      ...(codexHardwareKeySignIn && !signal.instanceId && signal.onCodexReauthenticate
        ? { actions: [{ label: "Sign in again", onClick: signal.onCodexReauthenticate, tone: "primary" as const }] }
        : {}),
      ...(signal.backend === "claude" && !signal.instanceId && !signal.block
        && signal.onClaudeLogin && signal.recovery === "claudeSignIn"
        ? { actions: [{ label: "Sign in to Claude", onClick: signal.onClaudeLogin, tone: "primary" as const }] }
        : {}),
      ...(signal.backend === "codex" && !signal.instanceId
        && signal.onOpenCodexSettings && isCodexLaunchFailureReason(signal.errorMessage)
        ? {
            actions: [{ label: "Open Codex settings", onClick: signal.onOpenCodexSettings }],
            body: createElement(CodexInstallGuideLink, { showRefreshHint: true }),
          }
        : {}),
      // A Claude thread runs on its own machine, so a peer's window cannot.
      ...(signal.backend === "claude" && !signal.instanceId
        && signal.recovery === "claudeSessionGone" && signal.onContinueClaudeSession
        ? { actions: [{ label: "Continue in a new session", onClick: signal.onContinueClaudeSession }] }
        : {}),
      message: signal.block
        ? describeProviderResponseBlock({ block: signal.block, turnEnded: true })
        : signal.errorMessage,
      detail: signal.threadLabel,
      threadLink: {
        backend: context?.backend ?? signal.backend,
        ...(signal.instanceId ? { instanceId: signal.instanceId } : {}),
        threadId: context?.threadId ?? signal.threadId,
        title: signal.threadLabel,
      },
      copyText: signal.errorMessage,
    };
  }

  // Same-thread turn/failed already on screen carries the richer message —
  // don't replace it with the generic system-error copy.
  if (current && matchesBackendDetail(signal, current)) {
    return current;
  }

  const originLabel = signal.errorNoticeContext?.automationName
    ? `Automation: ${signal.errorNoticeContext.automationName}${signal.originLabel ? ` · ${signal.originLabel}` : ""}`
    : signal.originLabel;
  return {
    autoDismiss: false,
    id: systemErrorNoticeId(signal, signal.turnId),
    title: signal.errorNoticeContext?.automationName
      ? "Automation backend error" : "Agent backend error",
    ...(originLabel
      ? { status: { label: originLabel, state: "error" as const } }
      : {}),
    message:
      "The agent backend reported a system error. The active turn may have stopped.",
    detail: signal.threadLabel,
    threadLink: {
      backend: signal.errorNoticeContext?.backend ?? signal.backend,
      ...(signal.instanceId ? { instanceId: signal.instanceId } : {}),
      threadId: signal.errorNoticeContext?.threadId ?? signal.threadId,
      title: signal.threadLabel,
    },
  };
}
