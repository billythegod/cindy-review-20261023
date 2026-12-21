import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppStateStatus } from 'react-native';

import { AuthApiError } from '@cindy/auth-client';
import { nextDeletionPollDelayMs } from '@/auth/accountDeletionPoll';
import type { NativeForegroundState } from '@/notifications/backgroundWork';
import {
  RECONCILED_SUSPENSION_GAP_MS,
  RECONCILED_WATCHDOG_INTERVAL_MS,
  createAppForegroundStateController,
} from '@/platform/appForegroundState';

vi.mock('react-native', () => ({
  AppState: {
    currentState: 'background',
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));

const routeSource = ts.createSourceFile('login.tsx', readFileSync(resolve(process.cwd(), 'app/(auth)/login.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let pollEffect: ts.ArrowFunction | undefined;
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(routeSource) === 'useEffect') {
    const setup = node.arguments[0];
    if (setup && ts.isArrowFunction(setup) && setup.getText(routeSource).includes('getAccountDeletionStatus')) pollEffect = setup;
  }
  ts.forEachChild(node, visit);
}
visit(routeSource);
if (!pollEffect) throw new Error('Missing production account-deletion poll effect');
const compiledEffect = ts.transpileModule('const mount = ' + pollEffect.getText(routeSource) + ';', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

type AppStateListener = (state: string) => void;
type ForegroundController = ReturnType<typeof createAppForegroundStateController>;
const pendingStatus: () => Promise<unknown> = async () => ({ status: 'pending' });

function mountPollEffect(options: { appState?: string; status?: () => Promise<unknown>; foreground?: ForegroundController } = {}) {
  const listeners = new Set<AppStateListener>();
  const appState = { current: options.appState ?? 'active' };
  const subscribe = vi.fn((listener: AppStateListener) => {
    listeners.add(listener);
    return { remove: () => { listeners.delete(listener); } };
  });
  const foreground = options.foreground;
  const getAccountDeletionStatus = vi.fn(options.status ?? pendingStatus);
  const clearAccountDeletionReceipt = vi.fn(async () => undefined);
  const setAccountDeletionStatus = vi.fn();
  const bindings = {
    auth: { initialized: true, isAuthenticated: false, accountDeletionReceipt: 'receipt', getAccountDeletionStatus, clearAccountDeletionReceipt },
    setAccountDeletionStatus,
    additionalAccount: false,
    AuthApiError,
    getEffectiveAppState: foreground ? foreground.getEffectiveState : () => appState.current,
    subscribeAppForegroundState: foreground
      ? (listener: AppStateListener) => foreground.subscribe(listener)
      : subscribe,
    nextDeletionPollDelayMs,
  };
  const mount: () => () => void = new Function(...Object.keys(bindings), compiledEffect + '\nreturn mount;')(...Object.values(bindings));
  const unmount = mount();
  return {
    unmount,
    getAccountDeletionStatus,
    clearAccountDeletionReceipt,
    setAccountDeletionStatus,
    subscribe,
    get listenerCount() { return listeners.size; },
    emit(state: string) {
      appState.current = state;
      for (const listener of [...listeners]) listener(state);
    },
  };
}

const HOUR = 60 * 60_000;
const BACKOFF_SCHEDULE = [30_000, 30_000, 300_000, 300_000, 1_800_000, 1_800_000];
const WATCHDOG_TICK_MS = RECONCILED_WATCHDOG_INTERVAL_MS;
const WATCHDOG_GAP_MS = RECONCILED_SUSPENSION_GAP_MS + 5_000;
const POLL_PHASE_MS = 1_500;
const FOREGROUND_SCENE: NativeForegroundState = { appState: 'background', windowSceneState: 'foregroundActive', hasVisibleWindow: true, hasKeyWindow: true };
const BACKGROUND_SCENE: NativeForegroundState = { appState: 'background', windowSceneState: 'background', hasVisibleWindow: true, hasKeyWindow: true };

function createStuckBackgroundFixture() {
  let rawState: AppStateStatus = 'background';
  const rawListeners = new Set<(state: AppStateStatus) => void>();
  const seen: AppStateStatus[] = [];
  const heldProbe = Promise.withResolvers<NativeForegroundState | null>();
  let readProbe: () => Promise<NativeForegroundState | null> = async () => FOREGROUND_SCENE;
  const controller = createAppForegroundStateController({
    getRawState: () => rawState,
    addRawListener: (listener) => {
      rawListeners.add(listener);
      return { remove: () => { rawListeners.delete(listener); } };
    },
    readNativeForegroundState: () => readProbe(),
    log: () => undefined,
  });
  const watcher = controller.subscribe((state) => seen.push(state));
  return {
    controller,
    seen,
    reconcile: () => controller.reconcileFromNative('test-init', { force: true }),
    holdNextProbe() {
      readProbe = () => heldProbe.promise;
    },
    async settleProbe(snapshot: NativeForegroundState | null) {
      readProbe = async () => FOREGROUND_SCENE;
      heldProbe.resolve(snapshot);
      await vi.advanceTimersByTimeAsync(0);
    },
    emitRaw(next: AppStateStatus) {
      rawState = next;
      for (const listener of [...rawListeners]) listener(next);
    },
    dispose() {
      watcher.remove();
      controller.dispose();
    },
  };
}

async function mountReconciledPoll() {
  const f = createStuckBackgroundFixture();
  expect(await f.reconcile()).toBe(true);
  await vi.advanceTimersByTimeAsync(POLL_PHASE_MS);
  const poll = mountPollEffect({ foreground: f.controller });
  await vi.advanceTimersByTimeAsync(0);
  return { f, poll };
}

async function skipPendingPollInsideTransientWindow(
  f: ReturnType<typeof createStuckBackgroundFixture>,
  poll: ReturnType<typeof mountPollEffect>,
  pendingDelayMs: number,
) {
  const requestsBefore = poll.getAccountDeletionStatus.mock.calls.length;
  await vi.advanceTimersByTimeAsync(pendingDelayMs - POLL_PHASE_MS - WATCHDOG_TICK_MS);
  f.holdNextProbe();
  vi.setSystemTime(Date.now() + WATCHDOG_GAP_MS);
  await vi.advanceTimersByTimeAsync(WATCHDOG_TICK_MS);
  expect(f.controller.getEffectiveState()).toBe('background');
  expect(f.seen).toEqual(['active']);
  await vi.advanceTimersByTimeAsync(POLL_PHASE_MS);
  expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(requestsBefore);
}

describe('nextDeletionPollDelayMs', () => {
  it('keeps the first polls at 30 s, then backs off to 5 min and settles at 30 min', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 120].map(nextDeletionPollDelayMs)).toEqual([
      30_000, 30_000, 30_000, 300_000, 300_000, 1_800_000, 1_800_000, 1_800_000,
    ]);
  });

  it('never shortens the delay as the poll count grows', () => {
    const delays = Array.from({ length: 60 }, (_, pollCount) => nextDeletionPollDelayMs(pollCount));
    expect(delays).toEqual([...delays].sort((a, b) => a - b));
  });
});

describe('login account-deletion status poll', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not request the status while in the background on mount, then re-checks once on foreground', async () => {
    const poll = mountPollEffect({ appState: 'background' });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(poll.getAccountDeletionStatus).not.toHaveBeenCalled();
    poll.emit('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    poll.unmount();
  });

  it('pauses the timer in the background and resumes with a fresh request when the app returns', async () => {
    const poll = mountPollEffect();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    poll.emit('inactive');
    poll.emit('background');
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    poll.emit('inactive');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    poll.emit('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(3);
    poll.unmount();
  });

  it('does not add a request when the app only passes through inactive', async () => {
    const poll = mountPollEffect();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    poll.emit('inactive');
    poll.emit('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    poll.unmount();
  });

  it('does not overlap the foreground re-check with a request still in flight', async () => {
    let requests = 0;
    let releaseFirst: (value: unknown) => void = () => undefined;
    const firstResponse = new Promise<unknown>((resolve) => { releaseFirst = resolve; });
    const poll = mountPollEffect({ status: () => {
      requests += 1;
      return requests === 1 ? firstResponse : Promise.resolve({ status: 'pending' });
    } });
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    poll.emit('background');
    poll.emit('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    releaseFirst({ status: 'pending' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    expect(poll.setAccountDeletionStatus).toHaveBeenCalledTimes(2);
    poll.unmount();
  });

  it('backs off from 30 s to 5 min and then 30 min instead of polling every 30 s', async () => {
    const delays: number[] = [];
    let lastRequestAt: number | undefined;
    const poll = mountPollEffect({ status: async () => {
      const now = Date.now();
      if (lastRequestAt !== undefined) delays.push(now - lastRequestAt);
      lastRequestAt = now;
      return { status: 'pending' };
    } });
    await vi.advanceTimersByTimeAsync(72 * 60_000);
    expect(delays).toEqual(BACKOFF_SCHEDULE);
    poll.unmount();
  });

  it('clears the pending poll and removes the foreground listener on unmount', async () => {
    const poll = mountPollEffect();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.subscribe).toHaveBeenCalledTimes(1);
    expect(poll.subscribe).toHaveBeenCalledWith(expect.any(Function));
    poll.unmount();
    expect(poll.listenerCount).toBe(0);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    poll.emit('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
  });

  it('clears the receipt and stops once the server reports the deletion was cancelled', async () => {
    let requests = 0;
    const poll = mountPollEffect({ status: async () => ({ status: ++requests === 1 ? 'pending' : 'cancelled' }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.setAccountDeletionStatus).toHaveBeenLastCalledWith({ status: 'pending' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.clearAccountDeletionReceipt).toHaveBeenCalledTimes(1);
    expect(poll.setAccountDeletionStatus).toHaveBeenLastCalledWith(null);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    poll.unmount();
  });

  it('shows the completed status and stops polling', async () => {
    let requests = 0;
    const poll = mountPollEffect({ status: async () => ({ status: ++requests === 1 ? 'processing' : 'completed' }) });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.setAccountDeletionStatus).toHaveBeenLastCalledWith({ status: 'completed' });
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    expect(poll.clearAccountDeletionReceipt).not.toHaveBeenCalled();
    poll.unmount();
  });

  it('stops on an invalid receipt or a malformed response', async () => {
    const invalidReceipt = mountPollEffect({ status: async () => { throw new AuthApiError('ACCOUNT_DELETION_RECEIPT_INVALID', 401, 'invalid receipt'); } });
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidReceipt.clearAccountDeletionReceipt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(invalidReceipt.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    invalidReceipt.unmount();

    const malformed = mountPollEffect({ status: async () => { throw new AuthApiError('INVALID_RESPONSE', 502, 'malformed'); } });
    await vi.advanceTimersByTimeAsync(0);
    expect(malformed.setAccountDeletionStatus).toHaveBeenLastCalledWith(null);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(malformed.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    malformed.unmount();
  });

  it('keeps polling after an ordinary network failure', async () => {
    let requests = 0;
    const poll = mountPollEffect({ status: async () => {
      requests += 1;
      if (requests === 2) throw new Error('offline');
      return { status: 'pending' };
    } });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.setAccountDeletionStatus).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(3);
    poll.unmount();
  });

  it('keeps polling when the timer fires while the foreground watchdog probe briefly reports background', async () => {
    const { f, poll } = await mountReconciledPoll();
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    await skipPendingPollInsideTransientWindow(f, poll, 30_000);
    await f.settleProbe(FOREGROUND_SCENE);
    expect(f.controller.getEffectiveState()).toBe('active');
    expect(f.seen).toEqual(['active']);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    poll.unmount();
    f.dispose();
  });

  it('re-arms a poll skipped in that transient background window with the same delay, so no back-off step is spent', async () => {
    const { f, poll } = await mountReconciledPoll();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    await skipPendingPollInsideTransientWindow(f, poll, 30_000);
    await f.settleProbe(FOREGROUND_SCENE);
    expect(f.controller.getEffectiveState()).toBe('active');
    expect(f.seen).toEqual(['active']);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(270_000);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(4);
    poll.unmount();
    f.dispose();
  });

  it('clears a re-armed poll on a real background notification and re-checks once the app returns', async () => {
    const { f, poll } = await mountReconciledPoll();
    await skipPendingPollInsideTransientWindow(f, poll, 30_000);
    await f.settleProbe(BACKGROUND_SCENE);
    expect(f.controller.getEffectiveState()).toBe('background');
    expect(f.seen).toEqual(['active', 'background']);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    f.emitRaw('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    poll.unmount();
    f.dispose();
  });
});
