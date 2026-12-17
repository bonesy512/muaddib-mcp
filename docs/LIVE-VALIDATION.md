# Live Boarded-Ship Validation Runbook (`1.0.0-rc.3`)

This runbook is the exact, step-by-step boarded-ship checklist for validating Muad'Dib (`muaddib-mcp` v`1.0.0-rc.3`) in space against a live EVE Frontier client before tagging a live-validated release.

> **Privacy & safety rule:** Never paste pairing keys, character names, ship names, raw coordinates, or other-player names into logs, screenshots, or GitHub issues. Every failure capture below lists only sanitized data to record.

---

## Prerequisites

1. EVE Frontier is running, your character is **boarded in a ship in space** (not on the death screen), ship power is **online**, and at least one Printer or Processor is online with non-fuel raw materials in cargo for one small test craft.
2. **Allow external programs** is enabled in EVE Frontier **Settings > GHOST PROTOCOL**.
3. Local build and automated preflight pass cleanly:
   ```bash
   npm ci
   npm run preflight
   ```
   Confirm `Preflight PASSED (5/5 checks).`

---

## Step 1 — Pair (`observe`-only first, optional separate `muaddib-actions`)

### Commands (PowerShell)

Pair the default read-only program (`muaddib`) with `--scopes observe` only:

```powershell
& "E:\CCP\EVE Frontier\stillness\bin64\ghostprotocol.exe" --program muaddib --character "Your Character Name" pair --scopes observe
```

Only if running Steps 5–6 (opt-in V2 action validation), also pair the separate `muaddib-actions` program with minimal per-feature scopes (never `wallet`, `combat`, `fleet`, `social`, or `build`):

```powershell
& "E:\CCP\EVE Frontier\stillness\bin64\ghostprotocol.exe" --program muaddib-actions --character "Your Character Name" pair --scopes observe,industry,ship
```

### Expected Output

- EVE Frontier displays the in-game **Allow / Deny** popup for `muaddib` requesting only `observe` (and a second popup for `muaddib-actions` if paired).
- Clicking **Allow** completes the PowerShell command with exit code `0`.

### What to Capture on Failure

- Exact Ghost Protocol error code (`api_disabled`, `no_client`, `refused`, `unknown_scope`), EVE Frontier cycle/build version, and `ghostprotocol.exe` path—never the pairing key or character name.

---

## Step 2 — Run `doctor`

### Commands

```powershell
node dist/index.js doctor

# If testing V2 actions as well:
$env:MUADDIB_ACTIONS="1"
node dist/index.js doctor
Remove-Item Env:MUADDIB_ACTIONS -ErrorAction SilentlyContinue
```

### Expected Output

- Exit code `0` (`All checks passed.`).
- All four ordered read-only checks report `[PASS]`:
  1. `[PASS] Ghost Protocol binary`
  2. `[PASS] Game client & character`
  3. `[PASS] Observe scope pairing`
  4. `[PASS] Ship boarded: Active ship detected (<N>% hull).`
- `[INFO]` lines show local journal (`disabled` by default), plugins (`disabled` by default), and action pairing (`[INFO] Disabled` when `MUADDIB_ACTIONS` is unset, or `[PASS]` when `MUADDIB_ACTIONS=1` and `muaddib-actions` is paired).

### What to Capture on Failure

- Full `doctor` stdout with character/user paths redacted, plus the exit code (`echo $LASTEXITCODE`).

---

## Step 3 — Run `validate` (Boarded-Ship Checklist)

### Commands

```powershell
node dist/index.js validate

# Patch-day inventory drift check vs docs/official-tools.md (exits nonzero on drift):
node dist/index.js validate --diff

# Optional structured JSON snapshot for bug reports:
node dist/index.js validate --json
node dist/index.js validate --diff --json
```

### Expected Output

- Exit code `0`.
- `Validation PASSED: 19/19 read-only tools and 7/7 downstream shapes OK.`
- All 19 read-only tools report `[PASS]` with non-empty `keys: [...]` and zero forbidden key leaks (`ship_name`, `position`, `x`, `y`, `z`, `owner`, `marker`).
- All 7 downstream shapes (`get_vitals`, `get_temperature`, `list_modules`, `list_industry`, `list_cargo`, `list_targets`, `list_objectives`) match [official-tools.md](./official-tools.md) required keys. Any `[DRIFT]` line noting brand-new upstream fields is informational and worth documenting.

