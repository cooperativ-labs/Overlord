export type {
  AccountConnectionCredentialKind,
  AccountConnectionDto,
  AccountConnectionListResponse,
  AccountConnectionProvider,
  AccountConnectionProviderStatusDto,
  AccountConnectionScope,
  AccountConnectionState,
  AccountConnectionUnavailableReason,
  SetAccountConnectionApiKeyBody,
  StartAccountConnectionBody,
  StartAccountConnectionResponse
} from './generated/api.js';

/** Server-side credential envelope formats. */
export const ACCOUNT_CONNECTION_CREDENTIAL_FORMATS = ['connection-v1'] as const;
export type AccountConnectionCredentialFormat =
  (typeof ACCOUNT_CONNECTION_CREDENTIAL_FORMATS)[number];
