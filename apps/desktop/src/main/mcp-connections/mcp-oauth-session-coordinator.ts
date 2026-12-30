import { randomBytes } from "node:crypto";
import { McpDiscovery, mcpDiscoveryContext, mcpRequestSignalContext, waitForMcp } from "./mcp-discovery";
import { MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS } from "./mcp-connection-timeouts";
import { mcpClientAuth } from "./mcp-sdk";
import type {
  auth,
  OAuthClientProvider,
  OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpConnectionRuntimeState } from "@pwragent/shared/contracts/mcp-connections";
import {
  McpCredentialVault,
  type McpOAuthCredential,
} from "./mcp-credential-vault";
import {
  applyProviderAuthorizationParams,
  isConfiguredIssuerAllowed,
  isTokenEndpointTrusted,
} from "./mcp-oauth-client-policy";

export type McpConfiguredOAuthClient = {
  clientId: string;
  clientSecret?: string;
  issuer?: string;
  tokenEndpoint?: string;
};

export class McpReauthorizationRequiredError extends Error {
  constructor(message = "This MCP connection needs to be reauthorized.") {
    super(message);
    this.name = "McpReauthorizationRequiredError";
  }
}

export type McpOAuthSessionCoordinatorOptions = {
  connectionId: string;
  serverUrl: URL;
  scope?: string;
  oauthClient?: McpConfiguredOAuthClient;
  vault?: McpCredentialVault;
  fetchFn?: FetchLike;
  authFn?: typeof auth;
  discardRejectedCredentials?: boolean;
  onCredentialRejected?: () => Promise<void>;
  onStateChange?: (
    state: McpConnectionRuntimeState,
    detail?: string,
  ) => void;
};

type TokenSnapshot = {
  accessToken: string;
  generation: number;
};

export class McpOAuthSessionCoordinator {
  private readonly connectionId: string;
  private readonly serverUrl: URL;
  private readonly scope?: string;
  private readonly oauthClient?: McpConfiguredOAuthClient;
  private readonly vault: McpCredentialVault;
  private readonly fetchFn: FetchLike;
  private readonly authFn: typeof auth;
  private readonly discardRejectedCredentials: boolean;
  private readonly onCredentialRejected?: () => Promise<void>;
  private readonly onStateChange?: McpOAuthSessionCoordinatorOptions["onStateChange"];
  private credential?: McpOAuthCredential;
  /**
   * Rotated refresh grant held in memory when a vault write transiently fails
   * after the upstream issuer has already retired the old refresh token.
   * Flushed best-effort on subsequent reads so a transient keychain error
   * never forces a sign-out.
   */
  private unsavedCredential?: { credential: McpOAuthCredential; epoch: number };
  private loaded = false;
  private generation = 0;
  /**
   * Bumped only when a credential is deliberately dropped.
   *
   * `generation` moves for every commit, load, and recovery, so it cannot
   * tell a routine token write apart from one that arrives after the
   * operator revoked. This counter moves only on `disconnect()` — which the
   * remove path also runs — and every commit carries the epoch its session
   * started under.
   */
  private revocationEpoch = 0;
  private loadPromise?: Promise<void>;
  private refreshAttempt = 0;
  private refreshStart?: { promise: Promise<void>; controller: AbortController; waiters: number };
  private authorizationAttempt = 0;
  /**
   * The attempt currently inside `authorize`, or 0 when none is.
   *
   * `abandonAuthorization` restores the state an attempt overwrote, so it must
   * be able to tell "an attempt is running" from "one finished a while ago".
   * Keyed on the attempt number rather than a bare boolean because a
   * superseded attempt's `finally` runs after its replacement has already
   * started, and must not clear the replacement's claim.
   */
  private liveAuthorizationAttempt = 0;
  private stateBeforeAuthorization?: McpConnectionRuntimeState;
  private detailBeforeAuthorization?: string;
  private connectingStateVersion = 0;
  private credentialGenerationBeforeAuthorization = 0;
  private runtimeState: McpConnectionRuntimeState = "disconnected";
  private runtimeDetail?: string;
  private stateVersion = 0;

