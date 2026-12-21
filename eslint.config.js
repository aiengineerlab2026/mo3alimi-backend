import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist', 'coverage'] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      // Fastify plugins/hooks are async by convention even without await.
      '@typescript-eslint/require-await': 'off',
    },
  },
  { files: ['test/**', 'src/**/*.test.ts'], rules: { '@typescript-eslint/no-unsafe-member-access': 'off' } },
  { files: ['*.js'], extends: [tseslint.configs.disableTypeChecked] },
);
