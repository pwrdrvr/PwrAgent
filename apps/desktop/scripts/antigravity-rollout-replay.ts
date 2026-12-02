import { stat } from "node:fs/promises";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import { AcpAgentClient, type AcpJsonRpcTransport } from "../src/main/acp/acp-client.js";
import { sameAcpVisibleHistory } from "../src/main/acp/acp-history-parity.js";
import { AcpStdioJsonRpcTransport } from "../src/main/acp/acp-stdio-transport.js";
import { addAcpSyntheticArchivePositions, mergeAcpSyntheticHistory } from "../src/main/acp/acp-workspace-history.js";
import {
  type AcpRolloutRecord,
  isAcpClientTerminalSnapshot,
  retainAntigravityHistoryUpdate,
  isPwrAgentSyntheticAcpUpdate,
} from "../src/main/acp/acp-rollout-store.js";
import {
  AcpSessionReplayNormalizer,
  acpSessionReplayNormalizerOptions,
  readAcpToolCallId,
} from "../src/main/acp/acp-session-normalizer.js";

export async function verifyAntigravityRolloutReplay(
  records: AcpRolloutRecord[],
  session: AcpSessionMetadata,
  makeTransport: () => AcpJsonRpcTransport,
): Promise<AcpRolloutRecord[] | undefined> {
  if (session.backendId !== "acp:antigravity" || !session.cwd || session.archivedAt
    || session.hidden || session.antigravityWorkspaceRebound || session.requiresAgentSessionRebind
    || (session.status !== "idle" && session.status !== "failed")) return undefined;

  const baseline = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions(session.backendId, session.cwd));
  const synthetic = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions(session.backendId, session.cwd));
  const retained: AcpRolloutRecord[] = [];
  const positions = new Map<string, string | null>();
  let removed = false;
  for (const record of records) {
    const normalizer = isPwrAgentSyntheticAcpUpdate(record.update) ? synthetic : baseline;
    if (normalizer === synthetic) addAcpSyntheticArchivePositions(record.update, positions);
    if (isAcpClientTerminalSnapshot(record)) {
      retained.push(record);
      const toolCallId = readAcpToolCallId(record.update);
      if (!toolCallId || !normalizer.hasToolActivity(toolCallId)) continue;
    } else {
      const update = retainAntigravityHistoryUpdate(record.update);
      if (update) retained.push(update === record.update ? record : { ...record, update });
      else removed = true;
    }
    normalizer.apply({ ...record, sessionId: session.sessionId });
  }
  const original = baseline.replay();
  if (!removed || original.entries.length === 0) return undefined;
  const assistantTurns = new Set(original.entries.flatMap((entry) =>
    entry.type === "message" && entry.role === "assistant" && entry.turn?.id ? [entry.turn.id] : [],
  ));
  for (const [index, record] of retained.entries()) {
    if (record.update.kind === "turn_finished" && typeof record.update.turnId === "string"
      && assistantTurns.has(record.update.turnId)) {
      retained[index] = { ...record, update: { ...record.update, pwragentHadAssistantOutput: true } };
    }
  }
  let metadata = { ...session, hasConversationHistory: true as const };
  const client = new AcpAgentClient({
    backendId: "acp:antigravity",
    transport: makeTransport(),
    store: {
      getSession: () => metadata,
      listSessions: () => [metadata],
      upsertSession: (update) => { metadata = { ...update, hasConversationHistory: true }; },
    },
    rolloutStore: { appendUpdate() {}, readUpdates: () => retained },
  });
  try {
    await client.initialize();
    if (!client.supportsSessionLoad()) return undefined;
    const actual = await client.loadSession(metadata);
    if (!client.didSessionLoadReplayHistory(session.sessionId)) return undefined;
    const syntheticReplay = synthetic.replay();
    return sameAcpVisibleHistory(
      mergeAcpSyntheticHistory(original, syntheticReplay, positions),
      mergeAcpSyntheticHistory(actual, syntheticReplay, positions),
    ) ? retained : undefined;
  } finally {
    await client.dispose();
  }
}

export async function openAntigravityRolloutVerifier(executable: string, session: AcpSessionMetadata): Promise<AcpJsonRpcTransport | undefined> {
  if (!session.cwd || !(await stat(session.cwd).catch(() => undefined))?.isDirectory()) return undefined;
  return new AcpStdioJsonRpcTransport({
    launchDescriptor: {
      backendId: "acp:antigravity",
      registryId: "antigravity",
      distributionKind: "local",
      command: executable,
      args: ["acp", "--process-per-session"],
      env: {},
    },
    requestTimeoutMs: 15_000,
  });
}
