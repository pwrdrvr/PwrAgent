import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { PrStatusTransition } from "../pr-status/pr-transitions";
import type { FactoryStandingJob } from "../storage/factory-admission-storage";

const MAX_WAKE_HINTS = 64;

/** Owner PR observations can suggest resuming a job. Only explicit commands perform Factory writes. */
export function createFactoryStandingWake(options: {
  leaseHeld: () => boolean;
  hasPassingWake: (prKey: string, headOid: string) => boolean;
  readPrStatus: (prKey: string) => Promise<PrSummary | undefined>;
}) {
  const hints = new Map<string, string>();
  return {
    observe(event: PrStatusTransition) {
      if (!event.prKey.startsWith("github.com/") || !options.leaseHeld()) return;
      const hint = hints.get(event.prKey);
      const checks = event.changed.checkState;
      if (hint && (event.headSha !== hint || (checks && checks.to !== "passing"))) hints.delete(event.prKey);
      if (checks?.to !== "passing" || !event.headSha || hints.get(event.prKey) === event.headSha) return;
      if (!options.hasPassingWake(event.prKey, event.headSha)) return;
      if (hints.size === MAX_WAKE_HINTS) hints.delete(hints.keys().next().value!);
      hints.set(event.prKey, event.headSha);
    },

    async headPassing(job: Pick<FactoryStandingJob, "prKey" | "headOid">): Promise<boolean> {
      if (!job.prKey || !options.leaseHeld()) return false;
      const pr = await options.readPrStatus(job.prKey);
      if (!options.leaseHeld()) return false;
      if (!pr) return hints.get(job.prKey) === job.headOid;
      return pr.headSha === job.headOid && (pr.checkState ?? pr.state) === "passing";
    },
  };
}
