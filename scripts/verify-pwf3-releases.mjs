// Exercise the actual release codecs without checking out either release or
// importing a release package through the current workspace's package links.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { build } from "esbuild";
import { sample } from "../apps/desktop/src/main/__tests__/helpers/pwf3-operation-sample.ts";

const releases = [
  ["v1.6.32", "5d400acd05283ebeddad0c1b556abbfcfba997f3", 1],
  ["v1.6.33", "5f6f395b2d0c7f36f2cfe34ebc3b91ef4df83c1f", 3],
];
const require = createRequire(import.meta.url);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pwf3-releases-")));

async function bundle(root, name) {
  const outfile = join(scratch, name + ".cjs");
  const { metafile } = await build({
    stdin: {
      resolveDir: root,
      contents: [
        'export * from "@pwragent/shared/contracts/pwf3-registry";',
        'export * from "@pwragent/federation/pwf3/cbor";',
        'export * from "@pwragent/federation/pwf3-transport/native-rpc";',
      ].join("\n"),
    },
    alias: {
      "@pwragent/shared": join(root, "packages/shared/src"),
      "@pwragent/federation": join(root, "packages/federation/src"),
    },
    bundle: true, platform: "node", format: "cjs", outfile, metafile: true,
  });
  for (const path of Object.keys(metafile.inputs)) {
    if (path !== "<stdin>") assert(resolve(path).startsWith(root + sep), name + " imported " + path);
  }
  return require(outfile);
}

function unwrap(result) {
  assert(result.ok, JSON.stringify(result.error));
  return result.value;
}

function compare(old, sender, receiver, connect) {
  const session = {
    profiles: new Map(Array.from({ length: 13 }, (_, i) => [i + 1, i === 1 ? 2 : i === 12 ? connect : 1])),
    features: 0x1e8n, role: old.PeerRole.dual, peerRole: old.PeerRole.dual, peerReceiveScopes: 8191n, receiveScopes: 8191n,
  };
  const counts = { "domain.read": 0, "command.dispatch": 0, "command.receipt": 0 };
  function send(method, request, response) {
    try {
      const out = unwrap(sender.encodeNativeRequest(session, method, request));
      const params = unwrap(receiver.decodeCbor(sender.encodeCbor(out.params)));
      const incoming = unwrap(receiver.decodeNativeRequest(session, "incoming", method, params));
      assert.deepEqual(structuredClone(incoming.request), structuredClone(request));
      const reply = unwrap(receiver.encodeNativeResponse(incoming, response));
      const decoded = unwrap(sender.decodeNativeResponse(out, unwrap(sender.decodeCbor(receiver.encodeCbor(reply)))));
      assert.deepEqual(structuredClone(decoded), structuredClone(response));
      counts[method]++;
    } catch (cause) {
      throw new Error(method + "/" + request.tag, { cause });
    }
  }
  for (const [tag, q] of Object.entries(old.queries)) {
    send("domain.read", { tag, selector: sample(q.selector.describe()) }, sample(q.result.describe()));
  }
  for (const [tag, c] of Object.entries(old.commands)) {
    const key = { tag, owner: "owner", requestId: tag, target: sample(c.target.describe()) };
    const request = { ...key, typedInput: sample(c.input.describe()), createdAtMs: 2n };
    const hash = codec => createHash("sha256").update(codec.encodeCbor(codec.dispatchHashInput(request))).digest();
    const payloadHash = hash(sender);
    assert.deepEqual(hash(receiver), payloadHash, tag);
    const receipt = {
      ...key, payloadHash, acceptedAtMs: 2n, updatedAtMs: 3n, expiresAtMs: 9n,
      state: "completed", outcome: "completed", snapshot: { epoch: 1n, seq: 1n },
      ...(tag === "turn.queue" && { queueEntryId: "queue" }),
    };
    send("command.dispatch", { ...request, payloadHash }, receipt);
    send("command.receipt", key, receipt);
  }
  return counts;
}

try {
  const current = await bundle(process.cwd(), "current");
  for (const [tag, commit, connect] of releases) {
    assert.equal(execFileSync("git", ["rev-parse", tag + "^{}"], { encoding: "utf8" }).trim(), commit);
    const root = mkdtempSync(join(scratch, tag));
    const input = execFileSync("git", ["archive", commit, "packages/shared/src", "packages/federation/src/pwf3",
      "packages/federation/src/pwf3-transport/native-rpc.ts"], { maxBuffer: 64 * 1024 * 1024 });
    execFileSync("tar", ["-x", "-C", root], { input });
    const old = await bundle(root, tag);
    console.log(tag, "to current", compare(old, old, current, connect));
    console.log("current to", tag, compare(old, current, old, connect));
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
