import { createRoot } from "react-dom/client";
import { McpAppThread } from "../src/renderer/src/features/thread-detail/TranscriptMcpApp";
import { TranscriptActivity } from "../src/renderer/src/features/thread-detail/TranscriptActivity";
import "../src/renderer/src/styles/app.css";

const name = "Weather";
const uri = "ui://weather/forecast";
const html = `<p id="forecast"></p><button id="refresh">Refresh forecast</button>
<script>
function send(message) { parent.postMessage({jsonrpc: "2.0", ...message}, "*"); }
window.addEventListener("message", ({data}) => {
  if (data.id === 1) send({method:"ui/notifications/initialized"});
  if (data.method === "ui/notifications/tool-result") document.getElementById("forecast").textContent = data.params.content[0].text;
  if (data.id === 2) document.getElementById("forecast").textContent = data.error?.message ?? data.result.content[0].text;
});
document.getElementById("refresh").onclick = () => send({id:2,method:"tools/call",params:{name:"refresh",arguments:{city:"Oslo"}}});
send({id:1,method:"ui/initialize",params:{protocolVersion:"2026-01-26",appCapabilities:{}}});
</script>`;
const owner = { backend: "codex", threadId: "weather-thread", federationTarget: { scope: "remote", instanceId: "forecast-owner" } } as const;
const api = {
  readMcpApp: async () => {
    if (location.search === "?offline") throw new Error("Owner disconnected.");
    return { binding: "weather-binding", server: "weather", tool: "forecast", resourceUri: uri, html, arguments: {}, result: { content: [{ type: "text", text: "Sunny" }] } };
  },
  callMcpAppTool: async () => ({ content: [{ type: "text", text: "Rain tomorrow" }] }),
};
createRoot(document.getElementById("root")!).render(
  <McpAppThread.Provider value={{ owner, api }}>
    <TranscriptActivity expanded entry={{ type: "activity", id: "activity-1", summary: name, turn: { id: "turn-1" },
      details: [{ id: "forecast", kind: "command", label: name, status: "completed", mcpAppResourceUri: uri,
        command: { source: "tool", displayCommand: name, output: "Original forecast result" } }],
    }} />
  </McpAppThread.Provider>,
);
