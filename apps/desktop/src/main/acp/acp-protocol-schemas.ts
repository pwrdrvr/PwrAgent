import { readAcpClientInfo } from "./acp-client-info.js";

export const ACP_PROTOCOL_VERSION_V1 = 1;
export const ACP_PROTOCOL_VERSION_V2 = 2;

export const MAX_ACP_ELICITATION_URL_BYTES = 8 * 1024;
export const MAX_ACP_TERMINAL_CHUNK_BASE64_BYTES = 16 * 1024 * 1024;

export type AcpSchemaResult<T> =
  | { success: true; data: T }
  | { success: false; error: string };

export interface AcpSchema<T> {
  safeParse(value: unknown): AcpSchemaResult<T>;
}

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
  requestMeta?: Record<string, unknown>;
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

type AcpRawEnvVariable = {
  name: string;
  value: string;
};

type AcpRawAuthMethod = {
  id?: string;
  methodId?: string;
  name?: string;
  description?: string;
  type?: string;
  args?: string[];
  env?: Record<string, string> | AcpRawEnvVariable[];
  _meta?: Record<string, unknown>;
};

type AcpRawAgentInfo = {
  name?: string;
  title?: string;
  version?: string;
};

export type AcpRawInitializeResponse = Record<string, unknown> & {
  protocolVersion?: number;
  protocol_version?: number;
  info?: AcpRawAgentInfo;
  capabilities?: Record<string, unknown>;
  agentInfo?: AcpRawAgentInfo;
  agent_info?: AcpRawAgentInfo;
  agentCapabilities?: Record<string, unknown>;
  agent_capabilities?: Record<string, unknown>;
  authMethods?: AcpRawAuthMethod[];
  auth_methods?: AcpRawAuthMethod[];
  _meta?: Record<string, unknown>;
};

export type AcpSessionUpdateEnvelope = Record<string, unknown> & {
  sessionId: string;
  update: Record<string, unknown>;
  _meta?: Record<string, unknown>;
};

export type AcpFsReadTextFileParams = Record<string, unknown> & {
  sessionId?: string;
  path: string;
  line?: number | null;
  limit?: number | null;
};

export type AcpFsWriteTextFileParams = Record<string, unknown> & {
  sessionId?: string;
  path: string;
  content: string;
};

export type AcpTerminalCreateParams = Record<string, unknown> & {
  sessionId: string;
  command: string;
  args?: string[];
  cwd?: string | null;
  env?: AcpRawEnvVariable[] | Record<string, string>;
  outputByteLimit?: number | null;
};

export type AcpTerminalIdParams = Record<string, unknown> & {
  sessionId: string;
  terminalId: string;
};

export type AcpElicitationUrlParams = Record<string, unknown> & {
  sessionId: string;
  mode: "url";
  message: string;
  url: string;
  elicitationId: string;
  _meta?: Record<string, unknown>;
};

export type AcpElicitationCompleteParams = Record<string, unknown> & {
  elicitationId: string;
  _meta?: Record<string, unknown>;
};

export type AcpCancelRequestParams = Record<string, unknown> & {
  requestId: string | number;
  _meta?: Record<string, unknown>;
};

export type AcpMcpConnectParams = Record<string, unknown> & {
  sessionId?: string;
  serverId: string;
  _meta?: Record<string, unknown>;
};

export type AcpMcpMessageParams = Record<string, unknown> & {
  sessionId?: string;
  connectionId: string;
  message: Record<string, unknown>;
  _meta?: Record<string, unknown>;
};

export type AcpMcpDisconnectParams = Record<string, unknown> & {
  sessionId?: string;
  connectionId: string;
  _meta?: Record<string, unknown>;
};

export type AcpProvidersListResponse = Record<string, unknown> & {
  providers: AcpProviderInfo[];
  _meta?: Record<string, unknown>;
};

function makeSchema<T>(parse: (value: unknown) => T | undefined, label: string): AcpSchema<T> {
  return {
    safeParse(value: unknown): AcpSchemaResult<T> {
      const data = parse(value);
      return data !== undefined
        ? { success: true, data }
        : { success: false, error: `Invalid ${label}` };
    },
  };
}

