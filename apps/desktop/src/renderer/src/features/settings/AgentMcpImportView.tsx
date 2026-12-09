import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatMcpCommandLine,
  isMcpHeaderEnvReference,
  type AgentMcpImportCandidate,
  type AgentMcpImportFieldPreview,
  type McpConnectionStatus,
  type ScanAgentMcpConfigsResponse,
} from "@pwragent/shared/contracts/mcp-connections";
import { GITHUB_MCP_PUBLIC_HOST, GITHUB_MCP_TOKEN_ENV } from "@pwragent/shared/github-mcp";
import type { DesktopApi } from "../../lib/desktop-api";
import type { GithubSetupPrefill } from "./GithubConnectionForm";
import { tildifyPath } from "../../lib/tildify-path";
import { McpServerIconBadge } from "./McpServerIconBadge";

type ImportGroup = {
  key: string;
  sourceLabel: string;
  scope: "user" | "project";
  configPath: string;
  candidates: AgentMcpImportCandidate[];
};

function candidateTargetKey(candidate: AgentMcpImportCandidate): string {
  if (candidate.kind === "remote") {
    return `remote:${(candidate.serverUrl ?? "").trim()}`;
  }
  const cmdBase = (candidate.command ?? "")
    .trim()
    .split(/[/\\]/)
    .pop()
    ?.toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "") ?? "";
  return `stdio:${JSON.stringify([cmdBase, candidate.args ?? [], candidate.cwd ?? ""])}`;
}

/**
 * The servers an agent-CLI scan found that are not set up here yet: one per
 * server, though several CLIs may declare it, and none PwrAgent already has.
 * `sourceLabels` names every CLI that declares one, in scan order.
 */
export function summarizeAgentMcpImport(scan: ScanAgentMcpConfigsResponse): {
  count: number;
  sourceLabels: string[];
} {
  const seenTargets = new Set<string>();
  const sourceLabels: string[] = [];
  for (const candidate of scan.candidates) {
    if (candidate.conflict === "duplicate") continue;
    seenTargets.add(candidateTargetKey(candidate));
    if (!sourceLabels.includes(candidate.sourceLabel)) sourceLabels.push(candidate.sourceLabel);
  }
  return { count: seenTargets.size, sourceLabels };
}

function candidateSummaryLine(candidate: AgentMcpImportCandidate): string {
  if (candidate.kind === "remote") return candidate.serverUrl ?? "";
  if (!candidate.command) return "";
  return formatMcpCommandLine({ command: candidate.command, args: candidate.args ?? [] });
}

function renderEnvPreview(fields: readonly AgentMcpImportFieldPreview[] | undefined) {
  if (!fields || fields.length === 0) return null;
  return (
    <div className="settings-mcp-import__fields" aria-label="Environment and header fields">
      {fields.map((field) => {
        const isEnvRef = !field.secret && Boolean(field.value && (isMcpHeaderEnvReference(field.value) || field.value.includes("${")));
        return (
          <span
            key={field.name}
            className={`settings-mcp-import__field-chip${field.secret ? " settings-mcp-import__field-chip--secret" : ""}${isEnvRef ? " settings-mcp-import__field-chip--env" : ""}${field.placeholder ? " settings-mcp-import__field-chip--warn" : ""}`}
            title={field.secret ? field.maskedHint : field.value}
          >
            <code>{field.name}</code>
            <span>
              {field.secret
                ? field.maskedHint ?? "••••"
                : field.value ?? ""}
            </span>
          </span>
        );
      })}
    </div>
  );
}

