import type {
  ForkThreadRequest,
  StartThreadRequest,
  StartTurnRequest,
  SteerTurnRequest,
} from "@pwragent/shared/contracts/agent";
import type {
  BoundedDurableTurnStart,
  DurableTurnPayload,
} from "@pwragent/shared/contracts/durable-turn-requests";
import type {
  AppServerThreadMessageOrigin,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";

export type FederationStartTurnRequest = StartTurnRequest & {
  /** Used only by the validated durable inbox path. */
  boundedStart?: BoundedDurableTurnStart;
  factoryBuilderIsolation?: DurableTurnPayload["factoryBuilderIsolation"];
  messageOrigin?: AppServerThreadMessageOrigin;
  delivery?: "new_turn" | "steer";
};

export type FederationReplaceQueuedMessageRequest = {
  backend: StartTurnRequest["backend"];
  threadId: string;
  queueEntryId: string;
  input: AppServerTurnInputItem[];
  messageOrigin?: AppServerThreadMessageOrigin;
};

export type FederationTurnInputBlobReference = {
  type: "federationBlob";
  transferId: string;
};

export type FederationWireTurnInputItem =
  | AppServerTurnInputItem
  | FederationTurnInputBlobReference;

export type FederationStartTurnIngressFieldPolicy =
  /** Accepted from the wire request and forwarded into `backend.startTurn`. */
  | "forward"
  /** Resolved through `resolveFederationTurnInput` before reaching `backend.startTurn`. */
  | "resolve_input"
  /** Re-authenticated against the verified peer identity via `authenticateMessageOrigin`. */
  | "authenticate_origin"
  /** Owner-local or validated-durable-inbox-only; stripped on raw `backend.startTurn` ingress. */
  | "strip";

/**
 * Exhaustive ingress policy for every `FederationStartTurnRequest` (and
 * therefore every `StartTurnRequest`) field crossing `backend.startTurn`.
 * Adding a new field fails typecheck until its trust-boundary disposition is declared.
 */
export const FEDERATION_START_TURN_INGRESS_POLICY = {
  backend: "forward",
  federationTarget: "strip",
  threadId: "forward",
  queueEntryId: "forward",
  input: "resolve_input",
  clientUserMessageId: "forward",
  executionMode: "forward",
  approvalPolicy: "forward",
  sandbox: "forward",
  model: "forward",
  collaborationMode: "forward",
  serviceTier: "forward",
  reasoningEffort: "forward",
  reasoningSummary: "forward",
  fastMode: "forward",
  reviewFix: "forward",
  acpRuntime: "forward",
  boundedStart: "strip",
  factoryBuilderIsolation: "strip",
  messageOrigin: "authenticate_origin",
  delivery: "forward",
} as const satisfies Record<
  keyof FederationStartTurnRequest,
  FederationStartTurnIngressFieldPolicy
>;

export type FederationReplaceQueuedMessageIngressFieldPolicy =
  | "forward"
  | "resolve_input"
  | "authenticate_origin";

/**
 * Exhaustive ingress policy for `FederationReplaceQueuedMessageRequest`.
 */
export const FEDERATION_REPLACE_QUEUED_MESSAGE_INGRESS_POLICY = {
  backend: "forward",
  threadId: "forward",
  queueEntryId: "forward",
  input: "resolve_input",
  messageOrigin: "authenticate_origin",
} as const satisfies Record<
  keyof FederationReplaceQueuedMessageRequest,
  FederationReplaceQueuedMessageIngressFieldPolicy
>;

export type FederationStripOrForwardPolicy = "forward" | "strip";

/**
 * Exhaustive ingress policy for `SteerTurnRequest`.
 */
export const FEDERATION_STEER_TURN_INGRESS_POLICY = {
  backend: "forward",
  federationTarget: "strip",
  threadId: "forward",
  input: "forward",
  expectedTurnId: "forward",
  requestId: "forward",
  delivery: "forward",
  fallback: "forward",
} as const satisfies Record<keyof SteerTurnRequest, FederationStripOrForwardPolicy>;

/**
 * Exhaustive ingress policy for `StartThreadRequest`.
 */
export const FEDERATION_START_THREAD_INGRESS_POLICY = {
  backend: "forward",
  federationTarget: "strip",
  agent: "forward",
  executionMode: "forward",
  cwd: "forward",
  directoryKey: "forward",
  model: "forward",
  approvalPolicy: "forward",
  sandbox: "forward",
  serviceTier: "forward",
  reasoningEffort: "forward",
  fastMode: "forward",
  cyberAccessProgram: "forward",
  mcpConnectionIds: "forward",
  mcpProviderServersEnabled: "forward",
  codexSkillProfileId: "forward",
  workMode: "forward",
  branchName: "forward",
  codexEnvironmentRuntime: "forward",
  acpRuntime: "forward",
  parentThreadId: "forward",
  parentThreadBackend: "forward",
  parentThreadInstanceId: "forward",
} as const satisfies Record<keyof StartThreadRequest, FederationStripOrForwardPolicy>;

/**
 * Exhaustive ingress policy for `ForkThreadRequest`.
 */
export const FEDERATION_FORK_THREAD_INGRESS_POLICY = {
  backend: "forward",
  federationTarget: "strip",
  sourceThreadId: "forward",
  parentThreadId: "forward",
  parentThreadBackend: "forward",
  parentThreadInstanceId: "forward",
  executionMode: "forward",
  directoryKind: "forward",
  directoryLabel: "forward",
  directoryPath: "forward",
  workMode: "forward",
  worktreeBranchMode: "forward",
  excludedWorktreePaths: "forward",
  branchName: "forward",
  model: "forward",
  modelProvider: "forward",
  approvalPolicy: "forward",
  sandbox: "forward",
  serviceTier: "forward",
  reasoningEffort: "forward",
  fastMode: "forward",
  cyberAccessProgram: "forward",
  lastTurnId: "forward",
  beforeTurnId: "forward",
  deferGoalContinuation: "forward",
  codexEnvironmentSetupProgressKey: "forward",
} as const satisfies Record<keyof ForkThreadRequest, FederationStripOrForwardPolicy>;

function forwardKeysFromPolicy<P extends Record<string, string>>(policy: P): Array<keyof P & string> {
  return (Object.keys(policy) as Array<keyof P & string>).filter(
    (key) => policy[key] === "forward",
  );
}

const START_TURN_FORWARD_KEYS = forwardKeysFromPolicy(FEDERATION_START_TURN_INGRESS_POLICY);
const REPLACE_QUEUED_MESSAGE_FORWARD_KEYS = forwardKeysFromPolicy(
  FEDERATION_REPLACE_QUEUED_MESSAGE_INGRESS_POLICY,
);
const STEER_TURN_FORWARD_KEYS = forwardKeysFromPolicy(FEDERATION_STEER_TURN_INGRESS_POLICY);
const START_THREAD_FORWARD_KEYS = forwardKeysFromPolicy(FEDERATION_START_THREAD_INGRESS_POLICY);
const FORK_THREAD_FORWARD_KEYS = forwardKeysFromPolicy(FEDERATION_FORK_THREAD_INGRESS_POLICY);

function pickOwnDefinedFields(
  raw: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return picked;
  }
  const source = raw as Record<string, unknown>;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      const value = source[key];
      if (value !== undefined) {
        picked[key] = value;
      }
    }
  }
  return picked;
}

