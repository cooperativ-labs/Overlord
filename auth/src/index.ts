export type { Auth, AuthDatabaseConfig, CreateAuthOptions } from './auth/index.js';
export {
  authDatabaseFromAdapter,
  createAuth,
  DEFAULT_USER_TOKEN_TTL_DAYS,
  generateUserTokenSecret,
  getActorForToken,
  githubOAuthConfigFromEnv,
  hashUserTokenSecret,
  listActiveTokenScopeGrants,
  resolveUserTokenProfileId,
  USER_TOKEN_HASH_ALGORITHM,
  USER_TOKEN_PREFIX,
  verifyUserToken
} from './auth/index.js';
export type {
  Actor,
  AuthorizationProvider,
  AuthorizationResult,
  Permission,
  RoleDefinition,
  TokenScope
} from './rbac/index.js';
export {
  actorHasPermission,
  Authorizer,
  can,
  DEFAULT_ROLE_DEFINITIONS,
  defaultAuthorizer,
  grantCoversAction,
  makeActor,
  MISSION_LIFECYCLE_GRANTS,
  PERMISSIONS,
  PROJECT_AUTOMATION_GRANTS,
  Role,
  scopeGrantsForPreset,
  tokenScopeAllows
} from './rbac/index.js';
