import fc from "fast-check";
import { expect, it } from "vitest";
import { createEmbeddingService, createEmbeddingSpace } from "@pwragent/owner-core/embeddings";
import { KnowledgeService } from "../knowledge/knowledge-service";
import { cleanText, projectIdentity, type KnowledgeNote } from "../knowledge/knowledge-store";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const space = createEmbeddingSpace({
  provider: "local", locality: "local", model: "test", configVersion: "1", dimensions: 2,
  queryPrefix: "", documentPrefix: "",
}, "local");
const project = { projectKey: "directory:/test", query: "release", semantic: true };
const note = (id: number, text = "release " + id): KnowledgeNote => ({
  citation: "n" + id, text, scope: "project", updatedAt: 1_700_000_000_000 + id,
});
const noChange = async (): Promise<never> => { throw Error("read only"); };
const readOnly = {
  change: noChange, purgeRole: noChange, reconcileRoles: noChange,
  observe: () => ({ current: () => true, release: () => {} }),
};

it("drops a citation deleted while embedding documents", async () => {
  let rows = [note(1)];
  const service = new KnowledgeService({ read: async () => rows, ...readOnly }, createEmbeddingService(() => ({
    space, async embed(_inputs, purpose) {
      if (purpose === "document") rows = [];
      return { vectors: [[1, 0]] };
    },
  })));
  expect(await service.recall(project)).toMatchObject({ mode: "lexical", fallback: "evidence_changed", hits: [] });
});

it("never sends a note removed during query embedding", async () => {
  let rows = [note(1)];
  const sent: string[] = [];
  const service = new KnowledgeService({ read: async () => rows, ...readOnly }, createEmbeddingService(() => ({
    space, async embed(inputs) {
      rows = [];
      sent.push(...inputs);
      return { vectors: [[1, 0]] };
    },
  })));
  await service.recall(project);
  expect(sent).toEqual(["release"]);
});

it("bounds reads and documents independently of corpus size, unrelated projects and repeated text", async () => {
  const n = Number(process.env.KNOWLEDGE_SCALE ?? 64);
  const rows = Array.from({ length: n }, (_, i) => note(i));
  let reads = 0;
  const batches: number[] = [];
  const service = new KnowledgeService({
    read: async (identity, scope) => {
      expect(identity.projectKey).toBe(project.projectKey);
      reads++;
      return scope === "project" ? rows : rows.map(row => ({ ...row, scope }));
    },
    ...readOnly,
  }, createEmbeddingService(() => ({
    space, async embed(inputs) {
      batches.push(inputs.length);
      return { vectors: inputs.map(() => [1, 0]) };
    },
  })));
  const result = await service.recall({ ...project, roleId: "builder", limit: 10 });
  if (process.env.KNOWLEDGE_SCALE) console.log({ n, reads, batches, hits: result.hits.length });
  expect({ reads, batches, unique: new Set(result.hits.map(hit => hit.text)).size }).toEqual({
    reads: 6, batches: [1, 16], unique: 10,
  });
});

it("ranks fresh evidence ahead of aging matches and suppresses secrets before retrieval", async () => {
  const clock = createSimulatedClock();
  try {
    const old = note(1);
    clock.advance(91 * 86400000);
    const recent = { ...note(2), updatedAt: clock.now() };
    const service = new KnowledgeService({ read: async () => [old, recent], ...readOnly });
    expect((await service.recall({ ...project, semantic: false })).hits).toMatchObject([
      { citation: "n2", stale: false }, { citation: "n1", stale: true },
    ]);
    expect(cleanText("Build ghp_0123456789abcdef\n-----BEGIN RSA PRIVATE KEY-----\nexample", 1024))
      .toBe("Build [redacted] [redacted]");
    expect(() => cleanText("🙂".repeat(129), 512)).toThrow();
  } finally {
    clock.restore();
  }
});

it("matches a visibility and deletion oracle across scheduled owner reads and provider responses", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("delete", "revoke", "switch", "fault"), fc.scheduler(), async (event, scheduler) => {
    let visible = true;
    let granted = true;
    let switched = false;
    let failed = false;
    let sentAfterRemoval = false;
    let calls = 0;
    const leaf = (label: string) => scheduler.schedule(Promise.resolve(), label);
    const service = new KnowledgeService({
      read: async () => {
        await leaf("read");
        return visible ? [note(1)] : [];
      },
      ...readOnly,
      observe: () => {
        const original = visible;
        return { current: () => original === visible, release: () => {} };
      },
    }, createEmbeddingService(() => switched ? null : {
      space, async embed(_inputs, purpose) {
        calls++;
        if (purpose === "document" && (!visible || !granted)) sentAfterRemoval = true;
        await leaf(purpose);
        if (failed) throw Error("unavailable");
        return { vectors: [[1, 0]] };
      },
    }));
    const check = async () => {
      await leaf("grant");
      if (!granted) throw Error("forbidden");
    };
    const update = leaf("mutation").then(() => {
      if (event === "delete") visible = false;
      if (event === "revoke") granted = false;
      if (event === "switch") switched = true;
      if (event === "fault") failed = true;
    });
    const outcome = service.recall(project, check).then(
      result => ({ result, granted, visible, switched }),
      (error: unknown) => ({ error }),
    );
    let done = false;
    void Promise.all([outcome, update]).then(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const observed = await outcome;
    expect(calls).toBeLessThanOrEqual(2);
    expect(sentAfterRemoval).toBe(false);
    if ("error" in observed) {
      expect(observed.error).toMatchObject({ message: "forbidden" });
      expect(granted).toBe(false);
    } else {
      expect(observed.granted).toBe(true);
      expect(observed.result.hits.map(hit => hit.citation)).toEqual(observed.visible ? ["n1"] : []);
      if (observed.switched) expect(observed.result.mode).toBe("lexical");
    }
  }), { numRuns: dstRunCount(15) });
});

it.each(["DB_PASSWORD=abc", "AWS_SECRET_ACCESS_KEY=abc", "SECRET_KEY_BASE=abc", "GITHUB_TOKEN_CI=abc", "_authToken=abc", "--password abc", "dbPassword=abc", "passphrase: abc", "password\0=abc"])(
  "removes prefixed and split secret assignments before saving %s", field => {
    expect(cleanText("Deploy " + field, 1024)).toBe("Deploy [redacted]");
  },
);

it("never cites a note on the strength of a stopword alone", async () => {
  const service = new KnowledgeService({ read: async () => [note(1, "Stage the payload")], ...readOnly });
  expect((await service.recall({ ...project, query: "how do I sign the build", semantic: false })).hits).toEqual([]);
});

it("canonicalizes Windows project keys without collapsing case-sensitive POSIX projects", () => {
  expect(projectIdentity("directory:C:\\Repos\\Example", true)).toBe(projectIdentity("c:/repos/example/", true));
  expect(projectIdentity("/Repos/A", false)).not.toBe(projectIdentity("/repos/a", false));
});
