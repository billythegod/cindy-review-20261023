export type StartupOtaOutcome =
  | 'skipped'
  | 'up-to-date'
  | 'reloading'
  | 'error'
  | 'emergency-launch'
  | 'already-running'
  | 'reload-blocked';

export interface StartupOtaDeps {
  enabled: boolean;
  configureUpdateUrl: () => void;
  checkForUpdateAsync: () => Promise<{
    isAvailable: boolean;
    manifest?: { id?: string };
  }>;
  fetchUpdateAsync: () => Promise<{ isNew: boolean; manifest?: { id?: string } }>;
  reloadAsync: () => Promise<void>;
  isEmergencyLaunch: () => boolean;
  currentUpdateId: () => string | null;
  isReloadBlocked: (targetUpdateId: string) => Promise<boolean>;
  recordReload: (targetUpdateId: string) => Promise<void>;
}

export interface StartupOtaOptions {
  checkTimeoutMs?: number;
  fetchTimeoutMs?: number;
  totalBudgetMs?: number;
}

const DEFAULT_CHECK_TIMEOUT_MS = 2500;
const DEFAULT_FETCH_TIMEOUT_MS = 8000;
const DEFAULT_TOTAL_BUDGET_MS = 8500;
const MIN_FETCH_TIMEOUT_MS = 1500;

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup-ota-timeout(${ms}ms)`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

export async function runStartupOtaUpdate(
  deps: StartupOtaDeps,
  {
    checkTimeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
    fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    totalBudgetMs = DEFAULT_TOTAL_BUDGET_MS,
  }: StartupOtaOptions = {},
): Promise<StartupOtaOutcome> {
  if (!deps.enabled) return 'skipped';
  try {
    if (deps.isEmergencyLaunch()) return 'emergency-launch';
    deps.configureUpdateUrl();
    const startedAt = Date.now();
    const check = await withTimeout(deps.checkForUpdateAsync(), checkTimeoutMs);
    if (!check.isAvailable) return 'up-to-date';
    const decided = await decideByTargetId(deps, check.manifest?.id);
    if (decided) return decided;
    const fetchTimeoutLeftMs = Math.min(
      fetchTimeoutMs,
      Math.max(MIN_FETCH_TIMEOUT_MS, totalBudgetMs - (Date.now() - startedAt)),
    );
    const fetched = await withTimeout(deps.fetchUpdateAsync(), fetchTimeoutLeftMs);
    if (!fetched.isNew) return 'up-to-date';
    const targetUpdateId = fetched.manifest?.id;
    const decidedAfterFetch = await decideByTargetId(deps, targetUpdateId);
    if (decidedAfterFetch) return decidedAfterFetch;
    if (targetUpdateId) {
      await deps.recordReload(targetUpdateId);
    }
    await deps.reloadAsync();
    return 'reloading';
  } catch {
    return 'error';
  }
}

export type EmergencyOtaRecoveryOutcome =
  | 'up-to-date'
  | 'unknown-id'
  | 'known-bad'
  | 'fetched'
  | 'error';

const DEFAULT_RECOVERY_FETCH_TIMEOUT_MS = 60_000;

export async function runEmergencyOtaRecovery(
  deps: Pick<
    StartupOtaDeps,
    'configureUpdateUrl' | 'checkForUpdateAsync' | 'fetchUpdateAsync' | 'isReloadBlocked' | 'recordReload'
  >,
  {
    checkTimeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
    fetchTimeoutMs = DEFAULT_RECOVERY_FETCH_TIMEOUT_MS,
  }: StartupOtaOptions = {},
): Promise<EmergencyOtaRecoveryOutcome> {
  try {
    deps.configureUpdateUrl();
    const check = await withTimeout(deps.checkForUpdateAsync(), checkTimeoutMs);
    if (!check.isAvailable) return 'up-to-date';
    const candidateId = check.manifest?.id;
    if (!candidateId) return 'unknown-id';
    if (await deps.isReloadBlocked(candidateId)) return 'known-bad';
    const fetched = await withTimeout(deps.fetchUpdateAsync(), fetchTimeoutMs);
    if (!fetched.isNew) return 'up-to-date';
    const fetchedId = fetched.manifest?.id ?? candidateId;
    if (await deps.isReloadBlocked(fetchedId)) return 'known-bad';
    await deps.recordReload(fetchedId).catch(() => undefined);
    return 'fetched';
  } catch {
    return 'error';
  }
}

async function decideByTargetId(
  deps: StartupOtaDeps,
  targetUpdateId: string | undefined,
): Promise<StartupOtaOutcome | null> {
  if (!targetUpdateId) return null;
  if (targetUpdateId === deps.currentUpdateId()) return 'already-running';
  if (await deps.isReloadBlocked(targetUpdateId)) return 'reload-blocked';
  return null;
}
