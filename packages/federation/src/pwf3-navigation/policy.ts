import { collections } from "@pwragent/shared/contracts/pwf3-registry";
import { Pwf3CollectionId as Id, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Session } from "../pwf3-transport/session";

export function collectionRule(id: unknown) {
  if (typeof id !== "number" || !Object.hasOwn(collections, id)) return;
  const { mask, profileId } = collections[id as Id];
  return [mask, profileId] as const;
}

export function denied(session: Session, id: Id, scopes = session.scopes) {
  const rule = collectionRule(id);
  if (!rule) return E.ERR_INVALID_REQUEST;
  const [scope, profile] = rule;
  if ((scopes & scope) !== scope) return E.ERR_SCOPE_DENIED;
  if (!session.profiles?.get(profile) || !session.profiles.get(1)) return E.ERR_PROFILE_UNSUPPORTED;
}
