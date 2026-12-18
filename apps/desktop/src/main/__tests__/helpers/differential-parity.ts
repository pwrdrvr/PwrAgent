import { shapeOf, type Shape } from "./owner-conformance";

function describeShape(shape: Shape): string {
  if (typeof shape === "string") return shape;
  return Array.isArray(shape) ? "array" : "object";
}

/**
 * Generalized structural diff modeled on `owner-conformance`'s `diffShapes`,
 * parameterized by axis labels (`local`/`federated`, `live`/`hydrated`, etc.)
 * so any two code paths can share one comparator.
 */
export function diffLabeledShapes(
  leftLabel: string,
  rightLabel: string,
  left: Shape,
  right: Shape,
  path = "$",
): string[] {
  if (Array.isArray(left) && Array.isArray(right)) {
    if (!left.length && !right.length) return [];
    if (!left.length || !right.length) {
      return [
        `${path}: ${leftLabel} ${left.length ? "array" : "empty array"}, ${rightLabel} ${right.length ? "array" : "empty array"}`,
      ];
    }
    return diffLabeledShapes(leftLabel, rightLabel, left[0]!, right[0]!, `${path}[]`);
  }
  const isObject = (shape: Shape) => typeof shape === "object" && !Array.isArray(shape);
  if (isObject(left) && isObject(right)) {
    const leftRecord = left as { [key: string]: Shape };
    const rightRecord = right as { [key: string]: Shape };
    const differences: string[] = [];
    for (const key of [...new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)])].sort()) {
      const child = `${path}.${key}`;
      if (!(key in rightRecord)) {
        differences.push(`${child}: ${leftLabel} ${describeShape(leftRecord[key]!)}, ${rightLabel} missing`);
      } else if (!(key in leftRecord)) {
        differences.push(`${child}: ${leftLabel} missing, ${rightLabel} ${describeShape(rightRecord[key]!)}`);
      } else {
        differences.push(...diffLabeledShapes(leftLabel, rightLabel, leftRecord[key]!, rightRecord[key]!, child));
      }
    }
    return differences;
  }
  const a = describeShape(left);
  const b = describeShape(right);
  return a === b ? [] : [`${path}: ${leftLabel} ${a}, ${rightLabel} ${b}`];
}

export type ParityRecord = {
  /** Structured output whose shape both paths must agree on. */
  payload: unknown;
  /** Exact semantic invariants (counts, flags, alt text, transport validity, etc.). */
  values: Record<string, unknown>;
};

const formatValue = (value: unknown) => (value === undefined ? "missing" : JSON.stringify(value));

export function compareParityRecords(params: {
  scenario: string;
  leftLabel: string;
  rightLabel: string;
  left: ParityRecord;
  right: ParityRecord;
}): string[] {
  const { scenario, leftLabel, rightLabel, left, right } = params;
  const differences: string[] = [];
  for (const line of diffLabeledShapes(
    leftLabel,
    rightLabel,
    shapeOf(left.payload),
    shapeOf(right.payload),
  )) {
    differences.push(`[${scenario}] shape ${line}`);
  }
  for (const key of [...new Set([...Object.keys(left.values), ...Object.keys(right.values)])].sort()) {
    const a = formatValue(left.values[key]);
    const b = formatValue(right.values[key]);
    if (a !== b) {
      differences.push(`[${scenario}] value ${key}: ${leftLabel} ${a}, ${rightLabel} ${b}`);
    }
  }
  return differences;
}

export type ParityBaseline = {
  /** Known differences to burn down. Must only shrink unless explicitly updated. */
  differences: string[];
};

export function describeParityBaselineChange(
  title: string,
  baseline: ParityBaseline,
  measured: ParityBaseline,
  updateHint: string,
): string | undefined {
  const lines: string[] = [];
  for (const line of measured.differences.filter((entry) => !baseline.differences.includes(entry))) {
    lines.push(`  new difference: ${line}`);
  }
  for (const line of baseline.differences.filter((entry) => !measured.differences.includes(entry))) {
    lines.push(`  fixed difference: ${line}`);
  }
  if (!lines.length) return undefined;
  return [
    `${title} changed relative to the recorded parity baseline.`,
    ...lines,
    `Fix new drift or update the baseline with: ${updateHint}`,
  ].join("\n");
}
