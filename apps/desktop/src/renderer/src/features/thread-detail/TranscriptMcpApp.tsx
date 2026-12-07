import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import type { ReadMcpAppRequest, ReadMcpAppResponse } from "@pwragent/shared/contracts/agent";
import { mcpAppNetworkPolicy } from "@pwragent/shared/codex-mcp-app";
import type { DesktopApi } from "../../lib/desktop-api";

type AppApi = Pick<DesktopApi, "readMcpApp" | "callMcpAppTool"> & {
  readAppMetadata?: () => Promise<{ applicationVersion: string }>;
};
type OpenApp = ReadMcpAppResponse & { hostVersion: string };
type AppOwner = Pick<ReadMcpAppRequest, "backend" | "threadId" | "federationTarget">;
type AppThread = {
  owner: AppOwner;
  api?: AppApi;
  peerCapabilities?: readonly FederationCapability[];
  inspectionOnly?: boolean;
};
export const McpAppThread = createContext<AppThread | undefined>(undefined);

function documentPolicy(network: ReadMcpAppResponse["network"]) {
  const resources = network?.resourceDomains.join(" ") ?? "";
  return [
    "default-src 'none'", `script-src 'unsafe-inline' ${resources}`, `style-src 'unsafe-inline' ${resources}`,
    `img-src data: blob: ${resources}`, `font-src data: ${resources}`, `media-src data: blob: ${resources}`,
    `connect-src ${network?.connectDomains.length ? network.connectDomains.join(" ") : "'none'"}`,
    "form-action 'none'", "base-uri 'none'", "frame-src 'none'", "worker-src 'none'",
    "require-trusted-types-for 'script'", "trusted-types default",
  ].join("; ");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "The app request failed.";
}

export function TranscriptMcpApp(props: { turnId?: string; itemId: string; resourceUri: string }) {
  const context = useContext(McpAppThread);
  if (!context?.api?.readMcpApp || !props.turnId) return <p role="status">App unavailable. View the tool result below.</p>;
  const request = { ...context.owner, turnId: props.turnId, itemId: props.itemId };
  const canCallTools = !context.inspectionOnly && (request.federationTarget?.scope !== "remote"
    || (context.peerCapabilities?.includes("thread_detail") === true && context.peerCapabilities.includes("turn_control")));
  return <AppDisclosure key={JSON.stringify([request, props.resourceUri])} api={context.api} canCallTools={canCallTools} request={request} />;
}

function AppDisclosure({ api, request, canCallTools }: { api: AppApi; request: ReadMcpAppRequest; canCallTools: boolean }) {
  const [app, setApp] = useState<OpenApp>();
  const [error, setError] = useState("");
  const [networkGranted, setNetworkGranted] = useState(false);
  const [loading, setLoading] = useState(false);

  async function open() {
    setNetworkGranted(false);
    setLoading(true);
    setError("");
    try {
      const [response, metadata] = await Promise.all([api.readMcpApp!(request), api.readAppMetadata?.()]);
      if (!metadata?.applicationVersion) throw new Error("The desktop app version is unavailable.");
      setApp({ ...response, hostVersion: metadata.applicationVersion, network: mcpAppNetworkPolicy(response.network) });
    } catch (cause) {
      setError(message(cause));
    } finally {
      setLoading(false);
    }
  }
  return <section className="transcript-mcp-app">
    <button className="button button--ghost" type="button" disabled={loading}
      onClick={() => app ? setApp(undefined) : void open()}>
      {loading ? "Opening app…" : app ? "Close app" : error ? "Retry app" : "Open app"}
    </button>
    {error && <p role="status">{error} View the tool result below.</p>}
    {app?.network && !networkGranted && <div>
      <p>Allow this app to access these sites?</p>
      <ul>{[...new Set([...app.network.resourceDomains, ...app.network.connectDomains])].map(origin => <li key={origin}>{origin}</li>)}</ul>
      <button type="button" className="button button--ghost" onClick={() => {
        setApp(undefined);
        setError("Network access declined.");
      }}>Decline</button>
      <button type="button" className="button button--primary" onClick={() => setNetworkGranted(true)}>Allow for this view</button>
    </div>}
    {app && (!app.network || networkGranted) && <McpAppFrame
      key={String(canCallTools)}
      app={app}
      callTool={canCallTools ? api.callMcpAppTool : undefined}
      request={request}
      onFailure={reason => {
        setApp(undefined);
        setError(reason);
      }}
    />}
  </section>;
}

type Approval = { id: string | number; tool: string; args: Record<string, unknown> };

// A transcript may contain several open apps. Route each message directly to
// the registered child, and detach the desktop listener when the last app closes.
const frameReceivers = new Map<MessageEventSource, (event: MessageEvent) => void>();

function routeAppMessage(event: MessageEvent) {
  if (event.origin !== "null" || event.data?.jsonrpc !== "2.0") return;
  const source = event.source;
  if (source) frameReceivers.get(source)?.(event);
}

