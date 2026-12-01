/** An App Server notification may arrive before the response that identifies
 * its login. Replay the matching completion when the response arrives. */
export class CodexMcpLoginAttempt {
  private started = false;
  private loginId?: string;
  private readonly early = new Map<string | undefined, () => void>();

  bind(loginId: string | undefined): void {
    this.started = true;
    this.loginId = loginId;
    const complete = this.early.get(loginId);
    this.early.clear();
    complete?.();
  }

  onCompletion(loginId: string | undefined, complete: () => void): void {
    if (!this.started) this.early.set(loginId, complete);
    else if (this.loginId === loginId) complete();
  }
}
