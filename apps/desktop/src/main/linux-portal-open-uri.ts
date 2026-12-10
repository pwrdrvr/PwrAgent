import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";
import {
  DBUS_MESSAGE_TYPE,
  DBusMessageFramer,
  encodeMessage,
  externalAuthRequest,
  sessionBusAddresses,
  type DBusMessage,
  type DBusSocketAddress,
} from "./linux-dbus-wire";

/**
 * Asks the desktop portal to open a link and waits for its answer.
 *
 * `org.freedesktop.portal.OpenURI.OpenURI` returns a request handle at once.
 * The outcome arrives later as `org.freedesktop.portal.Request.Response` on
 * that handle: 0 when a handler was started, 1 when the operator cancelled
 * the app chooser, 2 for any other failure, such as a link it rejected or a
 * handler it could not start. A handler that fails after it starts still
 * answers 0; nothing on the bus reports that.
 * The portal sends `Response` only to the connection that made the request,
 * and drops the request if that connection closes first, so the call and the
 * wait share one connection.
 *
 * The handle is predictable: the portal builds it from the caller's unique
 * bus name and the `handle_token` option. Subscribing to it before the call
 * means an early answer is not missed.
 * https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Request.html
 */

export type PortalOpenUriResult =
  /** The portal's `Response` code: 0 opened, 1 cancelled, 2 failed. */
  | { kind: "responded"; response: number }
  /** The portal took the request but did not answer in time. */
  | { kind: "no-response" }
  /** No bus, no portal, or the call was refused. */
  | { kind: "failed"; message: string };

export type PortalOpenUri = (url: string, env: NodeJS.ProcessEnv) => Promise<PortalOpenUriResult>;

export interface PortalOpenUriOptions {
  /** Opens a stream to the session bus; the real socket by default. */
  connect?: (address: DBusSocketAddress) => Duplex;
  /** The uid `AUTH EXTERNAL` names; the process's own by default. */
  uid?: number;
  /** Bounds connecting, authenticating and the method call. */
  callTimeoutMs?: number;
  /** Bounds the wait for `Response` once the portal took the request. */
  responseTimeoutMs?: number;
  /** The `handle_token`; random by default. */
  token?: string;
}

const PORTAL_DESTINATION = "org.freedesktop.portal.Desktop";
const PORTAL_OBJECT_PATH = "/org/freedesktop/portal/desktop";
const PORTAL_INTERFACE = "org.freedesktop.portal.OpenURI";
const REQUEST_INTERFACE = "org.freedesktop.portal.Request";
const BUS_NAME = "org.freedesktop.DBus";
const BUS_PATH = "/org/freedesktop/DBus";
const CALL_TIMEOUT_MS = 5000;
/**
 * For a web link the portal starts the default browser without asking, and
 * answers within moments. It shows an app chooser only when no browser is
 * set or the operator asked to choose; this leaves time for that choice.
 * Closing the connection at the deadline withdraws the request, so the
 * portal will not open the link after xdg-open has.
 */
const RESPONSE_TIMEOUT_MS = 30_000;
const AUTH_LINE_LIMIT = 512;
/**
 * The portal's replies and signals are a few hundred bytes. A larger
 * message is not one this client waits for, and refusing it bounds what a
 * misbehaving bus can make the main process buffer and copy.
 */
const MAX_MESSAGE_BYTES = 1024 * 1024;

/** The request handle the portal will create for this caller and token. */
export function portalRequestPath(uniqueName: string, token: string): string {
  const sender = uniqueName.replace(/^:/, "").replaceAll(".", "_");
  return `${PORTAL_OBJECT_PATH}/request/${sender}/${token}`;
}

export async function openUriThroughPortal(
  url: string,
  env: NodeJS.ProcessEnv,
  options: PortalOpenUriOptions = {},
): Promise<PortalOpenUriResult> {
  let result: PortalOpenUriResult = { kind: "failed", message: "no session bus address" };
  for (const address of sessionBusAddresses(env)) {
    const attempt = await openUriOnBus(url, address, options);
    // Only a bus that could not be reached is worth trying the next address
    // for; a bus that answered has already seen the request.
    if (attempt.reachedBus) return attempt.result;
    result = attempt.result;
  }
  return result;
}

