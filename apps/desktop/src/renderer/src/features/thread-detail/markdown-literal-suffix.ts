type TextValue = { value?: string };
export const literalSuffixes = new WeakMap<TextValue, { value: string; length: number }>();

// Call at the operation that slices or replaces a text value. The caller
// knows how many trailing input units it copied verbatim to the output.
export function carryLiteralSuffix(from: TextValue, to: TextValue, value: string, length: number) {
  const suffix = literalSuffixes.get(from);
  if (suffix && suffix.value === from.value) {
    literalSuffixes.set(to, { value, length: Math.min(length, suffix.length) });
  }
}
