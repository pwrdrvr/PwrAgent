// Test-only control channel for the actual, built Node owner. There is no
// network listener on the owner and no provider credential or model involved.
import { prepareOutpostProfile, startHeadlessHost, shutdownHeadlessHost, handleOutpostCommand }
  from "../../pwragent/dist/index.js";
await prepareOutpostProfile(process.env.PWRAGENT_PROFILE);
const services = await startHeadlessHost();
const runtime = services.federationRuntime;
const target = id => ({ scope: "remote", instanceId: id });
let events = [];
const removeListener = runtime.onRemoteBackendEvent(event => events.push(event));
const commands = {
  join: invite => runtime.importInvite(invite),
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
