import fc from "fast-check";
import { beforeEach, expect, it, vi } from "vitest";
import type { ThreadGitRunner } from "../app-server/thread-git-actions";
import { createFactoryLaunchPublisher } from "../factory-launch-publish";
import { readFactoryLaunchRemote } from "../factory-launch-git";
import { createFactoryLaunchPull } from "../factory-launch-forge";
import { origin, url } from "./helpers/factory-publish-fixture";
import { factoryLaunchDescription } from "../factory-launch-forge";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { checkpoint, recordingForge } from "./helpers/factory-publish-fixture";

// Keep the same exclusive-create semantics and schedule every owner-facing await.
// Named Git regressions exercise the real filesystem, signed work and remote.
const files = vi.hoisted(() => new Map<string, string>());
vi.mock("proper-lockfile", () => ({
  lock: async (path: string) => {
    const key = path + ".lock";
    if (files.has(key)) throw Object.assign(new Error("busy"), { code: "ELOCKED" });
    files.set(key, "held");
    return async () => { files.delete(key); };
  },
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    unlink: async (path: string) => {
      if (!String(path).replaceAll("\\", "/").startsWith("/profile/publication/")) return fs.unlink(path);
      if (!files.delete(path)) throw new Error("missing");
    },
    mkdir: async (path: string) => String(path).replaceAll("\\", "/") === "/profile/publication" ? undefined : fs.mkdir(path),
    readFile: async (path: string) => {
      if (!String(path).replaceAll("\\", "/").startsWith("/profile/publication/")) return fs.readFile(path);
      if (!files.has(path)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(path);
    },
    writeFile: async (path: string, data: string, options: { flag: string }) => {
      if (!String(path).replaceAll("\\", "/").startsWith("/profile/publication/")) return fs.writeFile(path, data, options);
      if (options.flag !== "wx" || files.has(path)) throw new Error("collision");
      files.set(path, data);
    },
  };
});

beforeEach(() => files.clear());

it("retries a pre-dispatch disconnect once and retains an uncertain rewrite", async () => {
  const input = checkpoint();
  input.step = { id: "rebase", kind: "rebase", gate: "auto", label: "Refresh" };
  const { ports } = recordingForge(input, "/profile");
  let reads = 0;
  let writes = 0;
  const git: ThreadGitRunner = async (_, args) => {
    switch (args[0]) {
      case "remote": return "https://github.com/test/demo.git";
      case "status": return "# branch.oid " + input.headOid + "\n# branch.head topic\n";
      case "fetch": case "config": case "rev-list": return "";
      case "rev-parse": return input.baseOid;
      case "ls-remote":
        if (++reads === 2) throw new Error("offline");
        return input.baseOid + "\trefs/heads/main";
      case "--no-replace-objects":
        if (args[1] === "merge-base") return "c".repeat(40);
        if (args[1] === "log") return "G";
        if (args[1] === "diff") return args.at(-2) === input.baseOid ? "M\0package.json\0" : "M\0topic.txt\0";
        break;
      case "-c":
        if (!args.includes("rebase")) break;
        writes++;
        throw new Error("lost reply");
    }
    throw new Error(args.join(" "));
  };
  const attempt = (claimId: string) => createFactoryLaunchPublisher({ ...ports, git }).advance({ ...input, claimId });
  expect(await attempt("first")).toMatchObject({ status: "blocked", reason: "offline" });
  expect(writes).toBe(0);
  expect(await attempt("retry")).toMatchObject({ status: "blocked", reason: expect.stringContaining("Local rebase stopped") });
  expect(writes).toBe(1);
  expect(await attempt("uncertain")).toMatchObject({ status: "blocked", reason: expect.stringContaining("already started") });
  expect(writes).toBe(1);
});

function simulation(schedule = async (_label: string) => {}, input = checkpoint()) {
  const { state, ports } = recordingForge(input, "/profile");
  const model = { remote: "", base: input.baseOid, pushes: 0, starts: 0, revoked: false, dirty: false };
  const git: ThreadGitRunner = async (_, args) => {
    model.starts++;
    await schedule(args.join(" "));
    switch (args[0]) {
      case "remote": return "https://github.com/test/demo.git";
      case "fetch": return "";
      case "rev-parse": return model.base;
      case "diff": return "topic.txt\0";
      case "ls-remote": return (args.includes("refs/heads/main") ? `${model.base}\trefs/heads/main\n` : "") + (model.remote ? `${model.remote}\trefs/heads/topic` : "");
      case "status": return `# branch.oid ${input.headOid}\n# branch.head topic\n` + (model.dirty ? "? mine" : "");
      case "--no-replace-objects":
        if (args[1] === "merge-base") return model.base;
        if (args[1] === "diff") return "M\0topic.txt\0";
        return "G";
      case "show": return "fix(tests): cover publication";
      case "ls-tree": return "";
      case "push":
        model.pushes++;
        model.remote = input.headOid;
        return "";
      default: throw new Error(args.join(" "));
    }
  };
  input.authorize = async () => {
    await schedule("authorize");
    if (model.revoked) throw new Error("revoked");
  };
  const publisher = () => createFactoryLaunchPublisher({
    ...ports, git,
    resolveOrigin: async () => { await schedule("origin"); return ports.resolveOrigin(); },
    validate: () => schedule("validate"), validateReview: () => schedule("review"),
    requestGithub: async (repo, request) => {
      await schedule(request.method ?? "GET");
      return ports.requestGithub(repo, request);
    },
  });
  return { publisher, input, state, model, ports };
}

it.each(["investigate", "review"])("holds refresh without current %s evidence before touching Git", async (stepId) => {
  const { input, publisher, model } = simulation();
  input.step = { id: "rebase", kind: "rebase", label: "Refresh", gate: "auto" };
  input.item.run!.done = input.item.run!.done.filter(row => row.stepId !== stepId);
  await expect(publisher().advance(input)).resolves.toMatchObject({ status: "blocked", reason: expect.stringContaining(stepId) });
  expect(model.starts).toBe(0);
});

it.each(["open_pr", "rebase", "uncertain"] as const)("reads only the original claim after a policy and base change (%s)", async (kind) => {
  const { publisher, input, state, model } = simulation();
  if (kind === "rebase") input.step = { id: "rebase", kind, label: "Refresh", gate: "auto" };
  if (kind === "uncertain") state.afterPost = async () => { throw new Error("lost"); };
  const prior = await publisher().advance(input);
  expect(prior.status).toBe(kind === "uncertain" ? "running" : "completed");
  const { projectKey, claimId, branch, baseBranch, headOid, baseOid, policyKey, step, worktreePath } = input;
  const claim = { projectKey, claimId, branch, baseBranch, headOid, baseOid, policyKey, worktreePath, planDigest: "plan" };
  const running = { stepId: step.id, startedAt: 1, claim };
  const authorize = vi.fn(async () => { throw new Error("obsolete claim"); });
  const stale = {
    ...input, resume: true, reconcileOnly: true, authorize, baseOid: "f".repeat(40), policyKey: "new-policy",
    item: { ...input.item, run: { ...input.item.run!, running } },
  };
  const effects = () => structuredClone({ files, state: [state.reads, state.posts, state.attachments, state.publications], model });
  const before = effects();
  const result = await publisher().advance(stale);
  if (kind === "uncertain") expect(result.status).toBe("running");
  else expect(result).toEqual(prior);
  claim.baseOid = stale.baseOid;
  expect((await publisher().advance(stale)).status).toBe("running");
  expect(authorize).not.toHaveBeenCalled();
  expect(effects()).toEqual(before);
});

it("two owners and duplicate wakeups cause one push and one ready PR across interleavings", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, alreadyPushed) => {
    files.clear();
    const clock = createSimulatedClock();
    try {
      const { publisher, input, state, model } = simulation((label) => scheduler.schedule(Promise.resolve(), label));
      if (alreadyPushed) model.remote = input.headOid;
      const owner = publisher();
      const other = publisher();
      let done = false;
      const outcomes = Promise.all([
        owner.advance(input), owner.advance(input), other.advance({ ...input, claimId: "racing" }),
      ]).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      expect((await outcomes).some((result) => result.status === "completed")).toBe(true);
      expect(model.pushes).toBe(alreadyPushed ? 0 : 1);
      expect(state.posts).toHaveLength(1);
      expect(state.publications).toHaveLength(1);
      expect(state.attachments).toHaveLength(1);
    } finally {
      clock.restore();
    }
  }), { numRuns: dstRunCount(12) });
});

