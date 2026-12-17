# Release Checklist — Muad'Dib (`muaddib-mcp`)

This checklist covers taking Muad'Dib from a verified local repository to a live-validated boarded-ship run, signed GitHub release (`https://github.com/bonesy512/muaddib-mcp`), npm publication with provenance attestation, official MCP Registry listing (`io.github.bonesy512/muaddib-mcp`), and clean-machine verification.

> **Do not publish to npm until [LIVE-VALIDATION.md](./LIVE-VALIDATION.md) is signed off on a boarded ship and every preflight check passes.**

---

## Pre-Flight Checks (Before Pushing)

1. Confirm distribution metadata is synced across:
   - [package.json](../package.json) — `"version": "1.0.0-rc.3"`, `"mcpName": "io.github.bonesy512/muaddib-mcp"`, `"repository.url": "https://github.com/bonesy512/muaddib-mcp.git"`, `"bin": { "muaddib-mcp": "dist/index.js" }`, `"engines": { "node": ">=20" }`, and `"files"` excluding `examples/**/node_modules/**`, `.env`, `.jsonl`, `.log`, and `.tgz`.
   - [server.json](../server.json) — `"name": "io.github.bonesy512/muaddib-mcp"`, `"title": "Muad'Dib"`, `"version": "1.0.0-rc.3"`, `"packages[0].version": "1.0.0-rc.3"`, `"repository.url": "https://github.com/bonesy512/muaddib-mcp"`.
   - [src/index.ts](../src/index.ts), [src/downstream.ts](../src/downstream.ts), [src/actions-downstream.ts](../src/actions-downstream.ts), [src/validate.ts](../src/validate.ts) — all share `"1.0.0-rc.3"`.
   - [CHANGELOG.md](../CHANGELOG.md) — `[1.0.0-rc.3]` dated accurately with an empty `## [Unreleased]` header on top.
2. Run the all-in-one preflight gate (runs `build`, `test`, relative link check, `npm pack --dry-run`, and secret/path audit):
   ```bash
   npm ci
   npm run preflight
   ```
3. Inspect the tarball listing directly (`npm pack --dry-run`) and confirm zero `examples/discord-bridge/node_modules`, zero `.env`, zero `.jsonl`, and zero secrets are included.
4. Execute the boarded-ship checklist in [LIVE-VALIDATION.md](./LIVE-VALIDATION.md) before publishing `1.0.0`.
5. Confirm zero secrets, pairing keys, character names, or local absolute user paths are staged (`git status`, `git diff`).

---

## Step 1 — Create the GitHub Repository

1. Create public MIT repository `https://github.com/bonesy512/muaddib-mcp`.
2. Use the drafted metadata below when configuring the repository:

### Repository Description Draft

```text
It sees. It warns. It never flies your ship. Local-only, observe-only-by-default MCP server over EVE Frontier's Ghost Protocol (19 read-only tools, frozen allowlists, optional confirmation-gated V2 actions).
```

### GitHub Topics Draft

```text
mcp, model-context-protocol, eve-frontier, ghost-protocol, typescript, ai-copilot, local-first, read-only, security, gaming
```

3. In repository **Settings**:
   - Enable **Private vulnerability reporting** (GitHub Security Advisories), matching [SECURITY.md](../SECURITY.md).
   - Protect `main` with required status checks for `.github/workflows/ci.yml` (Node 20 and Node 22) and `.github/workflows/conformance.yml` (preflight + trust conformance report).
   - Configure npm Trusted Publishing (OIDC) or an automation `NPM_TOKEN` secret for provenance publishing.

---

## Step 2 — Initial Commit & Push `main` (Verify CI)

Verify [`.gitignore`](../.gitignore) excludes `node_modules/`, `dist/`, `.env*`, `.muaddib/`, `journal.jsonl`, `*.jsonl`, `/plugins/`, `*.log`, and `*.tgz`, then initialize, commit, and push:

### Initial Commit Message Draft

