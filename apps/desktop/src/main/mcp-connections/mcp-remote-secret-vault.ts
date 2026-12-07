import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";

/**
 * Secret HTTP header values and pre-registered OAuth client secrets for remote
 * HTTP MCP connections.
 *
 * Stored as one encrypted blob in the profile's secret store, separate from
 * OAuth tokens (`mcpConnectionCredentials`) and stdio env secrets
 * (`mcpStdioConnectionSecrets`). Values leave the main process only on
 * outbound HTTPS requests to the configured origin (or pinned OAuth token
 * endpoint) and never reach agents, windows, logs, or federation peers.
 */
export type McpRemoteConnectionSecrets = {
  headers?: Record<string, string>;
  oauthClientSecret?: string;
};

type RemoteSecretEnvelope = {
  version: 1;
  connections: Record<string, McpRemoteConnectionSecrets>;
};

export type McpRemoteSecretSettings = Pick<
  ReturnType<typeof getDesktopSettingsService>,
  | "resolveMcpRemoteConnectionSecrets"
  | "saveMcpRemoteConnectionSecrets"
  | "clearMcpRemoteConnectionSecrets"
>;

export class McpRemoteSecretVault {
  private resolvedSettings?: McpRemoteSecretSettings;
  private writeQueue: Promise<void> = Promise.resolve();
  private cachedEnvelope?: RemoteSecretEnvelope;
  private readInFlight?: Promise<RemoteSecretEnvelope>;

  constructor(private readonly options: { settings?: McpRemoteSecretSettings } = {}) {}

  private get settings(): McpRemoteSecretSettings {
    this.resolvedSettings ??= this.options.settings ?? getDesktopSettingsService();
    return this.resolvedSettings;
  }

  /** Stored secret headers and OAuth client secret for one connection. */
  async read(connectionId: string): Promise<McpRemoteConnectionSecrets> {
    const connections = (await this.readCachedEnvelope()).connections;
    if (!Object.hasOwn(connections, connectionId)) {
      return { headers: dictionary<string>() };
    }
    const entry = connections[connectionId]!;
    return {
      headers: Object.assign(dictionary<string>(), entry.headers ?? {}),
      ...(entry.oauthClientSecret !== undefined ? { oauthClientSecret: entry.oauthClientSecret } : {}),
    };
  }

  /**
   * Replace one connection's remote secrets. An empty entry deletes the slot.
   * Every write is read back to ensure secret storage durably persisted it.
   */
  async write(connectionId: string, value: McpRemoteConnectionSecrets): Promise<void> {
    const normalized = normalizeSecretEntry(value);
    await this.enqueue(async () => {
      try {
        const envelope = await this.readEnvelopeFromStore();
        if (isEmptySecretEntry(normalized)) {
          if (!Object.hasOwn(envelope.connections, connectionId)) {
            this.cachedEnvelope = envelope;
            return;
          }
          delete envelope.connections[connectionId];
        } else {
          envelope.connections[connectionId] = normalized;
        }
        await this.persist(envelope);
        const afterEnvelope = await this.readEnvelopeFromStore();
        const after = afterEnvelope.connections;
        const saved = Object.hasOwn(after, connectionId) ? after[connectionId]! : {};
        if (canonicalSecretJson(saved) !== canonicalSecretJson(normalized)) {
          throw new Error(
            "PwrAgent could not save this server's secrets. Encrypted storage may be unavailable.",
          );
        }
        this.cachedEnvelope = afterEnvelope;
      } catch (error) {
        this.cachedEnvelope = undefined;
        throw error;
      }
    });
  }

  async delete(connectionId: string): Promise<void> {
    await this.write(connectionId, {});
  }

  private async enqueue(operation: () => Promise<void>): Promise<void> {
    const run = this.writeQueue.then(operation, operation);
    this.writeQueue = run.catch(() => undefined);
    await run;
  }

  private async readCachedEnvelope(): Promise<RemoteSecretEnvelope> {
    if (this.cachedEnvelope) return this.cachedEnvelope;
    if (!this.readInFlight) {
      this.readInFlight = this.readEnvelopeFromStore()
        .then((envelope) => {
          this.cachedEnvelope = envelope;
          return envelope;
        })
        .finally(() => {
          this.readInFlight = undefined;
        });
    }
    return await this.readInFlight;
  }

  private async readEnvelopeFromStore(): Promise<RemoteSecretEnvelope> {
    const raw = await this.settings.resolveMcpRemoteConnectionSecrets();
    if (!raw) return { version: 1, connections: dictionary() };
    try {
      const parsed = JSON.parse(raw) as Partial<RemoteSecretEnvelope>;
      if (parsed.version !== 1 || !parsed.connections || typeof parsed.connections !== "object") {
        throw new Error("invalid envelope");
      }
      const connections = dictionary<McpRemoteConnectionSecrets>();
      for (const [id, entry] of Object.entries(parsed.connections)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const normalized = normalizeSecretEntry(entry as McpRemoteConnectionSecrets);
        if (!isEmptySecretEntry(normalized)) {
          connections[id] = normalized;
        }
      }
      return { version: 1, connections };
    } catch (cause) {
      throw new Error("The encrypted store of remote MCP server secrets is unreadable.", { cause });
    }
  }

  private async persist(envelope: RemoteSecretEnvelope): Promise<void> {
    if (Object.keys(envelope.connections).length === 0) {
      await this.settings.clearMcpRemoteConnectionSecrets();
      return;
    }
    await this.settings.saveMcpRemoteConnectionSecrets(JSON.stringify(envelope));
  }
}

function dictionary<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function normalizeSecretEntry(entry: McpRemoteConnectionSecrets): McpRemoteConnectionSecrets {
  const headers = dictionary<string>();
  if (entry.headers && typeof entry.headers === "object" && !Array.isArray(entry.headers)) {
    for (const [name, value] of Object.entries(entry.headers)) {
      if (typeof value === "string" && value.length > 0) {
        headers[name] = value;
      }
    }
  }
  const hasHeaders = Object.keys(headers).length > 0;
  const oauthClientSecret = typeof entry.oauthClientSecret === "string" && entry.oauthClientSecret.length > 0
    ? entry.oauthClientSecret
    : undefined;
  return {
    ...(hasHeaders ? { headers } : {}),
    ...(oauthClientSecret !== undefined ? { oauthClientSecret } : {}),
  };
}

function isEmptySecretEntry(entry: McpRemoteConnectionSecrets): boolean {
  return !entry.oauthClientSecret && (!entry.headers || Object.keys(entry.headers).length === 0);
}

function canonicalSecretJson(entry: McpRemoteConnectionSecrets): string {
  const headers = Object.entries(entry.headers ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify({
    headers,
    oauthClientSecret: entry.oauthClientSecret ?? null,
  });
}
