import type { ManagedRuntimeProgress } from "../../../../shared/managed-runtime-progress";
import {
  managedRuntimeProgressCopy,
  managedRuntimeStatusLines,
} from "../settings/managed-runtime-progress-copy";
import type { UpdateItemStrip } from "./updates-store";

// The Updates tray's strips, as pure functions. A strip in Settings sits under
// its product's heading and can say "Downloading". One in the tray sits among
// other products, so its eyebrow names the product and the step rail says how
// far the work is.

export const THREADS_KEEP_VERSION = "New threads use it. Running threads keep their version.";

function managedLines(
  runtime: ManagedRuntimeProgress["runtime"],
  settledLine: string,
): string[] {
  return [...managedRuntimeStatusLines(runtime), settledLine];
}

/** A managed download, from the click until the install's reply. */
export function managedRunningStrip(params: {
  product: string;
  progress: ManagedRuntimeProgress;
  /** Named until the download reports its own tag. */
  version?: string;
  /** The line the result shows, reserved so the row keeps one height. */
  settledLine: string;
}): UpdateItemStrip {
  const { product, progress } = params;
  const copy = managedRuntimeProgressCopy(progress, false);
  const eyebrow = `Updating ${product}`;
  return {
    tone: "busy",
    eyebrow: copy.percent === undefined ? eyebrow : `${eyebrow} · ${copy.percent}%`,
    tag: copy.tag ?? params.version,
    line: copy.message ?? copy.meter,
    lineIsMeter: copy.message === undefined && copy.meter !== undefined,
    reservedLines: managedLines(progress.runtime, params.settledLine),
    steps: copy.steps?.map((step) => ({ key: step.phase, label: step.label, state: step.state })),
    track: {
      percent: copy.percent,
      full: copy.full,
      label: copy.percent === undefined ? eyebrow : `Download ${copy.percent}%`,
    },
  };
}

export function managedUpdatedStrip(params: {
  product: string;
  runtime: ManagedRuntimeProgress["runtime"];
  version?: string;
  settledLine: string;
}): UpdateItemStrip {
  const copy = managedRuntimeProgressCopy(
    { runtime: params.runtime, phase: "ready", updatedAt: 0 },
    false,
  );
  return {
    ...updatedStrip({ ...params, line: params.settledLine }),
    reservedLines: managedLines(params.runtime, params.settledLine),
    steps: copy.steps?.map((step) => ({ key: step.phase, label: step.label, state: step.state })),
  };
}

export function updatedStrip(params: {
  product: string;
  version?: string;
  line: string;
}): UpdateItemStrip {
  const eyebrow = `${params.product} updated`;
  return {
    tone: "ok",
    eyebrow,
    tag: params.version,
    line: params.line,
    reservedLines: [],
    track: { full: true, label: eyebrow },
  };
}

export function failedStrip(params: {
  product: string;
  version?: string;
  line: string;
}): UpdateItemStrip {
  return {
    tone: "error",
    eyebrow: `${params.product} update failed`,
    tag: params.version,
    line: params.line,
    reservedLines: [],
  };
}