function isMin1String(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStringRecord(value: unknown): value is Record<string, string> {
  const record = asRecord(value);
  return record !== undefined && Object.values(record).every((item) => typeof item === "string");
}

function parseEnvVariable(value: unknown): AcpRawEnvVariable | undefined {
  const record = asRecord(value);
  if (!record || !isMin1String(record.name) || typeof record.value !== "string") {
    return undefined;
  }
  return { name: record.name, value: record.value };
}

function parseEnvMapOrList(
  value: unknown,
): Record<string, string> | AcpRawEnvVariable[] | undefined {
  if (Array.isArray(value)) {
    const parsed: AcpRawEnvVariable[] = [];
    for (const item of value) {
      const envVar = parseEnvVariable(item);
      if (!envVar) return undefined;
      parsed.push(envVar);
    }
    return parsed;
  }
  if (isStringRecord(value)) {
    return value;
  }
  return undefined;
}

function parseOptionalMeta(record: Record<string, unknown>): Record<string, unknown> | undefined | null {
  if (record._meta == null) return undefined;
  return asRecord(record._meta) ?? null;
}

function parseOptionalMin1String(value: unknown): string | undefined | null {
  if (value == null) return undefined;
  return isMin1String(value) ? value : null;
}

function parseOptionalPositiveIntOrNull(value: unknown): number | null | undefined | false {
  if (value === undefined || value === null) return value;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : false;
}

function parseAgentInfo(value: unknown): AcpRawAgentInfo | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  if (record.name != null && typeof record.name !== "string") return undefined;
  if (record.title != null && typeof record.title !== "string") return undefined;
  if (record.version != null && typeof record.version !== "string") return undefined;
  return {
    ...(typeof record.name === "string" ? { name: record.name } : {}),
    ...(typeof record.title === "string" ? { title: record.title } : {}),
    ...(typeof record.version === "string" ? { version: record.version } : {}),
  };
}

function parseAuthMethod(value: unknown): AcpRawAuthMethod | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  if (record.id != null && !isMin1String(record.id)) return undefined;
  if (record.methodId != null && !isMin1String(record.methodId)) return undefined;
  if (record.name != null && typeof record.name !== "string") return undefined;
  if (record.description != null && typeof record.description !== "string") return undefined;
  if (record.type != null && typeof record.type !== "string") return undefined;
  if (record.args != null && !isStringArray(record.args)) return undefined;
  let env: Record<string, string> | AcpRawEnvVariable[] | undefined;
  if (record.env != null) {
    env = parseEnvMapOrList(record.env);
    if (!env) return undefined;
  }
  const meta = parseOptionalMeta(record);
  if (meta === null) return undefined;
  return {
    ...(typeof record.id === "string" ? { id: record.id } : {}),
    ...(typeof record.methodId === "string" ? { methodId: record.methodId } : {}),
    ...(typeof record.name === "string" ? { name: record.name } : {}),
    ...(typeof record.description === "string" ? { description: record.description } : {}),
    ...(typeof record.type === "string" ? { type: record.type } : {}),
    ...(Array.isArray(record.args) ? { args: record.args } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(meta !== undefined ? { _meta: meta } : {}),
  };
}

function parseAuthMethodArray(value: unknown): AcpRawAuthMethod[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parsed: AcpRawAuthMethod[] = [];
  for (const item of value) {
    const method = parseAuthMethod(item);
    if (!method) return undefined;
    parsed.push(method);
  }
  return parsed;
}

