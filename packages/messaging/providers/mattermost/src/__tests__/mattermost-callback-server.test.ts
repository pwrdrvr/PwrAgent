import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeMattermostContextHmac,
  createMattermostCallbackServer,
  generateMattermostHmacSecret,
  isAcceptedSlashCommandToken,
  parseSlashCommandBody,
} from "../mattermost-callback-server.ts";

const PORT_BASE = 47900;
let nextPort = PORT_BASE;
const TEST_CHANNEL_ID = "abcdefghijklmnopqrstu12345";
const TEST_POST_ID = "bcdefghijklmnopqrstu123456";
const TEST_TEAM_ID = "cdefghijklmnopqrstu1234567";
const TEST_USER_ID = "defghijklmnopqrstu12345678";

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

afterEach(() => {
  silentLogger.debug.mockClear();
  silentLogger.info.mockClear();
  silentLogger.warn.mockClear();
  silentLogger.error.mockClear();
});

describe("generateMattermostHmacSecret", () => {
  it("returns a non-empty hex secret", () => {
    const secret = generateMattermostHmacSecret();
    expect(secret).toMatch(/^[0-9a-f]+$/);
    expect(secret.length).toBeGreaterThan(32);
  });

  it("yields different values across calls", () => {
    expect(generateMattermostHmacSecret()).not.toBe(
      generateMattermostHmacSecret(),
    );
  });
});

describe("computeMattermostContextHmac", () => {
  it("is deterministic for identical inputs", () => {
    const params = {
      hmacSecret: "secret",
      intentId: "intent-1",
      actionId: "act",
      issuedAt: 1000,
    };
    expect(computeMattermostContextHmac(params)).toBe(
      computeMattermostContextHmac(params),
    );
  });

  it("differs when any input changes", () => {
    const base = {
      hmacSecret: "secret",
      intentId: "intent-1",
      actionId: "act",
      issuedAt: 1000,
    };
    const baseHmac = computeMattermostContextHmac(base);
    expect(computeMattermostContextHmac({ ...base, hmacSecret: "other" })).not.toBe(
      baseHmac,
    );
    expect(computeMattermostContextHmac({ ...base, intentId: "other" })).not.toBe(
      baseHmac,
    );
    expect(computeMattermostContextHmac({ ...base, actionId: "other" })).not.toBe(
      baseHmac,
    );
    expect(computeMattermostContextHmac({ ...base, issuedAt: 2000 })).not.toBe(
      baseHmac,
    );
  });
});

