// Single manifest of fork-exclusive runtime files packaged into release bundles.
// lib/package.mjs imports this list in 1 line so adding/removing fork modules
// never causes merge conflicts with upstream lib/package.mjs.

export const FORK_REQUIRED_FILES = Object.freeze([
  'lib/fork/manifest.mjs',
  'lib/fork/locales-wave4.mjs',
  'lib/fork/nested-agents-tracker.mjs',
  'lib/fork/mcp-app-host.mjs',
  'lib/fork/native-ext.js',
  'lib/mcp-app-kit.mjs',
  'lib/mcp-app-card.mjs',
  'lib/mcp-app-spec.mjs'
]);
