// A batch shares one dispatch boundary. Surface callback errors after every
// recipient or original record has had its turn, in registration/record order.
export function deliverToAll<T>(items: Iterable<T>, deliver: (item: T) => void): void {
  let errors: unknown[] | undefined;
  for (const item of items) {
    try {
      deliver(item);
    } catch (error) {
      (errors ??= []).push(error);
    }
  }
  if (errors?.length === 1) throw errors[0];
  if (errors) throw new AggregateError(errors, "Multiple event callbacks failed");
}
