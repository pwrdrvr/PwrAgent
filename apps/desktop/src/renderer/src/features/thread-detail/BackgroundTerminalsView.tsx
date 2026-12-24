import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { unwrapAutomaticTokenMiserCommand } from "@pwragent/shared/command-action-labels";
import { EnvActionControlButton, EnvActionStopIcon } from "./EnvActionRunsView";
import { CheckIcon, CopyIcon } from "../../icons";
import { copyText } from "../../lib/copy-text";
import type { BackgroundTerminalView } from "../../lib/useCodexBackgroundTerminals";
import { statusPulseRef } from "../../lib/status-pulse";

export type BackgroundTerminalsViewProps = {
  terminals?: BackgroundTerminalView[];
  error?: string;
  stopping?: string;
  onStop?: (terminal: BackgroundTerminalView) => Promise<void>;
};

/**
 * The working directory's last segment. Two worktrees running `pnpm dev`
 * otherwise produce identical collapsed rows, and the operator cannot tell
 * which one to stop without expanding both.
 */
export function agentCommandDirectoryLabel(cwd: string): string {
  const segments = cwd.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? cwd;
}

/** About two clamped summary lines at the rail's 360px default width. */
const AGENT_COMMAND_PREVIEW_CHARS = 80;

export type AgentCommandPreview = {
  /** The first line, with " …" when more lines follow it. */
  text: string;
  lineCount: number;
  /** The preview leaves part of the command out, so the open row shows all of it. */
  cut: boolean;
};

/**
 * Removes PwrAgent's automatic Token Miser v2 shell wrapper when it matches
 * deterministically, failing open to the original command otherwise.
 */
export function displayAgentCommand(command: string): string {
  try {
    const unwrapped = unwrapAutomaticTokenMiserCommand(command);
    return unwrapped && unwrapped.trim() ? unwrapped : command;
  } catch {
    return command;
  }
}

function previewCommandText(visible: string): AgentCommandPreview {
  const lines = visible.trim().split(/\r?\n/);
  const first = lines[0].trimEnd();
  return {
    text: lines.length > 1 ? `${first} …` : first,
    lineCount: lines.length,
    cut: lines.length > 1 || first.length > AGENT_COMMAND_PREVIEW_CHARS,
  };
}

/**
 * Codex often starts a background command as a heredoc script of dozens of
 * lines. Every place that names the command shows this one-line preview; only
 * the expanded rail row shows the whole text.
 */
export function agentCommandPreview(command: string): AgentCommandPreview {
  return previewCommandText(displayAgentCommand(command));
}

/** Break opportunities after each separator, so a path wraps at a directory. */
function breakablePath(path: string): ReactNode {
  return path.split(/(?<=[\\/])/).map((part, index) => (
    <Fragment key={index}>{index > 0 ? <wbr /> : null}{part}</Fragment>
  ));
}

/** How long the copy control shows its confirmed state, as the transcript's copy buttons do. */
const COPIED_RESET_MS = 1400;

/**
 * Copies the whole command, every line, to the clipboard. It sits in the
 * summary so it works for a collapsed row and for a short command, whose open
 * body does not repeat the command; dragging across the summary toggles the
 * row instead of selecting it.
 */
function AgentCommandCopyButton(props: { command: string; noun: string; preview: string }) {
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<number | undefined>(undefined);
  // A copy can settle after the row unmounts (the command exited meanwhile);
  // it must not arm a reset timer that nothing clears.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(resetTimerRef.current);
    };
  }, []);
  return (
    <EnvActionControlButton className={`composer__queued-env-action-copy${copied ? " is-copied" : ""}`}
      ariaLabel={copied ? "Copied" : `Copy ${props.preview}`}
      tooltip={copied ? "Copied" : `Copy ${props.noun}`}
      onClick={(event) => {
        // The button lives in the <summary>; a press must not open or close the row.
        event.preventDefault();
        event.stopPropagation();
        void copyText(props.command)
          .then(() => {
            if (!mountedRef.current) return;
            window.clearTimeout(resetTimerRef.current);
            setCopied(true);
            resetTimerRef.current = window.setTimeout(() => setCopied(false), COPIED_RESET_MS);
          })
          .catch((error: unknown) => {
            console.error("Failed to copy agent command", error);
          });
      }}>
      {copied
        ? <CheckIcon className="composer__queued-env-action-icon" size={13} />
        : <CopyIcon className="composer__queued-env-action-icon" size={13} />}
    </EnvActionControlButton>
  );
}

