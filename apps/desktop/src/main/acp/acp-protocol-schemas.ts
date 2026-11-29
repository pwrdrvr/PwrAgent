import { z } from "zod";

export const ACP_PROTOCOL_VERSION_V1 = 1;
export const ACP_PROTOCOL_VERSION_V2 = 2;

export const MAX_ACP_ELICITATION_URL_BYTES = 8 * 1024;
export const MAX_ACP_TERMINAL_CHUNK_BASE64_BYTES = 16 * 1024 * 1024;

export type AcpProtocolGeneration = 1 | 2;

export type AcpAuthMethod = {
  id: string;
  name: string;
  description?: string;
  type: "agent" | "terminal" | "env_var" | (string & {});
  args?: string[];
  env?: Record<string, string>;
  _meta?: Record<string, unknown>;
};

export type AcpParsedAgentCapabilities = {
  loadSession?: boolean;
  sessionHistoryReplay?: boolean;
  session?: {
    list?: boolean;
    resume?: boolean;
    close?: boolean;
    delete?: boolean;
    fork?: boolean;
    cancel?: boolean;
    additionalDirectories?: boolean;
  };
  prompt?: {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
  };
  mcp?: {
    http?: boolean;
    sse?: boolean;
    acp?: boolean;
    stdio?: boolean;
  };
  auth?: {
    logout?: boolean;
  };
  providers?: boolean;
  _meta?: Record<string, unknown>;
};

export type AcpParsedInitializeResponse = {
  protocolGeneration: AcpProtocolGeneration;
  protocolVersion: number;
  agentInfo?: {
    name?: string;
    title?: string;
    version?: string;
  };
  agentCapabilities: AcpParsedAgentCapabilities;
  authMethods: AcpAuthMethod[];
  raw: Record<string, unknown>;
};

export type AcpInitializeClientOptions = {
  protocolVersion?: AcpProtocolGeneration;
  clientInfo?: {
    name: string;
    title?: string;
    version: string;
  };
  fs?: {
    readTextFile: boolean;
    writeTextFile: boolean;
  };
  terminal?: boolean;
  authTerminal?: boolean;
  elicitationForm?: boolean;
  elicitationUrl?: boolean;
  sessionCompaction?: boolean;
  sessionNotices?: boolean;
  meta?: Record<string, unknown>;
};

export type AcpUsageCost = {
  amount: number;
  currency: string;
};

export type AcpCompactionUpdate = {
  kind: "compaction_update";
  compactionId: string;
  status: "in_progress" | "completed" | "failed" | "cancelled" | (string & {});
  summaryText?: string;
  error?: string;
};

export type AcpCompactionSummaryChunk = {
  kind: "compaction_summary_chunk";
  compactionId: string;
  text: string;
};

export type AcpNoticeUpdate = {
  kind: "notice";
  severity: "info" | "warning" | "error" | (string & {});
  title: string;
  description?: string;
};

export type AcpV2StateUpdate = {
  kind: "state_update";
  state: "running" | "requires_action" | "idle" | (string & {});
  stopReason?: string;
  usage?: Record<string, unknown>;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
};

export type AcpV2ToolCallContentChunk = {
  kind: "tool_call_content_chunk";
  toolCallId: string;
  content: Record<string, unknown>;
};

export type AcpV2PlanUpdate =
  | {
      kind: "plan_update";
      planId: string;
      planType: "items";
      entries: Array<{ content: string; status?: string; priority?: string }>;
    }
  | {
      kind: "plan_update";
      planId: string;
      planType: "markdown";
      content: string;
    }
  | {
      kind: "plan_update";
      planId: string;
      planType: "file";
      uri: string;
    };

export type AcpV2PlanRemoved = {
  kind: "plan_removed";
  planId: string;
};

export type AcpV2TerminalUpdate = {
  kind: "terminal_update";
  terminalId: string;
  command?: string | null;
  cwd?: string | null;
  outputBase64?: string | null;
  outputTruncated?: boolean;
  exitCode?: number | null;
  signal?: string | null;
};

export type AcpV2TerminalOutputChunk = {
  kind: "terminal_output_chunk";
  terminalId: string;
  dataBase64: string;
};

