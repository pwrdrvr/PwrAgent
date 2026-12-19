import { durableFederationCallerScope } from "@pwragent/shared/contracts/durable-turn-requests";

export interface ThreadAuthority {
  readonly creationOrigin: string | undefined;
  allows(origins: () => Iterable<string | undefined>): boolean;
}

// Capture authority before asynchronous creation. Inheritance controls the
// child's origin only, never the caller's access to the source or parent.
export function decideThreadAuthority(input: {
  actor: string;
  delegatedCaller?: string;
  inheritedOrigin?: string;
  directAdmin: boolean;
  fullThreadAccess: boolean;
  canOperate: boolean;
}): ThreadAuthority {
  const { actor, delegatedCaller, inheritedOrigin } = input;
  if (!actor || inheritedOrigin === "") throw new Error("Missing thread principal");
  const principal = delegatedCaller === undefined ? actor : durableFederationCallerScope(actor, delegatedCaller);
  const unfenced = delegatedCaller === undefined && (input.directAdmin || (input.fullThreadAccess && input.canOperate));
  return {
    creationOrigin: inheritedOrigin === actor ? principal : inheritedOrigin ?? (unfenced ? undefined : principal),
    allows(origins) {
      if (unfenced) return true;
      let checked = false;
      for (const origin of origins()) {
        if (origin !== principal) return false;
        checked = true;
      }
      return checked;
    },
  };
}
