import { type ExternalAccount, type ProfileConnectionProvider } from '../../connections/profile.ts';

/**
 * The Everhour account-connection provider adapter (contract v153). The shared
 * connections module stores, encrypts, and re-seals the personal API key; this
 * adapter supplies Everhour's upstream validation.
 */
const EVERHOUR_SERVER_URL = 'https://api.everhour.com';

export function everhourConnectionProvider(
  validateApiKey: (apiKey: string) => Promise<ExternalAccount>
): ProfileConnectionProvider {
  return {
    provider: 'everhour',
    serverUrl: EVERHOUR_SERVER_URL,
    credentialKind: 'api_key',
    validateApiKey
  };
}
