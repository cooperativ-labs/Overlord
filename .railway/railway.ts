import {
  bucket,
  defineRailway,
  empty,
  github,
  postgres,
  preserve,
  project,
  service,
  volume
} from 'railway/iac';

/**
 * Railway Infrastructure as Code for Overlord / production.
 *
 * Preview: `railway config plan`
 * Apply:   `railway config apply` (only after reviewing the plan)
 *
 * Secrets stay as preserve() so remote values are not written to source.
 * Former railway.json settings (Dockerfile path, healthcheck) live on
 * overlord-backend below.
 */
export default defineRailway(() => {
  const Postgres = postgres('Postgres', { region: 'europe-west4-drams3a' });

  const postgresVolume = volume('postgres-volume', {
    alerts: { usage: { '100': {}, '80': {}, '95': {} } },
    allowOnlineResize: true,
    region: 'europe-west4-drams3a',
    sizeMB: 10000
  });

  const overlordStorage = bucket('overlord-storage', { region: 'ams' });
  const postgresPitr = bucket('Postgres-PITR', { region: 'ams' });

  const overlordBackend = service('overlord-backend', {
    source: github('cooperativ-labs/Overlord'),
    build: {
      builder: 'DOCKERFILE',
      dockerfilePath: 'backend/Dockerfile.railway'
    },
    healthcheck: '/api/health',
    healthcheckTimeout: 120,
    replicas: { 'europe-west4-drams3a': 1 },
    deploy: { restartPolicyMaxRetries: 5 },
    domains: ['backend.ovld.ai'],
    env: {
      BETTER_AUTH_SECRET: preserve(),
      BETTER_AUTH_URL: preserve(),
      CHAT_OPENROUTER_MODEL: preserve(),
      DATABASE_URL: preserve(),
      GEMINI_API_KEY: preserve(),
      GITHUB_CLIENT_ID: preserve(),
      GITHUB_CLIENT_SECRET: preserve(),
      GITHUB_USER_TOKEN_ENCRYPTION_KEY: preserve(),
      NODE_ENV: preserve(),
      OPENROUTER_API_KEY: preserve(),
      OPENROUTER_MODEL: preserve(),
      OVERLORD_APNS_ENV: preserve(),
      OVERLORD_APNS_KEY_ID: preserve(),
      OVERLORD_APNS_PRIVATE_KEY: preserve(),
      OVERLORD_APNS_TEAM_ID: preserve(),
      OVERLORD_CHANGE_FEED_PRUNING_ENABLED: preserve(),
      OVERLORD_IOS_BUNDLE_ID: preserve(),
      OVERLORD_MCP_ENABLED: preserve(),
      OVERLORD_MCP_PUBLIC_URL: preserve(),
      OVERLORD_SITE_URL: preserve(),
      OVERLORD_SQL_STUDIO_ENABLED: preserve(),
      OVERLORD_WEBAPP_PUBLIC_URL: preserve(),
      OVERLORD_WEB_HOST: preserve(),
      OVERLORD_WEB_ORIGINS: preserve(),
      PGOPTIONS: preserve(),
      RESEND_API_KEY: preserve(),
      S3_ACCESS_KEY_ID: preserve(),
      S3_BUCKET: preserve(),
      S3_ENDPOINT: preserve(),
      S3_PATH_PREFIX: preserve(),
      S3_REGION: preserve(),
      S3_SECRET_ACCESS_KEY: preserve()
    }
  });

  const overlordMcp = service('overlord-mcp', {
    // The release gate uploads the preflighted checkout. There is no GitHub trigger.
    source: empty(),
    build: {
      builder: 'DOCKERFILE',
      dockerfilePath: 'mcp/Dockerfile.railway'
    },
    healthcheck: '/health',
    healthcheckTimeout: 120,
    replicas: { 'europe-west4-drams3a': 1 },
    // Railway IaC can adopt an existing custom domain. Register it after
    // creating the service with the one-time bootstrap plan.
    domains:
      process.env.OVERLORD_RAILWAY_BOOTSTRAP_MCP === '1'
        ? []
        : [{ domain: 'mcp.ovld.ai', port: 8080 }],
    env: {
      PORT: '8080',
      OVERLORD_MCP_PUBLIC_URL: 'https://mcp.ovld.ai',
      // The backend Dockerfile starts the production listener on port 8080.
      OVERLORD_MCP_UPSTREAM_URL: 'http://${{overlord-backend.RAILWAY_PRIVATE_DOMAIN}}:8080'
    }
  });

  return project('Overlord', {
    resources: [
      Postgres,
      overlordBackend,
      overlordMcp,
      postgresVolume,
      overlordStorage,
      postgresPitr
    ]
  });
});
