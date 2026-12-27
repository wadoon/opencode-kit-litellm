# npm publish workflow — Design

Date: 2026-12-27
Status: Approved

## Goal

Add `.github/workflows/publish.yml` that publishes the package to npm and
creates a matching GitHub Release when a version tag `v*` is pushed.

## Decisions made with the user

- Trigger: pushing a tag matching `v*` (no `workflow_dispatch`).
- npm authentication: Trusted Publishing (GitHub OIDC), not an `NPM_TOKEN`
  secret.
- Scope: validate the tag against `package.json`, publish to npm, and create a
  GitHub Release for the tag.

## Workflow

`.github/workflows/publish.yml`:

- `on: push: tags: ["v*"]`.
- Top-level `permissions: contents: read`.
- Job `publish` (runs-on `ubuntu-latest`, `permissions: { contents: read,
  id-token: write }`):
  1. `actions/checkout@v7`.
  2. `actions/setup-node@v7` with Node 22, npm cache, and
     `registry-url: https://registry.npmjs.org`.
  3. Validate that the tag without its leading `v` equals `package.json`'s
     `version`; fail the job on mismatch.
  4. `npm install -g npm@latest` (npm >= 11.5.1 is required for Trusted
     Publishing).
  5. `npm ci`.
  6. `npm publish --provenance --access public`. `prepublishOnly` in
     `package.json` runs `npm run typecheck && npm test`, so checks are not
     duplicated in the workflow.
- Job `release` (`needs: publish`, `permissions: { contents: write }`):
  - Uses the runner's `gh` CLI with `GH_TOKEN: ${{ github.token }}` to run
    `gh release create "$GITHUB_REF_NAME" --generate-notes --verify-tag`.

## External prerequisites (documented, not automated)

Configure a Trusted Publisher on npmjs.com for package `opencode-kit-litellm`:
GitHub Actions, owner `wadoon`, repository `opencode-kit-litellm`, workflow
filename `publish.yml`. The package must already exist on npm to configure a
trusted publisher; if it does not, publish it once manually.

## Non-goals

- No changes to `ci.yml`, `package.json` scripts, or the release-version
  process beyond the tag/version check.
- No npm token secrets, no extra third-party release actions.
