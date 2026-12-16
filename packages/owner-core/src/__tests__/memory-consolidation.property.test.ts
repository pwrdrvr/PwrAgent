import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { AGENT_MEMORY_INDEX_BYTES, AGENT_MEMORY_NOTE_BYTES } from "@pwragent/shared/contracts/agent-memory";
import { consolidateMemory, memoryContext, sanitizeMemory } from "../memory-consolidation";

const now = 100 * 86400000;
const note = (id: string, content: string, updatedAt = now) => ({ id, content, updatedAt });

it("reaches a fixed point, respects UTF-8 limits and never evicts protected notes", () => {
  fc.assert(fc.property(
    fc.array(fc.constantFrom("x", "🦊", "foo", " Foo. ", "FOO!", "<!-- pinned -->", " ", "\n"), { size: "max", maxLength: 30 }),
    fc.integer({ min: 4094, max: 4100 }),
    (values, count) => {
      const locked = note("keep", "<!-- locked -->\nImportant", 0);
      const input = { index: values.join("\n") + "\n" + "🦊".repeat(count), archive: "",
        notes: [locked, note("large", "🦊".repeat(count)), ...values.map((v, i) => note(String(i), v))] };
      const { snapshot } = consolidateMemory(input, now);
      expect(consolidateMemory(snapshot, now)).toEqual({ snapshot, changes: [] });
      expect(snapshot.notes).toContainEqual(locked);
      expect(Buffer.byteLength(snapshot.index)).toBeLessThanOrEqual(AGENT_MEMORY_INDEX_BYTES);
      for (const n of snapshot.notes) expect(Buffer.byteLength(n.content)).toBeLessThanOrEqual(AGENT_MEMORY_NOTE_BYTES);
    },
  ), { numRuns: 15 });
});

it("prefers pinned entries, folds near duplicates across files and archives expired summaries", () => {
  const keep = note("keep", "<!-- pinned -->\nBuild once.", 0);
  const { snapshot } = consolidateMemory({ index: "BUILD  ONCE!\nNext\nnext.", archive: "",
    notes: [note("old", "Former guidance\nDetails", 0), note("dup", "build once"), keep] }, now);
  expect(snapshot.notes).toEqual([keep]);
  expect(snapshot.index).toBe("Next");
  expect(snapshot.archive).toContain("Former guidance");
  expect(snapshot.archive).not.toContain("Details");
});

it("removes credentials even from locked text and unterminated keys", () => {
  fc.assert(fc.property(fc.constantFrom("Bearer ", "Authorization: Basic ", "api_key=", "sk-proj-", "ghp_",
    "-----BEGIN RSA PRIVATE KEY-----\n", "-----BEGIN OPENSSH PRIVATE KEY-----\n"),
  fc.stringMatching(/^[a-z0-9]{12,40}$/), (prefix, token) => {
    const dirty = "<!-- locked -->\n" + prefix + token;
    expect(sanitizeMemory(dirty)).not.toContain(token);
    const { snapshot } = consolidateMemory({ index: dirty, notes: [note("keep", dirty)], archive: dirty }, now);
    expect(JSON.stringify(snapshot)).not.toContain(token);
  }), { numRuns: 30 });
});

