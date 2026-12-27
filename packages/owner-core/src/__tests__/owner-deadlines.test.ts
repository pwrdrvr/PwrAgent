import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createOwnerThreadCommands, OwnerNavigationService, OwnerOperationError, OwnerTurns } from "../owner-capabilities";
import { wallDeadline } from "../pwf3-command-receipts";
import { decideThreadAuthority } from "../thread-origin";

const START = 1_700_000_000_000;
const BUDGET = 30_000;
const target = { backend: "codex" as const, threadId: "t" };
const caller = { owner: "owner", principal: "viewer", route: ["viewer"] };
let wall = START;
let monotonic = 1_000.25;

beforeEach(() => {
  wall = START;
  monotonic = 1_000.25;
  vi.spyOn(Date, "now").mockImplementation(() => wall);
  vi.spyOn(performance, "now").mockImplementation(() => monotonic);
});
afterEach(() => { vi.restoreAllMocks(); });

type Deadline = { deadlineAt?: number; monotonicDeadline?: number };
const navigation = new OwnerNavigationService(async () => { throw new Error("unused"); });
const checks: Array<[string, (deadline: Deadline) => void]> = [
  ["sidebar", deadline => navigation.authorize({ ...caller, ...deadline, current: () => ({ navigation: true, git: true }) })],
  ["detail", deadline => navigation.authorizeDetail({ ...caller, ...deadline, current: () => ({ detail: true, git: true }) })],
  ["turn", deadline => new OwnerTurns().authorize({
    ...caller, ...deadline, current: () => ({ control: true, durable: true, attachments: true }), allows: () => true,
  }, target)],
  ["rename", deadline => createOwnerThreadCommands({ renameThread: vi.fn() }).threads.authorizeRename({
    ...caller, ...deadline, grants: { renameThread: true }, origin: () => "viewer",
    threads: decideThreadAuthority({ actor: "viewer", directAdmin: false, canOperate: true, fullThreadAccess: true }),
  }, target)],
];

function refused(check: () => void) {
  try {
    check();
    return false;
  } catch (error) {
    if (error instanceof OwnerOperationError && error.reason === "deadline") return true;
    throw error;
  }
}

it.each(checks)("%s expires a monotonic deadline on elapsed time alone", (_name, check) => {
  const deadline = { monotonicDeadline: monotonic + BUDGET };
  for (const jump of [-60_000, 0, 60_000]) {
    for (const elapsed of [0, BUDGET - 1, BUDGET, BUDGET + 1]) {
      wall = START + elapsed + jump;
      monotonic = 1_000.25 + elapsed;
      expect(refused(() => check(deadline)), `jump ${jump}, elapsed ${elapsed}`).toBe(elapsed >= BUDGET);
    }
  }
});

it.each(checks)("%s still expires an absolute wall-clock deadline", (_name, check) => {
  const deadline = { deadlineAt: START + BUDGET };
  expect(refused(() => check(deadline))).toBe(false);
  wall = START + BUDGET;
  expect(refused(() => check(deadline))).toBe(true);
});

it("converts the remaining budget to a whole wall-clock time after a jump", () => {
  const deadline = { monotonicDeadline: monotonic + BUDGET };
  monotonic += 10_000.5;
  wall = START + 60_000;
  expect(wallDeadline(deadline)).toBe(START + 60_000 + 19_999);
  expect(wallDeadline({})).toBeUndefined();
});
