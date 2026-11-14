import { createHash } from 'node:crypto';

export const WORKSPACE = 'bcf5e8a9-74ca-4552-af51-6a94220fe09b';
export const ORGANIZATION = 'b16c196e-0f55-4143-94b1-20565df6a468';
export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const HASH = /^[a-f0-9]{64}$/;
export const BATCH_LIMIT = 40;
export const RESOURCE_BATCH_LIMIT = 20;
export const PROVIDER_VIEWER = 'a86fc7e7-d6e5-45b2-a516-68242026551c';
export const ORIGINAL_WORKSPACE = 'a5af9d58-47ce-4a80-9579-17c5c79f5f4c';

export class OperatorError extends Error {
  constructor(message, { code, retryAfterSeconds } = {}) {
    super(message);
    if (code) this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function assertProviderPrincipal(data) {
  insist(
    data.viewer?.organization?.id === ORGANIZATION &&
      data.viewer?.id === PROVIDER_VIEWER &&
      data.viewer.admin === true &&
      data.viewer.active === true,
    'Current provider principal, active administrator or organization differs',
  );
}

export function toOperatorError(error, published) {
  if (error instanceof OperatorError) return error;
  const code =
    typeof error?.code === 'string' && /^[A-Z0-9_]{2,80}$/.test(error.code)
      ? error.code
      : undefined;
  const retryAfterSeconds =
    Number.isFinite(error?.retryAfterSeconds) && error.retryAfterSeconds >= 0
      ? Math.ceil(error.retryAfterSeconds)
      : undefined;
  const known =
    published &&
    ((published.AppError && error instanceof published.AppError) ||
      (published.SourceError && error instanceof published.SourceError));
  const message = known
    ? code + ': ' + error.message
    : 'Selected import was not confirmed; inspect its private receipt and prerequisites before retrying';
  return new OperatorError(message, { code, retryAfterSeconds });
}

export function insist(condition, message) {
  if (!condition) throw new OperatorError(message);
}

export function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
