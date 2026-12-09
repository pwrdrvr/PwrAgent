import type { FederationRouter } from "@pwragent/federation/federation-router";
import { OUTPOST_HOST_POLICY_CAPABILITY, OUTPOST_HOST_POLICY_METHOD, type FederationPeerRole,
  type OutpostHostPolicyFacts, type ReadOutpostHostPolicyResponse } from "@pwragent/shared/contracts/federation";
import type { OwnerRuntimePolicy } from "../owner-runtime-policy";

export const OUTPOST_HOST_POLICY_METHOD_CAPABILITIES = {
  [OUTPOST_HOST_POLICY_METHOD]: OUTPOST_HOST_POLICY_CAPABILITY,
} as const;

export function registerOutpostHostPolicyHandler(
  router: FederationRouter, read: () => ReadOutpostHostPolicyResponse,
): void {
  router.registerHandler(OUTPOST_HOST_POLICY_METHOD, () => read());
}

export function projectOutpostHostPolicy(
  policy: OwnerRuntimePolicy | undefined,
  effectiveRole: () => FederationPeerRole,
): OutpostHostPolicyFacts | null {
  if (!policy) return null;
  return {
    federationRole: policy.memberRole,
    effectiveRole: effectiveRole(),
    executionModes: [...policy.executionModes],
    agentNetworkByMode: {
      default: policy.agentNetworkByMode?.default === true,
      auto: policy.agentNetworkByMode?.auto === true,
    },
    approvals: policy.approvals,
    codexOpenAiProviderEnabled: policy.codexOpenAiProviderEnabled !== false,
  } satisfies OutpostHostPolicyFacts;
}

type FieldDecoders<T> = { [K in keyof T]: (value: unknown) => T[K] | undefined };

function decodeFields<T extends object>(value: unknown, fields: FieldDecoders<T>): T | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<keyof T, unknown>;
  const decoded = {} as T;
  for (const key of Object.keys(fields) as Array<keyof T>) {
    if (!Object.hasOwn(input, key)) return undefined;
    const field = fields[key](input[key]);
    if (field === undefined) return undefined;
    decoded[key] = field;
  }
  return decoded;
}

function decodeRole(value: unknown): FederationPeerRole | undefined {
  return value === "full" || value === "contained" ? value : undefined;
}

function decodeBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

const FIELD_DECODERS = {
  federationRole: decodeRole,
  effectiveRole: decodeRole,
  executionModes: value => Array.isArray(value) && value.length > 0 && value.length <= 3
    && value.every(mode => mode === "default" || mode === "auto" || mode === "full-access")
    && new Set(value).size === value.length ? value : undefined,
  agentNetworkByMode: value => decodeFields<OutpostHostPolicyFacts["agentNetworkByMode"]>(value, {
    default: decodeBoolean,
    auto: decodeBoolean,
  }),
  approvals: value => value === "ask" || value === "never" ? value : undefined,
  codexOpenAiProviderEnabled: decodeBoolean,
} satisfies FieldDecoders<OutpostHostPolicyFacts>;

export function decodeOutpostHostPolicy(value: unknown): OutpostHostPolicyFacts | null {
  return decodeFields<OutpostHostPolicyFacts>(value, FIELD_DECODERS) ?? null;
}
