import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeContinuationHandoff, encodeContinuationHandoff } from "@pwragent/federation/thread-continuation-package";
import type { ContinuationHandoffBackend } from "@pwragent/federation/thread-instance-handoff-service";
import type { ThreadHandoffPackageV3, ThreadHandoffProgress } from "@pwragent/shared/contracts/thread-instance-handoff";
import { buildThreadHandoffContinuationPrompt } from "@pwragent/shared/thread-handoff-continuation";
import { ThreadInstanceHandoffService } from "../federation/thread-instance-handoff-service";
import type { ImportInstanceThreadRequest } from "../federation/thread-instance-handoff-service";

const execute = promisify(execFile);
const roots: string[] = [];

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execute("git", ["-C", cwd, ...args], { encoding: "utf8" })).stdout;
}

type Backend = ContinuationHandoffBackend;

function fakeContinuation() {
  const backend = {
    withThreadHandoff: (async (_backend: string, _threadId: string, work: () => Promise<unknown>) => await work()) as Backend["withThreadHandoff"],
    readHandoffSource: vi.fn<Backend["readHandoffSource"]>(async () => ({ title: "Fix flaky queue test", historyDigest: "digest-1", backendLabel: "Codex" })),
    summarize: vi.fn<Backend["summarize"]>(async (params) => {
      params.onState("agent");
      return { summary: "## Goal\nShip the fix", source: "agent", warnings: [] };
    }),
    listContinuationBackends: vi.fn<Backend["listContinuationBackends"]>(async () => ["codex", "claude"]),
    startContinuation: vi.fn<Backend["startContinuation"]>(async () => ({ threadId: "continuation-thread", warnings: [] })),
    lockMovedThread: vi.fn<Backend["lockMovedThread"]>(async () => {}),
  };
  return { backend };
}

