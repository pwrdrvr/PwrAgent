import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "./fixtures/electron-test";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { generateFederationIdentityKeyPair } from "../src/main/federation/federation-identity";
import { generateFederationNoiseStaticKeyPair } from "../src/main/federation/federation-noise";
import { launchElectronApp } from "./fixtures/electron-app";
import {
  CONTROLLED_CODEX_STREAMING_VERSION,
  CONTROLLED_CODEX_WINDOW_VERSION,
  ControlledCodexProvider,
} from "./fixtures/controlled-codex-provider";

/**
 * End-to-end coverage closing the gap between:
 * - `src/main/__tests__/pwf3-desktop-window.test.ts` (main-process PWF3 only)
 * - `e2e/live-agent-messages.spec.ts` (local replay DOM only)
 * - `e2e/federation-remote-window.spec.ts` (federated chrome/sub-agents, not live remote answers)
 *
 * Uses the shipping PWF3 owner (`CodexAppServerClient` -> `readHistoryTail` ->
 * `readOwnerWindow` -> `thread.window`), native PWF3 thread subscriptions,
 * preload IPC, and the real Electron viewer renderer DOM over both direct and
 * gateway-relayed connections.
 */

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let offset = 0;
  for (;;) {
    const found = haystack.indexOf(needle, offset);
    if (found < 0) return count;
    count += 1;
    offset = found + needle.length;
  }
}

async function createLocalControlFixture(params: {
  threadId: string;
  threadTitle: string;
  threadMessage: string;
}): Promise<{ fixturePath: string; cleanup: () => Promise<void> }> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-fed-live-local-"));
  const fixturePath = path.join(rootDir, "local.fixture.json");
  await writeFile(
    fixturePath,
    JSON.stringify({
      metadata: { backend: "codex", scenario: "federation-live-transcript-local" },
      steps: [
        {
          id: "initialize-1",
          kind: "response",
          method: "initialize",
          result: {
            serverInfo: { name: "Replay Codex", version: "1.0.0" },
            methods: ["thread/list", "thread/read", "skills/list", "thread/start", "turn/start"],
          },
        },
        {
          id: "thread-list-1",
          kind: "response",
          method: "thread/list",
          result: [
            {
              id: params.threadId,
              title: params.threadTitle,
              titleSource: "explicit",
              source: "codex",
              executionMode: "default",
              linkedDirectories: [],
              updatedAt: 1_000,
            },
          ],
        },
        {
          id: "thread-read-1",
          kind: "response",
          method: "thread/read",
          result: {
            entries: [
              { type: "message", id: "local-assistant-1", role: "assistant", text: params.threadMessage },
            ],
            messages: [
              { id: "local-assistant-1", role: "assistant", text: params.threadMessage },
            ],
            lastAssistantMessage: params.threadMessage,
            pagination: { supportsPagination: false, hasPreviousPage: false },
          },
        },
      ],
    }),
    "utf8",
  );
  return {
    fixturePath,
    cleanup: () => rm(rootDir, { recursive: true, force: true }),
  };
}

async function restoreFederationIdentity(params: {
  page: Page;
  restartMode?: "client" | "gateway";
}): Promise<void> {
  const identity = generateFederationIdentityKeyPair();
  const noise = generateFederationNoiseStaticKeyPair();
  await params.page.evaluate(
    async ({ identityPrivateKeyPem, noiseStaticPrivateKeyBase64, restartMode }) => {
      const api = (window as unknown as {
        pwragent?: {
          replaceSettingsSecret?: (req: { secret: string; value: string }) => Promise<unknown>;
          writeSettingsConfig?: (req: unknown) => Promise<unknown>;
        };
      }).pwragent;
      if (!api?.replaceSettingsSecret || !api.writeSettingsConfig) {
        throw new Error("Federation identity test APIs are unavailable");
      }
      await api.replaceSettingsSecret({ secret: "federationInstancePrivateKey", value: identityPrivateKeyPem });
      await api.replaceSettingsSecret({ secret: "federationNoiseStaticPrivateKey", value: noiseStaticPrivateKeyBase64 });
      if (restartMode) {
        await api.writeSettingsConfig({ patch: { federation: { mode: "disabled" } } });
        await api.writeSettingsConfig({ patch: { federation: { mode: restartMode } } });
      }
    },
    {
      identityPrivateKeyPem: identity.privateKeyPem,
      noiseStaticPrivateKeyBase64: noise.privateKeyBase64,
      restartMode: params.restartMode,
    },
  );
}

