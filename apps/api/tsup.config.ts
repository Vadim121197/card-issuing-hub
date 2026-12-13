import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts'],
  format: ['cjs'],
  target: 'node22',
  clean: true,
  outExtension: () => ({ js: '.cjs' }),
  noExternal: [/^@hub\//],
  // Nest relies on class names at runtime for DI diagnostics.
  keepNames: true,
});
