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
      expect(consolidateMemory(snapshot, now)).toMatchObject({ snapshot, changes: [] });
      expect(snapshot.notes).toContainEqual(locked);
      expect(Buffer.byteLength(snapshot.index)).toBeLessThanOrEqual(AGENT_MEMORY_INDEX_BYTES);
      for (const n of snapshot.notes) expect(Buffer.byteLength(n.content)).toBeLessThanOrEqual(AGENT_MEMORY_NOTE_BYTES);
    },
  ), { numRuns: 15 });
});

it("prefers pinned entries, suggests near duplicates across files and archives expired summaries", () => {
  const keep = note("keep", "<!-- pinned -->\nBuild once.", 0);
  const { snapshot, suggestions } = consolidateMemory({ index: "BUILD  ONCE!\nNext\nnext.", archive: "",
    notes: [note("old", "Former guidance\nDetails", 0), note("dup", "build once"), keep] }, now);
  expect(snapshot.notes).toEqual([keep, note("dup", "build once")]);
  expect(snapshot.index).toBe("BUILD  ONCE!\nNext\nnext.");
  expect(suggestions).toContainEqual({ file: "note-dup.md", similarTo: "note-keep.md" });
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
    notes: [note("new", "release"), note("old", "release", now - 1), note("expired", "ancient", 1)],
  }, now);
  expect(snapshot.index).toBe("- new: Release checklist");
  expect(snapshot.notes.map((n) => n.id)).toEqual(["new"]);
  expect(consolidateMemory(snapshot, now)).toMatchObject({ snapshot, changes: [] });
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
  expect(snapshot.notes).toHaveLength(4);
});

it("retains distinct paths, YAML and flags, only collapsing exact LF-equivalent copies", () => {
  const entries = ["src/api.ts", "src/API.ts", "-X", "-x", "a:\n  b", "a:\nb", "a:\r\n  b"];
  const { snapshot, suggestions } = consolidateMemory({ index: "", archive: "",
    notes: entries.map((content, i) => note(String(i), content)) }, now);
  expect(snapshot.notes.map((n) => n.content)).toEqual(entries.slice(0, -1));
  expect(suggestions).toHaveLength(3);
});

it("ages unused material but exempts recent reads and repeated retrievals", () => {
  const old = note("old", "keep", 1);
  for (const usage of [
    { readCount: 1, lastReadAt: now, recallCount: 0, lastRecalledAt: 0 },
    { readCount: 0, lastReadAt: 0, recallCount: 10, lastRecalledAt: 1 },
  ]) {
    const { snapshot } = consolidateMemory({ index: "", archive: "",
      notes: [{ ...old, usage }, note("cold", "retire", 1)] }, now);
    expect(snapshot.notes.map((n) => n.id)).toEqual(["old"]);
  }
});

it("selects a decision beyond the static prefix and charges only delivered hits to the byte budget", async () => {
  const { recallMemory } = await import("../memory-recall");
  const index = "x".repeat(3000) + "\nNeptune migration guide";
  const notes = Array.from({ length: 10 }, (_, i) => note("id-" + i,
    (i === 0 ? "y".repeat(12000) + " " : "") + "Neptune " + i + " " + "<".repeat(600)));
  const result = await recallMemory({ index, notes, archive: "" }, "Neptune", now, true);
  const prompt = memoryContext("<".repeat(4096), result.content, result.content);
  expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(8192);
  expect(prompt).toContain("Neptune");
  expect(result.hits.length).toBeGreaterThan(0);
  expect(result.hits.length).toBeLessThan(notes.length);
  for (const n of notes) expect(result.hits.includes(n.id)).toBe(prompt.includes(n.id + ": "));
});

it("pins local embedding space for a paraphrase and never sends startup tasks to an external provider", async () => {
  const { recallMemory } = await import("../memory-recall");
  const snapshot = { index: "", notes: [note("deploy", "ship it"), note("manual", "instructions")], archive: "" };
  const space = { id: "local-v1", locality: "local" as const, dimensions: 2, queryPrefix: "", documentPrefix: "" };
  const embed = vi.fn(async ({ inputs }: { inputs: readonly string[] }) => ({
    space, vectors: inputs.map((input) => input === "instructions" ? [0, 1] : [1, 0]),
  }));
  const port = { describe: () => space, embed };
  await recallMemory(snapshot, "release", now, true, { ...port, describe: () => ({ ...space, locality: "external" }) });
  await recallMemory(snapshot, "release", now, false, { ...port, describe: () => ({ ...space, locality: "external" }) });
  expect(embed).not.toHaveBeenCalled();
  expect((await recallMemory(snapshot, "release", now, false, port)).hits).toEqual(["deploy"]);
  expect(embed.mock.calls.map(([args]) => args)).toMatchObject([
    { purpose: "query", expectedSpaceId: space.id }, { purpose: "document", expectedSpaceId: space.id },
  ]);
  embed.mockResolvedValueOnce({ space: { ...space, id: "other" }, vectors: [[1, 0]] });
  expect((await recallMemory(snapshot, "manual", now, false, port)).hits).toEqual(["manual"]);
});