async function waitForGatewayListening(page: Page): Promise<{ instanceId: string }> {
  await expect.poll(
    async () =>
      page.evaluate(async () =>
        (await (window as unknown as { pwragent: DesktopApi }).pwragent.readFederationHealth!()).health,
      ),
    { timeout: 30_000 },
  ).toMatchObject({
    status: "listening",
    listenUrl: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+$/),
  });
  const instanceId = await page.evaluate(async () =>
    (await (window as unknown as { pwragent: DesktopApi }).pwragent.readFederationHealth!()).health.instanceId,
  );
  expect(instanceId).toBeTruthy();
  return { instanceId: instanceId! };
}

async function generateInvite(page: Page): Promise<string> {
  return page.evaluate(async () =>
    (await (window as unknown as { pwragent: DesktopApi }).pwragent.generateFederationInvite!()).invite,
  );
}

async function enrollClient(page: Page, invite: string): Promise<{ instanceId: string }> {
  await page.evaluate(async (encodedInvite) => {
    await (window as unknown as { pwragent: DesktopApi }).pwragent.importFederationInvite!({ invite: encodedInvite });
  }, invite);
  await expect.poll(
    async () =>
      page.evaluate(async () =>
        (await (window as unknown as { pwragent: DesktopApi }).pwragent.readFederationHealth!()).health,
      ),
    { timeout: 30_000 },
  ).toMatchObject({ status: "connected" });
  const instanceId = await page.evaluate(async () =>
    (await (window as unknown as { pwragent: DesktopApi }).pwragent.readFederationHealth!()).health.instanceId,
  );
  expect(instanceId).toBeTruthy();
  return { instanceId: instanceId! };
}