async function setup(options: {
  cwd?: string;
  capability?: boolean;
  receiverBackends?: string[];
  assertTarget?: (instanceId: string) => void;
  assertMovable?: (threadId: string) => Promise<void>;
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-continuation-handoff-"));
  roots.push(root);
  const legacy = {
    withThreadHandoff: async <T>(_threadId: string, work: () => Promise<T>) => await work(),
    exportThreadForHandoff: vi.fn(),
    archiveThread: vi.fn(),
    forkThread: vi.fn(),
    readThread: vi.fn(),
    renameThread: vi.fn(),
  };
  const senderSide = fakeContinuation();
  senderSide.backend.readHandoffSource.mockImplementation(async () => ({
    title: "Fix flaky queue test", historyDigest: "digest-1", backendLabel: "Codex",
    ...(options.cwd ? { cwd: options.cwd } : {}),
  }));
  const receiverSide = fakeContinuation();
  if (options.receiverBackends) {
    const backends = options.receiverBackends as ("codex" | "claude")[];
    receiverSide.backend.listContinuationBackends.mockImplementation(async () => backends);
  }
  const receiver = new ThreadInstanceHandoffService({
    backend: legacy, directory: path.join(root, "receiver"), localInstanceId: () => "pwr_receiver",
    push: vi.fn(), remoteImport: vi.fn(), assertTarget: vi.fn(), receipt: vi.fn(() => true), prepareTarget: vi.fn(),
    continuation: receiverSide.backend, machineLabel: () => "Studio",
  });
  const remoteImport = vi.fn(async (_instanceId: string, request: ImportInstanceThreadRequest) => await receiver.receive("pwr_sender", request));
  const prepareTarget = vi.fn(async (_instanceId: string, request: Parameters<typeof receiver.prepare>[0]) => await receiver.prepare(request));
  const push = vi.fn(async (_instanceId: string, file: string) => {
    const incoming = path.join(root, "downloads", path.basename(file));
    await mkdir(path.dirname(incoming), { recursive: true });
    await copyFile(file, incoming);
    const bytes = await readFile(incoming);
    return { path: incoming, sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  });
  const sender = new ThreadInstanceHandoffService({
    backend: legacy, directory: path.join(root, "sender"), localInstanceId: () => "pwr_sender",
    assertTarget: options.assertTarget ?? vi.fn(),
    ...(options.assertMovable ? { assertMovable: options.assertMovable } : {}),
    receipt: vi.fn(), remoteImport, prepareTarget, push,
    continuation: senderSide.backend,
    supportsContinuation: () => options.capability ?? true,
    machineLabel: (instanceId) => instanceId ? "Studio" : "Laptop",
  });
  return { root, sender, receiver, senderSide, receiverSide, remoteImport, push, prepareTarget };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("continuation handoff", () => {
  it("copies a thread to another backend with its summary and leaves the source alone", async () => {
    const { sender, senderSide, receiverSide } = await setup();
    const phases: ThreadHandoffProgress["phase"][] = [];
    const result = await sender.send({
      sourceThreadId: "source-thread", sourceBackend: "codex", targetInstanceId: "pwr_receiver", operation: "copy",
      continuation: { backend: "claude", model: "opus", summaryMode: "agent", instructions: "Run the e2e suite first." },
    }, { onProgress: (progress) => phases.push(progress.phase) });

    expect(result).toMatchObject({ backend: "claude", threadId: "continuation-thread", summarySource: "agent", sourceArchived: false });
    expect(result.sourceLocked).toBeUndefined();
    const started = receiverSide.backend.startContinuation.mock.calls[0]![0];
    expect(started).toMatchObject({ backend: "claude", model: "opus", title: "Fix flaky queue test" });
    expect(started.prompt).toContain("moved here from Laptop");
    expect(started.prompt).toContain("Run the e2e suite first.");
    expect(started.prompt).toContain("## Goal\nShip the fix");
    expect(senderSide.backend.lockMovedThread).not.toHaveBeenCalled();
    expect([...new Set(phases)]).toEqual(["summarize", "package", "send", "import"]);
  });

  it.each([
    ["a local contact", { causalMessagingSource: { ownerId: "owner", requestId: "request" } },
      { causalMessagingSource: { ownerId: "owner", requestId: "request", instanceId: "pwr_sender" } }],
    ["a contact another machine verifies", { causalMessagingSource: { ownerId: "owner", requestId: "request", instanceId: "pwr_third" } },
      { causalMessagingSource: { ownerId: "owner", requestId: "request", instanceId: "pwr_third" } }],
    ["nobody who can be verified", { causalMessagingAmbiguous: true }, { causalMessagingAmbiguous: true }],
    ["only the contact in a package that adds other origin fields",
      { causalMessagingSource: { ownerId: "owner", requestId: "request", connectionId: "c", surfaceSelector: "s", extra: "x" }, kind: "messaging", fullAccessCleared: true },
      { causalMessagingSource: { ownerId: "owner", requestId: "request", connectionId: "c", surfaceSelector: "s", instanceId: "pwr_sender" } }],
    ["the operator, or an older sender", undefined, undefined],
  ] as const)("starts the moved thread for %s", async (_name, requestedBy, received) => {
    const { sender, senderSide, receiverSide } = await setup();
    senderSide.backend.readHandoffSource.mockResolvedValue({
      historyDigest: "digest-1", backendLabel: "Codex", ...(requestedBy ? { requestedBy } : {}),
    });
    await sender.send({
      sourceThreadId: "source-thread", sourceBackend: "codex", targetInstanceId: "pwr_receiver", operation: "copy",
      continuation: { backend: "claude" },
    });
    expect(receiverSide.backend.startContinuation.mock.calls[0]![0].messageOrigin)
      .toEqual(received ? { kind: "pwragent", ...received } : undefined);
  });

  it.each([
    {}, { causalMessagingAmbiguous: false }, { causalMessagingSource: { ownerId: "owner" } }, "contact",
  ])("refuses a package whose contact is malformed: %j", async (requestedBy) => {
    const { sender, senderSide, receiverSide } = await setup();
    senderSide.backend.readHandoffSource.mockResolvedValue({
      historyDigest: "digest-1", backendLabel: "Codex", requestedBy: requestedBy as never,
    });
    await expect(sender.send({
      sourceThreadId: "source-thread", sourceBackend: "codex", targetInstanceId: "pwr_receiver", operation: "copy",
      continuation: { backend: "claude" },
    })).rejects.toThrow("invalid thread handoff package");
    expect(receiverSide.backend.startContinuation).not.toHaveBeenCalled();
  });

  it("locks the source with a link to its continuation only after the receiver acknowledges", async () => {
    const { sender, senderSide, receiverSide } = await setup();
    const result = await sender.send({
      handoffId: "0f0e9a5c-6c55-4c2c-9d2a-0d6f1b2b3c4d",
      sourceThreadId: "source-thread", sourceBackend: "acp:antigravity", targetInstanceId: "pwr_receiver", operation: "move",
      continuation: { backend: "codex" },
    });
    expect(result.sourceLocked).toBe(true);
    expect(senderSide.backend.lockMovedThread).toHaveBeenCalledWith({
      backend: "acp:antigravity", threadId: "source-thread",
      continuation: expect.objectContaining({
        instanceId: "pwr_receiver", backend: "codex", threadId: "continuation-thread",
        handoffId: "0f0e9a5c-6c55-4c2c-9d2a-0d6f1b2b3c4d", instanceLabel: "Studio", title: "Fix flaky queue test",
      }),
    });
    expect(receiverSide.backend.startContinuation.mock.invocationCallOrder[0])
      .toBeLessThan(senderSide.backend.lockMovedThread.mock.invocationCallOrder[0]!);
  });

  it("leaves the source unlocked when it changed while sending", async () => {
    const { sender, senderSide } = await setup();
    let reads = 0;
    senderSide.backend.readHandoffSource.mockImplementation(async () => ({
      title: "t", backendLabel: "Codex", historyDigest: reads++ === 0 ? "before" : "after",
    }));
    const result = await sender.send({
      sourceThreadId: "source-thread", sourceBackend: "claude", targetInstanceId: "pwr_receiver", operation: "move",
      continuation: {},
    });
    expect(result.sourceLocked).toBeUndefined();
    expect(senderSide.backend.lockMovedThread).not.toHaveBeenCalled();
    expect(result.warnings.at(-1)).toContain("Studio has the thread, but this one was left unlocked");
  });

  it("asks for an update when the receiver can't continue threads", async () => {
    const { sender, push } = await setup({ capability: false });
    await expect(sender.send({
      sourceThreadId: "s", sourceBackend: "codex", targetInstanceId: "pwr_receiver", operation: "copy", continuation: {},
    })).rejects.toThrow("Update PwrAgent on Studio to continue threads there.");
    expect(push).not.toHaveBeenCalled();
  });

  it("refuses a backend the receiver has not set up, before anything is sent", async () => {
    const { sender, push, receiverSide } = await setup({ receiverBackends: ["codex"] });
    await expect(sender.send({
      sourceThreadId: "s", sourceBackend: "codex", targetInstanceId: "pwr_receiver", operation: "copy",
      continuation: { backend: "claude" },
    })).rejects.toThrow("Claude is not set up on Studio.");
    expect(push).not.toHaveBeenCalled();
    expect(receiverSide.backend.startContinuation).not.toHaveBeenCalled();
  });

  it("imports a retried acknowledgement once", async () => {
    const { sender, receiver, remoteImport, receiverSide } = await setup();
    let request: ImportInstanceThreadRequest | undefined;
    remoteImport.mockImplementationOnce(async (_id, value) => {
      request = { ...value, file: { ...value.file } };
      return await receiver.receive("pwr_sender", value);
    });
    const first = await sender.send({
      sourceThreadId: "s", sourceBackend: "codex", targetInstanceId: "pwr_receiver", operation: "copy", continuation: {},
    });
    const again = await receiver.receive("pwr_sender", request!);
    expect(again.threadId).toBe(first.threadId);
    expect(receiverSide.backend.startContinuation).toHaveBeenCalledTimes(1);
  });

  it("stops at summarize when cancelled, and sends nothing", async () => {
    const controller = new AbortController();
    const { sender, senderSide, push } = await setup();
    senderSide.backend.summarize.mockImplementation(async () => {
      controller.abort();
      return { summary: "partial", source: "digest", warnings: [] };
    });
    await expect(sender.send({
      sourceThreadId: "s", sourceBackend: "codex", targetInstanceId: "pwr_receiver", operation: "move", continuation: {},
    }, { signal: controller.signal })).rejects.toThrow();
    expect(push).not.toHaveBeenCalled();
    expect(senderSide.backend.lockMovedThread).not.toHaveBeenCalled();
  });

  it("refuses a legacy history copy of a non-Codex thread", async () => {
    const { sender } = await setup();
    await expect(sender.send({ sourceThreadId: "s", sourceBackend: "claude", targetInstanceId: "pwr_receiver", operation: "copy" }))
      .rejects.toThrow("Choose how the thread continues on the other machine.");
  });

  it("carries uncommitted Git work into a new worktree on the receiver", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-continuation-git-"));
    roots.push(root);
    const repository = path.join(root, "source-repo");
    await mkdir(repository);
    await git(repository, "init", "-b", "main");
    await git(repository, "config", "user.name", "Fixture");
    await git(repository, "config", "user.email", "fixture@example.invalid");
    await git(repository, "config", "core.autocrlf", "false");
    await writeFile(path.join(repository, "code.txt"), "committed\n");
    await git(repository, "add", ".");
    await git(repository, "commit", "-m", "fixture");
    const remote = path.join(root, "origin.git");
    const destination = path.join(root, "destination-repo");
    await git(root, "clone", "--bare", repository, remote);
    await git(repository, "remote", "add", "origin", remote);
    await git(repository, "fetch", "origin");
    // Windows runners default to autocrlf=true, which rewrites \n on checkout.
    await git(root, "clone", "--config", "core.autocrlf=false", remote, destination);
    await writeFile(path.join(repository, "code.txt"), "edited, not committed\n");
    await writeFile(path.join(repository, "notes.md"), "untracked\n");

    const { sender, receiverSide } = await setup({ cwd: repository });
    const result = await sender.send({
      sourceThreadId: "s", sourceBackend: "codex", targetInstanceId: "pwr_receiver", operation: "copy",
      targetRepositoryPath: destination, continuation: {},
    });
    expect(await readFile(path.join(result.directoryPath, "code.txt"), "utf8")).toBe("edited, not committed\n");
    expect(await readFile(path.join(result.directoryPath, "notes.md"), "utf8")).toBe("untracked\n");
    const started = receiverSide.backend.startContinuation.mock.calls[0]![0];
    expect(started.importedWorktree?.worktreePath).toBe(result.directoryPath);
    expect(started.prompt).toContain("uncommitted and unpushed work is already in this workspace on branch main");
  });

  it("preflightContinuation rejects unmovable threads and ineligible targets before summarize runs", async () => {
    const { sender, senderSide } = await setup({ capability: false });
    await expect(sender.preflightContinuation({
      targetInstanceId: "pwr_receiver", sourceThreadId: "s", sourceBackend: "codex", operation: "move",
    })).rejects.toThrow("Update PwrAgent on Studio to continue threads there.");
    expect(senderSide.backend.summarize).not.toHaveBeenCalled();

    const offline = await setup({
      assertTarget: () => {
        throw new Error("Enable Allow file push on the receiving instance.");
      },
    });
    await expect(offline.sender.preflightContinuation({
      targetInstanceId: "pwr_receiver", sourceThreadId: "s", sourceBackend: "codex", operation: "move",
    })).rejects.toThrow("Enable Allow file push on the receiving instance.");
    expect(offline.senderSide.backend.summarize).not.toHaveBeenCalled();

    const movable = await setup({
      assertMovable: async () => {
        throw new Error("Cancel the source thread's scheduled actions before Move, or use Copy.");
      },
    });
    await expect(movable.sender.preflightContinuation({
      targetInstanceId: "pwr_receiver", sourceThreadId: "s", sourceBackend: "claude", operation: "move",
    })).rejects.toThrow("Cancel the source thread's scheduled actions before Move, or use Copy.");
    expect(movable.senderSide.backend.summarize).not.toHaveBeenCalled();
  });

  it("encodes and decodes max-sized summaries with JSON escaping and 10,000 prerequisites", () => {
    // MBT counterexample: valid 64k summary + prompt + 10k prereqs exceeded the old 512 KiB manifest cap.
    const summary = `"\\\u0000漢`.repeat(16_000);
    const prompt = buildThreadHandoffContinuationPrompt({
      sourceMachine: "Laptop",
      sourceBackendLabel: "Codex",
      summary,
      summarySource: "agent",
      carriesWorkspace: true,
    });
    const oid = "a".repeat(40);
    const manifest: ThreadHandoffPackageV3 = {
      version: 3,
      handoffId: "11111111-1111-4111-8111-111111111111",
      sourceThreadId: "s",
      sourceBackend: "codex",
      sourceMachine: "Laptop",
      continuation: { backend: "claude", summary, summarySource: "agent", prompt },
      git: {
        head: oid, indexCommit: oid, worktreeCommit: oid,
        bundleRefPrefix: "refs/pwragent/handoff-out/11111111-1111-4111-8111-111111111111",
        fetchRefs: ["refs/heads/main"],
        prerequisites: Array.from({ length: 10_000 }, () => oid),
        stats: { unpushedCommits: 1, stagedFiles: 0, unstagedFiles: 0, untrackedFiles: 0 },
      },
    };
    const encoded = encodeContinuationHandoff(manifest, { bundle: Buffer.from("bundle") });
    const decoded = decodeContinuationHandoff(encoded);
    expect(decoded.manifest.continuation.summary).toBe(summary);
    expect(decoded.manifest.git?.prerequisites).toHaveLength(10_000);
  });
});
