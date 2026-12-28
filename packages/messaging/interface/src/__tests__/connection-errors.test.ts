import { describe, expect, it } from "vitest";
import {
  isTransientMessagingConnectionError,
  MessagingConnectionError,
  messagingConnectionRetryAfterMs,
} from "../index";

function errorWith(fields: Record<string, unknown>, message = "failed"): Error {
  return Object.assign(new Error(message), fields);
}

describe("isTransientMessagingConnectionError", () => {
  // The shapes each provider SDK gives a start that failed on the network.
  it.each<[string, unknown]>([
    ["an adapter's own error", new MessagingConnectionError("unreachable")],
    ["Node fetch with no DNS", Object.assign(new TypeError("fetch failed"), {
      cause: errorWith({ code: "ENOTFOUND", syscall: "getaddrinfo" }),
    })],
    ["Node fetch on several addresses", Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new AggregateError([
        errorWith({ code: "ENETUNREACH", syscall: "connect" }),
        errorWith({ code: "ECONNREFUSED", syscall: "connect" }),
      ])),
    })],
    ["undici's connect timeout", errorWith({ code: "UND_ERR_CONNECT_TIMEOUT" })],
    ["a request that timed out", Object.assign(new Error("aborted"), { name: "AbortError" })],
    ["Slack's request error", errorWith({
      code: "slack_webapi_request_error", original: errorWith({ code: "ECONNRESET" }),
    })],
    ["Slack's 503", errorWith({ code: "slack_webapi_http_error", statusCode: 503 })],
    ["Slack's rate limit", errorWith({ code: "slack_webapi_rate_limited_error", retryAfter: 30 })],
    ["Discord's 502", errorWith({ status: 502 })],
    ["Mattermost behind a stopped server", errorWith({ status_code: 502 })],
    ["Telegram's 429", errorWith({ error_code: 429 })],
  ])("repeats %s", (_name, error) => {
    expect(isTransientMessagingConnectionError(error)).toBe(true);
  });

  it.each<[string, unknown]>([
    ["Telegram's rejected token", errorWith({ error_code: 401 })],
    ["Discord's rejected token", errorWith({ code: "TokenInvalid" })],
    ["Slack's rejected token", errorWith({
      code: "slack_webapi_platform_error", data: { error: "invalid_auth" },
    })],
    ["a refusal that wraps a network error", errorWith({
      status: 403, cause: errorWith({ code: "ECONNRESET" }),
    })],
    ["a callback port in use", errorWith({ code: "EADDRINUSE", syscall: "listen" })],
    ["a callback address this machine lacks", errorWith({
      code: "EADDRNOTAVAIL", syscall: "listen",
    })],
    ["an unknown bot", new Error("Telegram did not verify the configured bot identity.")],
    ["a string", "ECONNREFUSED"],
    ["nothing", undefined],
  ])("does not repeat %s", (_name, error) => {
    expect(isTransientMessagingConnectionError(error)).toBe(false);
  });

  it("reads an error that is its own cause", () => {
    const error = new Error("loop");
    error.cause = error;
    expect(isTransientMessagingConnectionError(error)).toBe(false);
  });
});

it("reads the provider's wait in milliseconds, up to an hour", () => {
  expect(messagingConnectionRetryAfterMs(
    new MessagingConnectionError("slow down", { retryAfterMs: 1_500 }),
  )).toBe(1_500);
  expect(messagingConnectionRetryAfterMs(errorWith({ retryAfter: 30 }))).toBe(30_000);
  expect(messagingConnectionRetryAfterMs(errorWith({ retryAfter: 1e9 }))).toBe(3_600_000);
  expect(messagingConnectionRetryAfterMs(errorWith({ retryAfter: Number.NaN }))).toBeUndefined();
  expect(messagingConnectionRetryAfterMs(new Error("offline"))).toBeUndefined();
});