export const AcpInitializeResponseSchema: AcpSchema<AcpRawInitializeResponse> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (!record) return undefined;
    if (record.protocolVersion != null && typeof record.protocolVersion !== "number") return undefined;
    if (record.protocol_version != null && typeof record.protocol_version !== "number") return undefined;
    const info = record.info != null ? parseAgentInfo(record.info) : undefined;
    if (record.info != null && !info) return undefined;
    const capabilities = record.capabilities != null ? asRecord(record.capabilities) : undefined;
    if (record.capabilities != null && !capabilities) return undefined;
    const agentInfo = record.agentInfo != null ? parseAgentInfo(record.agentInfo) : undefined;
    if (record.agentInfo != null && !agentInfo) return undefined;
    const agentInfoSnake = record.agent_info != null ? parseAgentInfo(record.agent_info) : undefined;
    if (record.agent_info != null && !agentInfoSnake) return undefined;
    const agentCapabilities = record.agentCapabilities != null ? asRecord(record.agentCapabilities) : undefined;
    if (record.agentCapabilities != null && !agentCapabilities) return undefined;
    const agentCapabilitiesSnake =
      record.agent_capabilities != null ? asRecord(record.agent_capabilities) : undefined;
    if (record.agent_capabilities != null && !agentCapabilitiesSnake) return undefined;
    const authMethods = record.authMethods != null ? parseAuthMethodArray(record.authMethods) : undefined;
    if (record.authMethods != null && !authMethods) return undefined;
    const authMethodsSnake = record.auth_methods != null ? parseAuthMethodArray(record.auth_methods) : undefined;
    if (record.auth_methods != null && !authMethodsSnake) return undefined;
    const meta = parseOptionalMeta(record);
    if (meta === null) return undefined;
    const normalized: AcpRawInitializeResponse = { ...record };
    const setOrClear = <K extends keyof AcpRawInitializeResponse>(
      key: K,
      parsedValue: AcpRawInitializeResponse[K],
    ): void => {
      if (parsedValue !== undefined) {
        normalized[key] = parsedValue;
      } else if (normalized[key] === null) {
        delete normalized[key];
      }
    };
    setOrClear(
      "protocolVersion",
      typeof record.protocolVersion === "number" ? record.protocolVersion : undefined,
    );
    setOrClear(
      "protocol_version",
      typeof record.protocol_version === "number" ? record.protocol_version : undefined,
    );
    setOrClear("info", info);
    setOrClear("capabilities", capabilities);
    setOrClear("agentInfo", agentInfo);
    setOrClear("agent_info", agentInfoSnake);
    setOrClear("agentCapabilities", agentCapabilities);
    setOrClear("agent_capabilities", agentCapabilitiesSnake);
    setOrClear("authMethods", authMethods);
    setOrClear("auth_methods", authMethodsSnake);
    setOrClear("_meta", meta);
    return normalized;
  },
  "AcpInitializeResponse",
);

export const AcpSessionUpdateEnvelopeSchema: AcpSchema<AcpSessionUpdateEnvelope> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (!record || !isMin1String(record.sessionId)) return undefined;
    const update = asRecord(record.update);
    if (!update) return undefined;
    const meta = parseOptionalMeta(record);
    if (meta === null) return undefined;
    return {
      ...record,
      sessionId: record.sessionId,
      update,
      ...(meta !== undefined ? { _meta: meta } : {}),
    };
  },
  "AcpSessionUpdateEnvelope",
);

export const AcpFsReadTextFileParamsSchema: AcpSchema<AcpFsReadTextFileParams> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (!record || !isMin1String(record.path)) return undefined;
    const sessionId = parseOptionalMin1String(record.sessionId);
    if (sessionId === null) return undefined;
    const line = parseOptionalPositiveIntOrNull(record.line);
    if (line === false) return undefined;
    const limit = parseOptionalPositiveIntOrNull(record.limit);
    if (limit === false) return undefined;
    return {
      ...record,
      ...(sessionId !== undefined ? { sessionId } : {}),
      path: record.path,
      ...(line !== undefined ? { line } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  },
  "AcpFsReadTextFileParams",
);

export const AcpFsWriteTextFileParamsSchema: AcpSchema<AcpFsWriteTextFileParams> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (!record || !isMin1String(record.path) || typeof record.content !== "string") return undefined;
    const sessionId = parseOptionalMin1String(record.sessionId);
    if (sessionId === null) return undefined;
    return {
      ...record,
      ...(sessionId !== undefined ? { sessionId } : {}),
      path: record.path,
      content: record.content,
    };
  },
  "AcpFsWriteTextFileParams",
);

