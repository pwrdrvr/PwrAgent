import { buildOwnerFixture } from "./built-owner-fixture";
import { createOwnerEventLog } from "./owner-event-log";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import {
  FEDERATION_PROTOCOL_VERSION,
  type FederationCapability,
} from "@pwragent/shared/contracts/federation";
import { type AgentEvent } from "@pwragent/shared/contracts/agent";
import { FederationRemoteBackendClient } from "../../federation/federation-backend-bridge";
import { FEDERATION_EVENT_STREAM_METHOD, type FederationEventStreamCursor, type FederationStreamPayload } from "../../federation/federation-event-stream";
import { decodeFederationInvite } from "../../federation/federation-enrollment";
import { generateFederationIdentityKeyPair } from "../../federation/federation-identity";
import { generateNoiseStaticKeyPair } from "../../federation/federation-noise";
import { FederationRpcEndpoint } from "../../federation/federation-rpc";
import { connectFederationClient } from "../../federation/federation-transport";

export const OUTPOST_PACKAGE_ROOT = path.resolve(import.meta.dirname, "../../../../../../packages/pwragent");

/** Every grant a viewer can hold on an Outpost. */
export const OUTPOST_VIEWER_CAPABILITIES: FederationCapability[] = ["remote_window", "thread_navigation", "thread_detail",
  "federated_search", "turn_control", "durable_turn_requests_v1", "durable_steer_requests_v1", "messaging_route", "messaging_destinations", "messaging_files", "environment_actions"];

export type OutpostViewer = {
  client: FederationRemoteBackendClient;
  rpc: FederationRpcEndpoint;
  /** `backend.event` payloads, in arrival order, once `subscribe` is called. */
  events: AgentEvent[];
  subscribe(eventClasses: string[]): void;
  drainEvents(eventClasses: string[], signal?: AbortSignal): Promise<void>;
  waitForEvent(method: string, matches: (event: AgentEvent) => boolean, signal?: AbortSignal): Promise<AgentEvent>;
  viewerId: string;
  ownerInstanceId: string;
  close(): Promise<void>;
};

export type OutpostDaemon = OutpostViewer & {
  workspace: string;
  cli: string;
  env: NodeJS.ProcessEnv;
  enrollViewer(capabilities: FederationCapability[]): Promise<OutpostViewer>;
};

type OutpostDaemonOptions = {
  workspaceKind?: "direct" | "symlink";
  capabilities?: FederationCapability[];
  profileRoot?: string;
  packageRoot?: string;
  hostKind?: "desktop" | "headless";
  fixturePreload?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  waitForCodexCommand?: boolean;
  /** Releases caller-owned startup barriers before waiting for the daemon to exit. */
  beforeFailedStartupClose?: () => Promise<void>;
};

/**
 * Start the standalone Outpost on the fake Codex fixture and enroll a viewer
 * through a real invite, Noise handshake and RPC endpoint. The caller's test
 * runner owns the startup and daemon until its teardown finishes.
 */
export function createOutpostDaemonStarter(onFinished: (cleanup: () => Promise<void>) => void) {
  return (options: OutpostDaemonOptions = {}): Promise<OutpostDaemon> => {
    const owner = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, owner.signal]) : owner.signal;
    onFinished(async () => {
      owner.abort();
      const daemon = await starting.catch(() => undefined);
      await daemon?.close();
    });
    const starting = spawnOutpostDaemon({ ...options, signal });
    return starting;
  };
}