  constructor(options: McpOAuthSessionCoordinatorOptions) {
    this.connectionId = options.connectionId;
    this.serverUrl = options.serverUrl;
    this.scope = options.scope;
    this.oauthClient = options.oauthClient;
    this.vault = options.vault ?? new McpCredentialVault();
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.authFn = options.authFn
      ?? (async (...args: Parameters<typeof auth>) => await (await mcpClientAuth.load()).auth(...args));
    this.discardRejectedCredentials =
      options.discardRejectedCredentials ?? false;
    this.onCredentialRejected = options.onCredentialRejected;
    this.onStateChange = options.onStateChange;
  }

  get state(): McpConnectionRuntimeState {
    return this.runtimeState;
  }

  /** Local revision only. No credential material leaves the coordinator. */
  get credentialGeneration(): number {
    return this.generation;
  }

  get detail(): string | undefined {
    return this.runtimeDetail;
  }

  async configured(): Promise<boolean> {
    await this.ensureLoaded();
    return Boolean(this.activeCredential()?.tokens?.access_token);
  }

  /**
   * Abandon the in-flight authorization without holding its failure against
   * the connection.
   *
   * Bumping the attempt counter makes the in-flight `isCurrent()` false, so
   * its catch reports the failure to its caller without changing the state.
   * Restore the state overwritten by `connecting` only if no other operation
   * changed it. A token committed during this attempt makes it ready instead.
   *
   * The caller still has to end the flow it is waiting on; this only decides
   * what the abandoned one is allowed to say on its way out.
   */
  abandonAuthorization(): void {
    // The snapshot still holds whatever preceded the last authorization, so
    // acting with no attempt in flight could roll a ready connection back.
    if (this.liveAuthorizationAttempt === 0) return;
    this.authorizationAttempt += 1;
    this.liveAuthorizationAttempt = 0;
    if (this.stateVersion !== this.connectingStateVersion) return;
    if (this.generation !== this.credentialGenerationBeforeAuthorization) {
      this.setState("ready");
    } else {
      this.setState(
        this.stateBeforeAuthorization ?? "disconnected",
        this.detailBeforeAuthorization,
      );
    }
  }