### What to Capture on Failure

- The `validate --json` output (already sanitized; verify no player/system text you wish to redact), specifically:
  - Which tool(s) reported `passed: false` and their `error` / `missing_expected_keys`.
  - Which downstream probe(s) reported `missing_required_keys`, `item_missing_required_keys`, or `unexpected_keys`.

---

## Step 4 — Run `get_briefing`

### Command / MCP Tool Call

Invoke `get_briefing` with `{}` from your MCP client (with `MUADDIB_ACTIONS` unset).

### Expected Output

- Returns a concise JSON object with `narration_seconds_target: 30`, `headline`, `risk_forecast` (`score`, `band`, `confidence`, `headline`, `top_threat`), `ship_snapshot` (accurate `hull_percent`, `fuel_hours_estimate` with `fuel_source: "estimate"`, `cargo_fill_percent`, `internal_k`, `logoff_verdict`), `urgent_alerts`, `top_actions`, `objectives_summary`, `near_miss_crafting` (fuel stacks excluded), `history_7d`, `anomalies`, and `talking_points` (3–6 sentences).
- With `<3` recorded journal sessions, `anomalies.status` is `"quiet"` with an explicit insufficient-history message.
- Zero `ship_name`, coordinate, or other-player keys appear anywhere in the response.

### What to Capture on Failure

- Returned `{ error: { code, message, retryable } }` envelope, or any discrepancy between `ship_snapshot` and the in-game HUD gauges.

---

## Step 5 — `craft` Dry-Run, Then Confirmed Small Craft (Opt-In V2)

Enable `MUADDIB_ACTIONS=1` in your MCP client config (paired with `muaddib-actions` `--scopes observe,industry`) and pick a **cheap, low-risk, 1-run recipe** whose non-fuel inputs are already in your hold on an online, idle facility.

### Step 5a — Dry-Run Preview (`confirm: false` or omitted)

Call `craft({ target: "<cheap recipe or output>", quantity: 1, confirm: false })`.

**Expected Output:**
- `mode: "dry_run"`, `executed: false`, `confirm_required: true`, `can_execute_now: true`.
- `fuel_impact.fuel_stacks_consumed: 0`, `safety_check.safe: true`.
- `what_would_happen` lists the exact single step; `plan.steps[0]` reflects your live facility and `yield_source` (`preview` if `preview_recipe` succeeded on the online facility!).
- In-game: **zero** jobs started.

### Step 5b — Confirmed Small Craft (`confirm: true`)

Verify your ship is safe (cool, >50% hull, >30 min fuel, no locks) and note your current fuel stack quantities in-game. Call `craft({ target: "<same cheap target>", quantity: 1, confirm: true })`.

**Expected Output:**
- `mode: "executed"`, `executed: true`, `aborted: false`, `fuel_stacks_consumed: 0`.
- `completed_steps` has 1 step with `collected: true` and explicit non-fuel `item_ids_used`.
- In-game: the job ran once, output was collected into cargo, and **no `is_fuel: true` stack was consumed**.

### What to Capture on Failure

- The full JSON response (`mode: "aborted"`, `abort_reason`, `safety_stops`, `stop_job_issued`) or error envelope.
- On `list_industry` job polling mismatch, record the exact `job` keys observed in-game (`state`, `seconds_left`, `runs_done`)—never coordinates or character IDs.
- Record whether `preview_recipe` succeeded live on the online facility and its top-level/output keys so [official-tools.md](./official-tools.md) can be updated!

---

## Step 6 — `raise_shield` Dry-Run (`confirm: false` Only)

Call `raise_shield({ confirm: false })` (do **not** pass `confirm: true` unless you intentionally want to toggle your shield).

### Expected Output

- If a Displacement Shield is fitted:
  - `mode: "dry_run"`, `executed: false`, `confirm_required: true`.
  - `module` reports exact live `list_modules` flags: `name`, `online`, `active`, `can_activate`, `ready`, `power_switch`, `slot_online`, and `offline_reason`.
  - `official_activation_supported` truthfully reflects whether `power_switch` or `can_activate` allows ship-scope control.
  - `fuel_impact` reports `estimated_hours_remaining` and `estimated_minutes_remaining` with `source: "estimate"`.
  - In-game: **no** module state changed.
- If no Displacement Shield is fitted:
  - Clean `{ error: { code: "capability_unavailable", retryable: false } }` with plain-English explanation.

