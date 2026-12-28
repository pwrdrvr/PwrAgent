import os from "node:os";

export type PhaseTimings = {
  time<T>(label: string, work: () => Promise<T>): Promise<T>;
  report(): string;
};

export type HostCpu = { busy: number; total: number };

function hostCpu(): HostCpu {
  let busy = 0;
  let total = 0;
  for (const { times } of os.cpus()) {
    const active = times.user + times.nice + times.sys + times.irq;
    busy += active;
    total += active + times.idle;
  }
  return { busy, total };
}

/**
 * Records how long each named phase of a long test takes. A phase that has not
 * settled is reported as running, so a timeout names what it was waiting for.
 * Host CPU use tells a starved phase (near 100%) from one that waited on a
 * timer, a retry or the network. A disk wait can look busy on Linux, because
 * Node leaves I/O wait out of the times this divides by.
 */
export function createPhaseTimings(
  now: () => number = () => performance.now(),
  cpu: () => HostCpu = hostCpu,
): PhaseTimings {
  type Sample = { at: number; cpu: HostCpu };
  const sample = (): Sample => ({ at: now(), cpu: cpu() });
  const phases: Array<{ label: string; start: Sample; end?: Sample; failed?: true }> = [];
  return {
    async time(label, work) {
      const phase: (typeof phases)[number] = { label, start: sample() };
      phases.push(phase);
      try {
        return await work();
      } catch (error) {
        phase.failed = true;
        throw error;
      } finally {
        phase.end = sample();
      }
    },
    report() {
      const current = sample();
      return [
        "| Phase | State | ms | Host CPU busy |", "| --- | --- | ---: | ---: |",
        ...phases.map(({ label, start, end = current, failed }) => {
          const total = end.cpu.total - start.cpu.total;
          const busy = total > 0 ? `${Math.round(100 * (end.cpu.busy - start.cpu.busy) / total)}%` : "–";
          const state = end === current ? "running" : failed ? "failed" : "done";
          return `| ${label} | ${state} | ${Math.round(end.at - start.at)} | ${busy} |`;
        }),
      ].join("\n");
    },
  };
}