it("checks the actual authority again after forge admission", async () => {
  const { publisher, input, state, model } = simulation();
  state.beforePost = async () => { model.revoked = true; };
  expect(await publisher().advance(input)).toMatchObject({ status: "blocked" });
  expect(model.pushes).toBe(1);
  expect(state.posts).toHaveLength(0);
});

it("adopts a confirmed push after a base change only with a fresh review and verification", async () => {
  const first = simulation();
  first.state.beforePost = async () => { first.model.base = "e".repeat(40); };
  expect((await first.publisher().advance(first.input)).status).toBe("blocked");
  expect(first.model.pushes).toBe(1);
  expect(first.state.posts).toHaveLength(0);
  const fresh = simulation(undefined, checkpoint("/project", first.input.headOid, first.model.base));
  fresh.input.claimId = "fresh";
  // An absent remote result cannot authorize another push for the same SHA.
  expect((await fresh.publisher().advance(fresh.input)).status).toBe("blocked");
  fresh.model.remote = first.model.remote;
  expect((await fresh.publisher().advance({
    ...fresh.input, threadId: "peer", item: { ...fresh.input.item, threadId: "peer" },
  })).status).toBe("blocked");
  expect((await fresh.publisher().advance({ ...fresh.input, item: {
    ...fresh.input.item, run: first.input.item.run,
  } })).status).toBe("blocked");
  expect((await fresh.publisher().advance(fresh.input)).status).toBe("completed");
  expect(fresh.model.pushes).toBe(0);
  expect(fresh.state.posts).toHaveLength(1);
});