```text
feat: initial Muad'Dib (muaddib-mcp) v1.0.0-rc.3 release candidate

- 19 strictly read-only MCP tools over EVE Frontier's local Ghost Protocol
  client (muaddib pairing, --scopes observe, frozen 19-tool allowlist,
  recursive sanitization of coordinates/identity/other-player data)
- 4 MCP prompts, 3 read-only MCP resources, and local CLI helpers
  (setup --client/--actions/npx, doctor, validate, watch [--notify|--mock], journal)
- Opt-in local JSONL journal (MUADDIB_JOURNAL=1) with session_start/end,
  7-day trends, track_goals, and deterministic anomaly detection (<3 sessions quiet)
- Opt-in allowlisted read-only plugin API (MUADDIB_PLUGINS=1) plus example
  plugins pack, standalone Discord webhook bridge, and offline SVG dashboard
- Opt-in V2 design-gated actions (MUADDIB_ACTIONS=1, off by default) over a
  separate muaddib-actions pairing: dry-run confirm gate, code safety stops,
  frozen 5-tool ACTION_ALLOWLIST, permanent destructive bans, craft + raise_shield
  with honest capability_unavailable fallback, and preview-only mine
- Full unit + trust conformance test suite (77 tests) and release preflight
```

```bash
git init -b main
git add .
git status   # confirm zero secrets, pairing keys, .env, journal, or personal paths
git commit -m "feat: initial Muad'Dib (muaddib-mcp) v1.0.0-rc.3 release candidate"
git remote add origin https://github.com/bonesy512/muaddib-mcp.git
git push -u origin main
```

Wait for `.github/workflows/ci.yml` (Node 20 & 22) and `.github/workflows/conformance.yml` (preflight + job summary + `conformance-report` artifact) to go green.

---

## Step 3 — Tag `v1.0.0-rc.3` (or `v1.0.0`) and Create the GitHub Release

```bash
# Signed annotated tag (use -a if GPG/SSH signing is not configured)
git tag -s v1.0.0-rc.3 -m "Muad'Dib v1.0.0-rc.3"
git push origin v1.0.0-rc.3
```

Create a GitHub Release for `v1.0.0-rc.3` pasting the `[1.0.0-rc.3]` section from [CHANGELOG.md](../CHANGELOG.md).

---

## Step 4 — npm Publish Dry-Run Checklist & Provenance Publish

> **DO NOT RUN any publish or rollback command below until [LIVE-VALIDATION.md](./LIVE-VALIDATION.md) passes end-to-end on a boarded ship, `node dist/index.js validate --diff` reports zero unexpected drift, and both CI workflows (`ci.yml` and `conformance.yml`) are green on `main`.**

### 4a. Account & 2FA Verification (`whoami` + 2FA)

```bash
# DO NOT RUN until live validation passes (maintainer release session only):

# 1. Confirm you are authenticated as the intended npm publisher account
npm whoami

# 2. Confirm 2FA is enforced on the account (expect tfa mode: auth-and-writes)
npm profile get
npm profile get tfa

# 3. After initial package creation, enforce 2FA / automation-token policy on the package
#    (or configure npm Trusted Publishing via GitHub Actions OIDC on npmjs.com):
npm access set mfa=automation muaddib-mcp
```

If publishing interactively with 2FA enabled (without CI OIDC), npm requires `--otp=<6-digit-code>` on every write command. Note that `--provenance` **cannot** be generated from a local laptop; Sigstore provenance attestation requires GitHub Actions OIDC (`permissions: { id-token: write, contents: read }`).

### 4b. Local Dry-Run Verification (Inspection Only — Uploads Nothing)

```bash
# DO NOT RUN publish until live validation passes; inspect tarball and registry metadata first:
npm ci
npm run preflight
npm pack --dry-run
npm publish --dry-run --access public --tag next
```

Verify in the dry-run output:
- Package name is `muaddib-mcp`, version is `1.0.0-rc.3`, `dist-tag` is `next`, and `access` is `public`.
- Tarball contains only `dist/`, `README.md`, `LICENSE`, `CHANGELOG.md`, `docs/`, and `examples/` — and zero `examples/**/node_modules`, `dist/*.test.*`, `.env`, `.jsonl`, `.log`, or `.tgz` files.

### 4c. Publish Release Candidate with Provenance & `dist-tag next`

`package.json` already configures `"publishConfig": { "access": "public", "provenance": true }` and `"prepublishOnly": "npm run build && npm test"`. Run from a dedicated GitHub Actions release workflow with `permissions: { id-token: write, contents: read }` (never from an unverified branch):