export const AcpTerminalCreateParamsSchema: AcpSchema<AcpTerminalCreateParams> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (!record || !isMin1String(record.sessionId) || !isMin1String(record.command)) return undefined;
    if (record.args !== undefined && !isStringArray(record.args)) return undefined;
    if (record.cwd !== undefined && record.cwd !== null && typeof record.cwd !== "string") return undefined;
    let env: AcpRawEnvVariable[] | Record<string, string> | undefined;
    if (record.env !== undefined) {
      env = parseEnvMapOrList(record.env);
      if (!env) return undefined;
    }
    const outputByteLimit = parseOptionalPositiveIntOrNull(record.outputByteLimit);
    if (outputByteLimit === false) return undefined;
    return {
      ...record,
      sessionId: record.sessionId,
      command: record.command,
      ...(record.args !== undefined ? { args: record.args } : {}),
      ...(record.cwd !== undefined ? { cwd: record.cwd } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(outputByteLimit !== undefined ? { outputByteLimit } : {}),
    };
  },
  "AcpTerminalCreateParams",
);

export const AcpTerminalIdParamsSchema: AcpSchema<AcpTerminalIdParams> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (!record || !isMin1String(record.sessionId) || !isMin1String(record.terminalId)) return undefined;
    return {
      ...record,
      sessionId: record.sessionId,
      terminalId: record.terminalId,
    };
  },
  "AcpTerminalIdParams",
);

export const AcpElicitationUrlParamsSchema: AcpSchema<AcpElicitationUrlParams> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (
      !record
      || !isMin1String(record.sessionId)
      || record.mode !== "url"
      || !isMin1String(record.message)
      || !isMin1String(record.url)
      || !isMin1String(record.elicitationId)
    ) {
      return undefined;
    }
    const meta = parseOptionalMeta(record);
    if (meta === null) return undefined;
    return {
      ...record,
      sessionId: record.sessionId,
      mode: "url",
      message: record.message,
      url: record.url,
      elicitationId: record.elicitationId,
      ...(meta !== undefined ? { _meta: meta } : {}),
    };
  },
  "AcpElicitationUrlParams",
);

export const AcpElicitationCompleteParamsSchema: AcpSchema<AcpElicitationCompleteParams> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (!record || !isMin1String(record.elicitationId)) return undefined;
    const meta = parseOptionalMeta(record);
    if (meta === null) return undefined;
    return {
      ...record,
      elicitationId: record.elicitationId,
      ...(meta !== undefined ? { _meta: meta } : {}),
    };
  },
  "AcpElicitationCompleteParams",
);

export const AcpCancelRequestParamsSchema: AcpSchema<AcpCancelRequestParams> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (!record) return undefined;
    const requestId = record.requestId;
    const validRequestId = isMin1String(requestId)
      || (typeof requestId === "number" && Number.isInteger(requestId));
    if (!validRequestId) return undefined;
    const meta = parseOptionalMeta(record);
    if (meta === null) return undefined;
    return {
      ...record,
      requestId,
      ...(meta !== undefined ? { _meta: meta } : {}),
    };
  },
  "AcpCancelRequestParams",
);

export const AcpMcpConnectParamsSchema: AcpSchema<AcpMcpConnectParams> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (!record || !isMin1String(record.serverId)) return undefined;
    const sessionId = parseOptionalMin1String(record.sessionId);
    if (sessionId === null) return undefined;
    const meta = parseOptionalMeta(record);
    if (meta === null) return undefined;
    return {
      ...record,
      ...(sessionId !== undefined ? { sessionId } : {}),
      serverId: record.serverId,
      ...(meta !== undefined ? { _meta: meta } : {}),
    };
  },
  "AcpMcpConnectParams",
);

export const AcpMcpMessageParamsSchema: AcpSchema<AcpMcpMessageParams> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (!record || !isMin1String(record.connectionId)) return undefined;
    const sessionId = parseOptionalMin1String(record.sessionId);
    if (sessionId === null) return undefined;
    const message = asRecord(record.message);
    if (!message) return undefined;
    const meta = parseOptionalMeta(record);
    if (meta === null) return undefined;
    return {
      ...record,
      ...(sessionId !== undefined ? { sessionId } : {}),
      connectionId: record.connectionId,
      message,
      ...(meta !== undefined ? { _meta: meta } : {}),
    };
  },
  "AcpMcpMessageParams",
);