### What to Capture on Failure (and Live Flag Recording)

- Record the exact sanitized `module` flag combination (`online`, `active`, `can_activate`, `ready`, `power_switch`, `slot_online`, `offline_reason`) from a live Displacement Shield into [V2-ACTIONS.md](./V2-ACTIONS.md) so we confirm whether `set_module_online`/`activate_module` works on live shields or stays `capability_unavailable`.

---

## Step 7 — Run `watch` for 5 Minutes (With Journal On)

### Command (PowerShell)

```powershell
$env:MUADDIB_JOURNAL="1"
node dist/index.js watch --interval 15
```

Let `watch` run for **5 minutes** (~20 polls), then press **`Ctrl+C`**.

### Expected Output

- Prints startup banner: `[<ISO>] Muad'Dib watch started (mode: live, interval: 15s) — press Ctrl+C to stop.`
- Runs cleanly for 5 minutes with zero unhandled exceptions or spammy repeated alerts (any crossed threshold fires once and stays silent until recovered).
- On `Ctrl+C`, prints `[<ISO>] Muad'Dib watch stopped.` and exits with code `0`.

### What to Capture on Failure

- Any `[WARN] Poll skipped (...)` or `Watch stopped (...)` lines, exit code, and whether `doctor` still passes immediately afterward.

---

## Step 8 — Local Journal On, `track_goals`, Offline Dashboard & Cleanup

### Commands & Checks

1. Inspect the recorded journal entries from Step 7:
   ```powershell
   node dist/index.js journal --tail 20
   ```
   **Expected:** Shows `Status: enabled (MUADDIB_JOURNAL=1)`, a paired `session_start` and `session_end` (`source=watch`, `duration=~300s`), and any `watch_alert` entries—with **zero** `ship_name`, `position`, `x`/`y`/`z`, `character_name`, or other-player fields.
2. With `MUADDIB_JOURNAL=1` set in your MCP client, call:
   - `track_goals({ goal: "rc.3 validation check" })` -> expected `mode: "record"`, `recorded: true`, `status: "recorded"`.
   - `track_goals({})` -> expected `mode: "list"`, `total_goals >= 1`, showing `first_seen`, `last_seen`, `days_active`, and honest `related_objective` (`null` if unmatched).
   - `get_briefing({})` -> expected `history_7d.enabled: true`, `sessions_count >= 1`, `total_watch_time_minutes >= 4.5`.
3. Open [examples/dashboard/index.html](../examples/dashboard/index.html) directly in a browser, drop `~/.muaddib/journal.jsonl` onto the dropzone, and confirm the inline SVG charts render with **0 network requests** in browser DevTools.
4. **Cleanup / Revocation check:**
   - Revoke `muaddib-actions` in EVE Frontier **Settings > GHOST PROTOCOL** and remove `MUADDIB_ACTIONS=1` from your MCP client config; confirm read-only `muaddib` tools continue working normally.
   - Run `node dist/index.js journal --off` to verify disable/deletion instructions.

### What to Capture on Failure

- Sanitized sample JSONL event shape causing issues (strip any custom goal text if sensitive), `journal --tail` header output, or browser console error text from `examples/dashboard/index.html`.

---

## Sign-Off Checklist (for `1.0.0-rc.3` -> `1.0.0`)

- [ ] Step 1: Read-only `muaddib` (`--scopes observe`) paired cleanly
- [ ] Step 2: `doctor` passed 4/4 checks (`exit 0`)
- [ ] Step 3: `validate` passed 19/19 read-only tools & 7/7 downstream shapes (`exit 0`) and `validate --diff` confirmed zero unexpected inventory drift (`exit 0`)
- [ ] Step 4: `get_briefing` returned accurate 30s briefing with zero leaked fields
- [ ] Step 5: `craft` dry-run verified + 1 small confirmed craft succeeded with zero fuel consumed (`preview_recipe` live shape noted)
- [ ] Step 6: `raise_shield` dry-run verified and live Displacement Shield module flags recorded in [V2-ACTIONS.md](./V2-ACTIONS.md)
- [ ] Step 7: `watch --interval 15` ran 5 minutes cleanly and exited `0` on Ctrl+C
- [ ] Step 8: `journal --tail`, `track_goals`, and offline dashboard verified; `muaddib-actions` revoked cleanly
