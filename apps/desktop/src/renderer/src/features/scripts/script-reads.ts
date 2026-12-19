// A read belongs to one selection, including the owner, pin and dialog lifetime.
export class ScriptReads {
  private ticket = 0;

  cancel() {
    ++this.ticket;
  }

  async load<T>(read: () => Promise<T>, accept: (result: T) => void) {
    const current = ++this.ticket;
    const result = await read();
    if (current === this.ticket) accept(result);
  }
}
