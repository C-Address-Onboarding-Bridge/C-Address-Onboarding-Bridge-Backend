/**
 * Commitlint configuration (#1263).
 *
 * Enforced locally by the commit-msg hook (.husky/commit-msg) and in CI by
 * the `commitlint` job in .github/workflows/ci.yml, which lints the PR title.
 *
 * Scopes mirror the workspace package names plus the repo-level areas
 * documented in CONTRIBUTING.md.
 */
module.exports = {
  extends: ['@commitlint/config-conventional'],
  rules: {
    'scope-enum': [
      2,
      'always',
      [
        // workspace packages (api/package.json, sdk/package.json, hooks/package.json)
        'api',
        'sdk',
        'hooks',
        // repo-level areas
        'contract',
        'cex',
        'offramp',
        'ci',
        'docs',
        'deps',
        'release',
      ],
    ],
    'scope-empty': [2, 'never'],
    'subject-case': [2, 'never', ['sentence-case', 'start-case', 'pascal-case', 'upper-case']],
    'subject-full-stop': [2, 'never', '.'],
    'header-max-length': [2, 'always', 72],
    'body-max-line-length': [2, 'always', 100],
  },
};
