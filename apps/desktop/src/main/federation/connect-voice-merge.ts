import { gitOperations, type MergeRequest } from "@pwragent/federation/pwf3-client/git";
import type { QueryResult } from "@pwragent/federation/pwf3-client/operations";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3ConnectVersion, Pwf3ProfileId, PWF3_VOICE_MERGE_VERSION, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { commandSchemas, queries, validatePwf3Response, type DomainRead } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { UnansweredError } from "../native-voice/phone-voice-call";
import type { VoiceMerge } from "../native-voice/voice-merge";

/** The gateway refused the command before handing it to either transport. */
export class VoiceMergeNotSent extends Error {}

// A preview used Git 3 + CONNECT 19 for review, without reliable phone
// cancellation or owner voiceCard support. Only the published phone sent
// startPlayback. Published desktop links went from CONNECT 18 to 20.
export function supportsVoiceMerge(profiles: ReadonlyMap<number, number> | undefined, playback = false) {
  const git = profiles?.get(Pwf3ProfileId.WORKSPACE_GIT) ?? 0;
  const connect = profiles?.get(Pwf3ProfileId.CONNECT) ?? 0;
  return git >= PWF3_VOICE_MERGE_VERSION && connect >= Pwf3ConnectVersion.viewer
    && (git !== PWF3_VOICE_MERGE_VERSION || connect !== Pwf3ConnectVersion.voiceEnding || playback);
}

/** Same owner checks, conditional write and receipt binding as a paired phone.
 * Never use todo.action here. It can choose a default method and has no head guard. */
export async function prepareVoiceMerge(
  peer: string, target: MergeRequest["target"],
  voiceCard: NonNullable<MergeRequest["typedInput"]["voiceCard"]>,
  send: (method: string, params: DetCbor) => Promise<DetCbor>,
): Promise<VoiceMerge | undefined> {
  const schemas = commandSchemas("git.merge");
  const rejected = () => new Error("This merge couldn’t be confirmed.");
  const git = gitOperations({
    peer,
    async read<Q extends DomainRead>(query: Q) {
      if (query.tag !== "git.preflight") throw rejected();
      const params = tuple(query.tag, encodeValue(queries["git.preflight"].selector, query.selector));
      const reply = await send("domain.read", params);
      return validatePwf3Response("domain.read", params, reply) as QueryResult<Q["tag"]>;
    },
    async command(request) {
      if (request.tag !== "git.merge") throw rejected();
      const params = encodeValue(schemas.dispatch, request);
      return validatePwf3Response("command.dispatch", params, await send("command.dispatch", params));
    },
    async receipt(key) {
      if (key.tag !== "git.merge") throw rejected();
      const params = encodeValue(schemas.lookup, key);
      return validatePwf3Response("command.receipt", params, await send("command.receipt", params));
    },
  }, rejected);
  const offer = await git.preflight(target);
  const { expected, methods } = offer.proposal;
  if (expected.queue || !methods.includes("squash")) return;
  const command = git.prepare(offer, "squash");
  command.typedInput.voiceCard = voiceCard;
  let spent = false;
  return {
    head: expected.head, branch: expected.targetBranch,
    async submit() {
      if (spent) throw rejected();
      spent = true;
      const unknown = () => new UnansweredError("I don’t know whether it merged. Verify the pull request when parked.");
      const receipt = await git.dispatch(command).catch(error => {
        if (error instanceof VoiceMergeNotSent) throw rejected();
        return git.recover(command).catch(() => { throw unknown(); });
      });
      if (receipt.state !== "completed" || !receipt.result) throw unknown();
      if (!receipt.result.ok) throw rejected();
      if (receipt.outcome !== "completed" || receipt.result.queued) throw unknown();
    },
  };
}
