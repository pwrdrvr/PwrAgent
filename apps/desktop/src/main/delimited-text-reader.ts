/**
 * For already decoded streams. Search each chunk once and join only when the
 * record ends. The limit excludes the delimiter. A null record is terminal
 * overflow, after any complete records earlier in the same read.
 */
export class DelimitedTextReader {
  private parts: string[] = [];
  private size = 0;

  constructor(
    private readonly delimiter: "\n" | "\0",
    private readonly limit = Infinity,
    private readonly measure: (text: string) => number = text => text.length,
  ) {}

  *push(chunk: string): Generator<string | null> {
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(this.delimiter, start);
      const part = end < 0 ? chunk.slice(start) : chunk.slice(start, end);
      this.size += this.measure(part);
      if (this.size > this.limit) {
        this.parts = [];
        yield null;
        return;
      }
      if (end < 0) {
        this.parts.push(part);
        return;
      }
      const record = this.parts.length ? this.parts.join("") + part : part;
      this.parts = [];
      this.size = 0;
      start = end + 1;
      yield record;
    }
  }
}