it("a second owner seeing the first owner's PR cannot replay the CI and merge handoff", async () => {
  const { publisher, input, state } = simulation();
  expect(await publisher().advance(input)).toMatchObject({ status: "completed" });
  expect(await publisher().advance({ ...input, resume: true, claimId: "racing" })).toMatchObject({ status: "blocked" });
  expect(await publisher().advance({ ...input, resume: true })).toMatchObject({ status: "completed", prNumber: 7, prUrl: url });
  expect(state.publications).toHaveLength(1);
});

it("an ambiguous response and missing PR never authorize a second POST", async () => {
  const { publisher, input, state } = simulation();
  state.afterPost = async () => { throw new Error("lost response"); };
  expect(await publisher().advance(input)).toMatchObject({ status: "running" });
  state.rows = [];
  expect(await publisher().advance({ ...input, resume: true })).toMatchObject({ status: "blocked" });
  expect(state.posts).toHaveLength(1);
  expect(state.publications).toHaveLength(0);
});

it("two simultaneous recoveries of one acknowledged claim deliver one handoff", async () => {
  const { publisher, input, state } = simulation();
  state.afterPost = async () => { throw new Error("response lost"); };
  expect((await publisher().advance(input)).status).toBe("running");
  const resume = () => publisher().advance({ ...input, resume: true });
  const results = await Promise.all([resume(), resume()]);
  expect(state.attachments).toHaveLength(1);
  expect(state.publications).toHaveLength(1);
  expect(results.find((result) => result.status === "completed")).toMatchObject({ prNumber: 7, prUrl: url });
  expect(results.some((result) => result.status === "blocked")).toBe(false);
});

it("resumes an interrupted handoff after attachment without repeating that write", async () => {
  const { publisher, ports, state, input } = simulation();
  const observe = ports.observePublication;
  ports.observePublication = async () => { throw new Error("owner stopped"); };
  expect((await publisher().advance(input)).status).toBe("running");
  expect((await publisher().advance({ ...input, resume: true })).status).toBe("running");
  ports.observePublication = observe;
  expect((await publisher().advance({ ...input, resume: true })).status).toBe("completed");
  expect(state.attachments).toHaveLength(1);
  expect(state.publications).toHaveLength(1);
  expect(state.posts).toHaveLength(1);
});

it("replays the original publication after a lost observer acknowledgment even after a PR rename", async () => {
  const { publisher, ports, state, input } = simulation();
  const observe = ports.observePublication;
  Object.assign(state.pull, { title: "Original title" });
  ports.observePublication = async (publication) => {
    await observe(publication);
    throw new Error("lost acknowledgment");
  };
  expect((await publisher().advance(input)).status).toBe("running");
  Object.assign(state.pull, { title: "New title" });
  ports.observePublication = observe;
  expect((await publisher().advance({ ...input, resume: true })).status).toBe("completed");
  expect(state.publications).toHaveLength(2);
  expect(state.publications[1]).toEqual(state.publications[0]);
  expect(state.attachments).toHaveLength(1);
  expect(state.posts).toHaveLength(1);
});

