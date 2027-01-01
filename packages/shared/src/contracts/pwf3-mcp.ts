import { GITHUB_MCP_TOOLSETS } from "../github-mcp";
import type { DescribeThreadMcpConnectionsResponse } from "./mcp-connections";
import { approvalEvidence, nil, providerValue } from "./pwf3-history-entry";
import { array, bool, enumeration as one, literal as lit, optional as opt, struct as row, text, u32, u53, union, type Schema } from "./pwf3-schema";

const id = text(512, 1);
const label = text(4096);
const body = text(32768);
const state = one("disconnected", "connecting", "ready", "refreshing", "reauthorization_required", "temporarily_unavailable");
const session = one("not_started", "connecting", "ready", "ended");
const approval = one("auto", "prompt", "approve");
const size = one("small", "default", "large", "xlarge");

// Only fields returned by mcpConnectionsForPeer. Local launch configuration,
// headers, account details and discovery output have no representation.
export const connections = row({
  id, displayName: label, serverUrl: label, authMode: one("oauth", "none", "api_key"),
  kind: one("remote", "pwrsnap", "pwrgit", "stdio", "github", "boat"), enabled: bool, configured: bool,
  state, createdAt: u53, updatedAt: u53, autoReauthorize: opt(bool), selectForNewThreads: opt(bool),
  github: opt(row({ host: opt(label), account: one("gh_cli", "token"), server: one("hosted", "local"),
    toolsets: array(one(...GITHUB_MCP_TOOLSETS), 64), readOnly: bool, skills: bool,
    pullRequestArtifacts: opt(bool), issueArtifacts: opt(bool) })),
  toolApproval: opt(approval), projectToolApprovals: opt(array(row({ repository: label, toolApproval: approval }), 256)),
  boatPolicy: opt(row({ keepCredentialsOut: bool, defaultType: size, defaultTtlMinutes: u32, maxType: size, maxTtlMinutes: u32 })),
  boatCleanupOnPrClose: opt(bool), linearPasteImages: opt(bool), githubSetupProblem: opt(one("server_missing", "needs_local_server")),
  detail: opt(body), localProcesses: opt(u32), iconDataUrl: opt(text(131072)),
  discovery: opt(row({ state: one("untested", "ready", "failed"), authFailed: opt(bool), lastSuccessAt: opt(u53),
    revision: opt(u53), lastFailure: opt(row({ at: u53, message: body })) })),
});
export const selection = row({ connectionIds: array(id, 100), providerServersEnabled: bool });
export const options = row({ providerServersEnabled: opt(bool), reconnectConnectionId: opt(id) });
// The viewer restores backend and threadId from its request. Append new
// owner fields to preserve the existing positional wire keys.
type Report = Omit<DescribeThreadMcpConnectionsResponse, "backend" | "threadId">;
const failure = row({
  connectionId: id, displayName: label, route: one("native", "gateway"), reason: lit("not_selected"), session,
} satisfies Record<keyof NonNullable<Report["authorizationFailures"]>[number], Schema>);
const sessionOutcome = one("legacy", "unavailable", "available", "timed_out", "late");
const connection = {
  connectionId: id, displayName: label, serverNameInAgent: opt(id), state, configured: bool, enabled: bool,
  sessions: opt(row({ native: session, gateway: session })), toolCount: opt(u32),
};
const baseReport = {
  providerServersEnabled: bool, appliesAt: one("next_turn", "next_session_load"), managedConnectionsViaGateway: opt(lit(true)),
  handedOverAt: opt(u53), agentInventoryAvailable: bool,
  connections: array(row(connection), 100),
  authorizationFailures: opt(array(failure, 200)),
};
export const previousReport = row(baseReport);
export const report = row({
  ...baseReport,
  connections: array(row({
    ...connection,
    eventDiscovery: opt(row({ native: opt(sessionOutcome), gateway: opt(sessionOutcome) })),
  } satisfies Record<keyof Report["connections"][number], Schema>), 100),
} satisfies Record<keyof Report, Schema>);
export const detail = one("toolsAndAuthOnly", "full");
export const servers = row({
  detail, servers: array(row({
    environmentId: opt(union(nil, id)), name: id, authStatus: one("unknown", "unsupported", "notLoggedIn", "bearerToken", "oAuth"),
    startupStatus: opt(one("starting", "ready", "failed", "cancelled")), startupError: opt(body), tools: array(id, 4096),
    resources: opt(array(row({ name: label, title: opt(label), uri: label }), 1024)),
    resourceTemplates: opt(array(row({ name: label, title: opt(label), uriTemplate: label }), 1024)),
  }), 512),
});
export const invocation = row({ backend: lit("codex"), threadId: id, turnId: id, itemId: id });
export const document = row({
  binding: id, server: id, tool: id, resourceUri: label, html: text(1024 * 1024),
  network: opt(row({ resourceDomains: array(label, 256), connectDomains: array(label, 256) })),
  arguments: providerValue, result: providerValue,
});
export const toolCall = row({ itemId: id, arguments: approvalEvidence });
export const toolReply = row({ result: providerValue });
