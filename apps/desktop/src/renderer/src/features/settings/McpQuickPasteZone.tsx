import { useId, useState } from "react";
import { formatMcpCommandLine } from "@pwragent/shared/contracts/mcp-connections";
import {
  GITHUB_MCP_PUBLIC_HOST,
  extractGithubMcpStdioHost,
  githubMcpServerUrlHost,
} from "@pwragent/shared/github-mcp";
import type { GithubSetupPrefill } from "./GithubConnectionForm";
import {
  parseMcpPaste,
  type McpPasteSourceFormat,
  type ParsedMcpConnectionDraft,
} from "@pwragent/shared/mcp-paste-parser";

const FORMAT_LABELS: Record<McpPasteSourceFormat, string> = {
  remote_url: "server URL",
  stdio_command: "local command",
  json_single: "JSON snippet",
  json_multi: "multi-server JSON",
  toml_single: "TOML snippet",
  toml_multi: "multi-server TOML",
  cli_claude: "claude mcp add",
  cli_codex: "codex mcp add",
  cli_gemini: "gemini mcp add",
};

export type QuickPasteBatchItem = {
  index: number;
  draft: ParsedMcpConnectionDraft;
};

export type QuickPasteBatchResult = {
  added: string[];
  addedIndices: number[];
  failed: Array<{ index: number; name: string; error: string }>;
};

function draftSecretCount(draft: ParsedMcpConnectionDraft): number {
  if (draft.kind === "stdio") {
    return draft.env.filter((entry) => entry.secret).length;
  }
  const secretHeaders = draft.headers.filter((entry) => entry.secret).length;
  const oauthSecret = draft.oauthClient?.clientSecret ? 1 : 0;
  return secretHeaders + oauthSecret + (draft.ipcBearerToken ? 1 : 0);
}

function draftHasPlaceholders(draft: ParsedMcpConnectionDraft): boolean {
  if (draft.kind === "stdio") {
    return draft.env.some((entry) => entry.placeholder);
  }
  return draft.headers.some((entry) => entry.placeholder);
}

function draftSummaryLine(draft: ParsedMcpConnectionDraft): string {
  if (draft.kind === "remote") return draft.serverUrl;
  return formatMcpCommandLine({ command: draft.command, args: draft.args });
}

