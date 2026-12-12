import reactPlugin from 'eslint-plugin-react';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import simpleSort from 'eslint-plugin-simple-import-sort';
import prettierPlugin from 'eslint-plugin-prettier';
import js from '@eslint/js';
import reactHooksPlugin from 'eslint-plugin-react-hooks';

export default [
  {
    ignores: [
      '.overlord/**',
      // Railway IaC — linted by `railway config plan`, not repo TS projects
      '.railway/**',
      'node_modules/**',
      '**/dist/**',
      '**/build/**',
      'coverage/**',
      'packages/core/types/db.ts',
      // Generated harness capability catalog and compiled connector codecs
      // (see scripts/generate-harness-capabilities.mjs)
      'cli/src/agent-session/catalog.generated.ts',
      'cli/src/agent-session/codec-registry.generated.ts',
      // Local MCP shim bundled from connectors/core/scripts/overlord-mcp/
      // (see scripts/generate-mcp-tool-catalog.mts)
      'connectors/core/scripts/overlord-mcp.mjs',
      // REST types, Zod schemas and operation table generated from
      // contract/api/openapi.yaml (see scripts/generate-api-contract.mjs)
      'packages/contract/src/generated/**',
      '**/*.d.ts',
      '**/*.js',
      // Desktop: bundled server, staged SPA/CLI, migrations (see desktop/.gitignore)
      'desktop/dist-electron/**',
      'desktop/server/**',
      'desktop/sqlite/**',
      'desktop/staging/**',
      'desktop/webapp-dist/**',
      'desktop/release/**',
      // Backend: esbuild server bundle consumed by desktop packaging
      'backend/dist-server/**',
      // Legacy webapp server bundle (pre-backend migration)
      'webapp/dist-server/**'
    ]
  },
  js.configs.recommended,
  {
    files: ['**/*.mjs', '**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        AbortSignal: 'readonly',
        Buffer: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        console: 'readonly',
        exports: 'readonly',
        fetch: 'readonly',
        global: 'readonly',
        module: 'readonly',
        process: 'readonly',
        require: 'readonly',
        WebSocket: 'readonly'
      }
    },
    rules: {
      'no-console': ['warn', { allow: ['warn', 'error'] }]
    }
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        project: [
          'tsconfig.json',
          'auth/tsconfig.json',
          'automations/tsconfig.json',
          'backend/tsconfig.json',
          'database/tsconfig.json',
          'webapp/tsconfig.json',
          'cli/tsconfig.json',
          'desktop/tsconfig.json',
          'docs/tsconfig.json',
          'packages/presentation/tsconfig.json',
          'packages/mcp-ui/tsconfig.json',
          'packages/mcp-ui/e2e/tsconfig.json'
        ],
        ecmaVersion: 2022,
        sourceType: 'module',
        ecmaFeatures: {
          jsx: true
        }
      }
    },
    plugins: {
      react: reactPlugin,
      'simple-import-sort': simpleSort,
      '@typescript-eslint': tsPlugin,
      prettier: prettierPlugin,
      'react-hooks': reactHooksPlugin
    },
    settings: {
      react: {
        version: 'detect'
      }
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      'prettier/prettier': ['warn', { singleQuote: true }, { usePrettierrc: true }],
      'react/prop-types': 'off',
      'react/jsx-uses-react': 'error',
      'react/jsx-uses-vars': 'error',
      'react/react-in-jsx-scope': 'off',
      'react/display-name': 'off',
      'react/no-deprecated': 'warn',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/no-unsafe-function-type': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      'eol-last': 'error',
      'no-multiple-empty-lines': ['error', { max: 1, maxEOF: 0 }],
      radix: 'error',
      eqeqeq: ['error', 'always'],
      'no-undef': 'off',
      'simple-import-sort/imports': [
        'warn',
        {
          groups: [
            ['^\\u0000'],
            ['^@?\\w'],
            ['^[^.]'],
            ['^\\.\\.(?!/?$)', '^\\.\\./?$'],
            ['^\\./(?=.*/)(?!/?$)', '^\\.(?!/?$)', '^\\./?$']
          ]
        }
      ],
      'simple-import-sort/exports': 'warn',
      'no-console': ['warn', { allow: ['warn', 'error'] }]
    }
  },
  {
    // Backend sources: every promise is awaited or explicitly marked `void`.
    files: ['backend/**/*.ts'],
    ignores: ['backend/**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-floating-promises': 'error'
    }
  }
];