/**
 * Projects a raw wire `backend.startTurn` payload using only policy-allowed
 * fields plus resolved input and authenticated message origin.
 */
export function pickFederatedStartTurnIngress(
  rawRequest: unknown,
  input: AppServerTurnInputItem[],
  messageOrigin: AppServerThreadMessageOrigin | undefined,
): FederationStartTurnRequest {
  return {
    ...pickOwnDefinedFields(rawRequest, START_TURN_FORWARD_KEYS),
    input,
    ...(messageOrigin ? { messageOrigin } : {}),
  } as FederationStartTurnRequest;
}

/**
 * Projects a raw wire `backend.replaceQueuedMessage` payload using only
 * policy-allowed fields plus resolved input and authenticated message origin.
 */
export function pickFederatedReplaceQueuedMessageIngress(
  rawRequest: unknown,
  input: AppServerTurnInputItem[],
  messageOrigin: AppServerThreadMessageOrigin | undefined,
): FederationReplaceQueuedMessageRequest {
  return {
    ...pickOwnDefinedFields(rawRequest, REPLACE_QUEUED_MESSAGE_FORWARD_KEYS),
    input,
    ...(messageOrigin ? { messageOrigin } : {}),
  } as FederationReplaceQueuedMessageRequest;
}

/**
 * Projects a raw wire `backend.steerTurn` payload, stripping `federationTarget`
 * and any unknown or spoofed keys.
 */
export function pickFederatedSteerTurnIngress(rawRequest: unknown): SteerTurnRequest {
  return pickOwnDefinedFields(rawRequest, STEER_TURN_FORWARD_KEYS) as SteerTurnRequest;
}

/**
 * Projects a raw wire `backend.startThread` payload, stripping `federationTarget`
 * and any unknown or spoofed keys.
 */
export function pickFederatedStartThreadIngress(rawRequest: unknown): StartThreadRequest {
  return pickOwnDefinedFields(rawRequest, START_THREAD_FORWARD_KEYS) as StartThreadRequest;
}

/**
 * Projects a raw wire `backend.forkThread` payload, stripping `federationTarget`
 * and any unknown or spoofed keys.
 */
export function pickFederatedForkThreadIngress(rawRequest: unknown): ForkThreadRequest {
  return pickOwnDefinedFields(rawRequest, FORK_THREAD_FORWARD_KEYS) as ForkThreadRequest;
}
