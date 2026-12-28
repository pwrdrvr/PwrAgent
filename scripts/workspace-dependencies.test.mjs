import crypto, { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { parseAllDocuments } from "yaml";

const root = new URL("../", import.meta.url);
const lock = parseAllDocuments(readFileSync(new URL("pnpm-lock.yaml", root), "utf8")).at(-1).toJS();

it.each([
  [".", "devDependencies", "esbuild"],
  ["packages/pwragent", "devDependencies", "esbuild"],
  ["apps/desktop", "dependencies", "ws"],
  ["packages/federation", "dependencies", "ws"],
  ["apps/desktop", "dependencies", "tar"],
  ["packages/federation", "dependencies", "tar"],
  ["apps/desktop", "dependencies", "prosemirror-view"],
])("%s keeps its %s specifier for %s when pnpm updates the lockfile", (dir, section, name) => {
  const manifest = JSON.parse(readFileSync(new URL(`${dir}/package.json`, root), "utf8"));
  // pnpm update --no-save checks the effective specifier after overrides.
  expect(lock.importers[dir][section][name].specifier).toBe(manifest[section][name]);
});

it("shares one ProseMirror model, transform and view across the editor", () => {
  for (const name of ["prosemirror-model", "prosemirror-transform", "prosemirror-view"]) {
    expect(Object.keys(lock.packages).filter((key) => key.startsWith(`${name}@`))).toHaveLength(1);
  }
});

it("passes an explicit SHA-256 digest for P-256 verification in Sigstore and TUF", () => {
  const desktop = createRequire(new URL("apps/desktop/package.json", root));
  const sigstore = createRequire(desktop.resolve("sigstore"));
  const tuf = createRequire(sigstore.resolve("@sigstore/tuf"));
  const { Key } = createRequire(tuf.resolve("tuf-js"))("@tufjs/models");
  const core = sigstore("@sigstore/core");
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = new Key({
    keyID: "fixture",
    keyType: "ecdsa",
    scheme: "ecdsa-sha2-nistp256",
    keyVal: { public: publicKey.export({ type: "spki", format: "pem" }) },
  });
  const data = Buffer.from('{"version":1}');
  const signature = sign("sha256", data, privateKey);
  const metadata = (version) => ({
    signatures: { fixture: { sig: signature.toString("hex") } },
    signed: { toJSON: () => ({ version }) },
  });

  // Node can infer a digest that Electron requires the caller to supply.
  const verify = vi.spyOn(crypto, "verify");
  try {
    expect(core.crypto.verify(data, publicKey, signature)).toBe(true);
    expect(core.crypto.verify(Buffer.from("changed"), publicKey, signature)).toBe(false);
    key.verifySignature(metadata(1));
    expect(() => key.verifySignature(metadata(2))).toThrow(/failed to verify/);
    expect(verify.mock.calls.map(([algorithm]) => algorithm)).toEqual(Array(4).fill("sha256"));
  } finally {
    verify.mockRestore();
  }
});