describe("MattermostCallbackServer", () => {
  it("settles start when stop closes the server before it begins listening", async () => {
    const server = createMattermostCallbackServer({
      port: nextPort++,
      hmacSecret: "test-secret",
      handler: vi.fn(),
      logger: silentLogger,
    });
    // stop() in the same microtask drain as listen(): Node then drops the
    // listening callback, which used to leave start() pending forever.
    const starting = server.start();
    const stopping = Promise.resolve().then(async () => server.stop());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      starting.then(() => "listened", () => "rejected"),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("still pending"), 1_000);
      }),
    ]);
    clearTimeout(timer);
    await stopping;
    expect(outcome).not.toBe("still pending");
  });

  it("acknowledges a signed one-shot retry even when the first handler throws", async () => {
    const port = nextPort++;
    const handler = vi.fn(async () => { throw new Error("after dispatch"); });
    const server = createMattermostCallbackServer({
      port, handler, hmacSecret: "test-secret", logger: silentLogger,
    });
    await server.start();
    try {
      const button = { intentId: "intent", actionId: "approval:mcp:accept" };
      const body = JSON.stringify({
        user_id: TEST_USER_ID, channel_id: TEST_CHANNEL_ID,
        context: { ...button, ...server.signContext(button) },
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await fetch(`http://127.0.0.1:${port}/`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body,
        });
        expect(response.status).toBe(200);
        await response.text();
      }
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      await server.stop();
    }
  });

  it("preserves a UTF-8 character split across HTTP chunks", async () => {
    const port = nextPort++;
    const handler = vi.fn();
    const server = createMattermostCallbackServer({
      port, handler, hmacSecret: "test-secret", logger: silentLogger,
    });
    await server.start();
    try {
      const button = { intentId: "intent", actionId: "approval:mcp:accept" };
      const body = Buffer.from(JSON.stringify({
        user_id: TEST_USER_ID, channel_id: TEST_CHANNEL_ID, user_name: "🐈",
        context: { ...button, ...server.signContext(button) },
      }));
      const split = body.indexOf("🐈") + 1;
      await new Promise<void>((resolve, reject) => {
        const post = request({ host: "127.0.0.1", port, method: "POST" }, response => {
          response.on("end", resolve).resume();
        });
        post.on("error", reject);
        post.write(body.subarray(0, split));
        post.end(body.subarray(split));
      });
      expect(handler.mock.calls[0]?.[0]).toMatchObject({ user_name: "🐈" });
    } finally {
      await server.stop();
    }
  });

  it("dispatches valid callbacks to the handler", async () => {
    const port = nextPort++;
    const handler = vi.fn();
    const hmacSecret = "test-secret";
    const server = createMattermostCallbackServer({
      port,
      hmacSecret,
      handler,
      logger: silentLogger,
    });
    await server.start();
    try {
      const issuedAt = Date.now();
      const hmac = computeMattermostContextHmac({
        hmacSecret,
        intentId: "intent-1",
        actionId: "act",
        issuedAt,
      });
      const body = {
        user_id: TEST_USER_ID,
        channel_id: TEST_CHANNEL_ID,
        post_id: TEST_POST_ID,
        context: {
          handle: "h",
          intentId: "intent-1",
          actionId: "act",
          issuedAt,
          hmac,
        },
      };
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("update");
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler.mock.calls[0]?.[0]).toMatchObject({
        user_id: TEST_USER_ID,
        channel_id: TEST_CHANNEL_ID,
      });
    } finally {
      await server.stop();
    }
  });

  it.each([-60_001, 15 * 60_000])("reports only the receipt and reason for callback age %i", async (age) => {
    const port = nextPort++;
    const handler = vi.fn();
    const onValidationRejected = vi.fn();
    let now = 1_700_000_000_000;
    const server = createMattermostCallbackServer({
      port, handler, hmacSecret: "test-secret", logger: silentLogger,
      now: () => now, onValidationRejected,
    });
    const button = { intentId: "intent", actionId: "approval:mcp:accept" };
    const context = { ...button, ...server.signContext(button) };
    now += age;
    await server.start();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        body: JSON.stringify({ user_id: TEST_USER_ID, channel_id: TEST_CHANNEL_ID, context }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ update: null });
      expect(handler).not.toHaveBeenCalled();
      expect(onValidationRejected.mock.calls).toEqual([[{
        kind: "validation", reason: "callback-validity-window", receivedAt: now,
      }]]);
    } finally {
      await server.stop();
    }
  });

  // Structurally valid callbacks get the same acknowledgment and redacted
  // signal for an incorrect, empty, or omitted credential.
  it.each(["invalid-signature", "", undefined])("silently rejects a callback with HMAC %s", async (hmac) => {
    const port = nextPort++;
    const handler = vi.fn();
    const onValidationRejected = vi.fn();
    const server = createMattermostCallbackServer({
      port,
      hmacSecret: "real-secret",
      handler,
      now: () => 2000,
      onValidationRejected,
      logger: silentLogger,
    });
    await server.start();
    try {
      const body = {
        user_id: TEST_USER_ID,
        channel_id: TEST_CHANNEL_ID,
        context: {
          handle: "h",
          intentId: "intent-1",
          actionId: "act",
          issuedAt: 1234,
          hmac,
        },
      };
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ update: null });
      expect(handler).not.toHaveBeenCalled();
      expect(onValidationRejected.mock.calls).toEqual([[{
        kind: "validation",
        reason: "callback-signature",
        receivedAt: 2000,
      }]]);
      expect(silentLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("HMAC"),
        expect.any(Object),
      );
    } finally {
      await server.stop();
    }
  });

  it("rejects malformed callback identifiers before dispatch", async () => {
    const port = nextPort++;
    const handler = vi.fn();
    const server = createMattermostCallbackServer({
      port,
      hmacSecret: "test-secret",
      handler,
      logger: silentLogger,
    });
    await server.start();
    try {
      const issuedAt = 1234;
      const hmac = computeMattermostContextHmac({
        hmacSecret: "test-secret",
        intentId: "intent-1",
        actionId: "act",
        issuedAt,
      });
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user_id: "bad\r\nuser",
          channel_id: TEST_CHANNEL_ID,
          context: {
            intentId: "intent-1",
            actionId: "act",
            issuedAt,
            hmac,
          },
        }),
      });
      expect(response.status).toBe(200);
      expect(handler).not.toHaveBeenCalled();
      expect(silentLogger.warn).toHaveBeenCalledWith(
        "messaging inbound identifier rejected",
        expect.objectContaining({
          platform: "mattermost",
          identifier_field: "user_id",
        }),
      );
    } finally {
      await server.stop();
    }
  });

  it("rejects non-POST methods with 405", async () => {
    const port = nextPort++;
    const server = createMattermostCallbackServer({
      port,
      hmacSecret: "x",
      handler: vi.fn(),
      logger: silentLogger,
    });
    await server.start();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, {
        method: "GET",
      });
      expect(response.status).toBe(405);
    } finally {
      await server.stop();
    }
  });

  it("routes form-encoded POSTs to the slash-command handler when token matches", async () => {
    const port = nextPort++;
    const interactiveHandler = vi.fn();
    const slashHandler = vi.fn();
    const validTokens = new Set(["valid-token"]);
    const server = createMattermostCallbackServer({
      port,
      hmacSecret: "x",
      handler: interactiveHandler,
      slashCommandHandler: slashHandler,
      validSlashCommandTokens: validTokens,
      logger: silentLogger,
    });
    await server.start();
    try {
      const params = new URLSearchParams({
        token: "valid-token",
        team_id: TEST_TEAM_ID,
        channel_id: TEST_CHANNEL_ID,
        user_id: TEST_USER_ID,
        user_name: "harold",
        command: "/resume",
        text: "--projects",
      });
      const response = await fetch(`http://127.0.0.1:${port}/command`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
      expect(response.status).toBe(200);
      expect(slashHandler).toHaveBeenCalledTimes(1);
      expect(interactiveHandler).not.toHaveBeenCalled();
      expect(slashHandler.mock.calls[0]?.[0]).toMatchObject({
        command: "/resume",
        text: "--projects",
        user_id: TEST_USER_ID,
        team_id: TEST_TEAM_ID,
      });
    } finally {
      await server.stop();
    }
  });

  it.each(["spoofed-token", "", undefined])("silently rejects a slash-command POST with token %s", async (token) => {
    const port = nextPort++;
    const slashHandler = vi.fn();
    const onValidationRejected = vi.fn();
    const validTokens = new Set(["valid-token"]);
    const server = createMattermostCallbackServer({
      port,
      hmacSecret: "x",
      handler: vi.fn(),
      slashCommandHandler: slashHandler,
      validSlashCommandTokens: validTokens,
      now: () => 2000,
      onValidationRejected,
      logger: silentLogger,
    });
    await server.start();
    try {
      const params = new URLSearchParams({
        team_id: TEST_TEAM_ID,
        channel_id: TEST_CHANNEL_ID,
        user_id: TEST_USER_ID,
        command: "/resume",
        text: "",
      });
      if (token !== undefined) {
        params.set("token", token);
      }
      const response = await fetch(`http://127.0.0.1:${port}/command`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({});
      expect(slashHandler).not.toHaveBeenCalled();
      expect(onValidationRejected.mock.calls).toEqual([[{
        kind: "validation",
        reason: "command-authentication",
        receivedAt: 2000,
      }]]);
      expect(silentLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("token"),
        expect.any(Object),
      );
    } finally {
      await server.stop();
    }
  });

  it("signContext produces a verifiable HMAC for matching parameters", async () => {
    const port = nextPort++;
    const server = createMattermostCallbackServer({
      port,
      hmacSecret: "shared-secret",
      handler: vi.fn(),
      logger: silentLogger,
    });
    const { hmac, issuedAt } = server.signContext({
      intentId: "intent",
      actionId: "act",
    });
    const expected = computeMattermostContextHmac({
      hmacSecret: "shared-secret",
      intentId: "intent",
      actionId: "act",
      issuedAt,
    });
    expect(hmac).toBe(expected);
  });
});

