import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";

type ThreadRef = { backend: AppServerBackendKind; threadId: string };

/**
 * Acquires per-thread lifecycle mutations in deterministic sorted key order
 * around one shared batch write callback. If a single thread's lifecycle
 * admission fails (for example, its workspace is reserved by an in-flight
 * archive cleanup), only that thread is rejected while every other thread still
 * commits together in one transaction.
 */
export async function withIsolatedThreadsLifecycleMutations<TResult>(
  registry:
    | {
        withThreadLifecycleMutation: <T>(
          identity: ThreadRef,
          work: () => Promise<T>,
        ) => Promise<T>;
      }
    | null
    | undefined,
  refs: readonly ThreadRef[],
  work: (admittedKeys: ReadonlySet<string>) => Promise<TResult>,
): Promise<{ result: TResult; errorsByKey: Map<string, Error> }> {
  const ordered = [
    ...new Map(
      refs.map((ref) => [buildThreadIdentityKey(ref.backend, ref.threadId), ref]),
    ).entries(),
  ].sort(([left], [right]) => left.localeCompare(right));
  const admittedKeys = new Set<string>();
  const errorsByKey = new Map<string, Error>();

  if (!registry || ordered.length === 0) {
    for (const [key] of ordered) admittedKeys.add(key);
    return { result: await work(admittedKeys), errorsByKey };
  }

  const step = async (index: number): Promise<TResult> => {
    if (index >= ordered.length) {
      return await work(admittedKeys);
    }
    const [key, ref] = ordered[index]!;
    let entered = false;
    try {
      return await registry.withThreadLifecycleMutation(ref, async () => {
        entered = true;
        admittedKeys.add(key);
        return await step(index + 1);
      });
    } catch (error) {
      if (entered) throw error;
      errorsByKey.set(key, error instanceof Error ? error : new Error(String(error)));
      return await step(index + 1);
    }
  };

  return { result: await step(0), errorsByKey };
}
