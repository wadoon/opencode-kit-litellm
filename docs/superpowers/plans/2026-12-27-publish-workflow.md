# npm Publish Workflow Implementation Plan

> **Amendment (2026-12-27):** The npm Trusted Publisher is configured for
> `npm stage publish` only, so the workflow now runs
> `npm stage publish --provenance --access public` instead of `npm publish`,
> and the automatic GitHub Release job was removed. The release is created
> manually after approving the staged version. The spec is authoritative; the
> original plan text below is kept for history.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `.github/workflows/publish.yml` to publish the package to npm and create a GitHub Release on `v*` tag pushes.

**Architecture:** One workflow with two jobs: `publish` validates the tag against `package.json`, installs dependencies, and publishes via npm Trusted Publishing (OIDC); `release` creates a GitHub Release after publish succeeds.

**Tech Stack:** GitHub Actions, Node.js 22, npm (Trusted Publishing), `gh` CLI.

**Spec:** `docs/superpowers/specs/2026-12-27-publish-workflow-design.md`

## Global Constraints

- Trigger: `push` of tags matching `v*` only.
- Top-level `permissions: contents: read`; publish job adds `id-token: write`; release job adds `contents: write`.
- Node 22 and `npm ci`, matching `.github/workflows/ci.yml`.
- npm authentication is Trusted Publishing only; no `NPM_TOKEN` secret.
- Publish command: `npm publish --provenance --access public` (checks come from `prepublishOnly`).
- Release command: `gh release create "$GITHUB_REF_NAME" --generate-notes --verify-tag`.

## Review Focus

- A tag such as `v0.2.0` whose name does not equal `package.json`'s `version` must fail before publishing.
- The `release` job has no checkout, so `gh` must get the repository from `GH_REPO: ${{ github.repository }}` rather than a git remote.
- A failed `publish` job must prevent `release` from running (`needs: publish`).

---

### Task 1: Add the publish workflow

**Files:**
- Create: `.github/workflows/publish.yml`

**Interfaces:**
- Consumes: `package.json` `version` and `prepublishOnly` script; tag name `GITHUB_REF_NAME` (e.g. `v0.2.0`).
- Produces: npm package `opencode-kit-litellm` and GitHub Release for the pushed tag.

- [ ] **Step 1: Create `.github/workflows/publish.yml`**

```yaml
name: Publish

on:
  push:
    tags:
      - "v*"

permissions:
  contents: read

jobs:
  publish:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - name: Checkout
        uses: actions/checkout@v7

      - name: Setup Node.js
        uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: npm
          registry-url: https://registry.npmjs.org

      - name: Verify tag matches package.json version
        run: |
          tag="${GITHUB_REF_NAME#v}"
          version="$(node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).version")"
          if [ "$tag" != "$version" ]; then
            echo "Tag $GITHUB_REF_NAME does not match package.json version $version" >&2
            exit 1
          fi

      - name: Upgrade npm
        run: npm install -g npm@latest

      - name: Install dependencies
        run: npm ci

      - name: Publish to npm
        run: npm publish --provenance --access public

  release:
    needs: publish
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - name: Create GitHub Release
        run: gh release create "$GITHUB_REF_NAME" --generate-notes --verify-tag
        env:
          GH_TOKEN: ${{ github.token }}
          GH_REPO: ${{ github.repository }}
```

- [ ] **Step 2: Validate the YAML and the tag-check command locally**

Run:

```sh
python3 -c "import yaml; yaml.safe_load(open('.github/workflows/publish.yml'))"
GITHUB_REF_NAME=v0.2.0 bash -euo pipefail <<'EOF'
tag="${GITHUB_REF_NAME#v}"
version="$(node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).version")"
if [ "$tag" != "$version" ]; then
  echo "Tag $GITHUB_REF_NAME does not match package.json version $version" >&2
  exit 1
fi
EOF
```

Expected: both exit 0; mutating either the tag or version makes the check exit 1.

- [ ] **Step 3: Commit**

```bash
git add .github/workflows/publish.yml
git commit -m "ci: add npm publish workflow for v* tags"
```
