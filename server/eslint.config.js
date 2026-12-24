'use strict';
// Catches calls to names that do not exist and leftovers nobody uses. Run it with `npm run lint`.
const js = require('@eslint/js');
const globals = require('globals');

const rules = {
  ...js.configs.recommended.rules,
  'no-empty': ['error', { allowEmptyCatch: true }],
  'no-control-regex': 'off',   // several filters strip control characters on purpose
  'no-unused-vars': ['error', { caughtErrors: 'none', ignoreRestSiblings: true, argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
};

module.exports = [
  { ignores: ['node_modules/', 'ui/vendor/'] },
  { files: ['*.js'], languageOptions: { sourceType: 'commonjs', globals: globals.node }, rules },
  { files: ['*.mjs'], languageOptions: { sourceType: 'module', globals: globals.node }, rules },
  {
    files: ['ui/*.js'],
    // The page loads these files with plain script tags, so they reach each other through the window.
    languageOptions: {
      sourceType: 'script',
      globals: {
        ...globals.browser, Arcade: 'writable', BoardCanvas: 'writable', Duel: 'writable',
        Terminal: 'readonly', FitAddon: 'readonly', CanvasAddon: 'readonly',
      },
    },
    rules,
  },
];