it("retains adjacent prose, removes the whole key and recognizes common credential forms", () => {
  const key = "-----BEGIN PRIVATE KEY-----\nprivate\n-----END PRIVATE KEY-----";
  expect(sanitizeMemory("before\n" + key + "\nafter")).toBe("before\n[redacted]\nafter");
  for (const prefix of ["authorization: Basic ", "Proxy-Authorization: ", "Bearer ", "api-key=", "apiKey: ",
    "x-api-key: ", "access_token=", "auth-token=", "api_token=", "client_secret=", "password=", "sk-",
    "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "xoxb-", "xoxp-", "xoxa-", "xoxr-", "xoxs-", "AIza", "AKIA"]) {
    expect(sanitizeMemory(prefix + "12345678\nplain")).toBe("[redacted]\nplain");
  }
});

it("redacts complete typed key blocks and quoted or camel-case credentials", () => {
  const data = "-----BEGIN RSA PRIVATE KEY-----\nprivate\n-----END RSA PRIVATE KEY-----\nkeep";
  expect(sanitizeMemory(data)).toBe("[redacted]\nkeep");
  for (const prefix of ['apiKey" : ', "accessToken=", "authToken=", "apiToken=", "clientSecret=", "Bearer  \n", "password: \n"]) {
    expect(sanitizeMemory(prefix + "secret")).toBe("[redacted]");
  }
});

it("bounds the full escaped memory envelope and reserves space for both scopes", () => {
  fc.assert(fc.property(fc.constantFrom("🦊", "<", "\u0000", "\n", '"', "\\"), (unit) => {
    const long = unit.repeat(4096);
    const prompt = memoryContext(long, "role-index" + long, "project-index" + long);
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(8192);
    expect(prompt).toContain("role-index");
    expect(prompt).toContain("project-index");
  }), { numRuns: 8 });
});

it("repairs note pointers in the index and removes references to expired notes", () => {
  const { snapshot } = consolidateMemory({
    index: "- old: Release checklist\n- expired: stale\n- new: Release checklist", archive: "",
    notes: [note("new", "release"), note("old", "Release!", now - 1), note("expired", "ancient", 1)],
  }, now);
  expect(snapshot.index).toBe("- new: Release checklist");
  expect(snapshot.notes.map((n) => n.id)).toEqual(["new"]);
  expect(consolidateMemory(snapshot, now)).toEqual({ snapshot, changes: [] });
});

it("does not mistake the last two letters of task for a token prefix", () => {
  expect(sanitizeMemory("task-instructions")).toBe("task-instructions");
});

it("classifies each note once even when sorting interleaved protected entries", () => {
  const notes = Array.from({ length: 16 }, (_, i) =>
    note(String(i), " ".repeat(256) + (i % 2 ? "<!-- pinned -->" : "") + "entry " + i));
  const contents = new Set(notes.map((entry) => entry.content));
  const checks = vi.spyOn(RegExp.prototype, "test");
  try {
    const { snapshot } = consolidateMemory({ index: "", archive: "", notes }, now);
    const scans = checks.mock.calls.filter(([value]) => contents.has(value));
    expect(scans).toHaveLength(notes.length);
    expect(new Set(scans.map(([value]) => value))).toEqual(contents);
    expect(snapshot.notes.map((entry) => entry.id).sort()).toEqual(notes.map((entry) => entry.id).sort());
  } finally {
    checks.mockRestore();
  }
});

it("preserves prose between consecutive private keys on a single line", () => {
  const key = "-----BEGIN RSA PRIVATE KEY-----secret-----END RSA PRIVATE KEY-----";
  expect(sanitizeMemory(key + "a")).toBe("[redacted]a");
  expect(sanitizeMemory(key + " keep " + key)).toBe("[redacted] keep [redacted]");
});

it("resumes scanning after malformed key labels without exposing unterminated keys", () => {
  const prefix = "-----BEGIN ".repeat(128) + "invalid\n";
  const suffix = "-----END ".repeat(128) + "invalid\n";
  const content = prefix + "-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n" + suffix;
  expect(sanitizeMemory(content)).toBe(prefix + "[redacted]");
  expect(sanitizeMemory(content + "-----END OPENSSH PRIVATE KEY-----\nkeep")).toBe(prefix + "[redacted]\nkeep");
});

it("ignores trailing punctuation while retaining long internal runs in note fingerprints", () => {
  const run = "!?.".repeat(1024);
  const keep = note("a", "intro" + run + "body");
  const plain = note("b", "intro");
  const { snapshot } = consolidateMemory({ index: "", archive: "",
    notes: [keep, plain, note("c", "INTRO" + run), note("d", keep.content + run)] }, now);
  expect(snapshot.notes).toEqual([keep, plain]);
});
