import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import type { AntigravitySetupRequest, AntigravitySetupResult } from "../../shared/antigravity-setup";
import type { AntigravityPlanStatus } from "../../shared/antigravity-plan";
import {
  ANTIGRAVITY_PLAN_CHECK_MAX_AGE_MS,
  ANTIGRAVITY_RELEASE_CHECK_MAX_AGE_MS,
  registerAntigravitySetupIpc,
} from "../shell/ipc/antigravity-setup";
import { registerFederationWindowWebContents } from "../shell/federation-window-registry";

type Sender = { sender: EventEmitter; senderFrame: { parent: null } };
type Handler = (event: Sender, request: AntigravitySetupRequest) => Promise<AntigravitySetupResult>;

const mock = vi.hoisted(() => ({
  handle: vi.fn<(channel: string, handler: Handler) => void>(),
  fromWebContents: vi.fn(),
  start: vi.fn(),
  install: vi.fn(),
  read: vi.fn(),
  check: vi.fn(),
}));
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: mock.fromWebContents },
  ipcMain: { handle: mock.handle, removeHandler: vi.fn() },
  shell: { openExternal: vi.fn() },
  clipboard: { writeText: vi.fn() },
}));
vi.mock("../acp/antigravity-sign-in", () => ({
  AntigravitySignIn: class { start = mock.start; },
  ANTIGRAVITY_SIGN_IN_TIMEOUT_MS: 300_000,
}));
vi.mock("../acp/antigravity-managed-runtime", () => ({
  checkLatestAntigravityRelease: mock.check,
  installManagedAntigravityRuntime: mock.install,
  readManagedAntigravityStatus: mock.read,
}));

afterEach(() => vi.resetAllMocks());

const owner = (): Sender => ({ sender: new EventEmitter(), senderFrame: { parent: null } });
const attemptId = "99999999-9999-4999-9999-999999999999";
const launch = { backendId: "acp:antigravity" as const, command: "/example/agy",
  args: ["acp"], env: {}, distributionKind: "local" as const, registryId: "antigravity" };

it("keeps managed installation passive until requested, then refreshes only local paths", async () => {
  const refresh = vi.fn(async () => launch);
  const dispose = registerAntigravitySetupIpc({ refresh });
  try {
    const call = mock.handle.mock.calls[0]![1];
    const runtime = { command: launch.command, version: "1.5.14" };
    mock.read.mockResolvedValue({ status: "not-installed" });
    mock.install.mockResolvedValue(runtime);
    await expect(call(owner(), { action: "read" })).resolves.toEqual({ ok: true, runtime: { status: "not-installed" } });
    expect(mock.install).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    await expect(call(owner(), { action: "install" })).resolves.toEqual({ ok: true, runtime: { status: "installed", runtime } });
    expect(refresh.mock.calls).toEqual([[false, runtime.command]]);
  } finally {
    dispose();
  }
});

it("only accepts a code from the window that started the attempt and refreshes models after verification", async () => {
  const refresh = vi.fn(async (probeCapabilities: boolean) => probeCapabilities
    ? { ...launch, command: "/example/new-agy" } : launch);
  const onVerifiedSignIn = vi.fn();
  const dispose = registerAntigravitySetupIpc({ refresh, onVerifiedSignIn });
  try {
    const call = mock.handle.mock.calls[0]![1];
    const initiator = owner();
    const verification = Promise.withResolvers<string>();
    const submitCode = vi.fn();
    mock.start.mockReturnValue({
      ready: Promise.resolve(), completed: verification.promise, submitCode, plan: () => undefined,
    });
    await expect(call(initiator, { action: "start", attemptId })).resolves.toMatchObject({ ok: true });
    const finished = call(initiator, { action: "wait", attemptId });
    await expect(call(owner(), { action: "submit", attemptId, code: "contrived" })).resolves.toMatchObject({ ok: false });
    expect(submitCode).not.toHaveBeenCalled();
    await expect(call(initiator, { action: "submit", attemptId, code: "contrived" })).resolves.toEqual({ ok: true });
    expect(submitCode).toHaveBeenCalledExactlyOnceWith("contrived");
    expect(refresh.mock.calls).toEqual([[false]]);
    expect(onVerifiedSignIn).not.toHaveBeenCalled();
    verification.resolve("/example/verified-agy");
    await expect(finished).resolves.toEqual({ ok: true, verifiedCommand: "/example/verified-agy" });
    expect(refresh.mock.calls).toEqual([[false], [true]]);
    expect(onVerifiedSignIn).toHaveBeenCalledTimes(1);
    expect(initiator.sender.listenerCount("destroyed")).toBe(0);
  } finally {
    dispose();
  }
});

