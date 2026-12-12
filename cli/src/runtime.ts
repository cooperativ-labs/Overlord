import { type BackendClient, createBackendClient } from './backend-client.js';

export type CliRuntime = {
  backend: BackendClient;
};

export function openCliRuntime(): CliRuntime {
  return { backend: createBackendClient() };
}