export const AcpMcpDisconnectParamsSchema: AcpSchema<AcpMcpDisconnectParams> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (!record || !isMin1String(record.connectionId)) return undefined;
    const sessionId = parseOptionalMin1String(record.sessionId);
    if (sessionId === null) return undefined;
    const meta = parseOptionalMeta(record);
    if (meta === null) return undefined;
    return {
      ...record,
      ...(sessionId !== undefined ? { sessionId } : {}),
      connectionId: record.connectionId,
      ...(meta !== undefined ? { _meta: meta } : {}),
    };
  },
  "AcpMcpDisconnectParams",
);

function parseAcpProviderInfo(value: unknown): AcpProviderInfo | undefined {
  const record = asRecord(value);
  if (!record || !isMin1String(record.providerId)) return undefined;
  const supported = record.supported === undefined ? [] : isStringArray(record.supported) ? record.supported : undefined;
  if (!supported) return undefined;
  const required = record.required === undefined ? false : typeof record.required === "boolean" ? record.required : undefined;
  if (required === undefined) return undefined;
  let current: AcpProviderInfo["current"];
  if (record.current === null) {
    current = null;
  } else if (record.current !== undefined) {
    const currentRecord = asRecord(record.current);
    if (!currentRecord || !isMin1String(currentRecord.apiType) || !isMin1String(currentRecord.baseUrl)) {
      return undefined;
    }
    current = { apiType: currentRecord.apiType, baseUrl: currentRecord.baseUrl };
  }
  const meta = parseOptionalMeta(record);
  if (meta === null) return undefined;
  return {
    providerId: record.providerId,
    supported,
    required,
    ...(record.current !== undefined ? { current } : {}),
    ...(meta !== undefined ? { _meta: meta } : {}),
  };
}

export const AcpProvidersListResponseSchema: AcpSchema<AcpProvidersListResponse> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (!record || !Array.isArray(record.providers)) return undefined;
    const providers: AcpProviderInfo[] = [];
    for (const item of record.providers) {
      const provider = parseAcpProviderInfo(item);
      if (!provider) return undefined;
      providers.push(provider);
    }
    const meta = parseOptionalMeta(record);
    if (meta === null) return undefined;
    return {
      ...record,
      providers,
      ...(meta !== undefined ? { _meta: meta } : {}),
    };
  },
  "AcpProvidersListResponse",
);

const usageCostSchema: AcpSchema<AcpUsageCost> = makeSchema(
  (value) => {
    const record = asRecord(value);
    if (
      !record
      || typeof record.amount !== "number"
      || !Number.isFinite(record.amount)
      || record.amount < 0
      || !isMin1String(record.currency)
    ) {
      return undefined;
    }
    return { amount: record.amount, currency: record.currency };
  },
  "AcpUsageCost",
);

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
  const info = options.clientInfo ?? readAcpClientInfo();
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
      ...(options.requestMeta ? { _meta: options.requestMeta } : {}),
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
    ...(options.requestMeta ? { _meta: options.requestMeta } : {}),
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
  const message = error instanceof Error
    ? error.message
    : typeof record?.message === "string"
      ? record.message
      : String(error);
  let code = typeof record?.code === "number" ? record.code : undefined;
  if (code === undefined) {
    // JsonRpcConnection formats errors as `json-rpc error (<code>): <message>`
    // without attaching a `.code` property onto the Error instance.
    const match = /json-rpc error \((-?\d+)\):/i.exec(message);
    if (match) {
      const parsedCode = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(parsedCode)) {
        code = parsedCode;
      }
    }
  }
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
    ? normalizeV2AgentCapabilities(asRecord(data.capabilities))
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
  methods: AcpRawAuthMethod[] | undefined,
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
  const logout = isPresenceCap(authRecord?.logout) ? true : undefined;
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
