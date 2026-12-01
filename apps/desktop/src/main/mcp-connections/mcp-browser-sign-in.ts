import { waitForMcp } from "./mcp-discovery";

const SILENT_WAIT_MS = 12_000;
const RETRY_COOLDOWN_MS = 5 * 60_000;

/** One instance per OAuth coordinator. The callback stays live for the operator
 * after the turn stops waiting. Late callers share the original deadline. */
export class McpBrowserSignIn {
  private pending?: Promise<void>;
  private retryAt = 0;

  constructor(private readonly now = Date.now, private readonly deadline = () => AbortSignal.timeout(SILENT_WAIT_MS)) {}

  async recover(start: (silentWindow: AbortSignal) => Promise<unknown>, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.pending) {
      if (this.now() < this.retryAt) throw new Error("Ask the operator to authorize this MCP server in Settings → Plugins, then retry.");
      const deadline = this.deadline();
      const attempt = Promise.resolve().then(async () => { await start(deadline); });
      const waiting = waitForMcp(attempt, deadline).catch(() => {
        throw new Error("Ask the operator to finish browser sign-in or choose Authorize in Settings → Plugins, then retry.");
      });
      this.pending = waiting;
      const finish = (): void => {
        this.retryAt = this.now() + RETRY_COOLDOWN_MS;
        this.pending = undefined;
      };
      void attempt.then(finish, finish);
    }
    if (signal) await waitForMcp(this.pending, signal);
    else await this.pending;
  }
}
