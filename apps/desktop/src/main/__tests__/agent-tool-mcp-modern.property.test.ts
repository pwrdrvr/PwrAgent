import { expect, it } from "vitest";
import {
  checkAgentMcpRequest,
  isValidMcpIdempotencyKey,
  resolveMcpRetryKey,
} from "../agent-tools/agent-tool-mcp-modern";

const revision = "2026-07-28";
const legacy = ["2025-11-25"];
const protocol = "io.modelcontextprotocol/protocolVersion";
const capabilities = "io.modelcontextprotocol/clientCapabilities";
const header = (method: string, name: string, version = revision) => new Headers({
  "Mcp-Method": method, "Mcp-Name": name, "Mcp-Protocol-Version": version,
});
const encoded = (s: string) => "=?base64?" + Buffer.from(s, "utf8").toString("base64") + "?=";
const call = (name: string, meta: object = { [protocol]: revision, [capabilities]: {} }) =>
  ({ jsonrpc: "2.0", id: 0, method: "tools/call", params: { name, _meta: meta } });

it("requires all HTTP mirrors, accepts exact UTF-8 and rejects ambiguous sentinels", () => {
  for (const value of ["read", "a b", "a\tb", "東京", " x ", "a\nb", "=?base64?eA==?="]) {
    const body = call(value);
    const safe = ["read", "a b", "a\tb"].includes(value);
    const plain = safe || value.startsWith("=?") ? value : undefined;
    for (const version of [revision, legacy[0]!, "absent"]) {
      for (const method of ["tools/call", "tools/list", "absent"]) {
        for (const name of [undefined, "other", encoded(value), encoded(value) + "x", "=?base64?AA==#?=", plain]) {
          const headers = header(method, name ?? "", version);
          if (name === undefined) headers.delete("mcp-name");
          if (version === "absent") headers.delete("mcp-protocol-version");
          if (method === "absent") headers.delete("mcp-method");
          const valid = version === revision && method === body.method && (name === encoded(value) || (safe && name === value));
          const result = checkAgentMcpRequest(body, legacy, headers);
          expect(result.kind === "error" ? result.response.error.code : result.kind).toBe(valid ? "modern" : -32020);
        }
      }
    }
  }
});

it("accepts only absent cursors for every single-page catalog on either transport", () => {
  for (const method of ["tools/list", "skills/list", "resources/list", "resources/templates/list"]) {
    for (const headers of [undefined, header(method, "")]) {
      for (const cursor of [undefined, "", "opaque", null, 1, false, {}, []]) {
        const params = { _meta: { [protocol]: revision, [capabilities]: {} }, cursor };
        const result = checkAgentMcpRequest({ jsonrpc: "2.0", id: 0, method, params }, legacy, headers);
        expect(result.kind === "error" ? result.response.error.code : result.kind)
          .toBe(cursor === undefined ? "modern" : -32602);
      }
    }
  }
});

it("keeps initialization-era traffic usable and checks modern metadata on every transport", () => {
  const legacyRequest = call("read", { threadId: "t" });
  expect(checkAgentMcpRequest(legacyRequest, legacy)).toEqual({ kind: "legacy" });
  expect(checkAgentMcpRequest(legacyRequest, legacy, new Headers({ "Mcp-Protocol-Version": legacy[0]! }))).toEqual({ kind: "legacy" });
  for (const headers of [undefined, header("tools/call", "read")]) {
    for (const meta of [
      { [protocol]: revision },
      { [capabilities]: {} },
      { [protocol]: revision, [capabilities]: null },
      { [protocol]: revision, [capabilities]: [] },
      { [protocol]: revision, [capabilities]: {}, progressToken: false },
      { [protocol]: revision, [capabilities]: {}, "io.modelcontextprotocol/related-task": null },
      { [protocol]: revision, [capabilities]: {}, "io.modelcontextprotocol/related-task": { taskId: 1 } },
    ]) {
      expect(checkAgentMcpRequest(call("read", meta), legacy, headers)).toMatchObject({
        kind: "error", status: 400, response: { id: 0, error: { code: -32602 } },
      });
    }
    for (const progressToken of [0, ""]) {
      const meta = { [protocol]: revision, [capabilities]: {}, progressToken };
      expect(checkAgentMcpRequest(call("read", meta), legacy, headers)).toEqual({ kind: "modern" });
    }
    expect(checkAgentMcpRequest([legacyRequest, call("read")], legacy, headers)).toMatchObject({
      kind: "error", status: 400, response: { error: { code: -32600 } },
    });
  }
});

it("resolves optional modern retry keys from metadata and arguments across the full state matrix", () => {
  // Independent Unicode code-point oracle matching JSON Schema maxLength.
  const validOracle = (value: unknown): value is string =>
    typeof value === "string" && value.trim().length > 0 && [...value].length <= 256;

  // Supplementary Unicode boundary: 256 emoji = 512 UTF-16 code units, 256 code points.
  expect(isValidMcpIdempotencyKey("😀".repeat(256))).toBe(true);
  expect(isValidMcpIdempotencyKey("😀".repeat(257))).toBe(false);

  const candidates: Array<{ present: boolean; value: unknown }> = [
    { present: false, value: undefined },
    { present: true, value: undefined },
    { present: true, value: "key-a" },
    { present: true, value: "key-b" },
    { present: true, value: "😀".repeat(256) },
    { present: true, value: "😀".repeat(257) },
    { present: true, value: "" },
    { present: true, value: "   " },
    { present: true, value: "x".repeat(257) },
    { present: true, value: null },
    { present: true, value: 123 },
  ];
  for (const modern of [false, true]) {
    for (const supportsRetryKey of [false, true]) {
      for (const metaCandidate of candidates) {
        for (const argCandidate of candidates) {
          const result = resolveMcpRetryKey({
            modern,
            supportsRetryKey,
            metaHasKey: metaCandidate.present,
            metaKey: metaCandidate.value,
            argHasKey: argCandidate.present,
            argKey: argCandidate.value,
          });
          if (!modern || !supportsRetryKey) {
            expect(result).toEqual({ kind: "none" });
            continue;
          }
          const hasMeta = metaCandidate.present && metaCandidate.value !== undefined;
          const hasArg = argCandidate.present && argCandidate.value !== undefined;
          if (hasMeta && hasArg && metaCandidate.value !== argCandidate.value) {
            expect(result).toEqual({ kind: "conflict" });
          } else if (!hasMeta && !hasArg) {
            expect(result).toEqual({ kind: "none" });
          } else {
            const key = hasArg ? argCandidate.value : metaCandidate.value;
            expect(result).toEqual(validOracle(key) ? { kind: "key", key } : { kind: "invalid" });
          }
        }
      }
    }
  }
});
