// Linting frontend (flat config, ESLint 9 + typescript-eslint).
// In CI: `npx eslint frontend/src` — gli ERRORI bloccano la pipeline (comprese
// le regressioni react-hooks/rules-of-hooks); i WARNING sono ratchettati da
// .github/eslint-warnings-baseline: la CI fallisce se aumentano e abbassa la
// baseline a ogni miglioramento.
import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'

export default tseslint.config(
  { ignores: ['frontend/dist', 'backend/static'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['frontend/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // Il monolite usa pattern pre-hooks-warning: severità ridotta finché
      // non migra del tutto a TanStack Query.
      'react-hooks/exhaustive-deps': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
    },
  },
)