describe("parseSlashCommandBody", () => {
  it("parses a well-formed form-encoded body", () => {
    const params = new URLSearchParams({
      token: "tk",
      team_id: "team-1",
      channel_id: "channel-1",
      user_id: "user-1",
      user_name: "harold",
      command: "/resume",
      text: "--projects",
      trigger_id: "tr-1",
    });
    const body = parseSlashCommandBody(params.toString());
    expect(body).toMatchObject({
      token: "tk",
      team_id: "team-1",
      channel_id: "channel-1",
      user_id: "user-1",
      user_name: "harold",
      command: "/resume",
      text: "--projects",
      trigger_id: "tr-1",
    });
  });

  it("returns undefined when required fields are missing", () => {
    const params = new URLSearchParams({
      // missing token
      team_id: "team-1",
      channel_id: "channel-1",
      user_id: "user-1",
      command: "/resume",
    });
    expect(parseSlashCommandBody(params.toString())).toBeUndefined();
  });

  it("treats absent text as empty string (no args is legal)", () => {
    const params = new URLSearchParams({
      token: "tk",
      team_id: "team-1",
      channel_id: "channel-1",
      user_id: "user-1",
      command: "/status",
    });
    const body = parseSlashCommandBody(params.toString());
    expect(body?.text).toBe("");
  });
});

describe("isAcceptedSlashCommandToken", () => {
  it("accepts a token present in the registered set", () => {
    const tokens = new Set(["a", "b", "c"]);
    expect(isAcceptedSlashCommandToken("b", tokens)).toBe(true);
  });

  it("rejects a token absent from the set", () => {
    const tokens = new Set(["a", "b", "c"]);
    expect(isAcceptedSlashCommandToken("d", tokens)).toBe(false);
  });

  it("rejects against an empty set", () => {
    expect(isAcceptedSlashCommandToken("anything", new Set())).toBe(false);
  });

  it("rejects a token whose length matches but content differs (no early-exit leak)", () => {
    const tokens = new Set(["correct-secret"]);
    expect(isAcceptedSlashCommandToken("correct-decoy", tokens)).toBe(false);
  });
});
