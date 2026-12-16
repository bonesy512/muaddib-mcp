# Release Checklist — Muad'Dib (`muaddib-mcp`)

This checklist covers taking Muad'Dib from a verified local repository to a signed GitHub release, npm publication with provenance attestation, official MCP Registry listing, and clean-machine verification.

> **Do not publish until all placeholders (`OWNER` / `REPO`) are replaced and every preflight check passes.**

---

## Pre-Flight Checks (Before Pushing)

1. Replace placeholder GitHub owner/repo values in:
   - [README.md](../README.md) — CI badge URL and npm version badge.
   - [package.json](../package.json) — `"repository.url"` (`https://github.com/OWNER/muaddib-mcp.git`) and `"mcpName"` (`io.github.OWNER/muaddib-mcp`).
   - [server.json](../server.json) — `"name"` (`io.github.OWNER/muaddib-mcp`), `"title"` (remove placeholder marker), and `"repository.url"`.
2. Confirm [CHANGELOG.md](../CHANGELOG.md) has the release section (`1.0.0-rc.2` or `1.0.0`) dated accurately with an empty `## [Unreleased]` header on top, and that `package.json`, `server.json`, `src/index.ts`, `src/downstream.ts`, and `src/actions-downstream.ts` share the exact same version.
3. Run the all-in-one preflight gate (runs `build`, `test`, relative link check, `npm pack --dry-run`, and secret/path audit):
   ```bash
   npm ci
   npm run preflight
   ```
4. Confirm zero secrets, pairing keys, character names, or local absolute user paths are staged (`git status`, `git diff`).

---

## Step 1 — Create the GitHub Repository

1. Create a public MIT repository on GitHub (e.g. `https://github.com/OWNER/muaddib-mcp`).
2. Use the drafted metadata below when configuring the repository:

### Repository Description Draft

```text
It sees. It warns. It never flies your ship. Local-only, observe-only-by-default MCP server over EVE Frontier's Ghost Protocol (13 read-only tools, frozen allowlists, optional confirmation-gated V2 actions).
```

### GitHub Topics Draft

```text
mcp, model-context-protocol, eve-frontier, ghost-protocol, typescript, ai-copilot, local-first, read-only, security, gaming
```

3. In repository **Settings**:
   - Enable **Private vulnerability reporting** (GitHub Security Advisories), matching [SECURITY.md](../SECURITY.md).
   - Protect `main` with required status checks for `.github/workflows/ci.yml` (Node 20 and Node 22).
   - Configure npm Trusted Publishing (OIDC) or an automation `NPM_TOKEN` secret for provenance publishing.

---

## Step 2 — Initial Commit & Push `main` (Verify CI)

Verify [`.gitignore`](../.gitignore) excludes `node_modules/`, `dist/`, `.env*`, `.muaddib/`, `journal.jsonl`, `plugins/`, `*.log`, and `*.tgz`, then initialize, commit, and push:

### Initial Commit Message Draft

```text
feat: initial Muad'Dib (muaddib-mcp) v1.0.0-rc.2 release candidate

- 13 strictly read-only MCP tools over EVE Frontier's local Ghost Protocol
  client (muaddib pairing, --scopes observe, frozen 19-tool allowlist,
  recursive sanitization of coordinates/identity/other-player data)
- 4 MCP prompts, 3 read-only MCP resources, and local CLI helpers
  (setup --client/--actions, doctor, watch [--notify|--mock], journal)
- Opt-in local JSONL journal (MUADDIB_JOURNAL=1) and allowlisted read-only
  plugin API (MUADDIB_PLUGINS=1), both off by default
- Opt-in V2 design-gated actions (MUADDIB_ACTIONS=1, off by default) over a
  separate muaddib-actions pairing: dry-run confirm gate, code safety stops
  (overheat, low hull, fuel reserve, hostile lock/attacking_me), frozen
  5-tool ACTION_ALLOWLIST, permanent destructive bans, craft + raise_shield
  with honest capability_unavailable fallback, and preview-only mine
- Full unit + trust conformance test suite (59 tests) and release preflight
```

