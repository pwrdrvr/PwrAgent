import type { SignInThreadMcpServerRequest } from "@pwragent/shared/contracts/agent";
import { isSafeExternalOpenUrl } from "../external-url-policy";
import type { BackendClient } from "./backend-registry-types";

// Codex reports completion by server name on the client that started login.
const active = new WeakMap<BackendClient, Set<string>>();

export async function signInCodexThreadServer(
  client: BackendClient,
  { threadId, name }: SignInThreadMcpServerRequest,
  open: (url: string) => Promise<void>,
): Promise<void> {
  const login = client.startMcpServerOAuthLogin?.bind(client);
  if (!login || !client.reloadMcpConfig || !client.listMcpServers) {
    throw new Error("This Codex version cannot sign in to MCP servers.");
  }
  const servers = await client.listMcpServers({ threadId, detail: "toolsAndAuthOnly" });
  if (!servers.some((server) => server.name === name && server.authStatus === "notLoggedIn")) {
    throw new Error("Refresh this thread’s MCP inventory before signing in.");
  }
  const names = active.get(client) ?? new Set<string>();
  if (names.has(name)) throw new Error("Sign-in is already in progress.");
  active.set(client, names);
  names.add(name);
  const completion = Promise.withResolvers<void>();
  const unsubscribe = client.onNotification((notice) => {
    if (notice.method !== "mcpServer/oauthLogin/completed" || (notice.params.name ?? notice.params.serverName) !== name) return;
    if (notice.params.success === true) completion.resolve();
    else completion.reject(new Error("Codex sign-in did not complete."));
  });
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error("Codex sign-in timed out.")), 120_000);
  let current = true;
  try {
    const launch = async () => {
      const { authorizationUrl } = await login({ name });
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
    names.delete(name);
  }
}
