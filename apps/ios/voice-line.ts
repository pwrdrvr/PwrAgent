import {
  decodeInboxReply, decodeVoiceReply, encodeInboxCall, encodeVoiceCall, type InboxCall, type InboxReply, type VoiceCall,
} from "../../packages/shared/src/contracts/pwf3-registry";
import { WireErrorCode, type DetCbor } from "../../packages/shared/src/contracts/pwf3";
import { ReadError, type openViewer } from "../../packages/federation/relay/viewer";
import { VoiceRefused, type VoiceLine } from "./voice-call";

type Viewer = Awaited<ReturnType<typeof openViewer>>;

/**
 * One call over an open session with the paired computer. Its answer that it
 * refuses is a sentence for the person. Any other failure is a broken line.
 */
export function voiceLine(viewer: Viewer): VoiceLine {
  const read = async (method: string, params: Map<number, DetCbor>, owner?: string) => {
    try { return await viewer.read(method, params, owner); }
    catch (error) {
      if (error instanceof ReadError && error.code !== WireErrorCode.ERR_DEADLINE_EXCEEDED) throw new VoiceRefused(error.detail ?? "That computer refused.", { cause: error });
      throw error;
    }
  };
  return {
    voice: viewer.voice,
    call: async (call: VoiceCall) => decodeVoiceReply(call.tag, await read("connect.voice", encodeVoiceCall(call) as Map<number, DetCbor>)) as never,
    inbox: async <K extends InboxCall["tag"]>(owner: string | undefined, call: Extract<InboxCall, { tag: K }>) =>
      decodeInboxReply(call.tag as K, await read("connect.inbox", encodeInboxCall(call) as Map<number, DetCbor>, owner)) as InboxReply<K>,
    close: () => viewer.close(),
  };
}