it("retires a delivered attempt only after its own PR closes on a previous commit", async () => {
  const first = simulation();
  expect((await first.publisher().advance(first.input)).status).toBe("completed");
  const next = simulation(undefined, checkpoint("/project", "c".repeat(40)));
  next.input.claimId = "another";
  next.state.pull.number = 8;
  next.state.pull.html_url = "https://github.com/test/demo/pull/8";
  next.state.rows.push({ ...first.state.pull, state: "closed", number: 20 });
  expect((await next.publisher().advance(next.input)).status).toBe("blocked");
  next.state.rows.push({ ...first.state.pull, state: "closed" });
  expect((await next.publisher().advance(next.input)).status).toBe("completed");
  expect(next.state.posts).toHaveLength(1);
});

it("maps a local dispatch denial to cancellation before it can trip the host cooldown", async () => {
  const { ports, input } = simulation();
  await expect(createFactoryLaunchPull({ ...input, origin, remote: "delivery" }, ports.requestGithub,
    { title: "Test", body: "" }, async () => { throw new Error("lease changed"); }))
    .rejects.toMatchObject({ code: "cancelled", message: "lease changed" });
});

it("resolves both SSH aliases and rejects an alias that redirects only pushes", async () => {
  const input = checkpoint();
  const target = { ...input, origin, remote: "delivery",
    resolveSsh: async (host: string) => host === "other" ? "different.example" : "github.com" };
  let push = "work";
  const git: ThreadGitRunner = async (_, args) => {
    if (args[0] === "remote") return (args.includes("--push") ? push : "fetch") + ":test/demo.git";
    if (args[0] === "ls-remote") return input.baseOid + "\trefs/heads/main";
    return "# branch.oid " + input.headOid + "\n# branch.head topic";
  };
  await expect(readFactoryLaunchRemote(target, git)).resolves.toBeNull();
  push = "other";
  await expect(readFactoryLaunchRemote(target, git)).rejects.toThrow("destination");
});

it("fills the repository template only when the required evidence can be supplied", async () => {
  const input = checkpoint();
  const description = (file: string, template: string) => factoryLaunchDescription(input, async (_, args) => {
    if (args[0] === "ls-tree") return args.includes("--") ? ".github/PULL_REQUEST_TEMPLATE.md\0" : ".github\0";
    if (args[0] === "diff") return file;
    return args[1] === "-s" ? "fix(desktop): correct a typo" : template;
  });
  const known = "## Summary\n-\n## Screenshots\n## Verification\n-\n## Notes\n-";
  expect((await description("docs/help.md", known)).body).toContain("## Screenshots\n\nNo UI change.");
  await expect(description("src/renderer/Button.tsx", known)).rejects.toThrow("screenshots");
  await expect(description("docs/help.md", "## Special approval")).rejects.toThrow("custom PR template");
});

it.each(["stale review", "missing tests", "policy", "base", "running", "dirty", "draft", "early PR", "unknown owner"])(
  "holds before either write on %s", async (reason) => {
    const { publisher, input, state, model } = simulation();
    switch (reason) {
      case "stale review": input.item.run!.done[1]!.reviewedHeadOid = input.baseOid; break;
      case "missing tests": input.item.run!.done.pop(); break;
      case "policy": input.item.run!.done[2]!.policyKey = "old"; break;
      case "base": model.base = "e".repeat(40); break;
      case "running": input.item.agentRunning = true; break;
      case "dirty": model.dirty = true; break;
      case "draft": input.step.draft = true; break;
      case "early PR": state.rows.push({ ...state.pull, draft: true }); break;
      case "unknown owner": model.revoked = true; break;
    }
    expect((await publisher().advance(input)).status).toBe("blocked");
    expect(model.pushes).toBe(0);
    expect(state.posts).toHaveLength(0);
  },
);

it("allows one exact operator approval for ask and always sends ready", async () => {
  const { publisher, input, state, model } = simulation();
  input.openPrAuthority = "ask";
  input.step.gate = "ask";
  expect(await publisher().advance(input)).toMatchObject({ status: "blocked" });
  expect(model.pushes).toBe(0);
  const result = await publisher().advance({ ...input, approved: true });
  expect(result).toMatchObject({ status: "completed", prNumber: 7, prUrl: url });
  expect(state.posts).toMatchObject([{ draft: false }]);
});

it("coalesces duplicate wakes before Git and forge fanout", async () => {
  const { publisher, input, state, model } = simulation();
  const owner = publisher();
  await Promise.all(Array.from({ length: 8 }, () => owner.advance(input)));
  expect(state.reads).toBe(3);
  expect(model.starts).toBe(18);
  expect(state.posts).toHaveLength(1);
});
