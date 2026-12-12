import { QueryClient } from '@tanstack/react-query';

/**
 * The app's single QueryClient. Code outside React (for example the local-target
 * client) reads server state from it instead of keeping its own cache.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      refetchOnWindowFocus: false,
      retry: 1
    }
  }
});