  async authorize(params: {
    redirectUrl: URL;
    assertAllowed?: () => void;
    signal?: AbortSignal;
    state?: string;
    onRedirect: (url: URL) => Promise<void>;
    waitForCode: () => Promise<string>;
  }): Promise<void> {
    await this.ensureLoaded();
    params.assertAllowed?.();
    // What to put back if this attempt is called off rather than finished.
    this.stateBeforeAuthorization = this.runtimeState;
    this.detailBeforeAuthorization = this.runtimeDetail;
    const attempt = ++this.authorizationAttempt;
    this.liveAuthorizationAttempt = attempt;
    const epoch = this.revocationEpoch;
    const isCurrent = () =>
      attempt === this.authorizationAttempt && epoch === this.revocationEpoch;
    const assertCurrent = () => {
      params.assertAllowed?.();
      if (!isCurrent()) {
        throw new Error("This MCP authorization was superseded or disconnected.");
      }
    };
    this.setState("connecting");
    this.connectingStateVersion = this.stateVersion;
    this.credentialGenerationBeforeAuthorization = this.generation;
    const previous = this.activeCredential();
    const redirectChanged =
      previous?.redirectUrl !== undefined
      && previous.redirectUrl !== params.redirectUrl.href;
    const working: McpOAuthCredential = {
      resourceUrl: this.serverUrl.href,
      ...(redirectChanged ? {} : {
        clientInformation: previous?.clientInformation,
      }),
      discoveryState: previous?.discoveryState,
      redirectUrl: params.redirectUrl.href,
    };
    const fetchFn: FetchLike = params.signal
      ? (url, init) => this.fetchFn(url, {
        ...init, signal: init?.signal ? AbortSignal.any([params.signal!, init.signal]) : params.signal,
      })
      : this.fetchFn;
    if (!working.discoveryState) {
      try {
        const { discoverOAuthServerInfo } = await mcpClientAuth.load();
        const discovered = await discoverOAuthServerInfo(this.serverUrl, {
          fetchFn,
        });
        working.discoveryState = discovered;
      } catch (error) {
        const detail = errorMessage(error);
        if (isCurrent()) this.setState("temporarily_unavailable", detail);
        throw new Error(detail, { cause: error });
      }
    }
    if (this.oauthClient) {
      this.assertDiscoveryTrustedForConfiguredClient(working.discoveryState);
    }
    const authorizationScope = this.authorizationScope(working);
    const provider = new CoordinatedOAuthProvider({
      callbackUrl: params.redirectUrl,
      credential: working,
      configuredClient: this.oauthClient,
      authorizationState:
        params.state ?? randomBytes(24).toString("base64url"),
      onDiscoveryState: (state) => {
        if (this.oauthClient) {
          this.assertDiscoveryTrustedForConfiguredClient(state);
        }
      },
      onRedirect: async (url) => {
        assertCurrent();
        await params.onRedirect(url);
      },
      onCommit: async (credential) => {
        assertCurrent();
        await this.commitCredential(credential, epoch);
        assertCurrent();
      },
      retainRefreshToken: false,
    });
    try {
      assertCurrent();
      const initial = await this.authFn(provider, {
        serverUrl: this.serverUrl,
        scope: authorizationScope,
        fetchFn,
      });
      if (initial !== "REDIRECT") {
        throw new Error("The MCP authorization server did not request consent.");
      }
      const authorizationCode = await params.waitForCode();
      assertCurrent();
      const completed = await this.authFn(provider, {
        serverUrl: this.serverUrl,
        authorizationCode,
        scope: authorizationScope,
        fetchFn,
      });
      if (completed !== "AUTHORIZED") {
        throw new Error("The MCP authorization did not complete.");
      }
      assertCurrent();
      this.setState("ready");
    } catch (error) {
      const detail = errorMessage(error);
      // An abandoned browser flow can time out after a newer one succeeded.
      // Its caller still needs the failure, but it no longer owns our state.
      if (isCurrent() && this.stateVersion === this.connectingStateVersion) {
        // A refresh or rejected request may have changed the state while the
        // browser was open. Only this attempt's untouched connecting state
        // can be replaced by its prior state or a newly committed credential.
        if (this.generation !== this.credentialGenerationBeforeAuthorization) {
          this.setState("ready");
        } else if (previous?.tokens?.access_token && this.activeCredential() === previous) {
          this.setState(
            this.stateBeforeAuthorization ?? "ready",
            this.detailBeforeAuthorization,
          );
        } else {
          this.setState("reauthorization_required", detail);
        }
      }
      throw new Error(detail, { cause: error });
    } finally {
      if (this.liveAuthorizationAttempt === attempt) {
        this.liveAuthorizationAttempt = 0;
      }
    }
  }

  async disconnect(): Promise<void> {
    this.unsavedCredential = undefined;
    await this.vault.delete(this.connectionId);
    this.credential = undefined;
    this.loaded = true;
    this.generation += 1;
    this.revocationEpoch += 1;
    this.setState("disconnected");
  }

  authorizedFetch(beforeSend?: (credentialGeneration: number) => void): FetchLike {
    return async (url, init) => {
      // SDK v1 only supplies a session-wide fetch signal. Bind each POST to
      // its caller too, without closing the shared transport or notification GET.
      const discovery = mcpDiscoveryContext.getStore();
      const requestSignal = discovery?.signal ?? mcpRequestSignalContext.getStore();
      if (requestSignal && init?.method === "POST") {
        init = { ...init, signal: AbortSignal.any([requestSignal, ...(init.signal ? [init.signal] : [])]) };
      }
      init?.signal?.throwIfAborted();
      const initial = await this.tokenSnapshot();
      beforeSend?.(initial.generation);
      const response = await this.fetchProtectedResource(
        url,
        init,
        initial.accessToken,
      );
      if (response.status !== 401) return response;
      await response.body?.cancel().catch(() => undefined);
      try {
        await this.refresh(initial.generation, init?.signal ?? undefined);
      } catch (error) {
        if (
          !(error instanceof McpReauthorizationRequiredError)
          || !this.discardRejectedCredentials
        ) {
          throw error;
        }
        if (await this.discardRejectedCredential(initial)) {
          throw error;
        }
        // A newer authorization landed while this request was in flight.
        // Retry with that credential instead of deleting it for the stale
        // token's rejection.
      }
      const refreshed = await this.tokenSnapshot();
      beforeSend?.(refreshed.generation);
      const retried = await this.fetchProtectedResource(
        url,
        init,
        refreshed.accessToken,
      );
      if (retried.status === 401) {
        await retried.body?.cancel().catch(() => undefined);
        const detail = "The refreshed MCP authorization was rejected.";
        this.setState("reauthorization_required", detail);
        if (this.discardRejectedCredentials) {
          await this.discardRejectedCredential(refreshed, detail);
        }
        throw new McpReauthorizationRequiredError(
          "The refreshed MCP authorization was rejected. Reauthorize it in Settings.",
        );
      }
      return retried;
    };
  }

