import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { runGitCommand } from "../app-server/git-executable";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) };
});
vi.mock(import("../git-runtime"), async (importOriginal) => ({
  ...await importOriginal(), resolveRuntimeGitExecutable: async () => "/mock/git",
}));

it("joins a prepared checkout update before reporting an exited transaction to rollback", async () => {
  const exited = Promise.withResolvers<never>();
  const started = Promise.withResolvers<void>();
  const allowCheckoutUpdate = Promise.withResolvers<void>();
  const child = { stdin: new PassThrough(), stdout: new PassThrough() };
  execute.mockReturnValueOnce(Object.assign(exited.promise, { child }));
  let checkoutUpdated = false;
  let rolledBack = false;
  let transactionReported = false;
  const result = runGitCommand("/mock/repository", ["update-ref", "--stdin"], {
    input: "start\nprepare\n",
    preparedRefUpdate: async () => {
      started.resolve();
      await allowCheckoutUpdate.promise;
      checkoutUpdated = true;
    },
  }).catch((error: unknown) => {
    transactionReported = true;
    rolledBack = checkoutUpdated;
    throw error;
  });
  const rejection = expect(result).rejects.toThrow("Git exited");
  try {
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    child.stdout.write("start: ok\nprepare: ok\n");
    await started.promise;
    exited.reject(new Error("Git exited"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(transactionReported).toBe(false);
  } finally {
    allowCheckoutUpdate.resolve();
    await rejection;
  }
  expect(rolledBack).toBe(true);
});
