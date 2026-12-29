import { expect, it } from "vitest";
import { checkAgentMcpRequest } from "../agent-tools/agent-tool-mcp-modern";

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
    ]) {
      expect(checkAgentMcpRequest(call("read", meta), legacy, headers)).toMatchObject({
        kind: "error", status: 400, response: { id: 0, error: { code: -32602 } },
      });
    }
    expect(checkAgentMcpRequest([legacyRequest, call("read")], legacy, headers)).toMatchObject({
      kind: "error", status: 400, response: { error: { code: -32600 } },
    });
  }
});
