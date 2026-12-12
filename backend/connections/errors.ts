import { ServiceError } from '../../packages/core/service/errors.ts';

const statusByCode = {
  // Retained for older account-connection clients.
  chat_unavailable: 404,
  not_found: 404,
  provider_not_available: 404,
  invalid_request: 400,
  limit_exceeded: 429,
  provider_not_ready: 503,
  credential_rejected: 422,
  provider_unavailable: 502
} as const;

export class ConnectionError extends ServiceError {
  constructor(code: keyof typeof statusByCode) {
    super(code.replaceAll('_', ' '), code, statusByCode[code]);
  }
}