function openUriOnBus(
  url: string,
  address: DBusSocketAddress,
  options: PortalOpenUriOptions,
): Promise<{ result: PortalOpenUriResult; reachedBus: boolean }> {
  const connect = options.connect ?? connectSocket;
  const uid = options.uid ?? process.getuid?.() ?? 0;
  const token = options.token ?? `pwragent_${randomBytes(8).toString("hex")}`;
  const callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const responseTimeoutMs = options.responseTimeoutMs ?? RESPONSE_TIMEOUT_MS;

  return new Promise((resolve) => {
    let stream: Duplex;
    try {
      stream = connect(address);
    } catch (error) {
      resolve({ result: { kind: "failed", message: errorMessage(error) }, reachedBus: false });
      return;
    }

    let settled = false;
    let authenticated = false;
    let timer = setTimeout(() => finish({ kind: "failed", message: "the session bus did not answer" }), callTimeoutMs);
    const finish = (result: PortalOpenUriResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Closing the connection also withdraws a request still pending.
      stream.destroy();
      resolve({ result, reachedBus: authenticated });
    };

    let serial = 0;
    type ReplyHandler = (reply: DBusMessage) => void;
    /** Replies still awaited, by the serial of the call they answer. */
    const replies = new Map<number, ReplyHandler>();
    const call = (message: Omit<DBusMessage, "type" | "flags" | "serial">, onReply: ReplyHandler) => {
      serial += 1;
      replies.set(serial, onReply);
      stream.write(encodeMessage({ type: DBUS_MESSAGE_TYPE.methodCall, flags: 0, serial, ...message }));
    };
    const failOnError = (next: (reply: DBusMessage) => void): ReplyHandler => (reply) => {
      if (reply.type === DBUS_MESSAGE_TYPE.error) {
        const detail = typeof reply.body[0] === "string" ? `: ${reply.body[0]}` : "";
        finish({ kind: "failed", message: `${reply.errorName ?? "error"}${detail}` });
        return;
      }
      next(reply);
    };
    const subscribe = (handle: string, onReply: ReplyHandler) => {
      handles.add(handle);
      call({
        path: BUS_PATH,
        interface: BUS_NAME,
        member: "AddMatch",
        destination: BUS_NAME,
        signature: "s",
        body: [`type='signal',interface='${REQUEST_INTERFACE}',member='Response',path='${handle}'`],
      }, onReply);
    };

    let authText = "";
    const framer = new DBusMessageFramer(MAX_MESSAGE_BYTES);
    /** Handles to accept `Response` on: the predicted one, then the returned one. */
    const handles = new Set<string>();
    /**
     * The portal's unique name, from its OpenURI reply. Any client on the
     * bus can address a signal to this connection; only the portal's own
     * `Response` counts. The portal replies before it answers, so the name
     * is known before its `Response` can arrive.
     */
    let portalSender: string | undefined;

    const onOpenUriReply = failOnError((reply) => {
      portalSender = reply.sender;
      // A portal older than handle_token support, or one that found the
      // predicted handle taken, answers on another handle.
      const handle = reply.body[0];
      if (typeof handle === "string" && !handles.has(handle)) {
        // A bus delivers a signal addressed to this connection without a
        // match rule, but ask for it as the portal documentation does.
        subscribe(handle, () => {});
      }
      clearTimeout(timer);
      timer = setTimeout(() => finish({ kind: "no-response" }), responseTimeoutMs);
    });

    const onHelloReply = failOnError((reply) => {
      const uniqueName = reply.body[0];
      if (typeof uniqueName !== "string") {
        finish({ kind: "failed", message: "the session bus gave no unique name" });
        return;
      }
      // Subscribe before calling, so an early answer is not missed.
      subscribe(portalRequestPath(uniqueName, token), failOnError(() => {
        call({
          path: PORTAL_OBJECT_PATH,
          interface: PORTAL_INTERFACE,
          member: "OpenURI",
          destination: PORTAL_DESTINATION,
          signature: "ssa{sv}",
          // No parent window: PwrAgent has no portal window handle to give.
          body: ["", url, [["handle_token", { signature: "s", value: token }]]],
        }, onOpenUriReply);
      }));
    });

    const onAuthData = (chunk: Buffer) => {
      authText += chunk.toString("latin1");
      const lineEnd = authText.indexOf("\r\n");
      if (lineEnd < 0) {
        if (authText.length > AUTH_LINE_LIMIT) finish({ kind: "failed", message: "unreadable bus handshake" });
        return;
      }
      const line = authText.slice(0, lineEnd);
      if (!line.startsWith("OK ")) {
        finish({ kind: "failed", message: `the session bus refused authentication (${line.split(" ")[0]})` });
        return;
      }
      authenticated = true;
      stream.write("BEGIN\r\n");
      call({ path: BUS_PATH, interface: BUS_NAME, member: "Hello", destination: BUS_NAME, signature: "", body: [] }, onHelloReply);
      // Anything after the OK line would already be a message.
      const rest = Buffer.from(authText.slice(lineEnd + 2), "latin1");
      if (rest.length > 0) onMessageData(rest);
    };

    const onMessage = (message: DBusMessage) => {
      if (message.type === DBUS_MESSAGE_TYPE.signal) {
        const response = message.body[0];
        if (
          message.interface === REQUEST_INTERFACE
          && message.member === "Response"
          && message.path !== undefined
          && handles.has(message.path)
          && portalSender !== undefined
          && message.sender === portalSender
          && typeof response === "number"
        ) {
          finish({ kind: "responded", response });
        }
        return;
      }
      if (message.type !== DBUS_MESSAGE_TYPE.methodReturn && message.type !== DBUS_MESSAGE_TYPE.error) return;
      const onReply = message.replySerial === undefined ? undefined : replies.get(message.replySerial);
      if (!onReply) return;
      replies.delete(message.replySerial!);
      onReply(message);
    };

    const onMessageData = (chunk: Buffer) => {
      let messages: DBusMessage[];
      try {
        messages = framer.push(chunk);
      } catch (error) {
        finish({ kind: "failed", message: `unreadable bus message: ${errorMessage(error)}` });
        return;
      }
      for (const message of messages) {
        if (settled) return;
        onMessage(message);
      }
    };

    stream.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk;
      if (authenticated) onMessageData(bytes);
      else onAuthData(bytes);
    });
    stream.once("error", (error) => finish({ kind: "failed", message: errorMessage(error) }));
    const closed = () => finish({ kind: "failed", message: "the session bus closed the connection" });
    stream.once("end", closed);
    stream.once("close", closed);
    stream.write(externalAuthRequest(uid));
  });
}

function connectSocket(address: DBusSocketAddress): Duplex {
  // Node reaches Linux abstract sockets through a leading NUL.
  return createConnection(address.kind === "path" ? address.path : `\0${address.name}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
