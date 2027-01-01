import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ForgeCreateRefused } from "../pr-status/forge-tool-contract";
import { handbackMessage, operatorPublicationPending, publishOperatorPullRequest, type OperatorPublication } from "../factory-operator-publication";
import { ctx, harness, json } from "./github-pr-tool-test-fixture";
import { automaticFixture } from "./helpers/factory-automatic-fixture";

async function publication() {
  const { item, checkout, git } = automaticFixture();
  const directory = await mkdtemp(join(tmpdir(), "operator-publication-"));
  const repository = { provider: "github" as const, host: "github.com", owner: "test", repo: "sample" };
  const repo = { full_name: "test/sample" };
  const pull = {
    number: 73, html_url: "https://github.com/test/sample/pull/73", state: "open", draft: false,
    head: { ref: "topic", sha: checkout.headOid, repo }, base: { ref: "main", sha: git.baseTipCommit, repo },
  };
  let visible = false;
  const attach = vi.fn(async () => {});
  const send = vi.fn(() => { visible = true; });
  const ports: OperatorPublication = {
    directory, item: item(), origin: repository, draft: false, attach,
    request: async () => visible ? [pull] : [],
    git: async (_, args) => {
      if (args[0] === "remote") return "https://github.com/test/sample.git";
      if (args[0] === "ls-remote") return checkout.headOid + "\trefs/heads/topic\n" + git.baseTipCommit + "\trefs/heads/main";
      if (args[0] === "status") return "# branch.oid " + checkout.headOid + "\n# branch.head topic";
      if (args.includes("log")) return "G";
      throw new Error("Unexpected Git operation");
    },
    authorize: async () => () => {},
    execute: async prepare => {
      const check = await prepare(repository, "topic");
      check();
      send();
      throw new Error("Acknowledgement lost");
    },
  };
  return { ports, send, attach, checkout, pull, reveal: () => { visible = true; },
    close: () => rm(directory, { recursive: true, force: true }) };
}

it("two publishers and a restart can only deliver one exact PR, including a lost acknowledgement", async () => {
  const f = await publication();
  try {
    const run = () => publishOperatorPullRequest({ ...f.ports });
    await Promise.allSettled([run(), run()]);
    await expect(run()).resolves.toMatchObject({ number: 73, attachedToThread: true, factory: { reconciled: true } });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.attach).toHaveBeenCalledExactlyOnceWith(f.pull.html_url);
  } finally {
    await f.close();
  }
});