```bash
git init -b main
git add .
git status   # confirm zero secrets, pairing keys, .env, journal, or personal paths
git commit -m "feat: initial Muad'Dib (muaddib-mcp) v1.0.0-rc.2 release candidate"
git remote add origin https://github.com/OWNER/muaddib-mcp.git
git push -u origin main
```

Wait for `.github/workflows/ci.yml` to go green on both Node 20 and Node 22 (running `npm ci`, `npm run build`, and `npm test`, including `src/conformance.test.ts`).

---

## Step 3 — Tag `v1.0.0-rc.2` (or `v1.0.0`) and Create the GitHub Release

```bash
# Signed annotated tag (use -a if GPG/SSH signing is not configured)
git tag -s v1.0.0-rc.2 -m "Muad'Dib v1.0.0-rc.2"
git push origin v1.0.0-rc.2
```

Create a GitHub Release for `v1.0.0-rc.2` pasting the `[1.0.0-rc.2]` section from [CHANGELOG.md](../CHANGELOG.md).

---

## Step 4 — Publish to npm with Provenance

Publish from a GitHub Actions workflow with `permissions: { id-token: write, contents: read }` (required by npm provenance attestation via Sigstore). `package.json` already sets `"publishConfig": { "access": "public", "provenance": true }` and `"prepublishOnly": "npm run build && npm test"`:

```bash
# For release candidates, publish under the next dist-tag (omit --tag for 1.0.0):
npm publish --provenance --access public --tag next
```

Verify on `https://www.npmjs.com/package/muaddib-mcp`:
- Version `1.0.0-rc.2` (or `1.0.0`) is live.
- The green **Built and signed on GitHub Actions** provenance badge links back to the exact commit and workflow run.
- Tarball contents include only `dist/`, `README.md`, `LICENSE`, `CHANGELOG.md`, `docs/`, and `examples/`.

---

## Step 5 — Submit to the Official MCP Registry

1. Verify `package.json`'s `"mcpName"` matches `server.json`'s `"name"` (`io.github.OWNER/muaddib-mcp`) exactly and that both `"version"` fields equal `1.0.0-rc.2` (or `1.0.0`).
2. Authenticate and publish [server.json](../server.json) with the official MCP Registry publisher CLI (`mcp-publisher`):
   ```bash
   mcp-publisher login github
   mcp-publisher publish
   ```
3. Confirm the listing resolves cleanly in the MCP Registry under `io.github.OWNER/muaddib-mcp`.

---

## Step 6 — Announcement Templates

See [ANNOUNCE.md](./ANNOUNCE.md) for the updated `v1.0.0-rc.2` launch drafts (5-post X/Twitter thread, Reddit/forum post, and Discord message) with clearly marked `<REPO_URL>` and `<NPM_URL>` placeholders.

---

## Step 7 — Post-Publish Verification (Clean Machine)

From a clean machine or fresh temp directory (outside the repo checkout) with Node 20+:

```bash
# 1. Verify binary, client, observe pairing, boarded ship, and journal state
npx -y muaddib-mcp doctor

# 2. Verify pure-print setup helper
npx -y muaddib-mcp setup

# 3. Verify mock heat-ramp watch alerts without the game running
npx -y muaddib-mcp watch --mock --interval 2

# 4. Verify journal defaults to off and prints disable/path instructions
npx -y muaddib-mcp journal --off
```

Confirm:
- `npx -y muaddib-mcp doctor` runs all 4 checks in order and reports `[INFO] Local journal: disabled (default; set MUADDIB_JOURNAL=1 to opt in)`.
- `npx -y muaddib-mcp --mock` initializes cleanly over stdio and lists all 13 read-only tools, 4 prompts, and 3 resources.
