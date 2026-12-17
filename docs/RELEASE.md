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
It sees. It warns. It never flies your ship. Local-only, observe-only-by-default MCP server over EVE Frontier's Ghost Protocol (15 read-only tools, frozen allowlists, optional confirmation-gated V2 actions).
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

Verify [`.gitignore`](../.gitignore) excludes `node_modules/`, `dist/`, `.env*`, `.muaddib/`, `journal.jsonl`, `*.jsonl`, `/plugins/`, `*.log`, and `*.tgz`, then initialize, commit, and push:

### Initial Commit Message Draft

```text
feat: initial Muad'Dib (muaddib-mcp) v1.0.0-rc.3 release candidate

- 15 strictly read-only MCP tools over EVE Frontier's local Ghost Protocol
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
- Full unit + trust conformance test suite (67 tests) and release preflight
```

```bash
git init -b main
git add .
git status   # confirm zero secrets, pairing keys, .env, journal, or personal paths
git commit -m "feat: initial Muad'Dib (muaddib-mcp) v1.0.0-rc.3 release candidate"
git remote add origin https://github.com/bonesy512/muaddib-mcp.git
git push -u origin main
```

Wait for `.github/workflows/ci.yml` to go green on both Node 20 and Node 22 (running `npm ci`, `npm run build`, and `npm test`, including `src/conformance.test.ts`).

---

## Step 3 — Tag `v1.0.0-rc.3` (or `v1.0.0`) and Create the GitHub Release

```bash
# Signed annotated tag (use -a if GPG/SSH signing is not configured)
git tag -s v1.0.0-rc.3 -m "Muad'Dib v1.0.0-rc.3"
git push origin v1.0.0-rc.3
```

Create a GitHub Release for `v1.0.0-rc.3` pasting the `[1.0.0-rc.3]` section from [CHANGELOG.md](../CHANGELOG.md).

---

## Step 4 — Publish to npm with Provenance

Publish from a GitHub Actions workflow with `permissions: { id-token: write, contents: read }` (required by npm provenance attestation via Sigstore). `package.json` already sets `"publishConfig": { "access": "public", "provenance": true }` and `"prepublishOnly": "npm run build && npm test"`:

```bash
# For release candidates, publish under the next dist-tag (omit --tag for 1.0.0):
npm publish --provenance --access public --tag next
```

Verify on `https://www.npmjs.com/package/muaddib-mcp`:
- Version `1.0.0-rc.3` (or `1.0.0`) is live.
- The green **Built and signed on GitHub Actions** provenance badge links back to the exact commit and workflow run.
- Tarball contents include only `dist/`, `README.md`, `LICENSE`, `CHANGELOG.md`, `docs/`, and `examples/` (and zero `examples/**/node_modules`, `.env`, or `.jsonl` files).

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
- `npx -y muaddib-mcp validate --mock` passes `15/15` read-only tools and `7/7` downstream shapes with exit code `0`.
- `npx -y muaddib-mcp --mock` initializes cleanly over stdio and lists all 15 read-only tools, 4 prompts, and 3 resources.