function McpAppFrame(props: {
  app: OpenApp;
  callTool?: AppApi["callMcpAppTool"];
  request: ReadMcpAppRequest;
  onFailure: (reason: string) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [approval, setApproval] = useState<Approval>();
  const [notice, setNotice] = useState("");
  const [height, setHeight] = useState(320);
  const loaded = useRef(false);
  const srcDoc = useMemo(() => `<!doctype html><meta http-equiv="Content-Security-Policy" content="${documentPolicy(props.app.network)}">${props.app.html}`,
    [props.app.html, props.app.network]);
  const decide = useRef<((allow: boolean) => void) | undefined>(undefined);
  const current = useRef(props);
  current.current = props;
  useLayoutEffect(() => {
    const child = frame.current?.contentWindow;
    if (!child) return;
    let active = true;
    let initialized = false;
    let ready = false;
    let pending: Approval | undefined;
    let calling = false;
    const timeout = window.setTimeout(() => current.current.onFailure("The app did not connect."), 15000);
    function post(body: object) {
      if (active) child!.postMessage({ jsonrpc: "2.0", ...body }, "*");
    }
    const fail = (id: Approval["id"], code: number, reason: string) => post({ id, error: { code, message: reason } });
    decide.current = allow => {
      if (!pending) return;
      const { id, tool, args } = pending;
      pending = undefined;
      setApproval(undefined);
      if (!allow) return fail(id, -32000, "The operator declined this call.");
      const { callTool, request } = current.current;
      if (!callTool) return fail(id, -32000, "App tool calls are unavailable.");
      calling = true;
      void callTool({ ...request, binding: current.current.app.binding, tool, arguments: args }).then(
        result => post({ id, result }),
        error => {
          fail(id, -32000, message(error));
          if (active) setNotice(message(error));
        },
      ).finally(() => { calling = false; });
    };
    function receive(event: MessageEvent) {
      const { id, method, params } = event.data;
      const { app, callTool } = current.current;
      if (id === undefined) {
        if (initialized && !ready && method === "ui/notifications/initialized") {
          ready = true;
          window.clearTimeout(timeout);
          post({ method: "ui/notifications/tool-input", params: { arguments: app.arguments } });
          post({ method: "ui/notifications/tool-result", params: app.result });
        } else if (ready && method === "ui/notifications/size-changed" && Number.isFinite(params?.height)) {
          setHeight(Math.min(800, Math.max(120, Math.ceil(params.height))));
        }
        return;
      }
      if (typeof id !== "number" && typeof id !== "string") return;
      if (method === "ui/initialize" && !initialized) {
        initialized = true;
        post({ id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "PwrAgent", version: app.hostVersion },
          hostCapabilities: { serverResources: {}, sandbox: { permissions: {}, csp: app.network ?? {} }, ...(callTool ? { serverTools: {} } : {}) },
          hostContext: { displayMode: "inline", platform: "desktop" },
        } });
      } else if (method === "ping") {
        post({ id, result: {} });
      } else if (ready && method === "resources/read") {
        if (params?.uri !== app.resourceUri) return fail(id, -32000, "This view has access only to its own app document.");
        post({ id, result: { contents: [{ uri: app.resourceUri, mimeType: "text/html;profile=mcp-app", text: app.html }] } });
      } else if (ready && method === "tools/call" && callTool) {
        const args = params?.arguments ?? {};
        if (typeof params?.name !== "string" || !params.name.trim() || params.name.length > 256
          || typeof args !== "object" || Array.isArray(args)) return fail(id, -32602, "Invalid app tool call.");
        if (pending || calling) return fail(id, -32000, "Another app call is in progress.");
        try {
          if (JSON.stringify(args).length > 128 * 1024) throw new Error();
        } catch { return fail(id, -32602, "App tool arguments must be bounded JSON."); }
        pending = { id, tool: params.name, args };
        setApproval(pending);
        setNotice("");
      } else {
        fail(id, -32601, "This app operation is unavailable.");
      }
    }
    frameReceivers.set(child, receive);
    if (frameReceivers.size === 1) window.addEventListener("message", routeAppMessage);
    return () => {
      active = false;
      decide.current = undefined;
      window.clearTimeout(timeout);
      frameReceivers.delete(child);
      if (!frameReceivers.size) window.removeEventListener("message", routeAppMessage);
    };
  }, []);
  return <>
    <iframe ref={frame} title={`App from ${props.app.server}`} sandbox="allow-scripts"
      referrerPolicy="no-referrer" hidden={Boolean(approval)} height={height}
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; fullscreen 'none'"
      onLoad={() => {
        if (loaded.current) props.onFailure("The app navigated away. Reopen it to reconnect.");
        loaded.current = true;
      }}
      srcDoc={srcDoc} />
    {approval && <div>
      <p>Allow {props.app.server} to call <strong>{approval.tool}</strong> with these arguments?</p>
      <pre>{JSON.stringify(approval.args, null, 2)}</pre>
      <button type="button" className="button button--ghost" onClick={() => decide.current?.(false)}>Decline</button>
      <button type="button" className="button button--primary" onClick={() => decide.current?.(true)}>Allow once</button>
    </div>}
    {notice && <p role="status">{notice}</p>}
  </>;
}
