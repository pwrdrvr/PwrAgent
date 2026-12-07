import type {
  BackendAcpAuthMethod,
  BackendAcpRuntimeCapabilities,
  BackendAcpRuntimeConfigOption,
  BackendAcpRuntimeConfigOptionValue,
  BackendAcpRuntimeModel,
  BackendAcpRuntimeMode,
  BackendAcpSessionRuntimeState,
} from "@pwragent/shared/contracts/backend";
import {
  isV2InitializeResponse,
  parseAcpInitializeResponse,
} from "./acp-protocol-schemas.js";

export function replyReportsAcpModelMenu(value: unknown, runtime: BackendAcpRuntimeCapabilities): boolean {
  const record = asRecord(value);
  if (runtime.configOptions?.some(option => option.category === "model")) {
    // With a modern selector the legacy models list contains effort aliases.
    return readConfigOptions(record?.configOptions ?? record?.config_options).some(option => option.category === "model");
  }
  return readAcpModels(record?.models) !== undefined;
}

export function normalizeAcpRuntimeCapabilities(params: {
  value: unknown;
  now: number;
  source: BackendAcpRuntimeCapabilities["source"];
  initialize?: BackendAcpRuntimeCapabilities;
}): BackendAcpRuntimeCapabilities | undefined {
  const record = asRecord(params.value);
  if (!record) {
    return params.initialize;
  }

  const parsedInit = params.source === "initialize" || isV2InitializeResponse(record)
    ? parseAcpInitializeResponse(record)
    : undefined;
  const configOptions = readConfigOptions(record.configOptions ?? record.config_options);
  const modes = readModes(record.modes);
  const meta = asRecord(record._meta);
  const grokModelState = params.source === "initialize" && meta?.grokShell === true ? meta.modelState : undefined;
  const models = readAcpModels(record.models) ?? readGrokModelMenu(grokModelState);
  const agentCapabilities = parsedInit
    ? {
        ...parsedInit.agentCapabilities,
        raw: asRecord(
          record.agentCapabilities
          ?? record.agent_capabilities
          ?? record.capabilities
          ?? record.sessionCapabilities
          ?? record.session_capabilities,
        ) ?? record,
      }
    : readAgentCapabilities(
        record.agentCapabilities ?? record.agent_capabilities ?? record.capabilities,
        record.sessionCapabilities ?? record.session_capabilities,
      );
  const agentInfo = parsedInit?.agentInfo ?? readAgentInfo(record.agentInfo ?? record.agent_info ?? record.info);
  const protocolVersion =
    parsedInit?.protocolVersion
    ?? (typeof record.protocolVersion === "number"
      ? record.protocolVersion
      : typeof record.protocol_version === "number"
        ? record.protocol_version
        : params.initialize?.protocolVersion);
  const protocolGeneration =
    parsedInit?.protocolGeneration ?? params.initialize?.protocolGeneration;
  const authMethods: BackendAcpAuthMethod[] | undefined = parsedInit?.authMethods.length
    ? parsedInit.authMethods.map((method) => {
        const envKeys = method.env ? Object.keys(method.env) : undefined;
        return {
          id: method.id,
          name: method.name,
          ...(method.description ? { description: method.description } : {}),
          ...(method.type ? { type: method.type } : {}),
          ...(method.args ? { args: method.args } : {}),
          ...(envKeys?.length ? { envKeys } : {}),
        };
      })
    : params.initialize?.authMethods;

  const hasRuntimeData =
    configOptions.length > 0
    || Boolean(modes)
    || Boolean(models)
    || Boolean(agentCapabilities)
    || Boolean(agentInfo)
    || Boolean(authMethods?.length)
    || typeof protocolVersion === "number";

  if (!hasRuntimeData && !params.initialize) {
    return undefined;
  }

  return {
    schemaVersion: 1,
    status: "discovered",
    discoveredAt: params.now,
    checkedAt: params.now,
    source: params.source,
    ...(typeof protocolVersion === "number" ? { protocolVersion } : {}),
    ...(protocolGeneration !== undefined ? { protocolGeneration } : {}),
    ...(agentInfo ?? params.initialize?.agentInfo
      ? { agentInfo: { ...params.initialize?.agentInfo, ...agentInfo } }
      : {}),
    ...(agentCapabilities ?? params.initialize?.agentCapabilities
      ? {
          agentCapabilities: {
            ...params.initialize?.agentCapabilities,
            ...agentCapabilities,
            ...(params.initialize?.agentCapabilities?.session || agentCapabilities?.session
              ? {
                  session: {
                    ...params.initialize?.agentCapabilities?.session,
                    ...agentCapabilities?.session,
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(authMethods?.length ? { authMethods } : {}),
    ...(configOptions.length > 0
      ? { configOptions }
      : params.initialize?.configOptions
        ? { configOptions: params.initialize.configOptions }
        : {}),
    ...(modes ? { modes } : params.initialize?.modes ? { modes: params.initialize.modes } : {}),
    ...(models ? { models } : params.initialize?.models ? { models: params.initialize.models } : {}),
  };
}

export function acpSessionRuntimeStateFromCapabilities(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
  now: number,
): BackendAcpSessionRuntimeState | undefined {
  if (!capabilities) {
    return undefined;
  }
  const configValues = Object.fromEntries(
    (capabilities.configOptions ?? [])
      .flatMap((option) =>
        typeof option.currentValue === "string"
          ? [[option.id, option.currentValue] as const]
          : [],
      ),
  );
  const state: BackendAcpSessionRuntimeState = {
    updatedAt: now,
    ...(Object.keys(configValues).length > 0 ? { configValues } : {}),
    ...(capabilities.modes?.currentModeId
      ? { currentModeId: capabilities.modes.currentModeId }
      : {}),
    ...(capabilities.models?.currentModelId
      ? { currentModelId: capabilities.models.currentModelId }
      : {}),
  };
  return Object.keys(state).length > 1 ? state : undefined;
}

export function acpSessionRuntimeStateFromResponse(
  value: unknown,
  now: number,
  preferModelConfig = false,
): BackendAcpSessionRuntimeState | undefined {
  const responseCapabilities = normalizeAcpRuntimeCapabilities({
    value,
    now,
    source: "session-load",
  });
  const state = acpSessionRuntimeStateFromCapabilities(responseCapabilities, now);
  const model = preferModelConfig
    ? responseCapabilities?.configOptions?.find((option) => option.category === "model")?.currentValue
    : undefined;
  if (model) {
    return {
      ...state,
      currentModelId: model,
      reasoningEffort: responseCapabilities?.configOptions?.find((option) => option.category === "thought_level")?.currentValue,
      updatedAt: now,
    };
  }
  const reasoningEffort = readCurrentReasoningEffort(value);
  if (!state?.currentModelId && !reasoningEffort) {
    return state;
  }
  return {
    ...state,
    reasoningEffort,
    updatedAt: now,
  };
}

export function acpRuntimeSupportsSessionLoad(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  return capabilities?.agentCapabilities?.loadSession !== false;
}

export function acpRuntimeSupportsHttpMcp(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  return capabilities?.agentCapabilities?.mcp?.http === true;
}

export function acpRuntimeSupportsSessionHistoryReplay(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  return capabilities?.agentCapabilities?.sessionHistoryReplay === true;
}

export function acpRuntimeSupportsSessionResume(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  return capabilities?.agentCapabilities?.session?.resume === true;
}

export function acpRuntimeSupportsSessionFork(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  return capabilities?.agentCapabilities?.session?.fork === true;
}

export function acpRuntimeSupportsSessionDelete(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  return capabilities?.agentCapabilities?.session?.delete === true;
}

export function acpRuntimeSupportsAdditionalDirectories(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  return capabilities?.agentCapabilities?.session?.additionalDirectories === true;
}

export function acpRuntimeSupportsAcpMcp(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  return capabilities?.agentCapabilities?.mcp?.acp === true;
}

export function acpRuntimeSupportsLogout(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  return capabilities?.agentCapabilities?.auth?.logout === true;
}

export function acpRuntimeSupportsAudioPrompt(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  return capabilities?.agentCapabilities?.prompt?.audio === true;
}

export function acpRuntimeSupportsProviders(
  capabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  return capabilities?.agentCapabilities?.providers === true;
}

export function acpSessionRuntimeStateFromUpdate(
  update: Record<string, unknown>,
  now: number,
): BackendAcpSessionRuntimeState | undefined {
  const kind =
    update.sessionUpdate ?? update.session_update ?? update.kind ?? update.type;
  if (kind === "agent_message_chunk") {
    const modeId = readModeUpdateMarker(update);
    return modeId ? { currentModeId: modeId, updatedAt: now } : undefined;
  }
  if (kind === "current_mode_update") {
    const currentModeId =
      readString(update, "currentModeId") ??
      readString(update, "current_mode_id") ??
      readString(update, "modeId") ??
      readString(update, "mode_id") ??
      readString(update, "id");
    return currentModeId ? { currentModeId, updatedAt: now } : undefined;
  }
  if (kind === "model_changed") {
    const currentModelId =
      readString(update, "currentModelId") ??
      readString(update, "current_model_id") ??
      readString(update, "modelId") ??
      readString(update, "model_id");
    const reasoningEffort =
      readString(update, "reasoningEffort") ??
      readString(update, "reasoning_effort");
    return currentModelId || reasoningEffort
      ? {
          ...(currentModelId ? { currentModelId } : {}),
          reasoningEffort,
          updatedAt: now,
        }
      : undefined;
  }
  if (kind === "config_option_update") {
    const configOption = asRecord(update.configOption ?? update.config_option) ?? update;
    const id =
      readString(configOption, "id") ??
      readString(configOption, "configOptionId") ??
      readString(configOption, "configId");
    const value =
      readString(configOption, "currentValue") ??
      readString(configOption, "value");
    return id && value
      ? { configValues: { [id]: value }, updatedAt: now }
      : undefined;
  }
  return undefined;
}

function readModeUpdateMarker(update: Record<string, unknown>): string | undefined {
  const text = readString(update, "content") ?? readString(update, "text");
  const match = text?.trim().match(/^\[MODE_UPDATE\]\s*([A-Za-z0-9_-]+)\s*$/);
  return match?.[1];
}

function readConfigOptions(value: unknown): BackendAcpRuntimeConfigOption[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const record = asRecord(item);
    const id =
      readString(record, "id") ??
      readString(record, "configOptionId") ??
      readString(record, "configId");
    if (!record || !id) {
      return [];
    }
    const values = readConfigOptionValues(record.values ?? record.options);
    if (values.length === 0) {
      return [];
    }
    return [
      {
        id,
        label:
          readString(record, "name") ??
          readString(record, "label") ??
          readString(record, "title") ??
          id,
        description: readString(record, "description"),
        type: "select",
        category: readString(record, "category"),
        currentValue:
          readString(record, "currentValue") ??
          readString(record, "value"),
        values,
      } satisfies BackendAcpRuntimeConfigOption,
    ];
  });
}

function readConfigOptionValues(value: unknown): BackendAcpRuntimeConfigOptionValue[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const record = asRecord(item);
    const optionValue =
      readString(record, "value") ??
      readString(record, "id") ??
      readString(record, "optionId");
    if (!record || !optionValue) {
      return [];
    }
    return [
      {
        value: optionValue,
        label:
          readString(record, "name") ??
          readString(record, "label") ??
          readString(record, "title"),
        description: readString(record, "description"),
      },
    ];
  });
}

function readModes(value: unknown): BackendAcpRuntimeCapabilities["modes"] {
  const record = asRecord(value);
  const modes = Array.isArray(record?.availableModes)
    ? record.availableModes.flatMap(readMode)
    : [];
  return modes.length > 0
    ? {
        availableModes: modes,
        currentModeId: readString(record, "currentModeId"),
      }
    : undefined;
}

function readMode(value: unknown): BackendAcpRuntimeMode[] {
  const record = asRecord(value);
  const id = readString(record, "id") ?? readString(record, "modeId");
  if (!record || !id) {
    return [];
  }
  return [
    {
      id,
      label: readString(record, "name") ?? readString(record, "label") ?? id,
      description: readString(record, "description"),
    },
  ];
}

export function readGrokModelMenu(value: unknown): BackendAcpRuntimeCapabilities["models"] {
  const menu = asRecord(value)?.availableModels;
  return Array.isArray(menu) && menu.length === 0 ? { availableModels: [] } : readAcpModels(value);
}

export function readAcpModels(value: unknown): BackendAcpRuntimeCapabilities["models"] {
  const record = asRecord(value);
  const models = Array.isArray(record?.availableModels)
    ? record.availableModels.flatMap(readModel)
    : [];
  return models.length > 0
    ? {
        availableModels: models,
        currentModelId:
          readString(record, "currentModelId") ??
          readString(record, "modelId"),
      }
    : undefined;
}

function readModel(value: unknown): BackendAcpRuntimeModel[] {
  const record = asRecord(value);
  const id = readString(record, "modelId") ?? readString(record, "id");
  if (!record || !id) {
    return [];
  }
  const meta = asRecord(record._meta ?? record.meta);
  const reasoningEffortOptions = readReasoningEfforts(
    meta?.reasoningEfforts ?? meta?.reasoning_efforts,
  );
  const supportsReasoning =
    readBoolean(meta, "supportsReasoningEffort") ??
    readBoolean(meta, "supports_reasoning_effort") ??
    (reasoningEffortOptions.values.length > 0 ? true : undefined);
  const contextWindow = meta?.totalContextTokens;
  return [
    {
      id,
      label: readString(record, "name") ?? readString(record, "label"),
      description: readString(record, "description"),
      ...(typeof contextWindow === "number"
        && Number.isFinite(contextWindow)
        && contextWindow > 0
        ? { contextWindow }
        : {}),
      ...(reasoningEffortOptions.defaultValue
        ? { defaultReasoningEffort: reasoningEffortOptions.defaultValue }
        : {}),
      ...(reasoningEffortOptions.values.length > 0
        ? { reasoningEfforts: reasoningEffortOptions.values }
        : {}),
      ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
    },
  ];
}

function readReasoningEfforts(value: unknown): {
  defaultValue?: string;
  values: string[];
} {
  if (!Array.isArray(value)) {
    return { values: [] };
  }
  let defaultValue: string | undefined;
  const values = [
    ...new Set(
      value
        .flatMap((item) => {
          if (typeof item === "string") {
            return [item.trim()];
          }
          const record = asRecord(item);
          const optionValue =
            readString(record, "value") ??
            readString(record, "id");
          if (optionValue && readBoolean(record, "default") === true) {
            defaultValue = optionValue;
          }
          return optionValue ? [optionValue] : [];
        })
        .filter(Boolean),
    ),
  ];
  return {
    ...(defaultValue ? { defaultValue } : {}),
    values,
  };
}

function readCurrentReasoningEffort(value: unknown): string | undefined {
  const record = asRecord(value);
  const models = asRecord(record?.models);
  const availableModels = Array.isArray(models?.availableModels)
    ? models.availableModels
    : [];
  const currentModelId =
    readString(models, "currentModelId") ??
    readString(models, "modelId");
  const currentModel =
    availableModels
      .map(asRecord)
      .find((model) =>
        currentModelId
          ? readString(model, "modelId") === currentModelId ||
            readString(model, "id") === currentModelId
          : readBoolean(model, "current") === true,
      ) ??
    (availableModels.length === 1 ? asRecord(availableModels[0]) : undefined);
  const meta = asRecord(currentModel?._meta ?? currentModel?.meta);
  return (
    readString(meta, "reasoningEffort") ??
    readString(meta, "reasoning_effort")
  );
}

function readAgentCapabilities(
  value: unknown,
  sessionCapabilitiesValue?: unknown,
): BackendAcpRuntimeCapabilities["agentCapabilities"] {
  const record = asRecord(value);
  const sessionCapabilities = asRecord(sessionCapabilitiesValue) ?? asRecord(record?.sessionCapabilities);
  const sessionMeta = asRecord(sessionCapabilities?._meta);
  const kimiMeta = asRecord(sessionMeta?.kimi);
  if (!record && !sessionCapabilities) {
    return undefined;
  }
  const loadSession =
    readBoolean(record, "loadSession") ??
    readBoolean(record, "load_session") ??
    readBoolean(asRecord(record?.session), "load");
  const close = asRecord(sessionCapabilities?.close) ? true : readBoolean(asRecord(record?.session), "close");
  const cancel = readBoolean(asRecord(record?.session), "cancel");
  const sessionHistoryReplay =
    readBoolean(kimiMeta, "sessionHistoryReplay") ??
    readBoolean(kimiMeta, "session_history_replay");
  // ACP advertises prompt content support under `promptCapabilities`
  // (image / audio / embeddedContext). Some agents nest it under `prompt`.
  const promptRecord =
    asRecord(record?.promptCapabilities) ??
    asRecord(record?.prompt_capabilities) ??
    asRecord(record?.prompt);
  const promptImage = readBoolean(promptRecord, "image");
  const promptAudio = readBoolean(promptRecord, "audio");
  const promptEmbeddedContext =
    readBoolean(promptRecord, "embeddedContext") ??
    readBoolean(promptRecord, "embedded_context");
  const prompt =
    promptImage !== undefined ||
    promptAudio !== undefined ||
    promptEmbeddedContext !== undefined
      ? {
          ...(promptImage !== undefined ? { image: promptImage } : {}),
          ...(promptAudio !== undefined ? { audio: promptAudio } : {}),
          ...(promptEmbeddedContext !== undefined
            ? { embeddedContext: promptEmbeddedContext }
            : {}),
        }
      : undefined;
  const mcpRecord =
    asRecord(record?.mcpCapabilities) ??
    asRecord(record?.mcp_capabilities) ??
    asRecord(record?.mcp);
  const mcpHttp = readBoolean(mcpRecord, "http");
  const mcpSse = readBoolean(mcpRecord, "sse");
  const mcp =
    mcpHttp !== undefined || mcpSse !== undefined
      ? {
          ...(mcpHttp !== undefined ? { http: mcpHttp } : {}),
          ...(mcpSse !== undefined ? { sse: mcpSse } : {}),
        }
      : undefined;
  const hasData =
    loadSession !== undefined ||
    close !== undefined ||
    cancel !== undefined ||
    sessionHistoryReplay !== undefined ||
    prompt !== undefined ||
    mcp !== undefined;
  return hasData
    ? {
        ...(loadSession !== undefined ? { loadSession } : {}),
        ...(sessionHistoryReplay !== undefined ? { sessionHistoryReplay } : {}),
        ...(close !== undefined || cancel !== undefined
          ? { session: { ...(close !== undefined ? { close } : {}), ...(cancel !== undefined ? { cancel } : {}) } }
          : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(mcp !== undefined ? { mcp } : {}),
        raw: record ?? sessionCapabilities,
      }
    : { raw: record ?? sessionCapabilities };
}

function readAgentInfo(value: unknown): BackendAcpRuntimeCapabilities["agentInfo"] {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }
  const agentInfo = {
    name: readString(record, "name"),
    title: readString(record, "title"),
    version: readString(record, "version"),
  };
  return Object.values(agentInfo).some((item) => item !== undefined)
    ? agentInfo
    : undefined;
}

function readString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function readBoolean(
  record: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  const value = record?.[key];
  return typeof value === "boolean" ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
