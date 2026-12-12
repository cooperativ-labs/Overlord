import type {
  AccountConnectionListResponse,
  AccountConnectionProvider,
  SetAccountConnectionApiKeyBody
} from '@overlord/contract';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from '../api.ts';
import {
  invalidateMissionEverhourQueries,
  invalidateProjectEverhourQueries
} from '../query-invalidation.ts';
import { keys } from '../query-keys.ts';

/** Every connected account plus provider availability (`GET /api/connections?scope=all`). */
export const useAccountConnections = () =>
  useQuery({
    queryKey: keys.accountConnections,
    queryFn: () => api.listAllAccountConnections(),
    // Sign-in finishes in another tab or the system browser.
    refetchOnWindowFocus: true
  });

/** Refresh every surface that depends on a connection after it changes. */
export function invalidateAfterConnectionChange(
  qc: QueryClient,
  provider: AccountConnectionProvider
): Promise<void> {
  if (provider === 'everhour') {
    invalidateMissionEverhourQueries(qc);
    invalidateProjectEverhourQueries(qc);
  }
  return qc.invalidateQueries({ queryKey: keys.accountConnections });
}

export function useSetAccountConnectionApiKey() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SetAccountConnectionApiKeyBody) => api.setAccountConnectionApiKey(body),
    onSuccess: (_data, body) => invalidateAfterConnectionChange(qc, body.provider)
  });
}

export function useDisconnectAccountConnection() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; provider: AccountConnectionProvider }) =>
      api.disconnectAccountConnection(input.id),
    onSuccess: (_data, input) => invalidateAfterConnectionChange(qc, input.provider)
  });
}

/** Start an OAuth sign-in from Connected accounts. */
export function useStartAccountConnection() {
  return useMutation({
    mutationFn: (provider: AccountConnectionProvider) =>
      api.startAccountConnection({ provider, returnTo: 'web' })
  });
}

function everhourIntegration(list: AccountConnectionListResponse) {
  const connection = list.items.find(
    item => item.provider === 'everhour' && item.state === 'connected'
  );
  return { connected: Boolean(connection), accountName: connection?.account?.label ?? null };
}

/**
 * The caller's Everhour connection, derived from Connected accounts. Gates every
 * Everhour feature surface (timers, project links).
 */
export const useEverhourIntegration = () =>
  useQuery({
    queryKey: keys.accountConnections,
    queryFn: () => api.listAllAccountConnections(),
    select: everhourIntegration
  });
