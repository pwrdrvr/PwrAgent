type NativeForwardConfig = {
  RELAY_ORIGIN: string;
  RELAY_NATIVE_ORIGINS?: string;
};

function reply(status: number): Response {
  return new Response(null, { status, headers: { "Cache-Control": "no-store" } });
}

export async function forwardNativeFederation(request: Request, publicUrl: URL,
  config: NativeForwardConfig): Promise<Response> {
  const name = /^\/native\/([a-z0-9][a-z0-9-]{0,47})$/.exec(publicUrl.pathname)?.[1];
  if (!name || publicUrl.origin !== config.RELAY_ORIGIN || publicUrl.protocol !== "https:"
    || publicUrl.search || request.method !== "GET"
    || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return reply(404);

  let destination: URL;
  try {
    const origins = JSON.parse(config.RELAY_NATIVE_ORIGINS ?? "{}") as Record<string, unknown> | null;
    const value = origins && Object.hasOwn(origins, name) ? origins[name] : undefined;
    if (typeof value !== "string") return reply(404);
    destination = new URL(value);
  } catch {
    return reply(503);
  }

  // Local workerd can use a loopback gateway without a publicly trusted cert.
  const loopback = publicUrl.hostname === "127.0.0.1" && destination.hostname === "127.0.0.1"
    && destination.protocol === "http:";
  if ((!loopback && (destination.protocol !== "https:" || destination.hostname === publicUrl.hostname))
    || destination.origin === publicUrl.origin || destination.username || destination.password
    || destination.search || destination.hash) return reply(503);

  const headers = new Headers({ Upgrade: "websocket" });
  // Only the client's explicit Access service token can cross this hop.
  // Cookies, bearer tokens and identity assertion headers have different audiences.
  for (const header of ["CF-Access-Client-Id", "CF-Access-Client-Secret"]) {
    const value = request.headers.get(header);
    if (value) headers.set(header, value);
  }

  try {
    // Returning the upgrade directly lets the runtime own the stream. The
    // Worker never accepts the socket or reads, queues or parses messages.
    const response = await fetch(destination, { headers, redirect: "manual" });
    if (response.status === 101 && response.webSocket) return response;
    if (response.status === 401 || response.status === 403) return reply(response.status);
    return reply(502);
  } catch {
    return reply(502);
  }
}
