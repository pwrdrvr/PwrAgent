export type ShutdownPhase = {
  name: string;
  timeoutMs: number;
  run: () => Promise<void> | void;
};

export type ShutdownBarrierLogger = {
  info(message: string, detail?: Record<string, unknown>): void;
  warn(message: string, detail?: Record<string, unknown>): void;
};

export type ShutdownPhaseOutcome = {
  name: string;
  outcome: "completed" | "failed" | "timed-out" | "skipped";
  durationMs: number;
  error?: string;
};

export type ShutdownSummary = {
  source: string;
  durationMs: number;
  outcomes: ShutdownPhaseOutcome[];
};

export type ShutdownBarrierObserver = {
  phaseStarted?(phase: string): void;
  phaseFinished?(outcome: ShutdownPhaseOutcome): void;
};

export function createShutdownBarrier(options: {
  phases: (ShutdownPhase | ShutdownPhase[])[];
  globalTimeoutMs: number;
  logger: ShutdownBarrierLogger;
  now?: () => number;
  observer?: ShutdownBarrierObserver;
}): (source: string, remainingMs?: number) => Promise<ShutdownSummary> {
  let shutdownPromise: Promise<ShutdownSummary> | undefined;
  return (source, remainingMs = options.globalTimeoutMs) => {
    shutdownPromise ??= runShutdownPhases({
      ...options,
      source,
      globalTimeoutMs: Math.max(0, Math.min(options.globalTimeoutMs, remainingMs)),
      logger: {
        info: (...args) => {
          try {
            options.logger.info(...args);
          } catch {
            // Logging must not block shutdown.
          }
        },
        warn: (...args) => {
          try {
            options.logger.warn(...args);
          } catch {
            // Logging must not block shutdown.
          }
        },
      },
    });
    return shutdownPromise;
  };
}

async function runShutdownPhases(options: {
  phases: (ShutdownPhase | ShutdownPhase[])[];
  globalTimeoutMs: number;
  logger: ShutdownBarrierLogger;
  now?: () => number;
  observer?: ShutdownBarrierObserver;
  source: string;
}): Promise<ShutdownSummary> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + options.globalTimeoutMs;
  const outcomes: ShutdownPhaseOutcome[] = [];
  options.logger.info("shutdown barrier started", {
    source: options.source,
    globalTimeoutMs: options.globalTimeoutMs,
  });

  async function runOne(phase: ShutdownPhase): Promise<ShutdownPhaseOutcome> {
    const remainingMs = Math.max(0, deadline - now());
    if (remainingMs === 0) {
      const outcome: ShutdownPhaseOutcome = {
        name: phase.name,
        outcome: "skipped",
        durationMs: 0,
      };
      options.observer?.phaseFinished?.(outcome);
      options.logger.warn("shutdown phase skipped after global deadline", {
        source: options.source,
        phase: phase.name,
      });
      return outcome;
    }

    const phaseStartedAt = now();
    const timeoutMs = Math.min(phase.timeoutMs, remainingMs);
    options.observer?.phaseStarted?.(phase.name);
    const result = await runPhase(phase.run, timeoutMs);
    const outcome: ShutdownPhaseOutcome = {
      name: phase.name,
      outcome: result.outcome,
      durationMs: Math.max(0, now() - phaseStartedAt),
      ...(result.error ? { error: result.error } : {}),
    };
    options.observer?.phaseFinished?.(outcome);
    const detail = {
      source: options.source,
      phase: phase.name,
      timeoutMs,
      durationMs: outcome.durationMs,
      ...(outcome.error ? { error: outcome.error } : {}),
    };
    if (outcome.outcome === "completed") {
      options.logger.info("shutdown phase completed", detail);
    } else {
      options.logger.warn(`shutdown phase ${outcome.outcome}`, detail);
    }
    return outcome;
  }

  for (const stage of options.phases) {
    if (Array.isArray(stage)) {
      outcomes.push(...await Promise.all(stage.map(runOne)));
    } else {
      outcomes.push(await runOne(stage));
    }
  }

  const summary = {
    source: options.source,
    durationMs: Math.max(0, now() - startedAt),
    outcomes,
  };
  options.logger.info("shutdown barrier completed", summary);
  return summary;
}

async function runPhase(
  run: () => Promise<void> | void,
  timeoutMs: number,
): Promise<{
  outcome: "completed" | "failed" | "timed-out";
  error?: string;
}> {
  let timer: NodeJS.Timeout | undefined;
  const operation = Promise.resolve()
    .then(run)
    .then(
      () => ({ outcome: "completed" as const }),
      (error: unknown) => ({
        outcome: "failed" as const,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  const outcome = await Promise.race([
    operation,
    new Promise<{ outcome: "timed-out" }>((resolve) => {
      // Keep the deadline referenced even after the last window closes.
      timer = setTimeout(() => resolve({ outcome: "timed-out" }), timeoutMs);
    }),
  ]);
  if (timer) {
    clearTimeout(timer);
  }
  return outcome;
}