it("never resends on a negative lookup after an uncertain result, then reconciles after reconnect", async () => {
  const f = await publication();
  try {
    f.send.mockImplementation(() => {});
    for (const _ of [1, 2]) await expect(publishOperatorPullRequest(f.ports)).rejects.toThrow("PR unconfirmed");
    expect(await operatorPublicationPending(f.ports.directory, f.ports.item)).toBe(true);
    expect(await operatorPublicationPending(f.ports.directory, { ...f.ports.item, branch: "other" })).toBe(false);
    f.reveal();
    await expect(publishOperatorPullRequest(f.ports)).resolves.toMatchObject({ number: 73 });
    expect(await operatorPublicationPending(f.ports.directory, f.ports.item)).toBe(false);
    expect(f.send).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it.each(["tip", "lease", "existing", "repository"])("refuses a changed %s before submission", async cause => {
  const f = await publication();
  try {
    const execute = f.ports.execute;
    let held = true;
    if (cause === "existing") f.reveal();
    f.ports.authorize = async () => () => { if (!held) throw new Error("Lease lost"); };
    f.ports.execute = async prepare => {
      if (cause === "tip") f.checkout.headOid = "c".repeat(40);
      if (cause === "lease") held = false;
      return execute((repo, head) => prepare(cause === "repository" ? { ...repo, repo: "elsewhere" } : repo, head));
    };
    await expect(publishOperatorPullRequest(f.ports)).rejects.toThrow();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.attach).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it.each(["lease", "forbidden", "rejected"])("frees only the unsent or refused create after %s", async code => {
  const f = await publication();
  try {
    let held = true;
    const authorize = async () => () => { if (!held) throw new Error("Lost lease"); };
    await expect(publishOperatorPullRequest({ ...f.ports, authorize, execute: async prepare => {
      const dispatch = await prepare({ ...f.ports.origin, provider: "github" }, "topic");
      held = code !== "lease";
      dispatch();
      throw new ForgeCreateRefused(code, "GitHub denied this create");
    } })).rejects.toThrow(code === "lease" ? "Lost lease" : "GitHub denied this create");
    await expect(publishOperatorPullRequest(f.ports)).resolves.toMatchObject({ number: 73 });
    expect(f.send).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it("confirms the actual result when main advances, the turn ends and the list still lags", async () => {
  const f = await publication();
  try {
    const { ports, pull } = f;
    ports.item.git.baseTipCommit = "c".repeat(40);
    ports.execute = async prepare => {
      (await prepare({ ...ports.origin, provider: "github" }, "topic"))();
      ports.authorize = async () => { throw new Error("Turn ended"); };
      return { pullRequest: { ...pull, url: pull.html_url, head: { ...pull.head, repository: pull.head.repo.full_name } } };
    };
    await expect(publishOperatorPullRequest(ports)).resolves.toMatchObject({ number: 73, attachedToThread: true, factory: { reconciled: false } });
    expect(f.attach).toHaveBeenCalledOnce();
    f.reveal();
    ports.item.git.baseTipCommit = "d".repeat(40);
    ports.item.policyKey = "revised";
    await expect(publishOperatorPullRequest(ports)).resolves.toMatchObject({ number: 73, factory: { reconciled: true } });
    expect(f.attach).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it("explains exact receipts despite a live turn and never credits an old range", () => {
  const f = automaticFixture();
  f.activity.agentRunning = true;
  const item = f.item();
  const pins = { headOid: item.headOid!, baseOid: item.git.baseTipCommit!, policyKey: item.policyKey, at: 10 };
  item.run = { ...f.identity, workflowId: "pr-late", updatedAt: 10, resumedGates: [],
    failed: { ...pins, stepId: "review", reason: "Denied" }, done: [{ ...pins, stepId: "investigate" }] };
  expect(handbackMessage(item, false)).toContain("Investigate · passed");
  expect(handbackMessage(item, false)).toContain("/review · failed");
  item.git.baseTipCommit = "f".repeat(40);
  expect(handbackMessage(item, false)).not.toContain("· passed");
});

it.each(["checkout", "turn"])("checks the live %s after approving reconciliation and before first attachment", async cause => {
  const f = await publication();
  try {
    f.send.mockImplementation(() => {});
    await expect(publishOperatorPullRequest(f.ports)).rejects.toThrow("PR unconfirmed");
    f.reveal();
    await expect(publishOperatorPullRequest(f.ports, true)).resolves.toEqual({ reconcile: true });
    const original = f.ports.authorize;
    const head = f.checkout.headOid;
    if (cause === "checkout") f.checkout.headOid = "c".repeat(40);
    else f.ports.authorize = async () => { throw new Error("Turn ended"); };
    await expect(publishOperatorPullRequest(f.ports, false, true)).rejects.toThrow();
    expect(f.attach).not.toHaveBeenCalled();
    expect(await operatorPublicationPending(f.ports.directory, f.ports.item)).toBe(true);
    f.checkout.headOid = head;
    f.ports.authorize = original;
    await expect(publishOperatorPullRequest(f.ports, false, true)).resolves.toMatchObject({ attachedToThread: true });
    expect(f.attach).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledOnce();
  } finally {
    await f.close();
  }
});

it.each(["cancel during discovery", "409", "502"])("distinguishes %s from a lost create before retrying", async cause => {
  const f = await publication();
  try {
    const { directory, item } = f.ports;
    const path = join(directory, "fixture.png");
    await writeFile(path, "png");
    const abort = new AbortController();
    const { calls, client } = harness(() => json({ message: "denied" }, Number(cause)), async (_, options) => {
      abort.abort();
      options.beforeDispatch!();
      throw new Error("Unexpected spawn");
    });
    const execute: OperatorPublication["execute"] = prepareCreate => client.execute("create_pull_request", {
      title: "Fixture", head: "topic", base: "main",
      ...(cause === "cancel during discovery" ? { attachments: [{ path }] } : {}),
    }, ctx({ repository: { ...f.ports.origin, provider: "github" }, directories: [directory],
      signal: abort.signal, prepareCreate }));
    await expect(publishOperatorPullRequest({ ...f.ports, execute })).rejects.toThrow();
    expect(calls.filter(call => call.method === "POST")).toHaveLength(cause === "cancel during discovery" ? 0 : 1);
    if (cause === "cancel during discovery") expect(abort.signal.aborted).toBe(true);
    expect(await operatorPublicationPending(directory, item)).toBe(cause === "502");
    if (cause === "502") {
      await expect(publishOperatorPullRequest(f.ports)).rejects.toThrow("PR unconfirmed");
      expect(f.send).not.toHaveBeenCalled();
    } else {
      await expect(publishOperatorPullRequest(f.ports)).resolves.toMatchObject({ number: 73 });
      expect(f.send).toHaveBeenCalledOnce();
    }
  } finally {
    await f.close();
  }
});