  private async tokenSnapshot(): Promise<TokenSnapshot> {
    await this.ensureLoaded();
    const accessToken = this.activeCredential()?.tokens?.access_token;
    if (!accessToken) {
      this.setState("reauthorization_required");
      throw new McpReauthorizationRequiredError();
    }
    return { accessToken, generation: this.generation };
  }

  private async discardRejectedCredential(
    rejected: TokenSnapshot,
    detail = this.runtimeDetail,
  ): Promise<boolean> {
    await this.ensureLoaded();
    if (
      this.generation !== rejected.generation
      || this.activeCredential()?.tokens?.access_token !== rejected.accessToken
    ) {
      return false;
    }
    this.unsavedCredential = undefined;
    this.credential = undefined;
    this.generation += 1;
    this.revocationEpoch += 1;
    this.setState("reauthorization_required", detail);
    await this.vault.delete(this.connectionId);
    await this.onCredentialRejected?.();
    return true;
  }

  private async refresh(expectedGeneration: number, signal?: AbortSignal): Promise<void> {
    await this.ensureLoaded();
    signal?.throwIfAborted();
    if (this.generation !== expectedGeneration) return;
    let start = this.refreshStart;
    if (!start) {
      const controller = new AbortController();
      const discovery = new McpDiscovery(this.connectionId, Date.now() + MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS, controller.signal, {
        parentDiscoveryId: mcpDiscoveryContext.getStore()?.id, operation: "auth/refresh",
      });
      const entry = { controller, waiters: 0, promise: undefined as unknown as Promise<void> };
      const attempt = ++this.refreshAttempt;
      entry.promise = discovery.phase("auth/refresh", async () => await this.refreshNow(expectedGeneration, discovery, attempt), undefined, true).finally(() => {
        discovery.close();
        if (this.refreshStart === entry) this.refreshStart = undefined;
      });
      start = entry;
      this.refreshStart = entry;
    }
    start.waiters += 1;
    try {
      await waitForMcp(start.promise, signal ?? new AbortController().signal);
    } finally {
      start.waiters -= 1;
      if (start.waiters === 0 && this.refreshStart === start) {
        this.refreshStart = undefined;
        start.controller.abort(new DOMException("All MCP refresh waiters left.", "AbortError"));
        if (this.runtimeState === "refreshing") this.setState(this.credential?.tokens?.access_token ? "ready" : "disconnected");
      }
    }
  }

