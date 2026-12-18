/** Keep a plain-text layout sample small while preserving indentation and newlines. */
export function questionnairePreview(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const limit = 4096;
  const prefix = value.slice(0, limit);
  if (!prefix.trim()) return undefined;
  if (value.length <= limit) return prefix;
  // Leave a surrogate pair intact when the last displayed character is an emoji.
  const end = /[\uD800-\uDBFF]/u.test(prefix.charAt(limit - 2)) ? limit - 2 : limit - 1;
  return prefix.slice(0, end) + "…";
}
