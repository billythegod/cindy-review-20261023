import { mobileDebugLog } from '@/debug/mobileDebugLog';

export type PhoneStage = 'accept' | 'persist' | 'credentials' | 'model' | 'report';

const lastWarning = new Map<string, number>();

function codeFor(error: unknown, responseStatus?: number) {
  const status = responseStatus ?? (error && typeof error === 'object' && 'status' in error ? error.status : null);
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599)
    return 'HTTP_' + status;
  if (error instanceof Error) {
    switch (error.message) {
      case 'INVALID_GATEWAY': return 'INVALID_GATEWAY';
      case 'NOT_ACCEPTED': return 'NOT_ACCEPTED';
      case 'UNCONFIRMED': return 'UNCONFIRMED';
      case 'STEP_LIMIT': return 'STEP_LIMIT';
      case 'MODEL_FAILED': return 'MODEL_FAILED';
    }
  }
  if (status === 0) return 'NETWORK';
  return 'UNAVAILABLE';
}

export function reportPhoneFailure(stage: PhoneStage, error: unknown, responseStatus?: number) {
  const code = codeFor(error, responseStatus);
  const key = stage + '/' + code;
  const now = Date.now();
  const previous = lastWarning.get(key);
  if (previous !== undefined && now >= previous && now - previous < 30000) return;
  lastWarning.set(key, now);
  mobileDebugLog('warn', 'new-session', 'phone turn failed', { stage, code });
}