export function AgentMcpImportView(props: {
  desktopApi?: DesktopApi;
  disabled: boolean;
  onCopied: (connections: McpConnectionStatus | readonly McpConnectionStatus[], authorize?: boolean) => Promise<void>;
  onOpenCustom: (candidate: AgentMcpImportCandidate) => void;
  onOpenGithub: (prefill?: GithubSetupPrefill) => void;
  onShowExisting: (connectionId: string) => void;
  onOpenBlankCustom: () => void;
}) {
  const [projectDirs, setProjectDirs] = useState<string[]>([]);
  const [scan, setScan] = useState<ScanAgentMcpConfigsResponse>();
  const [scanning, setScanning] = useState(true);
  const [scanError, setScanError] = useState<string>();
  const [copyingId, setCopyingId] = useState<string>();
  const [bulkCopying, setBulkCopying] = useState(false);
  const [copiedIds, setCopiedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [rowErrors, setRowErrors] = useState<Readonly<Record<string, string>>>({});
  const scanRequestIdRef = useRef(0);

  const runScan = useCallback(async (dirs: string[]) => {
    const requestId = scanRequestIdRef.current + 1;
    scanRequestIdRef.current = requestId;
    if (!props.desktopApi?.scanAgentMcpConfigs) {
      setScanError("Agent CLI import is unavailable in this build.");
      setScanning(false);
      return;
    }
    setScanning(true);
    setScanError(undefined);
    try {
      const response = await props.desktopApi.scanAgentMcpConfigs(
        dirs.length > 0 ? { projectDirectories: dirs } : {},
      );
      if (scanRequestIdRef.current !== requestId) return;
      setScan(response);
    } catch (error) {
      if (scanRequestIdRef.current !== requestId) return;
      setScanError(error instanceof Error ? error.message : String(error));
    } finally {
      if (scanRequestIdRef.current === requestId) {
        setScanning(false);
      }
    }
  }, [props.desktopApi]);

  useEffect(() => {
    void runScan(projectDirs);
  }, [projectDirs, runScan]);

  const groups = useMemo<ImportGroup[]>(() => {
    const map = new Map<string, ImportGroup>();
    for (const candidate of scan?.candidates ?? []) {
      const key = `${candidate.sourceId}|${candidate.scope}|${candidate.configPath}`;
      let group = map.get(key);
      if (!group) {
        group = {
          key,
          sourceLabel: candidate.sourceLabel,
          scope: candidate.scope,
          configPath: candidate.configPath,
          candidates: [],
        };
        map.set(key, group);
      }
      group.candidates.push(candidate);
    }
    return [...map.values()];
  }, [scan]);

  const readyCandidates = useMemo(() => {
    const unique: AgentMcpImportCandidate[] = [];
    const seenTargets = new Set<string>();
    for (const candidate of scan?.candidates ?? []) {
      if (
        !candidate.canDirectImport
        || candidate.hasPlaceholders
        || candidate.disabled
        || copiedIds.has(candidate.importId)
      ) {
        continue;
      }
      // Deduplicate equivalent servers declared across multiple external CLIs
      // so "Copy all ready" creates each server once instead of failing or duplicating.
      const key = candidateTargetKey(candidate);
      if (seenTargets.has(key)) continue;
      seenTargets.add(key);
      unique.push(candidate);
    }
    return unique;
  }, [copiedIds, scan]);

  const copyOne = async (candidate: AgentMcpImportCandidate, authorize = false) => {
    if (!props.desktopApi?.copyAgentMcpConfig || copyingId || bulkCopying) return;
    setCopyingId(candidate.importId);
    setRowErrors((current) => {
      if (!(candidate.importId in current)) return current;
      const { [candidate.importId]: _cleared, ...rest } = current;
      return rest;
    });
    try {
      const response = await props.desktopApi.copyAgentMcpConfig({
        importId: candidate.importId,
        displayName: candidate.suggestedName,
        ...(candidate.configPath ? { configPath: candidate.configPath } : {}),
        ...(projectDirs.length > 0 ? { projectDirectories: projectDirs } : {}),
      });
      setCopiedIds((current) => new Set([...current, candidate.importId]));
      await props.onCopied(response.connection, authorize);
      if (!authorize) await runScan(projectDirs);
    } catch (error) {
      setRowErrors((current) => ({
        ...current,
        [candidate.importId]: error instanceof Error ? error.message : String(error),
      }));
    } finally {
      setCopyingId(undefined);
    }
  };

  const copyAllReady = async () => {
    if (
      (!props.desktopApi?.copyAgentMcpConfigs && !props.desktopApi?.copyAgentMcpConfig)
      || copyingId
      || bulkCopying
      || readyCandidates.length === 0
    ) {
      return;
    }
    setBulkCopying(true);
    setScanError(undefined);
    try {
      const copiedConnections: McpConnectionStatus[] = [];
      const newlyCopiedIds: string[] = [];
      const nextErrors: Record<string, string> = {};

      if (props.desktopApi.copyAgentMcpConfigs) {
        // Single-scan batch copy: main resolves unique names and duplicates live across the batch.
        try {
          const response = await props.desktopApi.copyAgentMcpConfigs({
            items: readyCandidates.map((candidate) => ({
              importId: candidate.importId,
              ...(candidate.configPath ? { configPath: candidate.configPath } : {}),
            })),
            ...(projectDirs.length > 0 ? { projectDirectories: projectDirs } : {}),
          });
          for (const item of response.copied) {
            newlyCopiedIds.push(item.importId);
            copiedConnections.push(item.connection);
          }
          for (const item of response.failed) {
            nextErrors[item.importId] = item.error;
          }
        } catch (error) {
          setScanError(error instanceof Error ? error.message : String(error));
          return;
        }
      } else if (props.desktopApi.copyAgentMcpConfig) {
        for (const candidate of readyCandidates) {
          try {
            const response = await props.desktopApi.copyAgentMcpConfig({
              importId: candidate.importId,
              displayName: candidate.suggestedName,
              ...(candidate.configPath ? { configPath: candidate.configPath } : {}),
              ...(projectDirs.length > 0 ? { projectDirectories: projectDirs } : {}),
            });
            newlyCopiedIds.push(candidate.importId);
            copiedConnections.push(response.connection);
          } catch (error) {
            nextErrors[candidate.importId] = error instanceof Error ? error.message : String(error);
          }
        }
      }

      if (newlyCopiedIds.length > 0) {
        setCopiedIds((current) => new Set([...current, ...newlyCopiedIds]));
      }
      if (newlyCopiedIds.length > 0 || Object.keys(nextErrors).length > 0) {
        setRowErrors((current) => {
          const updated = { ...current };
          for (const id of newlyCopiedIds) {
            delete updated[id];
          }
          return { ...updated, ...nextErrors };
        });
      }
      if (copiedConnections.length > 0) {
        await props.onCopied(copiedConnections);
      }
      await runScan(projectDirs);
    } finally {
      setBulkCopying(false);
    }
  };

  const addProjectFolder = async () => {
    const picked = await props.desktopApi?.pickDirectoryFromDisk?.();
    if (!picked || picked.canceled || !picked.path) return;
    setProjectDirs((current) =>
      current.includes(picked.path) ? current : [...current, picked.path],
    );
  };

  const busy = props.disabled || scanning || Boolean(copyingId) || bulkCopying;
  const foundSourceCount = (scan?.sources ?? []).filter((source) => source.found).length;

  return (
    <div className="settings-mcp-import">
      <p className="settings-mcp-create__constraint">
        Read-only scan of local agent CLI config files. PwrAgent never modifies external files or reads CLI
        sign-in tokens. Secret values stay in the main process and copy directly into PwrAgent&rsquo;s
        encrypted vault.
      </p>

      <div className="settings-mcp-import__toolbar">
        {props.desktopApi?.pickDirectoryFromDisk ? (
          <button
            className="button button--secondary"
            disabled={busy}
            type="button"
            onClick={() => void addProjectFolder()}
          >
            Scan project folder…
          </button>
        ) : null}
        <button
          className="button button--ghost"
          disabled={busy}
          type="button"
          onClick={() => void runScan(projectDirs)}
        >
          {scanning ? "Scanning..." : "Rescan"}
        </button>
        {readyCandidates.length > 1 ? (
          <button
            className="button button--secondary settings-mcp-import__bulk"
            disabled={busy}
            type="button"
            onClick={() => void copyAllReady()}
          >
            {bulkCopying ? "Copying..." : `Copy all ready (${readyCandidates.length})`}
          </button>
        ) : null}
      </div>

      {projectDirs.length > 0 ? (
        <div className="settings-mcp-import__dirs">
          {projectDirs.map((dir) => (
            <span key={dir} className="settings-mcp-import__dir-chip">
              <code>{tildifyPath(dir)}</code>
              <button
                aria-label={`Remove ${dir} from scan`}
                className="settings-mcp-import__dir-remove"
                disabled={busy}
                type="button"
                onClick={() => setProjectDirs((current) => current.filter((item) => item !== dir))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {scanError ? (
        <p className="settings-plugin-notice settings-plugin-notice--error" role="alert">
          {scanError}
        </p>
      ) : null}

      {scanning && !scan ? (
        <p className="settings-empty">Scanning local agent CLI configurations...</p>
      ) : groups.length > 0 ? (
        <div className="settings-mcp-import__groups">
          {groups.map((group) => (
            <section key={group.key} className="settings-mcp-import__group" aria-label={group.sourceLabel}>
              <header className="settings-mcp-import__group-head">
                <h3 className="settings-mcp-import__group-title">{group.sourceLabel}</h3>
                <span className="settings-pathrow__chip">
                  {group.scope === "project" ? "Project" : "User"}
                </span>
                <code className="settings-mcp-import__group-path" title={group.configPath}>
                  {tildifyPath(group.configPath)}
                </code>
              </header>
              <div className="settings-mcp-import__list">
                {group.candidates.map((candidate) => {
                  const isCopying = copyingId === candidate.importId;
                  const wasCopied = copiedIds.has(candidate.importId);
                  const rowError = rowErrors[candidate.importId];
                  const detail = candidateSummaryLine(candidate);
                  return (
                    <div key={candidate.importId} className="settings-mcp-import__row">
                      <div className="settings-mcp-import__row-top settings-mcp-import__row-top--icon">
                        <McpServerIconBadge displayName={candidate.serverName} size="lg" />
                        <div className="settings-mcp-import__row-info">
                          <div className="settings-mcp-import__row-title">
                            <strong>{candidate.serverName}</strong>
                            <span className="settings-pathrow__chip">
                              {candidate.kind === "stdio"
                                ? "Local command"
                                : candidate.transport === "ipc"
                                  ? "Local IPC"
                                  : "Remote URL"}
                            </span>
                            {candidate.secretCount > 0 ? (
                              <span className="settings-pathrow__chip">
                                {candidate.secretCount}{" "}
                                {candidate.secretCount === 1 ? "secret" : "secrets"} · vault
                              </span>
                            ) : null}
                            {candidate.importHint === "missing_secret_value" || candidate.hasPlaceholders ? (
                              <span className="settings-pathrow__chip settings-pathrow__chip--warn">
                                Needs a value
                              </span>
                            ) : null}
                            {candidate.conflict === "duplicate" ? (
                              <span className="settings-pathrow__chip settings-pathrow__chip--ok">
                                Already in PwrAgent
                              </span>
                            ) : candidate.conflict === "name_collision" ? (
                              <span className="settings-pathrow__chip settings-pathrow__chip--warn">
                                Name in use
                              </span>
                            ) : wasCopied ? (
                              <span className="settings-pathrow__chip settings-pathrow__chip--ok">
                                Copied
                              </span>
                            ) : null}
                            {candidate.disabled ? (
                              <span className="settings-pathrow__chip">Disabled in source</span>
                            ) : null}
                          </div>
                          {detail ? (
                            <code className="settings-mcp-import__detail" title={detail}>
                              {detail}
                            </code>
                          ) : null}
                          {candidate.conflict === "name_collision" ? (
                            <p className="settings-mcp-import__note">
                              Will copy as <strong>{candidate.suggestedName}</strong> so it does not overwrite{" "}
                              <strong>{candidate.existingConnectionName}</strong>.
                            </p>
                          ) : null}
                          {renderEnvPreview(candidate.kind === "stdio" ? candidate.env : candidate.headers)}
                          {candidate.warnings.length > 0 ? (
                            <ul className="settings-mcp-paste__warnings">
                              {candidate.warnings.map((warning, index) => (
                                <li key={index}>{warning}</li>
                              ))}
                            </ul>
                          ) : null}
                          {rowError ? (
                            <p className="settings-mcp-paste__error" role="alert">
                              {rowError}
                            </p>
                          ) : null}
                        </div>
                        <div className="settings-mcp-import__row-actions">
                          {candidate.conflict === "duplicate" && candidate.existingConnectionId ? (
                            <button
                              className="button button--secondary"
                              disabled={busy}
                              type="button"
                              onClick={() => props.onShowExisting(candidate.existingConnectionId!)}
                            >
                              Show
                            </button>
                          ) : candidate.importHint === "github_builtin" ? (() => {
                            const hint = candidate.githubHint;
                            const isEnterprise = hint
                              ? (hint.enterprise ?? Boolean(hint.host && hint.host !== GITHUB_MCP_PUBLIC_HOST))
                              : false;
                            return (
                              <button
                                className="button button--secondary"
                                disabled={busy}
                                type="button"
                                onClick={() => {
                                  const droppedToken = Boolean(
                                    candidate.env?.some((entry) => entry.name === GITHUB_MCP_TOKEN_ENV && entry.hasValue),
                                  );
                                  props.onOpenGithub({
                                    name: candidate.serverName,
                                    ...(hint?.host ? { host: hint.host } : (!isEnterprise ? { host: GITHUB_MCP_PUBLIC_HOST } : {})),
                                    server: hint?.server ?? "hosted",
                                    ...(hint?.command ? { command: hint.command } : {}),
                                    enterprise: isEnterprise,
                                    ...(droppedToken ? { importedTokenDropped: true } : {}),
                                  });
                                }}
                              >
                                {isEnterprise ? "Set up GitHub Enterprise" : "Set up GitHub"}
                              </button>
                            );
                          })() : candidate.importHint === "missing_secret_value" ? (
                            <button
                              className="button button--secondary"
                              disabled={busy}
                              type="button"
                              onClick={() => props.onOpenCustom(candidate)}
                            >
                              Enter key…
                            </button>
                          ) : (
                            <>
                              <button
                                className="button button--ghost"
                                disabled={busy}
                                type="button"
                                onClick={() => props.onOpenCustom(candidate)}
                              >
                                Review
                              </button>
                              <button
                                className="button button--secondary"
                                disabled={busy || wasCopied || !candidate.canDirectImport}
                                type="button"
                                onClick={() => void copyOne(candidate)}
                              >
                                {isCopying ? "Copying..." : "Copy into PwrAgent"}
                              </button>
                              {candidate.kind === "remote" && candidate.transport !== "ipc" && candidate.canDirectImport
                                && props.desktopApi?.authorizeMcpConnection ? (
                                <button className="button button--secondary" disabled={busy || wasCopied} type="button"
                                  onClick={() => void copyOne(candidate, true)}>
                                  Copy &amp; authorize
                                </button>
                              ) : null}
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="settings-mcp-import__empty">
          <p className="settings-empty">
            {foundSourceCount > 0
              ? "No MCP servers were declared in the scanned agent CLI config files."
              : "No agent CLI MCP config files were found on this machine."}
          </p>
          <p className="settings-mcp-create__constraint">
            Checked Antigravity, Claude Code, Claude Desktop, Codex, Cursor, Gemini CLI, Grok CLI, Kiro, and VS Code config files.
            You can scan a project folder for <code>.mcp.json</code>, <code>.kiro/settings/mcp.json</code>, or <code>.vscode/mcp.json</code>, or paste
            any snippet directly.
          </p>
          <div className="settings-mcp-import__empty-actions">
            <button
              className="button button--secondary"
              disabled={busy}
              type="button"
              onClick={props.onOpenBlankCustom}
            >
              Open custom server &amp; quick paste
            </button>
          </div>
        </div>
      )}

      {scan?.warnings.length ? (
        <div className="settings-mcp-import__warnings" role="status">
          <span className="settings-mcp-import__warnings-title">Scan notices</span>
          <ul className="settings-mcp-paste__warnings">
            {scan.warnings.map((warning, index) => (
              <li key={index}>{warning}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
