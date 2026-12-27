# npm publish workflow — Design

Date: 2026-12-27
Status: Implemented

## Goal

Add `.github/workflows/publish.yml` that stages the package for publication on
npm via staged publishing when a version tag `v*` is pushed. A maintainer
approves the staged version with 2FA, which publishes it to the registry and
validates the Trusted Publisher configuration.

## Decisions made with the user

- Trigger: pushing a tag matching `v*` (no `workflow_dispatch`).
- npm authentication: Trusted Publishing (GitHub OIDC), not an `NPM_TOKEN`
  secret.
- Scope: validate the tag against `package.json` and stage the package with
  `npm stage publish`. Staged publishing is used because the npm Trusted
  Publisher is configured with the `npm stage publish` permission only.
- GitHub Release: created manually after approving the staged npm version, not
  automatically by the workflow (the version is not public when staging
  finishes).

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
  4. `npm install -g npm@latest` (staged publishing requires npm >= 11.15.0
     and Node >= 22.14.0; upgrading npm replaces the Node-bundled version).
  5. `npm ci`.
  6. `npm stage publish --provenance --access public`. `prepublishOnly` in
     `package.json` runs `npm run typecheck && npm test`, so checks are not
     duplicated in the workflow.

## Follow-up after the workflow succeeds

1. Review and approve the staged version with 2FA via npmjs.com's **Staged
   Packages** tab or `npm stage approve <stage-id>`.
2. Create the GitHub Release manually for the tag, e.g.
   `gh release create v0.2.0 --generate-notes --verify-tag`.

## External prerequisites (documented, not automated)

Configure a Trusted Publisher on npmjs.com for package `opencode-kit-litellm`:
GitHub Actions, owner `wadoon`, repository `opencode-kit-litellm`, workflow
filename `publish.yml`, allowed actions including `npm stage publish`. The
first staging validates the configuration before the validation deadline.

## Non-goals

- No changes to `ci.yml` or `package.json` scripts.
- No `npm publish` (direct publishing) permission, no npm token secrets, no
  automatic GitHub Release job.