  private async refreshNow(expectedGeneration: number, discovery: McpDiscovery, attempt: number): Promise<void> {
    if (this.generation !== expectedGeneration) return;
    const current = this.activeCredential();
    if (!current?.tokens?.refresh_token) {
      this.setState("reauthorization_required");
      throw new McpReauthorizationRequiredError(
        "The MCP authorization did not include a refresh token.",
      );
    }
    if (this.oauthClient && current.discoveryState) {
      this.assertDiscoveryTrustedForConfiguredClient(current.discoveryState);
    }
    this.setState("refreshing");
    const epoch = this.revocationEpoch;
    const provider = new CoordinatedOAuthProvider({
      callbackUrl: new URL(
        current.redirectUrl ?? "http://127.0.0.1/oauth/callback",
      ),
      credential: current,
      configuredClient: this.oauthClient,
      authorizationState: randomBytes(24).toString("base64url"),
      onRedirect: async () => {
        throw new McpReauthorizationRequiredError();
      },
      onDiscoveryState: (discovery) => {
        this.assertDiscoveryTrustedForConfiguredClient(discovery);
      },
      onCommit: async (credential) => {
        discovery.remaining();
        await this.commitCredential(credential, epoch, { allowInMemoryFallback: true });
      },
      retainRefreshToken: true,
    });
    try {
      const result = await this.authFn(provider, {
        serverUrl: this.serverUrl,
        scope: this.scope,
        fetchFn: async (url, init) => await this.fetchFn(url, {
          ...init, signal: AbortSignal.any([discovery.signal, ...(init?.signal ? [init.signal] : [])]),
        }),
      });
      if (result !== "AUTHORIZED") {
        throw new McpReauthorizationRequiredError();
      }
      // A revocation that landed mid-refresh already reported "disconnected".
      // Reporting "ready" over it would leave a revoked connection claiming
      // it is usable.
      if (this.revocationEpoch !== epoch) return;
      this.setState("ready");
    } catch (error) {
      if (discovery.signal.aborted) {
        if (this.refreshAttempt === attempt && this.revocationEpoch === epoch && this.runtimeState === "refreshing") {
          this.setState(this.credential?.tokens?.access_token ? "ready" : "disconnected");
        }
        throw error;
      }
      if (isAuthorizationFailure(error)) {
        if (this.revocationEpoch !== epoch) return;
        const durable = await this.vault.read(
          this.connectionId,
          this.serverUrl.href,
        );
        if (
          this.revocationEpoch === epoch
          && durable?.tokens?.access_token
          && durable.tokens.access_token !== current.tokens?.access_token
        ) {
          this.credential = durable;
          this.generation += 1;
          this.setState("ready");
          return;
        }
        this.setState("reauthorization_required", errorMessage(error));
        throw new McpReauthorizationRequiredError(
          "The MCP authorization can no longer be refreshed. Reauthorize it in Settings.",
        );
      }
      this.setState("temporarily_unavailable", errorMessage(error));
      throw new Error(errorMessage(error), { cause: error });
    }
  }

