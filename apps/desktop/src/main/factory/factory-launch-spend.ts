import { createHash } from "node:crypto";
import type { FactoryDailyLimitSource } from "@pwragent/shared/factory-budget";
import { spendMicros } from "@pwragent/shared/setup-proposal";
import type { createFactoryLaunchSpendStorage } from "../storage/factory-admission-storage";

type Admission = {
  projectKey: string;
  threadRef: string;
  claimId: string;
  planDigest: string;
  kind: "investigation" | "review" | "repair" | "fallback" | "decision";
  maxUsd: number;
};

/** Finer amounts round against the caller: charges up, limits down. */
function amount(usd: number, round = Math.ceil) {
  const micros = spendMicros(usd) ?? round(usd * 1_000_000);
  if (!Number.isFinite(usd) || usd < 0 || !Number.isSafeInteger(micros)) throw new Error("Missing or invalid Factory cost bound");
  return micros;
}

const utcDay = (now: number) => Math.floor(now / 86_400_000);

export function factoryLaunchSpend(
  store: ReturnType<typeof createFactoryLaunchSpendStorage>,
  read: (project: string, thread: string, charge: Pick<Admission, "kind" | "planDigest">) => Promise<{
    spendUsd: number; planDigest: string; limitNote?: string;
    /** The setting that supplied `spendUsd`. */
    limitSource?: FactoryDailyLimitSource;
  } | undefined>,
  clock = Date.now,
  /** The lowest limit in this machine's settings right now. It can drop while the setup is being read. */
  currentLimitUsd?: (project: string) => number | undefined,
  /** Everything Factory has used today, from the reading that every view shows. */
  usedTodayUsd?: (project: string, now: number) => number,
) {
  return {
    remaining(project: string, dailyUsd: number) {
      const now = clock();
      const used = Math.max(store.used(project, utcDay(now)), usedTodayUsd ? amount(usedTodayUsd(project, now)) : 0);
      return Math.max(0, amount(dailyUsd, Math.floor) - used) / 1_000_000;
    },
    async reserveSpend({ projectKey, threadRef, claimId, planDigest, maxUsd, kind }: Admission) {
      const reserved = amount(maxUsd);
      const current = await read(projectKey, threadRef, { kind, planDigest });
      if (!projectKey || !threadRef || !claimId || !current || !planDigest || planDigest !== current.planDigest
        || !(current.spendUsd > 0)) throw new Error("Factory spending is paused or the provider plan changed");
      const key = createHash("sha256").update(claimId).digest("hex");
      const now = clock();
      const liveUsd = currentLimitUsd?.(projectKey) ?? Infinity;
      store.reserve({ project: projectKey, day: utcDay(now), at: now, claim: key, plan: planDigest, thread: threadRef, kind, reserved,
        limitNote: current.limitNote, ...(usedTodayUsd ? { readUsed: () => amount(usedTodayUsd(projectKey, now)) } : {}),
        // A limit lowered since the setup was read has no source in that read.
        ...(current.limitSource && liveUsd >= current.spendUsd ? { limitSource: current.limitSource } : {}),
        limit: amount(Math.min(current.spendUsd, liveUsd), Math.floor) });
      // Keep the full reservation on interrupted or unpriced operations.
      // Only a confirmed final charge can release the unused balance.
      return async (actualUsd: number) => {
        if (!store.settle(projectKey, key, amount(actualUsd))) throw new Error("Factory charge exceeded its guaranteed maximum");
      };
    },
  };
}