export function BackgroundTerminalsView(props: BackgroundTerminalsViewProps) {
  const terminals = props.terminals ?? [];
  if (!terminals.length && !props.error) return null;
  return (
    <div className="actions-panel__group">
      <header className="actions-panel__group-header">
        <div className="actions-panel__group-title">
          <h4>Agent commands</h4>
          <span className="actions-panel__group-count">{terminals.length}</span>
        </div>
      </header>
      {props.error ? <p className="context-empty actions-panel__group-error" role="alert">{props.error}</p> : null}
      <div className="env-action-runs env-action-runs--sidebar">
        {terminals.map((terminal) => {
          const stopping = props.stopping === terminal.processId;
          const usage = [
            terminal.cpuPercent !== undefined ? `CPU ${terminal.cpuPercent.toFixed(1)}%` : undefined,
            terminal.memoryKb !== undefined ? `${(terminal.memoryKb / 1024).toFixed(1)} MiB` : undefined,
          ].filter(Boolean).join(" · ");
          const command = displayAgentCommand(terminal.command);
          const preview = previewCommandText(command);
          const kindLabel = terminal.kind === "agent" ? "Sub-agent" : terminal.kind === "task" ? "Task" : undefined;
          return (
            <details key={terminal.processId}
              className={`composer__queued composer__queued--env-action composer__queued--env-action-running env-action-run env-action-run--sidebar agent-command-run${stopping ? " agent-command-run--stopping" : ""}`}
              aria-label={`${kindLabel ?? "Agent command"}: ${preview.text}`}>
              <summary className="composer__queued-env-action-summary">
                <span className="composer__queued-env-action-chevron" aria-hidden="true" />
                <span className="status-dot status-dot--active status-dot--blink" aria-hidden="true" ref={statusPulseRef} />
                <span className="composer__queued-env-action-summary-text">
                  <span className="composer__queued-label">{stopping ? "Stopping" : "Running"}</span>
                  <code className="agent-command-run__command">{preview.text}</code>
                  <span className="agent-command-run__meta">
                    {kindLabel ? `${[kindLabel, terminal.agentType].filter(Boolean).join(" · ")} · ` : null}
                    <span className="agent-command-run__directory" title={terminal.cwd}>
                      {agentCommandDirectoryLabel(terminal.cwd)}
                    </span>
                    {terminal.osPid ? ` · PID ${terminal.osPid}` : null}
                    {preview.lineCount > 1 ? ` · ${preview.lineCount} lines` : null}
                  </span>
                </span>
                <span className="composer__queued-env-action-actions">
                  <AgentCommandCopyButton command={command}
                    noun={kindLabel ? "task" : "command"}
                    preview={preview.text} />
                  <EnvActionControlButton className="composer__queued-env-action-stop"
                    disabled={stopping || !props.onStop}
                    ariaLabel={`Stop ${preview.text}`}
                    tooltip={`Stop ${preview.text}`}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      void props.onStop?.(terminal);
                    }}>
                    <EnvActionStopIcon />
                  </EnvActionControlButton>
                </span>
              </summary>
              <div className="agent-command-run__body">
                {preview.cut ? (
                  <div className="agent-command-run__full-command">
                    <div className="agent-command-run__output-head">
                      <span>{kindLabel ? "Task" : "Command"}</span>
                    </div>
                    <pre className="agent-command-run__command-text"><code>{command}</code></pre>
                  </div>
                ) : null}
                <dl className="agent-command-run__facts">
                  <dt>Directory</dt>
                  <dd className="agent-command-run__path">{breakablePath(terminal.cwd)}</dd>
                  {usage ? (
                    <>
                      <dt>Usage</dt>
                      <dd>{usage}</dd>
                    </>
                  ) : null}
                  {terminal.progress ? (
                    <>
                      <dt>Progress</dt>
                      <dd>{terminal.progress}</dd>
                    </>
                  ) : null}
                </dl>
                {kindLabel ? null : <div className="agent-command-run__output">
                  <div className="agent-command-run__output-head">
                    <span>Output</span>
                    <span className="agent-command-run__output-scope">since this window opened</span>
                  </div>
                  {terminal.output ? (
                    <pre className="composer__queued-env-action-output"><code>{terminal.output}</code></pre>
                  ) : (
                    <p className="composer__queued-env-action-hint">No output yet.</p>
                  )}
                </div>}
              </div>
            </details>
          );
        })}
      </div>
    </div>
  );
}