it("checks Google's manifest only when asked, reusing a recent answer unless forced", async () => {
  const dispose = registerAntigravitySetupIpc({ refresh: vi.fn(async () => launch) });
  try {
    const call = mock.handle.mock.calls[0]![1];
    const runtime = { status: "installed", runtime: { command: launch.command, version: "1.5.15" } };
    const release = { latestVersion: "1.5.16", checkedAt: 42 };
    mock.read.mockResolvedValue(runtime);
    mock.check.mockResolvedValue(release);
    await call(owner(), { action: "read" });
    expect(mock.check).not.toHaveBeenCalled();
    await expect(call(owner(), { action: "check-update" })).resolves.toEqual({ ok: true, runtime, release });
    expect(mock.check).toHaveBeenLastCalledWith(expect.objectContaining({ maxAgeMs: ANTIGRAVITY_RELEASE_CHECK_MAX_AGE_MS }));
    await call(owner(), { action: "check-update", force: true });
    expect(mock.check).toHaveBeenLastCalledWith(expect.objectContaining({ maxAgeMs: 0 }));
    mock.check.mockRejectedValueOnce(new Error("offline"));
    await expect(call(owner(), { action: "check-update" })).resolves.toMatchObject({ ok: false });
  } finally {
    dispose();
  }
});

