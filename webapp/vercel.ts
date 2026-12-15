export default {
  $schema: 'https://openapi.vercel.sh/vercel.json',
  framework: null,
  installCommand: 'cd .. && yarn install',
  buildCommand:
    'node scripts/write-runtime-config.mjs && cd .. && yarn contract:build:prod && yarn db:build:prod && yarn automations:build:prod && yarn webapp:build:prod',
  outputDirectory: 'dist',
  regions: ['fra1'],
  routes: [
    // Retired protocol paths must terminate before static files and the SPA fallback.
    {
      src: '^/(?:mcp|oauth/(?:authorize|register|token|revoke)|\\.well-known/(?:oauth-authorization-server|oauth-protected-resource(?:/mcp)?))/?$',
      status: 410,
      headers: { 'Cache-Control': 'no-store' }
    },
    { handle: 'filesystem' },
    { src: '/(.*)', dest: '/index.html' }
  ]
};
