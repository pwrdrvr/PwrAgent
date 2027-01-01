import type { DecisionAttempt, ViewerInboxCall as InboxCall } from "../../packages/federation/src/pwf3-client/operator";
import {
  decodeInboxReply, decodeVoiceReply, encodeInboxCall, encodeVoiceCall, type InboxReply, type VoiceCall,
} from "../../packages/shared/src/contracts/pwf3-registry";
import { Pwf3ConnectVersion, WireErrorCode, type DetCbor } from "../../packages/shared/src/contracts/pwf3";
import { answerInbox, ReadError, type openViewer } from "../../packages/federation/relay/viewer";
import { VoiceRefused, type VoiceLine } from "./voice-call";

type Viewer = Awaited<ReturnType<typeof openViewer>>;

/**
 * One call over an open session with the paired computer. Its answer that it
 * refuses is a sentence for the person. Any other failure is a broken line.
 */
export function voiceLine(viewer: Viewer, version?: (owner: string) => number | undefined): VoiceLine {
  async function send<T>(run: () => Promise<T>, attempt?: DecisionAttempt) {
    const first = !attempt?.binding;
    try { return await run(); }
    catch (error) {
      if (!(error instanceof ReadError) || error.code === WireErrorCode.ERR_DEADLINE_EXCEEDED) throw error;
      // Native receipts set checking themselves. A legacy relay can lose its
      // owner or its grant after the owner already applied the decision.
      if (attempt && attempt.checking === undefined) {
        const { code } = error;
        // A refusal of a manual retry says nothing about an earlier lost reply.
        if (first && (code === WireErrorCode.ERR_CONFLICT || code === WireErrorCode.ERR_INVALID_REQUEST
          || code === WireErrorCode.ERR_RESOURCE_NOT_FOUND)) {
          attempt.checking = false;
        } else {
          throw new VoiceRefused("The computer didn’t confirm your answer. Check it in the inbox.", { cause: error });
        }
      }
      throw new VoiceRefused(error.detail ?? "That computer refused.", { cause: error });
    }
  }
  const read = (method: string, params: Map<number, DetCbor>, owner?: string) => send(() => viewer.read(method, params, owner));
  async function inbox(request: InboxCall, owner?: string) {
    if (request.tag === "decide") return send(() => answerInbox(viewer, owner, owner ? version?.(owner) : undefined,
      request.attempt, request.item, request.answer), request.attempt);
    return decodeInboxReply(request.tag, await read("connect.inbox", encodeInboxCall(request) as Map<number, DetCbor>, owner));
  }
  return {
    voice: viewer.voice,
    canLaunchFull: viewer.connect >= Pwf3ConnectVersion.voiceLaunch,
    canEnd: viewer.connect >= Pwf3ConnectVersion.voiceEnding,
    canText: viewer.connect >= Pwf3ConnectVersion.voiceText,
    call: async (call: VoiceCall) => decodeVoiceReply(call.tag, await read("connect.voice", encodeVoiceCall(call) as Map<number, DetCbor>)) as never,
    inbox: async <K extends InboxCall["tag"]>(owner: string | undefined, call: Extract<InboxCall, { tag: K }>) =>
      await inbox(call, owner) as InboxReply<K>,
    close: () => viewer.close(),
  };
}
