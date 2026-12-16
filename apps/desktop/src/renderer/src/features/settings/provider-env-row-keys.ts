/**
 * React keys for the environment editor's rows. They live outside the saved
 * JSON so dirty tracking compares only what is saved. Two promises:
 * - every rendered row has its own key, whatever the stored list says after
 *   a discard or a save from another window changed the row count;
 * - adding or removing rows never changes the key of a row that stays.
 */

/** The key each of `length` rows renders with: its stored key, else one from its position, never a repeat. */
export function displayRowKeys(stored: readonly string[], length: number): string[] {
  const used = new Set<string>();
  const keys: string[] = [];
  for (let index = 0; index < length; index++) {
    let key = stored[index] ?? `row-${index}`;
    for (let suffix = 1; used.has(key); suffix++) key = `row-${index}-${suffix}`;
    used.add(key);
    keys.push(key);
  }
  return keys;
}

/** The stored keys after `count` rows are appended, given the keys rows render with now. */
export function appendRowKeys(current: readonly string[], count: number, allocate: () => string): string[] {
  const keys = [...current];
  for (let added = 0; added < count; added++) keys.push(allocate());
  return keys;
}

/** The stored keys after the row at `index` is removed. */
export function removeRowKey(current: readonly string[], index: number): string[] {
  return current.filter((_, position) => position !== index);
}