  private async fetchWithToken(
    url: string | URL,
    init: RequestInit | undefined,
    accessToken: string,
  ): Promise<Response> {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${accessToken}`);
    return await this.fetchFn(url, { ...init, headers });
  }

  private async fetchProtectedResource(
    url: string | URL,
    init: RequestInit | undefined,
    accessToken: string,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchWithToken(url, init, accessToken);
    } catch (error) {
      // Closing a Streamable HTTP client aborts its notification GET. A
      // cancelled session or tool request says nothing about server health,
      // and must not overwrite a failure reported by another request either.
      if (init?.signal?.aborted) throw error;
      const detail = errorMessage(error);
      this.setState("temporarily_unavailable", detail);
      throw new Error(detail, { cause: error });
    }
    if (response.status === 429 || response.status >= 500) {
      this.setState(
        "temporarily_unavailable",
        `The MCP server returned HTTP ${response.status}.`,
      );
    } else if (
      response.status < 400
      && this.runtimeState === "temporarily_unavailable"
    ) {
      this.setState("ready");
    }
    return response;
  }

  private activeCredential(): McpOAuthCredential | undefined {
    if (this.unsavedCredential && this.unsavedCredential.epoch === this.revocationEpoch) {
      return this.unsavedCredential.credential;
    }
    return this.credential;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      await this.flushUnsavedCredential();
      return;
    }
    if (!this.loadPromise) {
      this.loadPromise = this.loadNow().finally(() => {
        this.loadPromise = undefined;
      });
    }
    await this.loadPromise;
  }

  private async flushUnsavedCredential(): Promise<void> {
    const pending = this.unsavedCredential;
    if (!pending) return;
    if (pending.epoch !== this.revocationEpoch) {
      this.unsavedCredential = undefined;
      return;
    }
    try {
      await this.vault.write(this.connectionId, pending.credential);
    } catch {
      return;
    }
    if (pending.epoch !== this.revocationEpoch) {
      await this.vault.delete(this.connectionId).catch(() => undefined);
      this.unsavedCredential = undefined;
      return;
    }
    if (this.unsavedCredential === pending) {
      this.unsavedCredential = undefined;
      this.credential = structuredClone(pending.credential);
      this.generation += 1;
      if (this.runtimeState === "temporarily_unavailable" && this.credential.tokens?.access_token) {
        this.setState("ready");
      }
    }
  }

  private async loadNow(): Promise<void> {
    this.credential = await this.vault.read(
      this.connectionId,
      this.serverUrl.href,
    );
    this.loaded = true;
    this.generation += 1;
    this.setState(
      this.credential?.tokens?.access_token ? "ready" : "disconnected",
    );
  }

  private async commitCredential(
    credential: McpOAuthCredential,
    expectedEpoch: number,
    options: { allowInMemoryFallback?: boolean } = {},
  ): Promise<void> {
    if (this.revocationEpoch !== expectedEpoch) return;
    try {
      await this.vault.write(this.connectionId, credential);
    } catch (error) {
      // When a refresh rotated the refresh token, the upstream issuer has
      // already retired the previous one. Keep the rotated grant in memory
      // for best-effort flush once durable storage recovers, while still
      // surfacing the storage error so callers never treat an unpersisted
      // write as durable.
      const previousRefreshToken = this.activeCredential()?.tokens?.refresh_token;
      if (
        options.allowInMemoryFallback
        && this.revocationEpoch === expectedEpoch
        && credential.tokens?.refresh_token
        && credential.tokens.refresh_token !== previousRefreshToken
      ) {
        this.unsavedCredential = {
          credential: structuredClone(credential),
          epoch: expectedEpoch,
        };
        this.generation += 1;
      }
      throw error;
    }
    if (this.revocationEpoch !== expectedEpoch) {
      // The revocation landed while this write was in flight. Undo it: for a
      // removed connection the coordinator is already gone from the map, so
      // the entry would be an orphan nothing can reach — and ids are derived
      // from the server name, so re-adding the same server would reclaim it
      // and boot already authorized on the revoked tokens.
      await this.vault.delete(this.connectionId).catch(() => undefined);
      return;
    }
    this.unsavedCredential = undefined;
    this.credential = structuredClone(credential);
    this.generation += 1;
  }

  private assertDiscoveryTrustedForConfiguredClient(
    discovery: OAuthDiscoveryState | undefined,
  ): void {
    const client = this.oauthClient;
    if (!client) return;
    const hasSecret = Boolean(client.clientSecret);
    const metadata = discovery?.authorizationServerMetadata;
    const issuer = metadata?.issuer ?? discovery?.authorizationServerUrl;
    if (issuer && !isConfiguredIssuerAllowed(this.serverUrl.href, client, issuer, hasSecret)) {
      throw new Error(
        "This server redirects OAuth sign-in to a different origin than its URL. Pin its OAuth issuer in Custom OAuth client settings before sending a client secret.",
      );
    }
    let tokenEndpoint = metadata?.token_endpoint;
    if (!tokenEndpoint && discovery?.authorizationServerUrl) {
      try {
        tokenEndpoint = new URL("/token", discovery.authorizationServerUrl).href;
      } catch {
        tokenEndpoint = undefined;
      }
    }
    if (client.tokenEndpoint && !tokenEndpoint) {
      throw new Error(
        "This server's OAuth discovery did not include a token endpoint matching your pinned OAuth token endpoint.",
      );
    }
    if (
      tokenEndpoint
      && !isTokenEndpointTrusted(client, issuer ?? this.serverUrl.href, tokenEndpoint, hasSecret)
    ) {
      throw new Error(
        "This server's OAuth token endpoint is on a different origin than its issuer. Pin its OAuth token endpoint in Custom OAuth client settings before sending a client secret.",
      );
    }
  }

  private authorizationScope(credential: McpOAuthCredential): string | undefined {
    if (this.scope) return this.scope;
    const resourceScopes =
      credential.discoveryState?.resourceMetadata?.scopes_supported ?? [];
    const authorizationScopes =
      credential.discoveryState?.authorizationServerMetadata?.scopes_supported
      ?? [];
    if (
      resourceScopes.length === 0
      || !authorizationScopes.includes("offline_access")
    ) {
      return undefined;
    }
    return [...new Set([...resourceScopes, "offline_access"])].join(" ");
  }

  private setState(
    state: McpConnectionRuntimeState,
    detail?: string,
  ): void {
    this.stateVersion += 1;
    this.runtimeState = state;
    this.runtimeDetail = detail;
    this.onStateChange?.(state, detail);
  }
}

type CoordinatedOAuthProviderOptions = {
  callbackUrl: URL;
  credential: McpOAuthCredential;
  configuredClient?: McpConfiguredOAuthClient;
  authorizationState: string;
  onDiscoveryState?: (state: OAuthDiscoveryState) => void;
  onRedirect: (url: URL) => Promise<void>;
  onCommit: (credential: McpOAuthCredential) => Promise<void>;
  retainRefreshToken: boolean;
};

class CoordinatedOAuthProvider implements OAuthClientProvider {
  private credential: McpOAuthCredential;

  constructor(private readonly options: CoordinatedOAuthProviderOptions) {
    this.credential = structuredClone(options.credential);
  }

  get redirectUrl(): URL {
    return this.options.callbackUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "PwrAgent",
      redirect_uris: [this.options.callbackUrl.href],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  state(): string {
    return this.options.authorizationState;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    const configured = this.options.configuredClient;
    if (configured) {
      return {
        client_id: configured.clientId,
        ...(configured.clientSecret ? { client_secret: configured.clientSecret } : {}),
      };
    }
    return this.credential.clientInformation;
  }

  async saveClientInformation(
    clientInformation: OAuthClientInformationMixed,
  ): Promise<void> {
    if (this.options.configuredClient) {
      // Keep the configured client secret solely in `McpRemoteSecretVault`.
      this.credential.clientInformation = { client_id: this.options.configuredClient.clientId };
      await this.persistIfAuthorized();
      return;
    }
    this.credential.clientInformation = clientInformation;
    await this.persistIfAuthorized();
  }

  tokens(): OAuthTokens | undefined {
    return this.credential.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const refreshToken =
      tokens.refresh_token
      ?? (this.options.retainRefreshToken
        ? this.credential.tokens?.refresh_token
        : undefined);
    this.credential.tokens = {
      ...tokens,
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
    };
    this.credential.redirectUrl = this.options.callbackUrl.href;
    await this.options.onCommit(this.snapshot());
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    await this.options.onRedirect(applyProviderAuthorizationParams(authorizationUrl));
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    this.credential.codeVerifier = codeVerifier;
    await this.persistIfAuthorized();
  }

  codeVerifier(): string {
    if (!this.credential.codeVerifier) {
      throw new Error("The MCP OAuth code verifier is unavailable.");
    }
    return this.credential.codeVerifier;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    this.options.onDiscoveryState?.(state);
    this.credential.discoveryState = state;
    await this.persistIfAuthorized();
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.credential.discoveryState;
  }

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    if (scope === "all" || scope === "client") {
      delete this.credential.clientInformation;
    }
    if (scope === "all" || scope === "tokens") {
      delete this.credential.tokens;
    }
    if (scope === "all" || scope === "verifier") {
      delete this.credential.codeVerifier;
    }
    if (scope === "all" || scope === "discovery") {
      delete this.credential.discoveryState;
    }
  }

  private snapshot(): McpOAuthCredential {
    return structuredClone(this.credential);
  }

  private async persistIfAuthorized(): Promise<void> {
    if (this.credential.tokens?.access_token) {
      await this.options.onCommit(this.snapshot());
    }
  }
}

function isAuthorizationFailure(error: unknown): boolean {
  if (error instanceof McpReauthorizationRequiredError) return true;
  const message = errorMessage(error).toLowerCase();
  return message.includes("invalid_grant")
    || message.includes("unauthorized_client")
    || message.includes("invalid client")
    || message.includes("refresh token");
}

function errorMessage(error: unknown): string {
  return redactOAuthSecrets(
    error instanceof Error ? error.message : String(error),
  );
}

function redactOAuthSecrets(value: string): string {
  return value
    .replace(
      /([?&](?:code|access_token|refresh_token|client_secret)=)[^&#\s]*/gi,
      "$1[redacted]",
    )
    .replace(
      /("(?:access_token|refresh_token|client_secret|code)"\s*:\s*")[^"]*/gi,
      "$1[redacted]",
    )
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]");
}
