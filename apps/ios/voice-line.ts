import type { ViewerInboxCall as InboxCall } from "../../packages/federation/src/pwf3-client/operator";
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
  async function send<T>(run: () => Promise<T>) {
    try { return await run(); }
    catch (error) {
      if (error instanceof ReadError && error.code !== WireErrorCode.ERR_DEADLINE_EXCEEDED) throw new VoiceRefused(error.detail ?? "That computer refused.", { cause: error });
      throw error;
    }
  }
  const read = (method: string, params: Map<number, DetCbor>, owner?: string) => send(() => viewer.read(method, params, owner));
  async function inbox(request: InboxCall, owner?: string) {
    if (request.tag === "decide") return send(() => answerInbox(viewer, owner, owner ? version?.(owner) : undefined,
      request.attempt, request.item, request.answer));
    return decodeInboxReply(request.tag, await read("connect.inbox", encodeInboxCall(request) as Map<number, DetCbor>, owner));
  }
  return {
    voice: viewer.voice,
    canEnd: viewer.connect >= Pwf3ConnectVersion.voiceEnding,
    call: async (call: VoiceCall) => decodeVoiceReply(call.tag, await read("connect.voice", encodeVoiceCall(call) as Map<number, DetCbor>)) as never,
    inbox: async <K extends InboxCall["tag"]>(owner: string | undefined, call: Extract<InboxCall, { tag: K }>) =>
      await inbox(call, owner) as InboxReply<K>,
    close: () => viewer.close(),
  };
}