it("delivers consulted and superseding decisions instead of resurrecting expired instructions", async () => {
  const { recallMemory } = await import("../memory-recall");
  for (const [role, project] of [["lead", "alpha"], ["worker", "beta"]] as const) {
    const prefix = "x".repeat(3100) + "\n";
    const evergreen = { ...note("test", role + " zephyr smoke suite", 0),
      usage: { readCount: 1, lastReadAt: now, recallCount: 0, lastRecalledAt: 0 } };
    const roles = { index: prefix + evergreen.content, notes: [evergreen], archive: "" };
    const projects = { index: prefix + project + " zephyr staging", notes: [
      note("old", "zephyr obsolete production", 0), note("current", project + " zephyr staging"),
    ], archive: "" };
    const baseline = memoryContext("private", roles.index, projects.index);
    const selected = memoryContext("private", (await recallMemory(roles, "zephyr", now, true)).content,
      (await recallMemory(projects, "zephyr", now, true)).content);
    for (const fact of [evergreen.content, project + " zephyr staging"]) {
      expect(baseline).not.toContain(fact);
      expect(selected).toContain(fact);
    }
    expect(selected).not.toContain("obsolete");
    expect(selected).not.toContain(project === "alpha" ? "beta" : "alpha");
    expect(Buffer.byteLength(selected)).toBeLessThanOrEqual(8192);
  }
});

it("budgets exact PWR-847 prefixes and grants no external permission", async () => {
  const { recallMemory } = await import("../memory-recall");
  const space = { id: "v1", dimensions: 2, locality: "local" as const, queryPrefix: "🔍 ", documentPrefix: "文 " };
  const notes = Array.from({ length: 128 }, (_, i) => note("id-" + i, i + "𐐷".repeat(1000)));
  const batches: { purpose: string; inputs: readonly string[] }[] = [];
  await recallMemory({ index: "", notes, archive: "" }, "𐐷".repeat(1024), now, false, {
    describe: () => space,
    embed: async (request) => {
      batches.push(request);
      return { space, vectors: request.inputs.map(() => [1, 0]) };
    },
  });
  expect(batches.map((b) => b.inputs.length)).toEqual([1, ...Array(8).fill(16)]);
  for (const batch of batches) {
    expect(batch).not.toHaveProperty("allowExternal");
    const prefix = batch.purpose === "query" ? space.queryPrefix : space.documentPrefix;
    const sizes = batch.inputs.map((input) => Buffer.byteLength(prefix + input));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(4096);
    expect(sizes.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(32768);
  }
});

it("only rewrites bullet pointers and preserves URLs and colon prose on expiry or merge", async () => {
  const { recallMemory } = await import("../memory-recall");
  const prose = ["https://example.com", "- https://example.org", "status: continue", "status:ready", "https: documentation"];
  const index = [...prose, "- https: reference", "* status: plan"].join("\n");
  const source = { index, archive: "", notes: [note("https", "secure", 0), note("status", "running", 0)] };
  expect(consolidateMemory(source, now).snapshot.index).toBe(prose.join("\n"));
  expect((await recallMemory(source, "unrelated", now, true)).content).toBe(prose.join("\n"));
  source.notes.push(note("web", "secure"), note("task", "running"));
  expect(consolidateMemory(source, now).snapshot.index).toBe([...prose, "- web: reference", "* task: plan"].join("\n"));
});

it("treats sentence periods symmetrically and preserves identifier and path punctuation", async () => {
  const { recallMemory } = await import("../memory-recall");
  for (const token of ["Neptune", "src/API.ts", "v1.2.3", ".env.local", "../work/file.ts"]) {
    for (const [suffix, ending] of [[".", ""], ["", "."], ["...", "."]]) {
      const snapshot = { index: "", archive: "", notes: [
        note("correct", "Deploy " + token + suffix), note("other", "Deploy " + token + ".bak"),
      ] };
      const result = await recallMemory(snapshot, token + ending, now, false);
      expect(result.hits).toEqual(["correct"]);
    }
  }
});

it("falls back to lexical recall across the whole scope if the final vector batch fails", async () => {
  const { recallMemory } = await import("../memory-recall");
  const space = { id: "space", locality: "local" as const, dimensions: 2, queryPrefix: "", documentPrefix: "" };
  const notes = Array.from({ length: 17 }, (_, i) => note("item-" + i, i === 0 ? "exact" : "text " + i));
  let calls = 0;
  const result = await recallMemory({ index: "", notes, archive: "" }, "exact", now, false, {
    describe: () => space,
    embed: async ({ inputs }) => {
      if (++calls === 3) throw Error("unavailable");
      return { space, vectors: inputs.map(() => [1, 0]) };
    },
  });
  expect(result.hits).toEqual(["item-0"]);
  expect(calls).toBe(3);
});
