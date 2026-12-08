import { CodexMcpLoginAttempt } from "@pwragent/shared/codex-mcp-login-attempt";
import type { SignInThreadMcpServerRequest } from "@pwragent/shared/contracts/agent";
import { isSafeExternalOpenUrl } from "../external-url-policy";
import type { BackendClient } from "./backend-registry-types";

// Coalesce clicks on the same registration until its continuation can reload.
const active = new WeakMap<BackendClient, Set<string>>();

export async function signInCodexThreadServer(
  client: BackendClient,
  { threadId, name, environmentId }: SignInThreadMcpServerRequest,
  open: (url: string) => Promise<void>,
): Promise<void> {
  const login = client.startMcpServerOAuthLogin?.bind(client);
  if (!login || !client.reloadMcpConfig || !client.listMcpServers) {
    throw new Error("This Codex version cannot sign in to MCP servers.");
  }
  const servers = await client.listMcpServers({ threadId, detail: "toolsAndAuthOnly" });
  const candidates = servers.filter((server) => server.name === name);
  if (environmentId === undefined || (environmentId === null && candidates.length !== 1)
    || !candidates.some((server) => server.environmentId === environmentId && server.authStatus === "notLoggedIn")) {
    throw new Error("Refresh this thread’s MCP inventory before signing in.");
  }
  const names = active.get(client) ?? new Set<string>();
  const target = JSON.stringify([threadId, environmentId, name]);
  if (names.has(target)) throw new Error("Sign-in is already in progress.");
  active.set(client, names);
  names.add(target);
  const completion = Promise.withResolvers<void>();
  // A notification can precede the RPC response. Bind it to the provider's
  // attempt id once that response arrives, before trusting either outcome.
  const providerAttempt = new CodexMcpLoginAttempt();
  const unsubscribe = client.onNotification((notice) => {
    if (notice.method !== "mcpServer/oauthLogin/completed" || notice.params.name !== name
      || notice.params.threadId !== threadId || typeof notice.params.loginId !== "string") return;
    providerAttempt.onCompletion(notice.params.loginId, () => {
      if (notice.params.success === true) completion.resolve();
      else completion.reject(new Error("Codex sign-in did not complete."));
    });
  });
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error("Codex sign-in timed out.")), 120_000);
  let current = true;
  try {
    const launch = async () => {
      const { authorizationUrl, loginId } = await login({ name, threadId, environmentId });
      if (!loginId) throw new Error("This Codex version cannot confirm a thread-scoped login. Use Settings → Plugins & MCPs.");
      providerAttempt.bind(loginId);
      if (!current) return;
      if (!/^https?:\/\//i.test(authorizationUrl) || !isSafeExternalOpenUrl(authorizationUrl)) {
        throw new Error("Codex returned an unsupported browser sign-in URL.");
      }
      await open(authorizationUrl);
    };
    await Promise.race([Promise.all([completion.promise, launch()]), timeout.promise]);
    await client.reloadMcpConfig();
  } finally {
    current = false;
    clearTimeout(timer);
    unsubscribe();
    names.delete(target);
  }
}