export type AcpProviderInfo = {
  providerId: string;
  supported: string[];
  required: boolean;
  current?: {
    apiType: string;
    baseUrl: string;
  } | null;
  _meta?: Record<string, unknown>;
};

const envVariableSchema = z.looseObject({
  name: z.string().min(1),
  value: z.string(),
});

const authMethodSchema = z.looseObject({
  id: z.string().min(1).optional(),
  methodId: z.string().min(1).optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  type: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.union([z.record(z.string(), z.string()), z.array(envVariableSchema)]).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const agentInfoSchema = z.looseObject({
  name: z.string().optional(),
  title: z.string().optional(),
  version: z.string().optional(),
});

export const AcpInitializeResponseSchema = z.looseObject({
  protocolVersion: z.number().optional(),
  protocol_version: z.number().optional(),
  // v2 shape
  info: agentInfoSchema.optional(),
  capabilities: z.looseObject({}).optional(),
  // v1 shape
  agentInfo: agentInfoSchema.optional(),
  agent_info: agentInfoSchema.optional(),
  agentCapabilities: z.looseObject({}).optional(),
  agent_capabilities: z.looseObject({}).optional(),
  authMethods: z.array(authMethodSchema).optional(),
  auth_methods: z.array(authMethodSchema).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

export const AcpSessionUpdateEnvelopeSchema = z.looseObject({
  sessionId: z.string().min(1),
  update: z.looseObject({}),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

export const AcpFsReadTextFileParamsSchema = z.looseObject({
  sessionId: z.string().min(1).optional(),
  path: z.string().min(1),
  line: z.number().int().min(1).nullable().optional(),
  limit: z.number().int().min(1).nullable().optional(),
});

export const AcpFsWriteTextFileParamsSchema = z.looseObject({
  sessionId: z.string().min(1).optional(),
  path: z.string().min(1),
  content: z.string(),
});

export const AcpTerminalCreateParamsSchema = z.looseObject({
  sessionId: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  cwd: z.string().nullable().optional(),
  env: z.union([z.array(envVariableSchema), z.record(z.string(), z.string())]).optional(),
  outputByteLimit: z.number().int().positive().nullable().optional(),
});

export const AcpTerminalIdParamsSchema = z.looseObject({
  sessionId: z.string().min(1),
  terminalId: z.string().min(1),
});

export const AcpElicitationUrlParamsSchema = z.looseObject({
  sessionId: z.string().min(1),
  mode: z.literal("url"),
  message: z.string().min(1),
  url: z.string().min(1),
  elicitationId: z.string().min(1),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

export const AcpElicitationCompleteParamsSchema = z.looseObject({
  elicitationId: z.string().min(1),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

export const AcpCancelRequestParamsSchema = z.looseObject({
  requestId: z.union([z.string().min(1), z.number().int()]),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

export const AcpMcpConnectParamsSchema = z.looseObject({
  sessionId: z.string().min(1).optional(),
  serverId: z.string().min(1),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

export const AcpMcpMessageParamsSchema = z.looseObject({
  sessionId: z.string().min(1).optional(),
  connectionId: z.string().min(1),
  message: z.looseObject({}),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

export const AcpMcpDisconnectParamsSchema = z.looseObject({
  sessionId: z.string().min(1).optional(),
  connectionId: z.string().min(1),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const acpProviderInfoSchema = z.looseObject({
  providerId: z.string().min(1),
  supported: z.array(z.string()).default([]),
  required: z.boolean().default(false),
  current: z.looseObject({
    apiType: z.string().min(1),
    baseUrl: z.string().min(1),
  }).nullable().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

export const AcpProvidersListResponseSchema = z.looseObject({
  providers: z.array(acpProviderInfoSchema),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const usageCostSchema = z.looseObject({
  amount: z.number().finite().nonnegative(),
  currency: z.string().min(1),
});

/**
 * Build a dual-generation (v2-negotiating with v1 fallback) or pure-v1
 * `initialize` request payload.
 *
 * When `protocolVersion` is `2`, both v1 (`clientInfo`, `clientCapabilities`)
 * and v2 (`info`, `capabilities`) fields are sent on the wire so v1 agents
 * downgrade cleanly to `protocolVersion: 1` while v2 agents negotiate v2
 * without requiring a round-trip failure.
 */
export function buildAcpInitializeParams(
  options: AcpInitializeClientOptions = {},
): Record<string, unknown> {
  const version = options.protocolVersion ?? ACP_PROTOCOL_VERSION_V2;
  const info = options.clientInfo ?? {
    name: "pwragent",
    title: "PwrAgent",
    version: "0.0.0",
  };
  const elicitation: Record<string, unknown> = {
    ...(options.elicitationForm !== false ? { form: {} } : {}),
    ...(options.elicitationUrl === true ? { url: {} } : {}),
  };
  const sessionCaps: Record<string, unknown> = {
    ...(options.sessionCompaction === true ? { compaction: {} } : {}),
    ...(options.sessionNotices === true ? { notices: {} } : {}),
  };
  const clientCapabilities: Record<string, unknown> = {
    auth: {
      terminal: options.authTerminal === true,
    },
    ...(Object.keys(elicitation).length > 0 ? { elicitation } : {}),
    fs: {
      readTextFile: options.fs?.readTextFile === true,
      writeTextFile: options.fs?.writeTextFile === true,
    },
    terminal: options.terminal === true,
    ...(Object.keys(sessionCaps).length > 0 ? { session: sessionCaps } : {}),
    ...(options.meta ? { _meta: options.meta } : {}),
  };

  if (version === ACP_PROTOCOL_VERSION_V1) {
    return {
      protocolVersion: ACP_PROTOCOL_VERSION_V1,
      clientCapabilities,
      clientInfo: info,
    };
  }

  const v2Capabilities: Record<string, unknown> = {
    ...(options.authTerminal === true ? { auth: { terminal: {} } } : {}),
    ...(Object.keys(elicitation).length > 0 ? { elicitation } : {}),
    ...(options.fs?.readTextFile || options.fs?.writeTextFile
      ? {
          fs: {
            ...(options.fs.readTextFile ? { readTextFile: {} } : {}),
            ...(options.fs.writeTextFile ? { writeTextFile: {} } : {}),
          },
        }
      : {}),
    ...(options.terminal === true ? { terminal: {} } : {}),
    ...(Object.keys(sessionCaps).length > 0 ? { session: sessionCaps } : {}),
    ...(options.meta ? { _meta: options.meta } : {}),
  };

  return {
    protocolVersion: ACP_PROTOCOL_VERSION_V2,
    clientCapabilities,
    clientInfo: info,
    capabilities: v2Capabilities,
    info,
  };
}

/**
 * Determine whether an `initialize` response uses ACP v2 framing.
 *
 * Checks for `"info" in response` rather than `protocolVersion === 2`, because
 * some v1 agents echo the requested version number while still returning the
 * v1 `agentInfo` / `agentCapabilities` shape.
 */
export function isV2InitializeResponse(value: unknown): boolean {
  const record = asRecord(value);
  return record !== undefined && Object.hasOwn(record, "info") && asRecord(record.info) !== undefined;
}

/**
 * True when an error returned from a `protocolVersion: 2` initialize request
 * indicates the agent rejected v2 negotiation and should be retried with v1.
 */
export function shouldFallbackToV1Initialize(error: unknown): boolean {
  if (!error) return false;
  const record = asRecord(error);
  const code = typeof record?.code === "number" ? record.code : undefined;
  const message = error instanceof Error
    ? error.message
    : typeof record?.message === "string"
      ? record.message
      : String(error);
  if (code === -32602 || code === -32002) {
    return /protocol\s*version|unsupported\s*version|invalid\s*params|unknown\s*field|capabilities|info/i.test(message);
  }
  return /protocol\s*version|unsupported\s*protocol|version\s*2|expected\s*1/i.test(message);
}

/**
 * Parse and normalize either an ACP v1 or ACP v2 `initialize` result into a
 * unified typed representation.
 */
export function parseAcpInitializeResponse(value: unknown): AcpParsedInitializeResponse | undefined {
  const parsed = AcpInitializeResponseSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  const data = parsed.data;
  const raw = data as Record<string, unknown>;
  const isV2 = isV2InitializeResponse(raw);
  const protocolGeneration: AcpProtocolGeneration = isV2 ? 2 : 1;
  const protocolVersion = data.protocolVersion ?? data.protocol_version ?? protocolGeneration;
  const rawInfo = isV2 ? data.info : (data.agentInfo ?? data.agent_info);
  const metaVersion = readNonEmptyString(asRecord(data._meta)?.agentVersion);
  const agentInfo = rawInfo || metaVersion
    ? {
        ...(readNonEmptyString(rawInfo?.name) ? { name: readNonEmptyString(rawInfo?.name) } : {}),
        ...(readNonEmptyString(rawInfo?.title) ? { title: readNonEmptyString(rawInfo?.title) } : {}),
        ...(readNonEmptyString(rawInfo?.version) ?? metaVersion
          ? { version: readNonEmptyString(rawInfo?.version) ?? metaVersion }
          : {}),
      }
    : undefined;

  const authMethods = normalizeAuthMethods(data.authMethods ?? data.auth_methods);
  const agentCapabilities = isV2
    ? normalizeV2AgentCapabilities(asRecord(data.capabilities), authMethods)
    : normalizeV1AgentCapabilities(
        asRecord(data.agentCapabilities ?? data.agent_capabilities ?? data.capabilities),
        asRecord(raw.sessionCapabilities ?? raw.session_capabilities),
      );

  return {
    protocolGeneration,
    protocolVersion,
    ...(agentInfo && Object.keys(agentInfo).length > 0 ? { agentInfo } : {}),
    agentCapabilities,
    authMethods,
    raw,
  };
}

export function parseAcpUsageUpdateCost(update: Record<string, unknown>): AcpUsageCost | undefined {
  const parsed = usageCostSchema.safeParse(update.cost);
  return parsed.success ? { amount: parsed.data.amount, currency: parsed.data.currency } : undefined;
}

export function parseAcpCompactionUpdate(
  update: Record<string, unknown>,
): AcpCompactionUpdate | AcpCompactionSummaryChunk | undefined {
  const kind = readUpdateKind(update);
  if (kind === "compaction_update") {
    const compactionId = readNonEmptyString(update.compactionId ?? update.compaction_id) ?? "default";
    const status = readNonEmptyString(update.status) ?? "in_progress";
    const summaryText = extractContentBlocksText(update.summary);
    const error = readNonEmptyString(update.error);
    return {
      kind: "compaction_update",
      compactionId,
      status,
      ...(summaryText ? { summaryText } : {}),
      ...(error ? { error } : {}),
    };
  }
  if (kind === "compaction_summary_chunk") {
    const compactionId = readNonEmptyString(update.compactionId ?? update.compaction_id) ?? "default";
    const text = extractContentBlocksText(update.content);
    if (!text) return undefined;
    return {
      kind: "compaction_summary_chunk",
      compactionId,
      text,
    };
  }
  return undefined;
}

export function parseAcpNoticeUpdate(update: Record<string, unknown>): AcpNoticeUpdate | undefined {
  if (readUpdateKind(update) !== "notice") {
    return undefined;
  }
  const title = readNonEmptyString(update.title);
  if (!title) {
    return undefined;
  }
  const severity = readNonEmptyString(update.severity) ?? "info";
  const description = readNonEmptyString(update.description);
  return {
    kind: "notice",
    severity,
    title,
    ...(description ? { description } : {}),
  };
}

export function parseAcpV2StateUpdate(update: Record<string, unknown>): AcpV2StateUpdate | undefined {
  if (readUpdateKind(update) !== "state_update") {
    return undefined;
  }
  const state = readNonEmptyString(update.state);
  if (!state) {
    return undefined;
  }
  const stopReason = readNonEmptyString(update.stopReason ?? update.stop_reason);
  const usage = asRecord(update.usage);
  const rawError = asRecord(update.error);
  const error = rawError
    ? {
        ...(typeof rawError.code === "number" ? { code: rawError.code } : {}),
        ...(typeof rawError.message === "string" ? { message: rawError.message } : {}),
        ...(rawError.data !== undefined ? { data: rawError.data } : {}),
      }
    : undefined;
  return {
    kind: "state_update",
    state,
    ...(stopReason ? { stopReason } : {}),
    ...(usage ? { usage } : {}),
    ...(error ? { error } : {}),
  };
}

export function parseAcpV2ToolCallContentChunk(
  update: Record<string, unknown>,
): AcpV2ToolCallContentChunk | undefined {
  if (readUpdateKind(update) !== "tool_call_content_chunk") {
    return undefined;
  }
  const toolCallId = readNonEmptyString(update.toolCallId ?? update.tool_call_id);
  const content = asRecord(update.content);
  if (!toolCallId || !content) {
    return undefined;
  }
  return { kind: "tool_call_content_chunk", toolCallId, content };
}

export function parseAcpV2PlanUpdate(
  update: Record<string, unknown>,
): AcpV2PlanUpdate | AcpV2PlanRemoved | undefined {
  const kind = readUpdateKind(update);
  if (kind === "plan_removed") {
    const planId = readNonEmptyString(update.planId ?? update.plan_id);
    return planId ? { kind: "plan_removed", planId } : undefined;
  }
  if (kind !== "plan_update") {
    return undefined;
  }
  const plan = asRecord(update.plan);
  if (!plan) {
    return undefined;
  }
  const planId = readNonEmptyString(plan.planId ?? plan.plan_id) ?? "default";
  if (plan.type === "markdown" && typeof plan.content === "string") {
    return { kind: "plan_update", planId, planType: "markdown", content: plan.content };
  }
  if (plan.type === "file" && typeof plan.uri === "string" && plan.uri.trim()) {
    return { kind: "plan_update", planId, planType: "file", uri: plan.uri.trim() };
  }
  if (plan.type === "items" && Array.isArray(plan.entries)) {
    const entries = plan.entries.flatMap((entry) => {
      const record = asRecord(entry);
      const content = readNonEmptyString(record?.content);
      if (!record || !content) return [];
      return [{
        content,
        ...(readNonEmptyString(record.status) ? { status: readNonEmptyString(record.status) } : {}),
        ...(readNonEmptyString(record.priority) ? { priority: readNonEmptyString(record.priority) } : {}),
      }];
    });
    return { kind: "plan_update", planId, planType: "items", entries };
  }
  return undefined;
}

export function parseAcpV2TerminalUpdate(
  update: Record<string, unknown>,
): AcpV2TerminalUpdate | AcpV2TerminalOutputChunk | undefined {
  const kind = readUpdateKind(update);
  if (kind === "terminal_output_chunk") {
    const terminalId = readNonEmptyString(update.terminalId ?? update.terminal_id);
    const data = typeof update.data === "string" ? update.data : undefined;
    if (!terminalId || data === undefined || data.length > MAX_ACP_TERMINAL_CHUNK_BASE64_BYTES) {
      return undefined;
    }
    return { kind: "terminal_output_chunk", terminalId, dataBase64: data };
  }
  if (kind !== "terminal_update") {
    return undefined;
  }
  const terminalId = readNonEmptyString(update.terminalId ?? update.terminal_id);
  if (!terminalId) {
    return undefined;
  }
  const output = asRecord(update.output);
  const exitStatus = asRecord(update.exitStatus ?? update.exit_status);
  return {
    kind: "terminal_update",
    terminalId,
    ...(update.command === null || typeof update.command === "string" ? { command: update.command } : {}),
    ...(update.cwd === null || typeof update.cwd === "string" ? { cwd: update.cwd } : {}),
    ...(output && typeof output.data === "string"
      ? {
          outputBase64: output.data,
          ...(typeof output.truncated === "boolean" ? { outputTruncated: output.truncated } : {}),
        }
      : update.output === null
        ? { outputBase64: null }
        : {}),
    ...(exitStatus
      ? {
          ...(exitStatus.exitCode === null || typeof exitStatus.exitCode === "number"
            ? { exitCode: exitStatus.exitCode }
            : {}),
          ...(exitStatus.signal === null || typeof exitStatus.signal === "string"
            ? { signal: exitStatus.signal }
            : {}),
        }
      : {}),
  };
}

export function parseAcpProvidersListResponse(value: unknown): AcpProviderInfo[] | undefined {
  const parsed = AcpProvidersListResponseSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  return parsed.data.providers;
}

/**
 * Validate a URL supplied by an ACP `elicitation/create` (`mode: "url"`) request.
 * Only `http:` and `https:` URLs within 8 KiB are permitted.
 */
export function validateAcpElicitationUrl(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > MAX_ACP_ELICITATION_URL_BYTES) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

function normalizeAuthMethods(
  methods: z.infer<typeof authMethodSchema>[] | undefined,
): AcpAuthMethod[] {
  if (!Array.isArray(methods)) {
    return [];
  }
  return methods.flatMap((entry) => {
    const id = readNonEmptyString(entry.id ?? entry.methodId);
    if (!id) {
      return [];
    }
    let env: Record<string, string> | undefined;
    if (Array.isArray(entry.env)) {
      env = Object.fromEntries(entry.env.map((item) => [item.name, item.value]));
    } else if (entry.env) {
      env = entry.env;
    }
    return [{
      id,
      name: readNonEmptyString(entry.name) ?? id,
      ...(readNonEmptyString(entry.description) ? { description: readNonEmptyString(entry.description) } : {}),
      type: readNonEmptyString(entry.type) ?? "agent",
      ...(entry.args && entry.args.length > 0 ? { args: entry.args } : {}),
      ...(env && Object.keys(env).length > 0 ? { env } : {}),
      ...(entry._meta ? { _meta: entry._meta } : {}),
    }];
  });
}

function normalizeV1AgentCapabilities(
  record: Record<string, unknown> | undefined,
  topLevelSessionCaps?: Record<string, unknown>,
): AcpParsedAgentCapabilities {
  if (!record && !topLevelSessionCaps) {
    return {};
  }
  const sessionCaps = topLevelSessionCaps ?? asRecord(record?.sessionCapabilities ?? record?.session_capabilities);
  const legacySession = asRecord(record?.session);
  const sessionMeta = asRecord(sessionCaps?._meta);
  const kimiMeta = asRecord(sessionMeta?.kimi);
  const loadSession =
    readBool(record?.loadSession)
    ?? readBool(record?.load_session)
    ?? readBool(legacySession?.load)
    ?? (isPresenceCap(sessionCaps?.load) ? true : undefined);
  const sessionHistoryReplay =
    readBool(kimiMeta?.sessionHistoryReplay)
    ?? readBool(kimiMeta?.session_history_replay);

  const session: NonNullable<AcpParsedAgentCapabilities["session"]> = {};
  if (isPresenceCap(sessionCaps?.list)) session.list = true;
  if (isPresenceCap(sessionCaps?.resume)) session.resume = true;
  const close = isPresenceCap(sessionCaps?.close) ? true : readBool(legacySession?.close);
  if (close !== undefined) session.close = close;
  if (isPresenceCap(sessionCaps?.delete)) session.delete = true;
  if (isPresenceCap(sessionCaps?.fork)) session.fork = true;
  const cancel = readBool(legacySession?.cancel);
  if (cancel !== undefined) session.cancel = cancel;
  if (isPresenceCap(sessionCaps?.additionalDirectories ?? sessionCaps?.additional_directories)) {
    session.additionalDirectories = true;
  }

  const promptRecord = asRecord(
    record?.promptCapabilities ?? record?.prompt_capabilities ?? record?.prompt,
  );
  const prompt: NonNullable<AcpParsedAgentCapabilities["prompt"]> = {};
  const promptImage = readBool(promptRecord?.image);
  const promptAudio = readBool(promptRecord?.audio);
  const promptEmbedded =
    readBool(promptRecord?.embeddedContext) ?? readBool(promptRecord?.embedded_context);
  if (promptImage !== undefined) prompt.image = promptImage;
  if (promptAudio !== undefined) prompt.audio = promptAudio;
  if (promptEmbedded !== undefined) prompt.embeddedContext = promptEmbedded;

  const mcpRecord = asRecord(record?.mcpCapabilities ?? record?.mcp_capabilities ?? record?.mcp);
  const mcp: NonNullable<AcpParsedAgentCapabilities["mcp"]> = {};
  const mcpHttp = readBool(mcpRecord?.http);
  const mcpSse = readBool(mcpRecord?.sse);
  const mcpAcp = readBool(mcpRecord?.acp) ?? (isPresenceCap(mcpRecord?.acp) ? true : undefined);
  const mcpStdio = readBool(mcpRecord?.stdio);
  if (mcpHttp !== undefined) mcp.http = mcpHttp;
  if (mcpSse !== undefined) mcp.sse = mcpSse;
  if (mcpAcp !== undefined) mcp.acp = mcpAcp;
  if (mcpStdio !== undefined) mcp.stdio = mcpStdio;

  const authRecord = asRecord(record?.auth);
  const logout = isPresenceCap(authRecord?.logout) ? true : undefined;
  const providers = isPresenceCap(record?.providers) ? true : undefined;
  const meta = asRecord(record?._meta);

  return {
    ...(loadSession !== undefined ? { loadSession } : {}),
    ...(sessionHistoryReplay !== undefined ? { sessionHistoryReplay } : {}),
    ...(Object.keys(session).length > 0 ? { session } : {}),
    ...(Object.keys(prompt).length > 0 ? { prompt } : {}),
    ...(Object.keys(mcp).length > 0 ? { mcp } : {}),
    ...(logout !== undefined ? { auth: { logout } } : {}),
    ...(providers !== undefined ? { providers } : {}),
    ...(meta ? { _meta: meta } : {}),
  };
}

function normalizeV2AgentCapabilities(
  record: Record<string, unknown> | undefined,
  authMethods: readonly AcpAuthMethod[],
): AcpParsedAgentCapabilities {
  if (!record) {
    return {};
  }
  const sessionCaps = asRecord(record.session);
  const hasSession = sessionCaps !== undefined;
  const session: NonNullable<AcpParsedAgentCapabilities["session"]> = {};
  if (hasSession) {
    session.list = true;
    session.resume = true;
    session.close = true;
    if (isPresenceCap(sessionCaps.delete)) session.delete = true;
    if (isPresenceCap(sessionCaps.fork)) session.fork = true;
    if (isPresenceCap(sessionCaps.additionalDirectories ?? sessionCaps.additional_directories)) {
      session.additionalDirectories = true;
    }
  }

  const promptRecord = asRecord(sessionCaps?.prompt);
  const prompt: NonNullable<AcpParsedAgentCapabilities["prompt"]> = {};
  if (promptRecord) {
    if (isPresenceCap(promptRecord.image)) prompt.image = true;
    if (isPresenceCap(promptRecord.audio)) prompt.audio = true;
    if (isPresenceCap(promptRecord.embeddedContext ?? promptRecord.embedded_context)) {
      prompt.embeddedContext = true;
    }
  }

  const mcpRecord = asRecord(sessionCaps?.mcp);
  const mcp: NonNullable<AcpParsedAgentCapabilities["mcp"]> = {};
  if (mcpRecord) {
    if (isPresenceCap(mcpRecord.http)) mcp.http = true;
    if (isPresenceCap(mcpRecord.sse)) mcp.sse = true;
    if (isPresenceCap(mcpRecord.acp)) mcp.acp = true;
    if (isPresenceCap(mcpRecord.stdio)) mcp.stdio = true;
  }

  const authRecord = asRecord(record.auth);
  const logout = isPresenceCap(authRecord?.logout) || authMethods.length > 0 ? true : undefined;
  const providers = isPresenceCap(record.providers) ? true : undefined;
  const meta = asRecord(record._meta);

  return {
    ...(hasSession ? { loadSession: true } : {}),
    ...(Object.keys(session).length > 0 ? { session } : {}),
    ...(Object.keys(prompt).length > 0 ? { prompt } : {}),
    ...(Object.keys(mcp).length > 0 ? { mcp } : {}),
    ...(logout !== undefined ? { auth: { logout } } : {}),
    ...(providers !== undefined ? { providers } : {}),
    ...(meta ? { _meta: meta } : {}),
  };
}

function extractContentBlocksText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.trim() ? value : undefined;
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => extractContentBlocksText(item))
      .filter((item): item is string => Boolean(item));
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  const record = asRecord(value);
  if (!record) return undefined;
  if (typeof record.text === "string" && record.text) {
    return record.text;
  }
  const resource = asRecord(record.resource);
  if (typeof resource?.text === "string" && resource.text) {
    return resource.text;
  }
  return undefined;
}

function readUpdateKind(update: Record<string, unknown>): string | undefined {
  const kind = update.sessionUpdate ?? update.session_update ?? update.kind ?? update.type;
  return typeof kind === "string" ? kind : undefined;
}

function isPresenceCap(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

function readBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