```bash
# DO NOT RUN until docs/LIVE-VALIDATION.md passes on a boarded ship!
# Release candidates MUST use --tag next so `npx muaddib-mcp` / `latest` stays protected:
npm publish --provenance --access public --tag next

# Verify dist-tags immediately after publish (expect `next: 1.0.0-rc.3`):
npm dist-tag ls muaddib-mcp
```

When later promoting a live-validated GA `1.0.0` release (after bumping version to `1.0.0` across `package.json`, `server.json`, and `src/`):

```bash
# DO NOT RUN until 1.0.0 GA is tagged and live-validated:
npm publish --provenance --access public --tag latest
```

Verify on `https://www.npmjs.com/package/muaddib-mcp`:
- Version `1.0.0-rc.3` appears under the `next` tag (or `1.0.0` under `latest`).
- The green **Built and signed on GitHub Actions** provenance badge links back to the exact commit SHA and workflow run.
- Tarball file list matches the dry-run inspection above.

### 4d. Rollback Procedure (`npm deprecate` & `dist-tag` Rollback)

npm blocks `npm unpublish` after 72 hours and discourages unpublishing even inside 72 hours because it breaks downstream lockfiles. **Always roll back by deprecating the bad version and repointing the dist-tag:**

```bash
# DO NOT RUN unless rolling back a broken or unsafe published release!

# 1. Deprecate the bad release candidate with an actionable message
#    (add --otp=<6-digit-code> when running interactively with 2FA):
npm deprecate muaddib-mcp@1.0.0-rc.3 "Deprecated: <brief reason>. Upgrade to <fixed-version>."

# 2. Repoint the `next` dist-tag to the last known-good version (if one exists):
npm dist-tag add muaddib-mcp@<last-good-version> next

#    Or remove the `next` tag entirely if no prior good RC exists:
npm dist-tag rm muaddib-mcp next

# 3. Verify deprecation warning and dist-tags on the registry:
npm view muaddib-mcp dist-tags
npm view muaddib-mcp@1.0.0-rc.3 deprecated
```

---

## Step 5 — Submit to the Official MCP Registry

1. Verify `package.json`'s `"mcpName"` matches `server.json`'s `"name"` (`io.github.bonesy512/muaddib-mcp`) exactly, that `server.json`'s `"repository.url"` is `https://github.com/bonesy512/muaddib-mcp`, and that both `"version"` fields equal `1.0.0-rc.3` (or `1.0.0`) and are already published on npm (MCP Registry verifies the npm package's `"mcpName"` matches `server.json`'s `"name"`).
2. Install or update the official MCP Registry publisher CLI (`mcp-publisher`) and authenticate via GitHub (`bonesy512` namespace ownership):
   ```bash
   mcp-publisher login github
   ```
3. Validate and publish [server.json](../server.json) from the repository root:
   ```bash
   mcp-publisher validate
   mcp-publisher publish
   ```
4. Confirm the published listing resolves cleanly in the MCP Registry API under `io.github.bonesy512/muaddib-mcp`:
   ```bash
   curl -s "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.bonesy512/muaddib-mcp"
   ```

---

## Step 6 — Announcement Templates

See [ANNOUNCE.md](./ANNOUNCE.md) for the updated launch drafts (5-post X/Twitter thread, Reddit/forum post, and Discord message).

---

## Step 7 — Post-Publish Verification (Clean Machine)

From a clean machine or fresh temp directory (outside the repo checkout) with Node 20+:

```bash
# 1. Verify binary, client, observe pairing, boarded ship, journal, plugins, and v2 actions state
npx -y muaddib-mcp doctor

# 2. Verify boarded-ship read-only validation checklist (--mock without the game)
npx -y muaddib-mcp validate --mock

# 3. Verify pure-print setup helper and zero-install npx preset
npx -y muaddib-mcp setup --client npx

# 4. Verify mock heat-ramp watch alerts without the game running
npx -y muaddib-mcp watch --mock --interval 2

# 5. Verify journal defaults to off and prints disable/path instructions
npx -y muaddib-mcp journal --off
```

Confirm:
- `npx -y muaddib-mcp doctor` runs all 4 checks in order and reports `[INFO] Local journal: disabled (default; set MUADDIB_JOURNAL=1 to opt in)`.
- `npx -y muaddib-mcp validate --mock` passes `19/19` read-only tools and `7/7` downstream shapes with exit code `0`.
- `npx -y muaddib-mcp --mock` initializes cleanly over stdio and lists all 19 read-only tools, 4 prompts, and 3 resources.