export function McpQuickPasteZone(props: {
  disabled: boolean;
  onApplyDraft: (draft: ParsedMcpConnectionDraft, format: McpPasteSourceFormat) => void;
  onBatchAdd?: (items: QuickPasteBatchItem[]) => Promise<QuickPasteBatchResult>;
  onOpenGithub?: (prefill?: GithubSetupPrefill) => void;
}) {
  const inputId = useId();
  const hintId = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<{
    format: McpPasteSourceFormat;
    summary: string;
    warnings: string[];
    githubPrefill?: GithubSetupPrefill;
  }>();
  const [multiDrafts, setMultiDrafts] = useState<{
    format: McpPasteSourceFormat;
    drafts: ParsedMcpConnectionDraft[];
    selected: ReadonlySet<number>;
    added: ReadonlySet<number>;
  }>();
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchResult, setBatchResult] = useState<QuickPasteBatchResult>();

  const applyParsedText = (raw: string) => {
    setBatchResult(undefined);
    const trimmed = raw.trim();
    if (!trimmed) {
      setError(undefined);
      setStatus(undefined);
      setMultiDrafts(undefined);
      return;
    }
    const result = parseMcpPaste(trimmed);
    if (!result.ok) {
      setError(result.error);
      setStatus(undefined);
      setMultiDrafts(undefined);
      return;
    }
    setError(undefined);
    if (result.drafts.length === 1) {
      const draft = result.drafts[0]!;
      const secrets = draftSecretCount(draft);
      const formatLabel = FORMAT_LABELS[result.format];
      const headerNote = draft.kind === "remote" && draft.headers.length > 0
        ? ` · ${draft.headers.length} ${draft.headers.length === 1 ? "header" : "headers"}`
        : "";
      const secretNote = secrets > 0
        ? ` · ${secrets} ${secrets === 1 ? "secret field" : "secret fields"} routed to encrypted vault`
        : "";
      const remoteGithubHost = draft.kind === "remote" ? githubMcpServerUrlHost(draft.serverUrl) : undefined;
      const stdioGithub = draft.kind === "stdio"
        ? extractGithubMcpStdioHost({ command: draft.command, args: draft.args, env: draft.env })
        : undefined;
      const githubPrefill: GithubSetupPrefill | undefined = remoteGithubHost
        ? {
            name: draft.suggestedName,
            host: remoteGithubHost,
            server: "hosted",
            enterprise: remoteGithubHost !== GITHUB_MCP_PUBLIC_HOST,
          }
        : stdioGithub
          ? {
              name: draft.suggestedName,
              ...(stdioGithub.host ? { host: stdioGithub.host } : {}),
              server: "local",
              ...(stdioGithub.command ? { command: stdioGithub.command } : {}),
              enterprise: stdioGithub.enterprise,
            }
          : undefined;
      setMultiDrafts(undefined);
      setStatus({
        format: result.format,
        summary: `Filled from ${formatLabel}${headerNote}${secretNote}.`,
        warnings: [...result.warnings, ...draft.warnings],
        ...(githubPrefill ? { githubPrefill } : {}),
      });
      props.onApplyDraft(draft, result.format);
      return;
    }

    // Multi-server JSON paste: pre-select drafts without placeholders, warnings, or GitHub hosted URLs.
    const defaultSelected = new Set<number>();
    result.drafts.forEach((draft, index) => {
      const isGithubDraft =
        (draft.kind === "remote" && githubMcpServerUrlHost(draft.serverUrl) !== undefined)
        || (draft.kind === "stdio"
          && extractGithubMcpStdioHost({ command: draft.command, args: draft.args, env: draft.env }) !== undefined);
      const blocked =
        draftHasPlaceholders(draft)
        || draft.warnings.length > 0
        || isGithubDraft
        || (draft.kind === "remote" && draft.headers.some((h) => h.secret && !h.value.trim()))
        || (draft.kind === "stdio" && draft.env.some((e) => e.secret && !e.value.trim()));
      if (!blocked) defaultSelected.add(index);
    });
    setStatus({
      format: result.format,
      summary: `Found ${result.drafts.length} servers in ${FORMAT_LABELS[result.format]}. Select servers to add or load one into the form below.`,
      warnings: result.warnings,
    });
    setMultiDrafts({
      format: result.format,
      drafts: result.drafts,
      selected: defaultSelected,
      added: new Set<number>(),
    });
  };

  const toggleMultiSelection = (index: number) => {
    setMultiDrafts((current) => {
      if (!current || current.added.has(index)) return current;
      const next = new Set(current.selected);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return { ...current, selected: next };
    });
  };

  const handleBatchAdd = async () => {
    if (!multiDrafts || !props.onBatchAdd || batchBusy) return;
    const chosen: QuickPasteBatchItem[] = [];
    multiDrafts.drafts.forEach((draft, index) => {
      if (multiDrafts.selected.has(index) && !multiDrafts.added.has(index)) {
        chosen.push({ index, draft });
      }
    });
    if (chosen.length === 0) return;
    setBatchBusy(true);
    try {
      const outcome = await props.onBatchAdd(chosen);
      setBatchResult(outcome);
      if (outcome.addedIndices.length > 0) {
        setMultiDrafts((current) => {
          if (!current) return current;
          const nextAdded = new Set(current.added);
          const nextSelected = new Set(current.selected);
          for (const idx of outcome.addedIndices) {
            nextAdded.add(idx);
            nextSelected.delete(idx);
          }
          return { ...current, added: nextAdded, selected: nextSelected };
        });
      }
    } finally {
      setBatchBusy(false);
    }
  };

  const disabled = props.disabled || batchBusy;

  return (
    <div className="settings-mcp-paste">
      <div className="settings-mcp-paste__head">
        <label className="settings-mcp-paste__label" htmlFor={inputId}>
          Quick paste
        </label>
        <span className="settings-mcp-paste__formats" id={hintId}>
          URL · stdio command · JSON/TOML · claude/codex/gemini mcp add
        </span>
        {text ? (
          <button
            className="button button--ghost settings-mcp-paste__clear"
            disabled={disabled}
            type="button"
            onClick={() => {
              setText("");
              setError(undefined);
              setStatus(undefined);
              setMultiDrafts(undefined);
              setBatchResult(undefined);
            }}
          >
            Clear
          </button>
        ) : null}
      </div>
      <div className="settings-mcp-paste__row">
        <textarea
          aria-describedby={hintId}
          aria-invalid={error ? true : undefined}
          autoCapitalize="off"
          autoComplete="off"
          className="settings-input settings-mcp-paste__input"
          disabled={disabled}
          id={inputId}
          placeholder={'Paste a URL, npx/uvx command, { "mcpServers": ... }, or claude mcp add ...'}
          rows={2}
          spellCheck={false}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            if (!event.target.value.trim()) {
              setError(undefined);
              setStatus(undefined);
              setMultiDrafts(undefined);
              setBatchResult(undefined);
            }
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              applyParsedText(text);
            }
          }}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData("text/plain");
            if (!pasted) return;
            // Parse immediately on paste so operators don't need an extra click.
            const target = event.currentTarget;
            const nextValue =
              target.value.slice(0, target.selectionStart ?? target.value.length)
              + pasted
              + target.value.slice(target.selectionEnd ?? target.value.length);
            event.preventDefault();
            setText(nextValue);
            applyParsedText(nextValue);
          }}
        />
        <button
          className="button button--secondary settings-mcp-paste__parse"
          disabled={disabled || !text.trim()}
          type="button"
          onClick={() => applyParsedText(text)}
        >
          Parse
        </button>
      </div>

      {error ? (
        <p className="settings-mcp-paste__error" role="alert">
          {error}
        </p>
      ) : null}

      {status ? (
        <div className="settings-mcp-paste__status" role="status">
          <span className="settings-mcp-paste__status-text">{status.summary}</span>
          {status.githubPrefill && props.onOpenGithub ? (
            <button
              className="button button--secondary"
              disabled={disabled}
              type="button"
              onClick={() => props.onOpenGithub?.(status.githubPrefill)}
            >
              {status.githubPrefill.enterprise ? "Set up GitHub Enterprise" : "Set up GitHub"}
            </button>
          ) : null}
          {status.warnings.length > 0 ? (
            <ul className="settings-mcp-paste__warnings">
              {status.warnings.map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {multiDrafts ? (
        <div className="settings-mcp-paste__multi" role="region" aria-label="Parsed MCP servers">
          <div className="settings-mcp-paste__multi-list">
            {multiDrafts.drafts.map((draft, index) => {
              const secrets = draftSecretCount(draft);
              const placeholders = draftHasPlaceholders(draft);
              const isAdded = multiDrafts.added.has(index);
              const checked = multiDrafts.selected.has(index);
              return (
                <div key={`${draft.suggestedName}-${index}`} className="settings-mcp-paste__multi-row">
                  <input
                    aria-label={`Select ${draft.suggestedName}`}
                    checked={checked}
                    className="settings-mcp-paste__checkbox"
                    disabled={disabled || isAdded}
                    type="checkbox"
                    onChange={() => toggleMultiSelection(index)}
                  />
                  <div className="settings-mcp-paste__multi-main">
                    <div className="settings-mcp-paste__multi-title">
                      <strong>{draft.suggestedName}</strong>
                      <span className="settings-pathrow__chip">
                        {draft.kind === "stdio" ? "Local command" : draft.transport === "ipc" ? "Local IPC" : "Remote URL"}
                      </span>
                      {secrets > 0 ? (
                        <span className="settings-pathrow__chip">
                          {secrets} {secrets === 1 ? "secret" : "secrets"} · vault
                        </span>
                      ) : null}
                      {placeholders ? (
                        <span className="settings-pathrow__chip settings-pathrow__chip--warn">
                          Placeholder value
                        </span>
                      ) : null}
                      {isAdded ? (
                        <span className="settings-pathrow__chip settings-pathrow__chip--ok">
                          Added
                        </span>
                      ) : null}
                    </div>
                    <code className="settings-mcp-paste__multi-detail" title={draftSummaryLine(draft)}>
                      {draftSummaryLine(draft)}
                    </code>
                    {draft.warnings.length > 0 ? (
                      <ul className="settings-mcp-paste__warnings">
                        {draft.warnings.map((warning, warningIndex) => (
                          <li key={warningIndex}>{warning}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                  <button
                    className="button button--ghost"
                    disabled={disabled}
                    type="button"
                    onClick={() => {
                      props.onApplyDraft(draft, multiDrafts.format);
                      setStatus({
                        format: multiDrafts.format,
                        summary: `Loaded ${draft.suggestedName} into the form below.`,
                        warnings: draft.warnings,
                      });
                    }}
                  >
                    Load in form
                  </button>
                </div>
              );
            })}
          </div>
          {props.onBatchAdd ? (
            <div className="settings-mcp-paste__multi-foot">
              <span className="settings-mcp-paste__multi-count">
                {multiDrafts.selected.size} of {multiDrafts.drafts.length} selected
              </span>
              <button
                className="button button--secondary"
                disabled={disabled || multiDrafts.selected.size === 0}
                type="button"
                onClick={() => void handleBatchAdd()}
              >
                {batchBusy ? "Adding..." : `Add selected (${multiDrafts.selected.size})`}
              </button>
            </div>
          ) : null}
          {batchResult ? (
            <div className="settings-mcp-paste__batch-result" role="status">
              {batchResult.added.length > 0 ? (
                <p className="settings-mcp-paste__batch-ok">
                  Added {batchResult.added.join(", ")}.
                </p>
              ) : null}
              {batchResult.failed.map((item) => (
                <p key={`${item.name}-${item.index}`} className="settings-mcp-paste__error" role="alert">
                  {item.name}: {item.error}
                </p>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