it("makes no release request when checks are off or the platform is unsupported", async () => {
  for (const [disabled, status] of [[true, "installed"], [false, "unsupported"]] as const) {
    mock.handle.mockClear();
    const dispose = registerAntigravitySetupIpc({ refresh: vi.fn(async () => launch), updateChecksDisabled: disabled });
    try {
      const call = mock.handle.mock.calls[0]![1];
      const runtime = status === "installed"
        ? { status, runtime: { command: launch.command, version: "1.5.15" } }
        : { status };
      mock.read.mockResolvedValue(runtime);
      await expect(call(owner(), { action: "check-update", force: true })).resolves.toEqual({ ok: true, runtime });
      expect(mock.check).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  }
});

it("refreshes billing mode on demand and invokes onSignInCompleted after Google OAuth sign-in", async () => {
  const refresh = vi.fn(async () => launch);
  const readBillingStatus = vi.fn(() => ({
    billingMode: "consumer_oauth" as const,
    source: "sign_in" as const,
    detectedAt: 100,
    canRefresh: true,
  }));
  const refreshBillingStatus = vi.fn(async () => ({
    billingMode: "api_billing" as const,
    source: "cli_probe" as const,
    detectedAt: 200,
    canRefresh: true,
  }));
  const onSignInCompleted = vi.fn(async () => undefined);
  const dispose = registerAntigravitySetupIpc({
    refresh,
    readBillingStatus,
    refreshBillingStatus,
    onSignInCompleted,
  });
  try {
    const call = mock.handle.mock.calls[0]![1];
    mock.read.mockResolvedValue({ status: "not-installed" });

    // Hidden or unfocused windows must not launch the CLI probe; they receive cached billing status.
    mock.fromWebContents.mockReturnValueOnce({ isFocused: () => false, isVisible: () => true });
    await expect(call(owner(), { action: "refresh-billing-mode" })).resolves.toEqual({
      ok: true,
      billing: {
        billingMode: "consumer_oauth",
        source: "sign_in",
        detectedAt: 100,
        canRefresh: true,
      },
    });
    expect(refreshBillingStatus).not.toHaveBeenCalled();

    mock.fromWebContents.mockReturnValueOnce({ isFocused: () => true, isVisible: () => false });
    await expect(call(owner(), { action: "refresh-billing-mode" })).resolves.toEqual({
      ok: true,
      billing: {
        billingMode: "consumer_oauth",
        source: "sign_in",
        detectedAt: 100,
        canRefresh: true,
      },
    });
    expect(refreshBillingStatus).not.toHaveBeenCalled();

    // On-demand billing mode refresh from a visible, focused window calls refreshBillingStatus.
    mock.fromWebContents.mockReturnValueOnce({ isFocused: () => true, isVisible: () => true });
    await expect(call(owner(), { action: "refresh-billing-mode" })).resolves.toEqual({
      ok: true,
      billing: {
        billingMode: "api_billing",
        source: "cli_probe",
        detectedAt: 200,
        canRefresh: true,
      },
    });
    expect(refreshBillingStatus).toHaveBeenCalledOnce();

    // Completing Google OAuth sign-in invokes onSignInCompleted and returns updated billing.
    const initiator = owner();
    const verification = Promise.withResolvers<string>();
    mock.start.mockReturnValue({
      ready: Promise.resolve(),
      completed: verification.promise,
      submitCode: vi.fn(),
      plan: () => undefined,
    });
    await expect(call(initiator, { action: "start", attemptId })).resolves.toMatchObject({ ok: true });
    const finished = call(initiator, { action: "wait", attemptId });
    verification.resolve("/example/verified-agy");
    await expect(finished).resolves.toEqual({
      ok: true,
      verifiedCommand: "/example/verified-agy",
      billing: {
        billingMode: "consumer_oauth",
        source: "sign_in",
        detectedAt: 100,
        canRefresh: true,
      },
    });
    expect(onSignInCompleted).toHaveBeenCalledExactlyOnceWith("/example/verified-agy");
  } finally {
    dispose();
  }
});

it("refuses every Antigravity setup action from a Federation viewer window", async () => {
  const refresh = vi.fn(async () => launch);
  const readBillingStatus = vi.fn(() => ({
    billingMode: "consumer_oauth" as const,
    source: "sign_in" as const,
    detectedAt: 100,
    canRefresh: true,
  }));
  const refreshBillingStatus = vi.fn(async () => ({
    billingMode: "api_billing" as const,
    source: "cli_probe" as const,
    detectedAt: 200,
    canRefresh: true,
  }));
  const dispose = registerAntigravitySetupIpc({ refresh, readBillingStatus, refreshBillingStatus });
  const unregister = registerFederationWindowWebContents(777, { scope: "remote", instanceId: "pwr_m4_mini" });
  try {
    const call = mock.handle.mock.calls[0]![1];
    const viewer = { sender: Object.assign(new EventEmitter(), { id: 777 }), senderFrame: { parent: null } };
    for (const request of [
      { action: "read" as const },
      { action: "check-update" as const },
      { action: "check-plan" as const, force: true },
      { action: "install" as const },
      { action: "refresh-billing-mode" as const },
      { action: "start" as const, attemptId },
      { action: "install-guide" as const },
    ]) {
      await expect(call(viewer, request)).resolves.toEqual({
        ok: false,
        message: "A remote window cannot update this machine's Antigravity.",
      });
    }
    expect(mock.read).not.toHaveBeenCalled();
    expect(mock.check).not.toHaveBeenCalled();
    expect(mock.install).not.toHaveBeenCalled();
    expect(mock.start).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(readBillingStatus).not.toHaveBeenCalled();
    expect(refreshBillingStatus).not.toHaveBeenCalled();
  } finally {
    unregister();
    dispose();
  }
});

it("reuses a recent plan reading, shares one check between windows, and re-runs discovery only on an explicit usable reading", async () => {
  let clock = 1_000;
  const refresh = vi.fn(async () => launch);
  const reading = Promise.withResolvers<AntigravityPlanStatus>();
  const checkPlan = vi.fn(async () => await reading.promise);
  const dispose = registerAntigravitySetupIpc({ refresh, checkPlan, now: () => clock });
  try {
    const call = mock.handle.mock.calls[0]![1];
    mock.read.mockResolvedValue({ status: "not-installed" });
    await expect(call(owner(), { action: "read" })).resolves.toEqual({ ok: true, runtime: { status: "not-installed" } });

    // Two windows open Settings at once: one Antigravity session, one answer.
    const first = call(owner(), { action: "check-plan" });
    const second = call(owner(), { action: "check-plan" });
    const active: AntigravityPlanStatus = { state: "active", name: "Gemini Enterprise Standard", checkedAt: clock };
    reading.resolve(active);
    await expect(first).resolves.toEqual({ ok: true, plan: active });
    await expect(second).resolves.toEqual({ ok: true, plan: active });
    expect(checkPlan).toHaveBeenCalledOnce();
    expect(refresh.mock.calls).toEqual([[false]]);

    // Inside the window the reading is reused; Settings' read returns it too.
    clock += ANTIGRAVITY_PLAN_CHECK_MAX_AGE_MS - 1;
    await expect(call(owner(), { action: "check-plan" })).resolves.toEqual({ ok: true, plan: active });
    await expect(call(owner(), { action: "read" })).resolves.toMatchObject({ plan: active });
    expect(checkPlan).toHaveBeenCalledOnce();

    // Check plan always asks, and a usable plan clears stale discovery.
    clock += 1;
    checkPlan.mockResolvedValueOnce({ ...active, checkedAt: clock });
    await expect(call(owner(), { action: "check-plan", force: true })).resolves.toMatchObject({ ok: true });
    expect(checkPlan).toHaveBeenCalledTimes(2);
    expect(refresh.mock.calls).toEqual([[false], [false], [true]]);

    // A refusal is reported without re-running discovery.
    clock += 1;
    const refused: AntigravityPlanStatus = { state: "selection-required", checkedAt: clock };
    checkPlan.mockResolvedValueOnce(refused);
    await expect(call(owner(), { action: "check-plan", force: true })).resolves.toEqual({ ok: true, plan: refused });
    expect(refresh.mock.calls).toEqual([[false], [false], [true], [false]]);
  } finally {
    dispose();
  }
});

it("returns the plan the sign-in's verifying session reported", async () => {
  const refresh = vi.fn(async () => launch);
  const dispose = registerAntigravitySetupIpc({ refresh });
  try {
    const call = mock.handle.mock.calls[0]![1];
    const initiator = owner();
    const plan: AntigravityPlanStatus = { state: "selection-required", checkedAt: 5 };
    mock.start.mockReturnValue({
      ready: Promise.resolve(), completed: Promise.resolve("/example/agy"), submitCode: vi.fn(), plan: () => plan,
    });
    await expect(call(initiator, { action: "start", attemptId })).resolves.toMatchObject({ ok: true });
    await expect(call(initiator, { action: "wait", attemptId })).resolves.toMatchObject({ ok: true, plan });
    mock.read.mockResolvedValue({ status: "not-installed" });
    await expect(call(owner(), { action: "read" })).resolves.toMatchObject({ plan });
  } finally {
    dispose();
  }
});

it("runs Check plan after an automatic check that was already running, instead of joining it", async () => {
  const refresh = vi.fn(async () => launch);
  const before = Promise.withResolvers<AntigravityPlanStatus>();
  const after: AntigravityPlanStatus = { state: "active", name: "Gemini Enterprise Standard", checkedAt: 4 };
  const checkPlan = vi.fn()
    .mockImplementationOnce(async () => await before.promise)
    .mockImplementationOnce(async () => after);
  let clock = 2;
  const dispose = registerAntigravitySetupIpc({ refresh, checkPlan, now: () => clock });
  try {
    const call = mock.handle.mock.calls[0]![1];
    // A window opens Settings; the operator finishes `agy login` and clicks
    // Check plan in another window before that first check returns.
    const automatic = call(owner(), { action: "check-plan" });
    clock = 3;
    const explicit = call(owner(), { action: "check-plan", force: true });
    before.resolve({ state: "selection-required", checkedAt: 1 });
    await expect(automatic).resolves.toMatchObject({ plan: { state: "selection-required" } });
    await expect(explicit).resolves.toEqual({ ok: true, plan: after });
    expect(checkPlan).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenLastCalledWith(true);
  } finally {
    dispose();
  }
});