async function spawnOutpostDaemon(options: OutpostDaemonOptions & { signal: AbortSignal }): Promise<OutpostDaemon> {
  const { signal } = options;
  signal.throwIfAborted();
  // The outpost listens on $PWRAGENT_HOME/profiles/t/state/headless/rpc.sock
  // and refuses a socket path over 100 bytes (the Unix sun_path limit). A
  // root inside the checkout makes that depend on where the checkout lives,
  // and remote worktree paths like ~/pwragent/wt/<sha> overflow it. /tmp keeps
  // the path short everywhere; os.tmpdir() does not on macOS, where it
  // resolves to a long /private/var/folders/... path. Canonicalize the short
  // root so every fixture path uses the outpost's realpath identity (on
  // macOS /tmp is an alias for /private/tmp, which is still short enough).
  const root = options.profileRoot ?? realpathSync(mkdtempSync("/tmp/pwragent-h-"));
  const workspace = path.join(root, "w");
  const home = path.join(root, "c");
  const data = path.join(root, "f");
  for (const directory of [workspace, home, data]) mkdirSync(directory, { recursive: true });
  // Exercise alias resolution on Linux too, while all RPC requests and
  // assertions continue to use the canonical project/directory identity.
  const workspaceInput = options.workspaceKind === "symlink" ? path.join(root, "alias") : workspace;
  if (options.workspaceKind === "symlink") symlinkSync(workspace, workspaceInput, "dir");
  writeOutpostGatewayConfig(root);
  // The owner's -ilc probe still captures an environment. Its shell runs the
  // probe against the fixture's inherited PATH without sourcing login files.
  const shell = path.join(root, "fixture-login-shell");
  writeFileSync(shell, '#!/bin/sh\nexec /bin/sh -c "$2"\n', { mode: 0o700 });
  const env: NodeJS.ProcessEnv = { ...process.env, SHELL: shell, ...options.env, PWRAGENT_HOME: root, PWRAGENT_PROFILE: "t", PWRAGENT_TEST_DATA: data, CLAUDE_CONFIG_DIR: path.join(root, "claude") };
  const packageRoot = options.packageRoot ?? path.join(root, "owner-package");
  try {
    const guard = options.fixturePreload ?? (options.packageRoot ? undefined : await buildOwnerFixture(packageRoot, options.hostKind));
    signal.throwIfAborted();
    if (guard) env.NODE_OPTIONS = `--require=${JSON.stringify(guard)}`;
  } catch (error) {
    if (!options.profileRoot) rmSync(root, { recursive: true, force: true });
    throw error;
  }
  const cli = path.join(packageRoot, "bin/pwragent.js");
  const daemon = spawn(process.execPath, [cli, "serve", "--workspace", workspaceInput, "--codex-home", home,
    "--codex-bin", path.join(OUTPOST_PACKAGE_ROOT, "test/fixtures/codex.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let errors = "";
  daemon.stdout.on("data", (chunk) => { output += String(chunk); });
  daemon.stderr.on("data", (chunk) => { errors += String(chunk); });
  const ready = Promise.withResolvers<void>();
  const lines = createInterface({ input: daemon.stdout });
  lines.on("line", (line) => {
    if (!line.startsWith("{")) return;
    try {
      if (JSON.parse(line)?.ready === true) ready.resolve();
    } catch {
      // The daemon also writes human-readable diagnostics.
    }
  });
  daemon.on("error", ready.reject);
  const exited = new Promise<void>((resolve) => daemon.once("close", (code, exitSignal) => {
    ready.reject(new Error(`Outpost startup failed (${code ?? exitSignal}): ${errors} ${output.slice(-3000)}`));
    resolve();
  }));
  const connections = new Set<() => void>();
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    for (const disconnect of connections) disconnect();
    connections.clear();
    daemon.kill("SIGTERM");
    await exited;
    if (!options.profileRoot) rmSync(root, { recursive: true, force: true });
  })();
  const runCli = async (command: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const request = promisify(execFile)(process.execPath, [cli, command], { env, signal });
    const closed = new Promise<void>((resolve) => request.child.once("close", () => resolve()));
    try { return await request; }
    finally { await closed; }
  };
  // Grants belong to an enrolled viewer. Independent viewers share one owner.
  const enrollViewer = async (capabilities: FederationCapability[], demand?: AbortSignal): Promise<OutpostViewer> => {
    const viewerSignal = demand ? AbortSignal.any([signal, demand]) : signal;
    // The gateway binds the port it advertises (configured as 0 above), so
    // no port is ever chosen here and released for the daemon to take.
    const issued = await runCli("federation-invite", viewerSignal);
    viewerSignal.throwIfAborted();
    const invite = decodeFederationInvite(JSON.parse(issued.stdout).invite);
    const gateway = new URL(invite.gatewayUrl);
    const identity = generateFederationIdentityKeyPair();
    const viewerId = randomUUID();
    const eventLog = createOwnerEventLog();
    let rpc: FederationRpcEndpoint;
    let received: FederationEventStreamCursor | undefined;
    let inventoryError: Error | undefined;
    const acknowledgements = new Map<string, (error?: Error) => void>();
    const connected = await connectFederationClient({ url: invite.gatewayUrl, mode: "enroll", ...identity,
      peerInstanceId: viewerId, role: "client", inviteToken: invite.token,
      gatewayInstanceId: invite.gatewayInstanceId, gatewayPublicKeyPem: invite.gatewayPublicKeyPem,
      gatewayNoisePublicKey: Buffer.from(invite.gatewayNoisePublicKey!, "base64"), noiseStatic: generateNoiseStaticKeyPair(),
      capabilities, deferReceiving: true,
      // This fixture advertises a loopback ws:// endpoint. Owning its TCP
      // socket makes a stalled upgrade or handshake cancellable as well.
      createSocket: () => createConnection({ host: gateway.hostname, port: Number(gateway.port), signal: viewerSignal }),
      onEnvelope: (envelope) => {
        if (envelope.kind === "notification" && envelope.method === "backend.event") {
          const event = envelope.params as FederationStreamPayload;
          if (received) {
            const expected = { epoch: received.epoch, sequence: received.sequence + 1 };
            if (event.stream?.epoch !== expected.epoch || event.stream.sequence !== expected.sequence) {
              inventoryError ??= new Error(`Expected owner event ${expected.epoch}/${expected.sequence}, received ${JSON.stringify(event.stream)}`);
            }
            received = expected;
          }
          eventLog.append(event);
          return;
        }
        if (envelope.kind === "notification" && envelope.method === FEDERATION_EVENT_STREAM_METHOD) {
          const ack = envelope.params as { subscriptionId: string; epoch: string; previousNavigationCursor?: FederationEventStreamCursor };
          const finish = acknowledgements.get(ack.subscriptionId);
          if (!finish) return;
          if (received && (ack.previousNavigationCursor?.epoch !== received.epoch
            || ack.previousNavigationCursor.sequence !== received.sequence)) {
            inventoryError ??= new Error(`Owner drain acknowledged ${JSON.stringify(ack.previousNavigationCursor)}, received ${JSON.stringify(received)}`);
          }
          received = { epoch: ack.epoch, sequence: 0 };
          finish(inventoryError);
          return;
        }
        rpc.receiveEnvelope(envelope);
      },
    });
    rpc = new FederationRpcEndpoint({ localInstanceId: viewerId, remoteInstanceId: invite.gatewayInstanceId,
      sendEnvelope: (envelope) => {
        viewerSignal.throwIfAborted();
        connected.sendEnvelope(envelope);
      }, defaultTimeoutMs: 3000 });
    const disconnect = () => {
      abort[Symbol.dispose]();
      const error = new Error("Outpost viewer closed");
      rpc.rejectAll(error);
      for (const finish of acknowledgements.values()) finish(error);
      connected.close();
      connections.delete(disconnect);
    };
    const abort = addAbortListener(viewerSignal, () => rpc.rejectAll(viewerSignal.reason));
    connections.add(disconnect);
    const subscribe = (eventClasses: string[], subscriptionId?: string) => connected.sendEnvelope({
      kind: "notification", method: "federation.eventSubscription", id: randomUUID(),
      params: { eventClasses, threadSelection: { kind: "all" },
        ...(subscriptionId ? { eventStream: { protocol: 1, subscriptionId } } : {}) },
      protocolVersion: FEDERATION_PROTOCOL_VERSION, sourceInstanceId: viewerId,
      targetInstanceId: invite.gatewayInstanceId, createdAt: Date.now(),
    });
    connected.startReceiving();
    return {
      client: new FederationRemoteBackendClient(rpc), rpc, events: eventLog.events, viewerId, ownerInstanceId: invite.gatewayInstanceId,
      close: async () => { disconnect(); },
      waitForEvent: eventLog.waitForEvent,
      subscribe,
      async drainEvents(eventClasses, demand) {
        const bounded = AbortSignal.any([viewerSignal, AbortSignal.timeout(3000), ...(demand ? [demand] : [])]);
        bounded.throwIfAborted();
        const subscriptionId = randomUUID();
        const ack = Promise.withResolvers<void>();
        const cancel = addAbortListener(bounded, () => ack.reject(bounded.reason));
        acknowledgements.set(subscriptionId, (error) => error ? ack.reject(error) : ack.resolve());
        try {
          // Replaying the same interests flushes buffered transcript frames
          // before the new epoch is announced on this ordered connection.
          subscribe(eventClasses, subscriptionId);
          await ack.promise;
        } finally {
          cancel[Symbol.dispose]();
          acknowledgements.delete(subscriptionId);
        }
      },
    };
  };
  try {
    const abort = addAbortListener(signal, () => ready.reject(signal.reason));
    try {
      await ready.promise;
    } finally {
      abort[Symbol.dispose]();
      lines.close();
      daemon.stdout.resume();
    }
    const viewer = await enrollViewer(options.capabilities ?? OUTPOST_VIEWER_CAPABILITIES, signal);
    if (options.waitForCodexCommand) {
      // Serving RPCs and enrolling a viewer can finish while a cold profile
      // selects its Codex executable. Status awaits the owner's selection.
      await runCli("status", signal);
    }
    signal?.throwIfAborted();
    return { ...viewer, workspace, cli, env, enrollViewer, close };
  } catch (error) {
    try { await options.beforeFailedStartupClose?.(); }
    finally { await close(); }
    signal?.throwIfAborted();
    throw error;
  }
}

/**
 * Configures profile `t` as a loopback gateway on port 0 before the daemon
 * starts. The daemon's own listener takes an OS-assigned port and the invite
 * names it. A port reserved here and released for the daemon to bind could be
 * taken by any other socket in between.
 */
function writeOutpostGatewayConfig(root: string): void {
  const configPath = path.join(root, "profiles", "t", "config.toml");
  if (existsSync(configPath)) {
    // A reused profile keeps its config, which must still ask for port 0.
    if (!/^listen_port = 0$/m.test(readFileSync(configPath, "utf8"))) {
      throw new Error(`${configPath} must configure the federation gateway with listen_port = 0`);
    }
    return;
  }
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(configPath, "[onboarding]\ncompleted = false\n\n[federation]\nmode = \"gateway\"\n"
    + "listen_host = \"127.0.0.1\"\nlisten_port = 0\n");
}
