export type { AuthorizationProvider } from './authorizer.js';
export {
  actorHasPermission,
  Authorizer,
  can,
  defaultAuthorizer,
  grantCoversAction,
  makeActor,
  tokenScopeAllows
} from './authorizer.js';
export type { TokenScope } from './permissions.js';
export {
  MISSION_LIFECYCLE_GRANTS,
  PERMISSIONS,
  PROJECT_AUTOMATION_GRANTS,
  scopeGrantsForPreset
} from './permissions.js';
export { DEFAULT_ROLE_DEFINITIONS } from './roles.js';
export type { Actor, AuthorizationResult, Permission, RoleDefinition } from './types.js';
export { Role } from './types.js';
