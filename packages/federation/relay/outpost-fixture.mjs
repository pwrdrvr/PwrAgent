// Test-only control channel for the built Node owner. The native gateway
// fixture can listen on loopback and uses an isolated App Server fixture.
import { prepareOutpostProfile, startHeadlessHost, shutdownHeadlessHost, handleOutpostCommand }
  from "../../pwragent/dist/index.js";
import { setTimeout as wait } from "node:timers/promises";
import { mkdir } from "node:fs/promises";
import path from "node:path";

await prepareOutpostProfile(process.env.PWRAGENT_PROFILE);
const services = await startHeadlessHost();
const runtime = services.federationRuntime;
const target = id => ({ scope: "remote", instanceId: id });
let events = [];
const removeListener = runtime.onRemoteBackendEvent(event => events.push(event));
const commands = {
  join: invite => runtime.importInvite(invite),
  gatewayInvite: async port => {
    const filePushDirectory = path.join(process.cwd(), "received");
    await mkdir(filePushDirectory, { recursive: true });
    const patch = { federation: { allowFilePush: true, filePushDirectory } };
    await services.settings.writeConfigPatchTargeted(patch);
    await services.onConfigPatchWritten(patch);
    return handleOutpostCommand(services, "federation-invite", { port });
  },
  revoke: peer => runtime.revokePeer(peer),
  remoteStart: ({ owner, cwd }) => runtime.remoteBackend(target(owner)).startThread({
    backend: "codex", executionMode: "auto", cwd,
  }),
  remoteTurn: ({ owner, threadId }) => runtime.remoteBackend(target(owner)).startTurn({
    backend: "codex", threadId, executionMode: "auto", input: [{ type: "text", text: "returned" }],
  }),
  pushFile: ({ owner, file }) => runtime.pushFile(target(owner), file),
  terminalProof: async ({ owner, threadId }) => {
    const terminal = runtime.remotePty(target(owner));
    const { sessionId } = await terminal.open({ backend: "codex", threadId, cols: 80, rows: 24 });
    let output = "";
    const unsubscribe = runtime.onRemotePtyEvent(event => {
      if (event.kind === "output" && event.peerId === owner && event.params.sessionId === sessionId) {
        output += Buffer.from(event.params.dataBase64, "base64").toString();
      }
    });
    try {
      const dataBase64 = Buffer.from("printf 'relay-%s-ok\\n' terminal\r").toString("base64");
      await terminal.input({ sessionId, dataBase64 });
      for (let attempt = 0; attempt < 100; attempt++) {
        if (output.includes("relay-terminal-ok")) return output;
        await wait(40);
      }
      throw new Error("No terminal output marker received");
    } finally {
      unsubscribe();
      await terminal.close({ sessionId });
    }
  },
  status: () => runtime.health(),
  start: () => handleOutpostCommand(services, "start-thread", { backend: "codex", cwd: process.cwd(), executionMode: "auto" }),
  subscribe: owner => runtime.setEventSubscriptions("relay-test", [
    { sourceInstanceId: owner, eventClasses: ["navigation"], threadSelection: { kind: "all" } },
  ]),
  events: () => { const snapshot = events; events = []; return snapshot; },
  discover: owner => runtime.remoteBackend(target(owner)).getNavigationQueryPage({
    protocol: 2, consumer: "remote-window", query: { kind: "lens", lens: "inbox" }, pageSize: 10,
  }),
  read: ({ owner, threadId, before }) => runtime.remoteBackend(target(owner)).readThread({
    backend: "codex", threadId, limit: 1, before,
  }),
  stop: async () => { removeListener(); await shutdownHeadlessHost("relay-test"); },
};

process.on("message", async ({ id, command, input }) => {
  try {
    const value = await commands[command](input);
    process.send({ id, value }, () => { if (command === "stop") process.disconnect(); });
  } catch (error) {
    process.send({ id, error: String(error) });
  }
});
process.send({ ready: true });
