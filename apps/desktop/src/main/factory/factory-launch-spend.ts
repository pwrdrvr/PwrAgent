import { createHash } from "node:crypto";
import type { createFactoryLaunchSpendStorage } from "../storage/factory-admission-storage";

type Admission = {
  projectKey: string;
  threadRef: string;
  claimId: string;
  planDigest: string;
  kind: "investigation" | "review" | "repair" | "fallback" | "decision";
  maxUsd: number;
};

function amount(usd: number, round = Math.ceil) {
  const micros = round(usd * 1_000_000);
  if (!Number.isFinite(usd) || usd < 0 || !Number.isSafeInteger(micros)) throw new Error("Missing or invalid Factory cost bound");
  return micros;
}

export function factoryLaunchSpend(
  store: ReturnType<typeof createFactoryLaunchSpendStorage>,
  read: (project: string, thread: string) => Promise<{ spendUsd: number; planDigest: string } | undefined>,
  clock = Date.now,
  /** The fleet limit in force right now. It can drop while the setup is being read. */
  currentLimitUsd?: (project: string) => number | undefined,
) {
  const day = () => Math.floor(clock() / 86_400_000);
  return {
    remaining(project: string, dailyUsd: number) {
      return Math.max(0, amount(dailyUsd, Math.floor) - store.used(project, day())) / 1_000_000;
    },
    async reserveSpend({ projectKey, threadRef, claimId, planDigest, maxUsd, kind }: Admission) {
      const reserved = amount(maxUsd);
      const current = await read(projectKey, threadRef);
      if (!projectKey || !threadRef || !claimId || !current || !planDigest || planDigest !== current.planDigest
        || !(current.spendUsd > 0)) throw new Error("Factory spending is paused or the provider plan changed");
      const key = createHash("sha256").update(claimId).digest("hex");
      store.reserve({ project: projectKey, day: day(), claim: key, plan: planDigest, thread: threadRef, kind, reserved,
        limit: amount(Math.min(current.spendUsd, currentLimitUsd?.(projectKey) ?? Infinity), Math.floor) });
      // Keep the full reservation on interrupted or unpriced operations.
      // Only a confirmed final charge can release the unused balance.
      return async (actualUsd: number) => {
        if (!store.settle(projectKey, key, amount(actualUsd))) throw new Error("Factory charge exceeded its guaranteed maximum");
      };
    },
  };
}