test.describe("federation live remote transcript", () => {
  for (const topology of ["direct", "relayed"] as const) {
    test(`renders live, completed, and reopened assistant answers over ${topology} PWF3`, async () => {
      test.setTimeout(180_000);

      const remoteThreadId = `controlled-remote-${topology}`;
      const remoteTitle = `Controlled ${topology} transcript`;
      const seededPrompt = "Seeded question before live turn";
      const seededReply = `Seeded ${topology} assistant reply from PWF3.`;
      const localThreadId = `local-control-${topology}`;
      const localTitle = `Local control ${topology}`;
      const localMessage = `Local baseline ready (${topology}).`;
      const ownerLabel = `Controlled ${topology} owner`;

      const livePrompt = `Verify ${topology} remote transcript delivery`;
      const preStartDelta = `Alpha ${topology} pre-start delta. `;
      const overtakenDelta = `Beta ${topology} live delta overtaking delayed history. `;
      const closingDelta = `Gamma ${topology} final clause.`;
      const expectedFinalAnswer = overtakenDelta + closingDelta;

      const provider = await ControlledCodexProvider.create({
        version: CONTROLLED_CODEX_STREAMING_VERSION,
        threads: [
          {
            id: remoteThreadId,
            title: remoteTitle,
            turns: [
              {
                id: "turn-seeded-1",
                status: "completed",
                startedAt: 1_700_000_000,
                completedAt: 1_700_000_004,
                items: [
                  {
                    id: "msg-seeded-user",
                    type: "userMessage",
                    content: [{ type: "text", text: seededPrompt }],
                    startedAtMs: 1_700_000_001_000,
                  },
                  {
                    id: "msg-seeded-assistant",
                    type: "agentMessage",
                    text: seededReply,
                    phase: "final",
                    startedAtMs: 1_700_000_002_000,
                  },
                ],
              },
            ],
          },
        ],
      });

      let viewerFixture: Awaited<ReturnType<typeof createLocalControlFixture>> | undefined;
      let gatewayFixture: Awaited<ReturnType<typeof createLocalControlFixture>> | undefined;
      let gateway: Awaited<ReturnType<typeof launchElectronApp>> | undefined;
      let owner: Awaited<ReturnType<typeof launchElectronApp>> | undefined;
      let viewer: Awaited<ReturnType<typeof launchElectronApp>> | undefined;

      try {
        viewerFixture = await createLocalControlFixture({
          threadId: localThreadId,
          threadTitle: localTitle,
          threadMessage: localMessage,
        });
        gatewayFixture = topology === "relayed"
          ? await createLocalControlFixture({
              threadId: "gateway-control-thread",
              threadTitle: "Relay gateway control",
              threadMessage: "Relay gateway online.",
            })
          : undefined;

        let gatewayInstanceId: string | undefined;
        let ownerInstanceId: string;

        if (topology === "relayed") {
          gateway = await launchElectronApp({
            fixturePath: gatewayFixture!.fixturePath,
            secretStorage: "ephemeral",
            preLaunchHook: async (homeRoot) => {
              const profile = path.join(homeRoot, ".pwragent", "profiles", "default");
              await mkdir(profile, { recursive: true });
              await writeFile(
                path.join(profile, "config.toml"),
                [
                  "[federation]",
                  'mode = "gateway"',
                  'protocol_mode = "auto"',
                  'instance_label = "Controlled Relay Gateway"',
                  'listen_host = "127.0.0.1"',
                  "listen_port = 0",
                  "",
                ].join("\n"),
                "utf8",
              );
            },
          });
          await restoreFederationIdentity({ page: gateway.window, restartMode: "gateway" });
          gatewayInstanceId = (await waitForGatewayListening(gateway.window)).instanceId;
        }

        // Launch shipping Owner app backed by our controlled Codex 0.173.0 binary
        // (no replay fixture — real CodexAppServerClient, PWF3 thread.history fallback,
        // and unmoderated live PWF3 Lane 3 item/agentMessage/delta streaming).
        owner = await launchElectronApp({
          requiresReplayDriver: false,
          secretStorage: "ephemeral",
          preLaunchHook: async (homeRoot) => {
            const profile = path.join(homeRoot, ".pwragent", "profiles", "default");
            await mkdir(profile, { recursive: true });
            const federationLines = topology === "direct"
              ? [
                  "[federation]",
                  'mode = "gateway"',
                  'protocol_mode = "auto"',
                  `instance_label = ${JSON.stringify(ownerLabel)}`,
                  'listen_host = "127.0.0.1"',
                  "listen_port = 0",
                ]
              : [
                  "[federation]",
                  'mode = "client"',
                  'protocol_mode = "auto"',
                  `instance_label = ${JSON.stringify(ownerLabel)}`,
                ];
            await writeFile(
              path.join(profile, "config.toml"),
              [
                "[models.codex]",
                `path = ${JSON.stringify(provider.executablePath)}`,
                "",
                ...federationLines,
                "",
              ].join("\n"),
              "utf8",
            );
          },
        });

        await provider.waitForMethod("thread/list");

        if (topology === "direct") {
          await restoreFederationIdentity({ page: owner.window, restartMode: "gateway" });
          ownerInstanceId = (await waitForGatewayListening(owner.window)).instanceId;
        } else {
          await restoreFederationIdentity({ page: owner.window });
          const ownerInvite = await generateInvite(gateway!.window);
          ownerInstanceId = (await enrollClient(owner.window, ownerInvite)).instanceId;
        }

        viewer = await launchElectronApp({
          fixturePath: viewerFixture.fixturePath,
          secretStorage: "ephemeral",
          preLaunchHook: async (homeRoot) => {
            const profile = path.join(homeRoot, ".pwragent", "profiles", "default");
            await mkdir(profile, { recursive: true });
            await writeFile(
              path.join(profile, "config.toml"),
              [
                "[federation]",
                'protocol_mode = "auto"',
                "",
              ].join("\n"),
              "utf8",
            );
          },
        });
        await restoreFederationIdentity({ page: viewer.window });

        const viewerInvite = await generateInvite(topology === "direct" ? owner.window : gateway!.window);
        await enrollClient(viewer.window, viewerInvite);

        // Verify the viewer sees the owner over shipping PWF3 with the expected direct/relayed route.
        await expect.poll(
          async () =>
            viewer!.window.evaluate(async (targetId) => {
              const snapshot = await (window as unknown as { pwragent: DesktopApi }).pwragent.readFederationHealth!();
              const target = snapshot.health.peers.find((peer) => peer.id === targetId);
              const gatewayPeer = snapshot.health.peers.find((peer) => peer.role === "gateway");
              return {
                status: target?.status,
                viaPeerId: target?.viaPeerId ?? null,
                transportProtocol: target?.transportProtocol ?? gatewayPeer?.transportProtocol ?? null,
              };
            }, ownerInstanceId),
          { timeout: 30_000 },
        ).toEqual({
          status: "connected",
          viaPeerId: topology === "relayed" ? gatewayInstanceId! : null,
          transportProtocol: "pwf3",
        });

        // Pin the remote owner thread in the viewer's Thread browser.
        await viewer.window.evaluate(
          async ({ instanceId, threadId, title, instanceLabel }) => {
            const api = (window as unknown as { pwragent: DesktopApi }).pwragent;
            const ref = {
              backend: "codex" as const,
              threadId,
              target: { scope: "remote" as const, instanceId },
            };
            await api.addRemoteThreadPin!({
              ref,
              instanceLabel,
              summary: {
                id: threadId,
                source: "codex",
                title,
                titleSource: "explicit",
                linkedDirectories: [],
                inbox: { inInbox: true },
                updatedAt: 2_000,
                federation: { ref, instanceLabel, peerStatus: "connected" },
              },
            });
          },
          { instanceId: ownerInstanceId, threadId: remoteThreadId, title: remoteTitle, instanceLabel: ownerLabel },
        );

        const page = viewer.window;
        await page.evaluate(() => {
          const log: Array<Record<string, unknown>> = [];
          (window as unknown as { __fedLiveEvents?: Array<Record<string, unknown>> }).__fedLiveEvents = log;
          const api = (window as unknown as { pwragent: DesktopApi }).pwragent;
          api.onAgentEvent?.((event) => {
            const params = (event.notification.params ?? {}) as Record<string, unknown>;
            log.push({
              at: Date.now(),
              backend: event.backend,
              scope: event.federationTarget?.scope ?? "local",
              instanceId: event.federationTarget?.scope === "remote" ? event.federationTarget.instanceId : undefined,
              method: event.notification.method,
              threadId: typeof params.threadId === "string" ? params.threadId : undefined,
              turnId: typeof params.turnId === "string" ? params.turnId : undefined,
              itemId: typeof params.itemId === "string" ? params.itemId : undefined,
              delta: typeof params.delta === "string" ? params.delta.slice(0, 60) : undefined,
            });
          });
        });
        const browser = page.getByRole("region", { name: "Thread browser" });
        const transcript = page.getByRole("region", { name: "Transcript" });

        // 1. Transient refusal (#5950) followed by automatic recovery WITHOUT manual refresh.
        // Refuse the first two thread/turns/list requests (initial subscription cut & head read)
        // with Codex's unmaterialized-thread error -> shipping PWF3 ERR_BACKEND_UNAVAILABLE (retryable).
        const refusal = provider.armTransientRefusal(2);
        await browser.getByRole("button", { name: remoteTitle, exact: true }).click();
        await refusal.refused;
        // Never reload or click refresh — assert automatic recovery renders the seeded assistant answer.
        await expect(transcript.getByText(seededReply, { exact: false })).toBeVisible({ timeout: 30_000 });
        expect(provider.methodCount("thread/turns/list")).toBeGreaterThanOrEqual(3);
        expect(provider.methodCount("thread/items/list")).toBeGreaterThanOrEqual(1);

        // 2. First text delta BEFORE turn/started (#5815) + visible assistant text while turn is still running.
        await page.getByRole("textbox", { name: "Reply", exact: true }).fill(livePrompt);
        await page.getByRole("button", { name: "Send" }).click();

        const turn = await provider.waitForTurnStart(remoteThreadId);
        expect(turn.prompt).toBe(livePrompt);
        const commentaryItemId = `commentary-${turn.turnId}`;
        const answerItemId = `assistant-${turn.turnId}`;

        // Emit the first assistant text delta BEFORE turn/started and BEFORE turn/start finishes,
        // without recording it in stored history yet so only live PWF3 Lane 3 delivery can render it.
        provider.emitAgentDelta(remoteThreadId, turn.turnId, commentaryItemId, preStartDelta, { updateStoredTurn: false });
        turn.accept();

        // Turn is still running: stop button is visible AND streamed assistant text is visibly rendered.
        await expect(page.getByTestId("composer-stop-turn")).toBeVisible({ timeout: 15_000 });
        await expect(transcript.getByText(preStartDelta.trim(), { exact: false })).toBeVisible({ timeout: 15_000 });

        // Persist the already-streamed pre-tool commentary in the controlled provider and emit delayed turn/started.
        provider.recordStoredAssistantText(remoteThreadId, turn.turnId, commentaryItemId, preStartDelta, "commentary");
        provider.emitTurnStarted(remoteThreadId, turn.turnId);
        await expect(transcript.getByText(preStartDelta.trim(), { exact: false })).toBeVisible();

        // 3. Delayed history read overtaken by a live delta (#5950).
        // A mid-turn tool completion forces a PWF3 subscription reset:
        // - flight #1 (subscription reinstall) re-installs the live subscription immediately (`skip: 1`)
        // - flight #2 (renderer readThread) pauses at our barrier with the stale pre-answer snapshot
        const delayedRead = provider.holdNextItemsList({ turnId: turn.turnId, skip: 1 });
        provider.emitCompletedCommandTool(remoteThreadId, turn.turnId, `tool-${turn.turnId}`, "echo verify");
        await delayedRead.arrived;

        // While the stale history read is held in flight, stream a live delta on the post-tool
        // final answer item and assert it visibly overtakes the delayed read in the remote transcript DOM.
        provider.emitAgentDelta(remoteThreadId, turn.turnId, answerItemId, overtakenDelta);
        await expect(transcript.getByText(overtakenDelta.trim(), { exact: false })).toBeVisible({ timeout: 15_000 });

        // Release the delayed stale history read (which lacks answerItemId) and stream the closing delta.
        delayedRead.release();
        provider.emitAgentDelta(remoteThreadId, turn.turnId, answerItemId, closingDelta);

        // Assert full assistant text is visibly rendered while the turn is STILL running.
        await expect(page.getByTestId("composer-stop-turn")).toBeVisible();
        await expect(transcript.getByText(expectedFinalAnswer, { exact: false })).toBeVisible({ timeout: 15_000 });

        // 4. Complete the turn and assert the exact final answer appears ONCE.
        provider.completeTurn(remoteThreadId, turn.turnId, answerItemId, expectedFinalAnswer);
        await expect(page.getByTestId("composer-stop-turn")).toHaveCount(0, { timeout: 15_000 });
        await expect(transcript.getByText(expectedFinalAnswer, { exact: false })).toBeVisible();
        expect(countOccurrences(await transcript.innerText(), expectedFinalAnswer)).toBe(1);

        // 5. Switch away, reload the Electron viewer window, reopen the remote thread,
        // and assert the exact same final answer appears ONCE.
        await browser.getByRole("button", { name: localTitle, exact: true }).click();
        await expect(transcript.getByText(localMessage, { exact: false })).toBeVisible({ timeout: 15_000 });
        await expect(transcript.getByText(expectedFinalAnswer, { exact: false })).toHaveCount(0);

        await page.reload();
        await expect(browser.getByRole("button", { name: remoteTitle, exact: true })).toBeVisible({ timeout: 30_000 });
        await browser.getByRole("button", { name: remoteTitle, exact: true }).click();
        await expect(transcript.getByText(expectedFinalAnswer, { exact: false })).toBeVisible({ timeout: 30_000 });
        expect(countOccurrences(await transcript.innerText(), expectedFinalAnswer)).toBe(1);
      } catch (error) {
        const transcriptText = viewer
          ? await viewer.window.getByRole("region", { name: "Transcript" }).innerText().catch(() => null)
          : null;
        const viewerDiag = viewer
          ? await viewer.window.evaluate(async () => {
              const api = (window as unknown as { pwragent: DesktopApi }).pwragent;
              const events = (window as unknown as { __fedLiveEvents?: unknown[] }).__fedLiveEvents ?? [];
              const health = await api.readFederationHealth?.().catch(() => null);
              return {
                events: events.slice(-40),
                peers: health?.health?.peers?.map((peer) => ({
                  id: peer.id,
                  status: peer.status,
                  viaPeerId: peer.viaPeerId ?? null,
                  transportProtocol: peer.transportProtocol ?? null,
                })),
              };
            }).catch((diagErr) => ({ diagErr: String(diagErr) }))
          : null;
        const ownerDiag = owner
          ? await owner.window.evaluate(async () => {
              const api = (window as unknown as { pwragent: DesktopApi }).pwragent;
              const health = await api.readFederationHealth?.().catch(() => null);
              return {
                peers: health?.health?.peers?.map((peer) => ({
                  id: peer.id,
                  status: peer.status,
                  viaPeerId: peer.viaPeerId ?? null,
                  transportProtocol: peer.transportProtocol ?? null,
                })),
              };
            }).catch((diagErr) => ({ diagErr: String(diagErr) }))
          : null;
        console.error(`[federation-live-transcript:${topology}] providerRequests=`, JSON.stringify(provider.requestLog()));
        console.error(`[federation-live-transcript:${topology}] transcriptText=`, JSON.stringify(transcriptText?.slice(0, 1200) ?? null));
        console.error(`[federation-live-transcript:${topology}] viewerDiag=`, JSON.stringify(viewerDiag));
        console.error(`[federation-live-transcript:${topology}] ownerDiag=`, JSON.stringify(ownerDiag));
        throw error;
      } finally {
        await Promise.allSettled([
          viewer?.close(),
          owner?.close(),
          gateway?.close(),
          viewerFixture?.cleanup(),
          gatewayFixture?.cleanup(),
          provider.close(),
        ]);
      }
    });
  }

  test("renders bounded PWF3 thread.window viewport, transient refusal recovery, running reply, and reopen over relayed PWF3", async () => {
    test.setTimeout(180_000);

    const remoteThreadId = "controlled-remote-window-relayed";
    const remoteTitle = "Controlled relayed window transcript";
    const seededPrompt = "Seeded question before bounded window turn";
    const seededReply = "Seeded relayed assistant reply from bounded PWF3 thread.window.";
    const localThreadId = "local-control-window-relayed";
    const localTitle = "Local control window relayed";
    const localMessage = "Local baseline ready (window relayed).";
    const ownerLabel = "Controlled relayed window owner";

    const livePrompt = "Verify relayed PWF3 thread.window delivery";
    const midTurnReply = "Mid-turn moderated assistant update visible while running.";
    const expectedFinalAnswer = "Final bounded thread.window answer delivered once.";

    const provider = await ControlledCodexProvider.create({
      version: CONTROLLED_CODEX_WINDOW_VERSION,
      threads: [
        {
          id: remoteThreadId,
          title: remoteTitle,
          turns: [
            {
              id: "turn-window-seeded-1",
              status: "completed",
              startedAt: 1_700_000_000,
              completedAt: 1_700_000_004,
              items: [
                {
                  id: "msg-window-seeded-user",
                  type: "userMessage",
                  content: [{ type: "text", text: seededPrompt }],
                  startedAtMs: 1_700_000_001_000,
                },
                {
                  id: "msg-window-seeded-assistant",
                  type: "agentMessage",
                  text: seededReply,
                  phase: "final",
                  startedAtMs: 1_700_000_002_000,
                },
              ],
            },
          ],
        },
      ],
    });

    let viewerFixture: Awaited<ReturnType<typeof createLocalControlFixture>> | undefined;
    let gatewayFixture: Awaited<ReturnType<typeof createLocalControlFixture>> | undefined;
    let gateway: Awaited<ReturnType<typeof launchElectronApp>> | undefined;
    let owner: Awaited<ReturnType<typeof launchElectronApp>> | undefined;
    let viewer: Awaited<ReturnType<typeof launchElectronApp>> | undefined;

    try {
      viewerFixture = await createLocalControlFixture({
        threadId: localThreadId,
        threadTitle: localTitle,
        threadMessage: localMessage,
      });
      gatewayFixture = await createLocalControlFixture({
        threadId: "gateway-control-window-thread",
        threadTitle: "Relay gateway window control",
        threadMessage: "Relay gateway window online.",
      });
      gateway = await launchElectronApp({
        fixturePath: gatewayFixture.fixturePath,
        secretStorage: "ephemeral",
        preLaunchHook: async (homeRoot) => {
          const profile = path.join(homeRoot, ".pwragent", "profiles", "default");
          await mkdir(profile, { recursive: true });
          await writeFile(
            path.join(profile, "config.toml"),
            [
              "[federation]",
              'mode = "gateway"',
              'protocol_mode = "auto"',
              'instance_label = "Controlled Window Relay Gateway"',
              'listen_host = "127.0.0.1"',
              "listen_port = 0",
              "",
            ].join("\n"),
            "utf8",
          );
        },
      });
      await restoreFederationIdentity({ page: gateway.window, restartMode: "gateway" });
      const gatewayInstanceId = (await waitForGatewayListening(gateway.window)).instanceId;

      owner = await launchElectronApp({
        requiresReplayDriver: false,
        secretStorage: "ephemeral",
        preLaunchHook: async (homeRoot) => {
          const profile = path.join(homeRoot, ".pwragent", "profiles", "default");
          await mkdir(profile, { recursive: true });
          await writeFile(
            path.join(profile, "config.toml"),
            [
              "[models.codex]",
              `path = ${JSON.stringify(provider.executablePath)}`,
              "",
              "[federation]",
              'mode = "client"',
              'protocol_mode = "auto"',
              `instance_label = ${JSON.stringify(ownerLabel)}`,
              "",
            ].join("\n"),
            "utf8",
          );
        },
      });
      await provider.waitForMethod("thread/list");
      await restoreFederationIdentity({ page: owner.window });
      const ownerInvite = await generateInvite(gateway.window);
      const ownerInstanceId = (await enrollClient(owner.window, ownerInvite)).instanceId;

      viewer = await launchElectronApp({
        fixturePath: viewerFixture.fixturePath,
        secretStorage: "ephemeral",
        preLaunchHook: async (homeRoot) => {
          const profile = path.join(homeRoot, ".pwragent", "profiles", "default");
          await mkdir(profile, { recursive: true });
          await writeFile(
            path.join(profile, "config.toml"),
            [
              "[federation]",
              'protocol_mode = "auto"',
              "",
            ].join("\n"),
            "utf8",
          );
        },
      });
      await restoreFederationIdentity({ page: viewer.window });
      const viewerInvite = await generateInvite(gateway.window);
      await enrollClient(viewer.window, viewerInvite);

      await expect.poll(
        async () =>
          viewer!.window.evaluate(async (targetId) => {
            const snapshot = await (window as unknown as { pwragent: DesktopApi }).pwragent.readFederationHealth!();
            const target = snapshot.health.peers.find((peer) => peer.id === targetId);
            const gatewayPeer = snapshot.health.peers.find((peer) => peer.role === "gateway");
            return {
              status: target?.status,
              viaPeerId: target?.viaPeerId ?? null,
              transportProtocol: target?.transportProtocol ?? gatewayPeer?.transportProtocol ?? null,
            };
          }, ownerInstanceId),
        { timeout: 30_000 },
      ).toEqual({
        status: "connected",
        viaPeerId: gatewayInstanceId,
        transportProtocol: "pwf3",
      });

      await viewer.window.evaluate(
        async ({ instanceId, threadId, title, instanceLabel }) => {
          const api = (window as unknown as { pwragent: DesktopApi }).pwragent;
          const ref = {
            backend: "codex" as const,
            threadId,
            target: { scope: "remote" as const, instanceId },
          };
          await api.addRemoteThreadPin!({
            ref,
            instanceLabel,
            summary: {
              id: threadId,
              source: "codex",
              title,
              titleSource: "explicit",
              linkedDirectories: [],
              inbox: { inInbox: true },
              updatedAt: 2_000,
              federation: { ref, instanceLabel, peerStatus: "connected" },
            },
          });
        },
        { instanceId: ownerInstanceId, threadId: remoteThreadId, title: remoteTitle, instanceLabel: ownerLabel },
      );

      const page = viewer.window;
      const browser = page.getByRole("region", { name: "Thread browser" });
      const transcript = page.getByRole("region", { name: "Transcript" });

      // 1. Bounded thread.window (#5954) + transient ERR_BACKEND_UNAVAILABLE refusal recovery (#5950).
      const refusal = provider.armTransientRefusal(2);
      await browser.getByRole("button", { name: remoteTitle, exact: true }).click();
      await refusal.refused;
      await expect(transcript.getByText(seededReply, { exact: false })).toBeVisible({ timeout: 30_000 });
      expect(provider.deferOutputCount()).toBeGreaterThanOrEqual(1);
      expect(provider.fullThreadReadCount()).toBe(0);

      // 2. Live turn over bounded thread.window: assistant text visible while turn is still running.
      await page.getByRole("textbox", { name: "Reply", exact: true }).fill(livePrompt);
      await page.getByRole("button", { name: "Send" }).click();

      const turn = await provider.waitForTurnStart(remoteThreadId);
      expect(turn.prompt).toBe(livePrompt);
      turn.accept();
      provider.emitTurnStarted(remoteThreadId, turn.turnId);
      provider.emitCompletedAgentMessage(remoteThreadId, turn.turnId, `commentary-${turn.turnId}`, midTurnReply, "commentary");

      await expect(page.getByTestId("composer-stop-turn")).toBeVisible({ timeout: 15_000 });
      await expect(transcript.getByText(midTurnReply, { exact: false })).toBeVisible({ timeout: 15_000 });

      // 3. Final answer once on completion, and once again after reload + reopen over thread.window.
      const deferCountBeforeComplete = provider.deferOutputCount();
      provider.completeTurn(remoteThreadId, turn.turnId, `final-${turn.turnId}`, expectedFinalAnswer);
      await expect(page.getByTestId("composer-stop-turn")).toHaveCount(0, { timeout: 15_000 });
      await expect(transcript.getByText(expectedFinalAnswer, { exact: false })).toBeVisible({ timeout: 15_000 });
      expect(countOccurrences(await transcript.innerText(), expectedFinalAnswer)).toBe(1);

      await browser.getByRole("button", { name: localTitle, exact: true }).click();
      await expect(transcript.getByText(localMessage, { exact: false })).toBeVisible({ timeout: 15_000 });
      await expect(transcript.getByText(expectedFinalAnswer, { exact: false })).toHaveCount(0);

      await page.reload();
      await expect(browser.getByRole("button", { name: remoteTitle, exact: true })).toBeVisible({ timeout: 30_000 });
      await browser.getByRole("button", { name: remoteTitle, exact: true }).click();
      await expect(transcript.getByText(expectedFinalAnswer, { exact: false })).toBeVisible({ timeout: 30_000 });
      expect(countOccurrences(await transcript.innerText(), expectedFinalAnswer)).toBe(1);
      expect(provider.deferOutputCount()).toBeGreaterThan(deferCountBeforeComplete);
      expect(provider.fullThreadReadCount()).toBe(0);
    } catch (error) {
      console.error("[federation-live-transcript:window-relayed] providerRequests=", JSON.stringify(provider.requestLog()));
      throw error;
    } finally {
      await Promise.allSettled([
        viewer?.close(),
        owner?.close(),
        gateway?.close(),
        viewerFixture?.cleanup(),
        gatewayFixture?.cleanup(),
        provider.close(),
      ]);
    }
  });
});
