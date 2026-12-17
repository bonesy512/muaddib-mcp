/**
 * Muad'Dib Console browser client.
 *
 * Safety invariants:
 * - Zero external network calls (talks only to same-origin localhost server).
 * - Zero API keys in browser code or storage.
 * - NO auto-execute path: `/api/confirm` is ONLY ever invoked inside the
 *   explicit click handler of a Confirm button rendered for a dry-run preview.
 */

import {
  formatChatLogMarkdown,
  formatExportFilename,
} from "./export.js";
import { createChatScrollController } from "./scroll.js";

const chatStream = document.getElementById("chat-stream");
const jumpLatestBar = document.getElementById("jump-latest-bar");
const btnJumpLatest = document.getElementById("btn-jump-latest");
const chatForm = document.getElementById("chat-form");
const chatInput = document.getElementById("chat-input");
const btnSend = document.getElementById("btn-send");
const btnExport = document.getElementById("btn-export");
const btnReset = document.getElementById("btn-reset");
const btnRefresh = document.getElementById("btn-refresh");
const chipSeq = document.getElementById("chip-seq");

const pillConnection = document.getElementById("pill-connection");
const pillDispatch = document.getElementById("pill-dispatch");
const pillActions = document.getElementById("pill-actions");
const pillGemini = document.getElementById("pill-gemini");
const pillJournal = document.getElementById("pill-journal");
const toolsMeta = document.getElementById("tools-meta");

const toolCardMap = new Map();
const confirmCardMap = new Map();

// Strictly client-side in-memory log for Markdown export (no server storage).
let latestState = null;
let latestTelemetry = null;
const exportEntries = [];
const exportToolById = new Map();
const exportConfirmById = new Map();

const scrollCtrl = createChatScrollController(chatStream, {
  onScrolledUpChange: (isScrolledUp) => {
    jumpLatestBar?.classList.toggle("hidden", !isScrolledUp);
  },
});

chatStream.addEventListener(
  "scroll",
  () => {
    scrollCtrl.handleScroll();
  },
  { passive: true },
);

btnJumpLatest?.addEventListener("click", () => {
  scrollCtrl.jumpToBottom();
});

function scrollToBottom() {
  scrollCtrl.onNewContent();
}

function setPill(el, text, variant) {
  el.textContent = text;
  el.className = `pill pill-${variant}`;
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object") return "()";
  const entries = Object.entries(args);
  if (entries.length === 0) return "()";
  const compact = entries
    .map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v) : String(v)}`)
    .join(", ");
  return compact.length > 90 ? `(${compact.slice(0, 87)}...)` : `(${compact})`;
}

function renderState(state) {
  if (!state) return;
  latestState = state;

  if (state.connected) {
    setPill(
      pillConnection,
      state.mock ? "CONNECTED (MOCK)" : "CONNECTED",
      state.mock ? "blue" : "teal",
    );
  } else {
    setPill(pillConnection, String(state.status || "DISCONNECTED").toUpperCase(), "crimson");
  }

  const modeLabel = String(state.dispatch_mode || "unknown").toUpperCase();
  const actionSuffix =
    state.actions_enabled && state.action_dispatch_mode
      ? ` / ACT:${String(state.action_dispatch_mode).toUpperCase()}`
      : "";
  setPill(
    pillDispatch,
    `DISPATCH: ${modeLabel}${actionSuffix}`,
    state.dispatch_mode === "compact" ? "amber" : "blue",
  );

  if (state.actions_enabled) {
    setPill(pillActions, "ACTIONS: ON (CONFIRM-GATED)", "amber");
    chipSeq.classList.remove("hidden");
  } else {
    setPill(pillActions, "ACTIONS: OFF (READ-ONLY)", "teal");
    chipSeq.classList.add("hidden");
  }

  if (state.gemini_configured) {
    setPill(pillGemini, `GEMINI: ${state.gemini_model}`, "teal");
  } else {
    setPill(pillGemini, "GEMINI: DEMO MODE (NO KEY)", "amber");
  }

  setPill(
    pillJournal,
    state.journal_enabled ? "JOURNAL: ON" : "JOURNAL: OFF",
    state.journal_enabled ? "blue" : "muted",
  );

  toolsMeta.textContent = state.actions_enabled
    ? `${state.read_only_tool_count} read + ${state.action_tool_count} action tools`
    : `${state.read_only_tool_count} read-only tools`;

  if (state.telemetry) {
    renderTelemetry(state.telemetry);
  }
}

function setGaugeBar(el, pct, mode = "normal") {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  el.style.width = `${clamped}%`;
  el.className = "bar-fill";
  if (mode === "hull") {
    el.classList.add(clamped < 50 ? "fill-crimson" : clamped < 80 ? "fill-amber" : "fill-teal");
  } else if (mode === "heat") {
    el.classList.add(clamped >= 90 ? "fill-crimson" : clamped >= 70 ? "fill-amber" : "fill-teal");
  } else if (mode === "cargo") {
    el.classList.add(clamped >= 90 ? "fill-crimson" : clamped >= 75 ? "fill-amber" : "fill-blue");
  } else {
    el.classList.add(clamped < 20 ? "fill-crimson" : clamped < 45 ? "fill-amber" : "fill-teal");
  }
}

function renderTelemetry(payload) {
  if (!payload) return;
  latestTelemetry = payload;
  const updatedEl = document.getElementById("telemetry-updated");
  if (payload.updated_at) {
    const t = new Date(payload.updated_at);
    updatedEl.textContent = `Updated ${t.toLocaleTimeString()}`;
  }

  // Risk band panel
  const risk = payload.risk;
  const bandEl = document.getElementById("risk-band");
  const scoreEl = document.getElementById("risk-score");
  const confEl = document.getElementById("risk-confidence");
  const headEl = document.getElementById("risk-headline");
  const missEl = document.getElementById("risk-missing");

  if (risk) {
    const band = String(risk.band || "low").toLowerCase();
    bandEl.textContent = band.toUpperCase();
    bandEl.className = `risk-badge risk-${band}`;
    scoreEl.textContent = typeof risk.score === "number" ? String(risk.score) : "--";
    confEl.textContent = risk.confidence ? `(${risk.confidence} conf.)` : "";
    headEl.textContent = risk.headline || "";
    if (Array.isArray(risk.missing_telemetry) && risk.missing_telemetry.length > 0) {
      missEl.textContent = `Missing: ${risk.missing_telemetry.join(", ")}`;
      missEl.classList.remove("hidden");
    } else {
      missEl.classList.add("hidden");
    }
  } else if (payload.risk_error) {
    bandEl.textContent = "UNAVAILABLE";
    bandEl.className = "risk-badge risk-moderate";
    scoreEl.textContent = "--";
    headEl.textContent = payload.risk_error;
  }

  // Ship vitals gauges & lists from get_status
  const st = payload.status;
  if (!st) return;

  const ship = st.ship || {};
  const hullPct = typeof ship.hull_percent === "number" ? ship.hull_percent : null;
  document.getElementById("val-hull").textContent = hullPct !== null ? `${hullPct}%` : "N/A";
  setGaugeBar(document.getElementById("bar-hull"), hullPct ?? 0, "hull");

  const fuelHrs =
    typeof ship.fuel_hours_remaining === "number" ? ship.fuel_hours_remaining : null;
  document.getElementById("val-fuel").textContent =
    fuelHrs !== null ? `${fuelHrs} h [est]` : "N/A";
  // Scale bar against 12h nominal session bar
  setGaugeBar(
    document.getElementById("bar-fuel"),
    fuelHrs !== null ? Math.min(100, (fuelHrs / 12) * 100) : 0,
    "fuel",
  );

  const tempK = typeof ship.internal_k === "number" ? ship.internal_k : null;
  const overheatK = typeof ship.overheat_at_k === "number" ? ship.overheat_at_k : 500;
  const tempState = ship.temperature_state ? ` (${ship.temperature_state})` : "";
  document.getElementById("val-heat").textContent =
    tempK !== null ? `${tempK} K / ${overheatK} K${tempState}` : "N/A";
  setGaugeBar(
    document.getElementById("bar-heat"),
    tempK !== null && overheatK > 0 ? (tempK / overheatK) * 100 : 0,
    "heat",
  );

  const cargoPct =
    typeof ship.cargo_fill_percent === "number" ? ship.cargo_fill_percent : null;
  document.getElementById("val-cargo").textContent =
    cargoPct !== null ? `${cargoPct}%` : "N/A";
  setGaugeBar(document.getElementById("bar-cargo"), cargoPct ?? 0, "cargo");

  // Alerts
  const alerts = Array.isArray(st.alerts) ? st.alerts : [];
  document.getElementById("alerts-count").textContent = String(alerts.length);
  const alertsList = document.getElementById("alerts-list");
  alertsList.replaceChildren();
  if (alerts.length === 0) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "No active alerts.";
    alertsList.appendChild(li);
  } else {
    for (const a of alerts) {
      const li = document.createElement("li");
      li.className = a.severity === "critical" ? "alert-critical" : "alert-warning";
      li.textContent = `[${String(a.severity || "warn").toUpperCase()}] ${a.message || a.code}`;
      alertsList.appendChild(li);
    }
  }

  // Objectives
  const objs = Array.isArray(st.top_objectives) ? st.top_objectives : [];
  document.getElementById("obj-count").textContent = String(objs.length);
  const objList = document.getElementById("objectives-list");
  objList.replaceChildren();
  if (objs.length === 0) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "No active objectives.";
    objList.appendChild(li);
  } else {
    for (const o of objs) {
      const li = document.createElement("li");
      li.textContent = o.next_step ? `${o.title}: ${o.next_step}` : o.title;
      objList.appendChild(li);
    }
  }

  // Near-miss schemas
  const near = Array.isArray(st.near_miss_schemas) ? st.near_miss_schemas : [];
  document.getElementById("schemas-count").textContent = String(near.length);
  const schemaList = document.getElementById("schemas-list");
  schemaList.replaceChildren();
  if (near.length === 0) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "No near-miss schemas.";
    schemaList.appendChild(li);
  } else {
    for (const s of near) {
      const li = document.createElement("li");
      const miss = Array.isArray(s.missing_inputs) ? s.missing_inputs.join(", ") : "";
      li.textContent = `${s.name} (${s.facility}) — missing ${s.missing_count}: ${miss}`;
      schemaList.appendChild(li);
    }
  }
}

function appendChatMessage(msg) {
  exportEntries.push({
    kind: "chat",
    role: msg.role === "user" ? "user" : "assistant",
    timestamp: msg.timestamp || new Date().toISOString(),
    text: msg.text || "",
  });
  const el = document.createElement("div");
  const baseRoleClass = msg.role === "user" ? "msg-user" : "msg-assistant";
  el.className = `msg ${baseRoleClass}${msg.isError ? " msg-error" : ""}`;

  const roleRow = document.createElement("div");
  roleRow.className = "msg-role";
  const who = document.createElement("span");
  who.textContent = msg.role === "user" ? "PILOT" : "MUAD'DIB";
  const time = document.createElement("span");
  time.textContent = msg.timestamp
    ? new Date(msg.timestamp).toLocaleTimeString()
    : "";
  roleRow.append(who, time);

  const body = document.createElement("div");
  body.textContent = msg.text || "";

  el.append(roleRow, body);
  chatStream.appendChild(el);
  scrollToBottom();
}

function appendWatchAlert(alert) {
  exportEntries.push({
    kind: "watch_alert",
    timestamp: alert.timestamp || new Date().toISOString(),
    severity: alert.severity || "alert",
    message: alert.message || alert.raw || "Watch threshold triggered.",
  });
  const el = document.createElement("div");
  el.className = `watch-banner ${alert.severity === "critical" ? "critical" : ""}`;
  const tag = document.createElement("span");
  tag.className = "watch-tag";
  tag.textContent = `[WATCH ${(alert.severity || "ALERT").toUpperCase()}]`;
  const text = document.createElement("span");
  text.textContent = alert.message || alert.raw || "Watch threshold triggered.";
  el.append(tag, text);
  chatStream.appendChild(el);
  scrollToBottom();
}

function appendToolCall(call) {
  const exportRec = {
    kind: "tool",
    timestamp: new Date().toISOString(),
    name: call.name,
    args: call.args,
    status: "RUNNING",
    summary: "",
  };
  exportEntries.push(exportRec);
  exportToolById.set(call.id, exportRec);
  const card = document.createElement("div");
  card.className = "tool-card";

  const head = document.createElement("div");
  head.className = "tool-head";

  const left = document.createElement("div");
  const nameEl = document.createElement("span");
  nameEl.className = "tool-name";
  nameEl.textContent = call.name;
  const argsEl = document.createElement("span");
  argsEl.className = "tool-args";
  argsEl.textContent = ` ${summarizeArgs(call.args)}`;
  left.append(nameEl, argsEl);

  const statusEl = document.createElement("span");
  statusEl.className = "tool-status";
  statusEl.textContent = "RUNNING...";

  head.append(left, statusEl);

  const summaryEl = document.createElement("div");
  summaryEl.className = "tool-summary";
  summaryEl.textContent = "Calling Muad'Dib MCP...";

  const details = document.createElement("details");
  const sum = document.createElement("summary");
  sum.textContent = "Expand raw JSON";
  const pre = document.createElement("pre");
  pre.textContent = JSON.stringify({ args: call.args }, null, 2);
  details.append(sum, pre);

  card.append(head, summaryEl, details);
  chatStream.appendChild(card);
  toolCardMap.set(call.id, { card, statusEl, summaryEl, pre });
  scrollToBottom();
}

function updateToolResult(res) {
  let refs = toolCardMap.get(res.id);
  if (!refs) {
    appendToolCall({ id: res.id, name: res.name, args: res.args });
    refs = toolCardMap.get(res.id);
  }
  const isUnknown =
    Boolean(res.outcomeUnknown) ||
    res.result?.outcome_unknown === true ||
    res.result?.error?.code === "mcp_timeout";
  const isDryRun =
    !res.isError &&
    !isUnknown &&
    (res.result?.mode === "dry_run" || res.result?.mode === "preview_only");

  refs.card.classList.toggle("error", Boolean(res.isError) && !isUnknown);
  refs.card.classList.toggle("dry-run", isDryRun || isUnknown);
  refs.statusEl.className = `tool-status ${isUnknown ? "dry-run" : res.isError ? "error" : isDryRun ? "dry-run" : "ok"}`;
  refs.statusEl.textContent = isUnknown
    ? "UNKNOWN"
    : res.isError
      ? "ERROR"
      : isDryRun
        ? "DRY-RUN"
        : "OK";
  refs.summaryEl.textContent = res.summary || "Done";
  const exportRec = exportToolById.get(res.id);
  if (exportRec) {
    exportRec.status = isUnknown
      ? "UNKNOWN"
      : res.isError
        ? "ERROR"
        : isDryRun
          ? "DRY-RUN"
          : "OK";
    exportRec.summary = res.summary || "Done";
  }
  refs.pre.textContent = JSON.stringify(
    { args: res.args, result: res.result },
    null,
    2,
  );
  scrollToBottom();
}

function appendConfirmCard(data) {
  const exportConfirm = {
    kind: "confirm",
    timestamp: data.created_at || new Date().toISOString(),
    tool: data.tool,
    args: data.args,
    status: data.preview_only ? "preview_only" : "pending",
    summary: data.can_execute_now ? "awaiting pilot confirmation" : "blocked / preview only",
  };
  exportEntries.push(exportConfirm);
  exportConfirmById.set(data.confirmation_id, exportConfirm);
  const card = document.createElement("div");
  card.className = "confirm-card";

  const header = document.createElement("div");
  header.className = "confirm-header";
  const title = document.createElement("span");
  title.textContent = data.preview_only
    ? `PREVIEW ONLY — ${data.tool.toUpperCase()} (EXECUTION DISABLED)`
    : `ACTION DRY-RUN PREVIEW — CONFIRM ${data.tool.toUpperCase()}?`;
  const badge = document.createElement("span");
  badge.textContent = data.can_execute_now ? "READY" : "BLOCKED / PREVIEW ONLY";
  header.append(title, badge);

  const grid = document.createElement("div");
  grid.className = "confirm-grid";

  const preview = data.preview || {};
  const previewRuns =
    typeof preview.runs === "number"
      ? preview.runs
      : typeof preview.plan?.runs === "number"
        ? preview.plan.runs
        : typeof data.args?.runs === "number"
          ? data.args.runs
          : typeof data.args?.quantity === "number"
            ? data.args.quantity
            : null;
  const previewTime =
    typeof preview.total_time_seconds === "number"
      ? preview.total_time_seconds
      : typeof preview.plan?.total_time_seconds === "number"
        ? preview.plan.total_time_seconds
        : null;
  if (data.tool === "craft" && (previewRuns !== null || previewTime !== null)) {
    const scaleDiv = document.createElement("div");
    const execPlans = Array.isArray(preview.execution_plan) ? preview.execution_plan : [];
    const seqPlan = execPlans.find((p) => p.mode === "sequential");
    const modeNote = seqPlan
      ? `sequential (${seqPlan.estimated_jobs} job(s), facility cap ${seqPlan.max_runs_per_job}/job)`
      : previewRuns !== null && previewRuns > 1
        ? "multi-run single job if supported, else sequential with safety polling"
        : "single run";
    const parts = [];
    if (previewRuns !== null) parts.push(`Runs: ${previewRuns} run(s)`);
    if (previewTime !== null) parts.push(`Total time: ~${previewTime}s`);
    parts.push(`Mode: ${modeNote}`);
    scaleDiv.textContent = parts.join(" · ");
    grid.appendChild(scaleDiv);
  }

  const steps = Array.isArray(preview.what_would_happen)
    ? preview.what_would_happen
    : [];
  if (steps.length > 0) {
    const stepWrap = document.createElement("div");
    const lbl = document.createElement("strong");
    lbl.textContent = "What would happen:";
    const ul = document.createElement("ul");
    for (const s of steps) {
      const li = document.createElement("li");
      li.textContent = s;
      ul.appendChild(li);
    }
    stepWrap.append(lbl, ul);
    grid.appendChild(stepWrap);
  }

  const inputs = Array.isArray(preview.inputs_consumed)
    ? preview.inputs_consumed
    : [];
  if (inputs.length > 0) {
    const inpDiv = document.createElement("div");
    inpDiv.textContent =
      "Non-fuel inputs (scaled): " +
      inputs
        .map((i) => `${i.required} ${i.unit} ${i.name} (cargo: ${i.from_cargo})`)
        .join("; ");
    grid.appendChild(inpDiv);
  }

  const outputsExpected = Array.isArray(preview.outputs_expected)
    ? preview.outputs_expected
    : Array.isArray(preview.plan?.steps)
      ? preview.plan.steps.flatMap((st) => (Array.isArray(st.outputs) ? st.outputs : []))
      : [];
  if (outputsExpected.length > 0) {
    const outDiv = document.createElement("div");
    outDiv.textContent =
      "Expected outputs (scaled): " +
      outputsExpected
        .map((o) => `${o.quantity} ${o.unit} ${o.name} [${o.yield_source || "estimate"}]`)
        .join("; ");
    grid.appendChild(outDiv);
  }

  if (preview.fuel_impact) {
    const fuelDiv = document.createElement("div");
    const mins = preview.fuel_impact.estimated_fuel_minutes_remaining ?? preview.fuel_impact.estimated_minutes_remaining;
    fuelDiv.textContent = `Fuel impact: ${preview.fuel_impact.fuel_stacks_consumed ?? 0} fuel stack(s) consumed; runway ~${mins ?? "?"} min [estimate].`;
    grid.appendChild(fuelDiv);
  }

  if (preview.safety_check) {
    const safeDiv = document.createElement("div");
    const snap = preview.safety_check.snapshot || {};
    safeDiv.textContent = `Safety stops: ${preview.safety_check.safe ? "CLEAR" : "TRIGGERED"} (hull ${snap.hull_percent ?? "?"}%, temp ${snap.internal_k ?? "?"} K, locks ${snap.locked_by_count ?? 0}).`;
    grid.appendChild(safeDiv);
  }

  card.append(header, grid);

  const blockers = Array.isArray(preview.blocking_reasons)
    ? preview.blocking_reasons
    : [];
  if (blockers.length > 0) {
    const blk = document.createElement("div");
    blk.className = "confirm-blockers";
    blk.textContent = `Blockers: ${blockers.join(" | ")}`;
    card.appendChild(blk);
  }

  const actionsRow = document.createElement("div");
  actionsRow.className = "confirm-actions";

  const btnConfirm = document.createElement("button");
  btnConfirm.type = "button";
  btnConfirm.className = "btn btn-amber";
  btnConfirm.textContent = "Confirm (send confirm: true)";
  btnConfirm.disabled = !data.can_execute_now || Boolean(data.preview_only);

  const btnCancel = document.createElement("button");
  btnCancel.type = "button";
  btnCancel.className = "btn btn-danger";
  btnCancel.textContent = "Cancel";

  const outcomeEl = document.createElement("div");
  outcomeEl.className = "confirm-outcome hidden";

  // Explicit human click ONLY — no auto-execute path exists in UI code.
  btnConfirm.addEventListener("click", async () => {
    btnConfirm.disabled = true;
    btnCancel.disabled = true;
    btnConfirm.textContent = "Executing...";
    try {
      const resp = await fetch("/api/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation_id: data.confirmation_id }),
      });
      const json = await resp.json();
      if (!resp.ok) {
        const msg = `Refused: ${json.error || resp.statusText}`;
        badge.textContent = "FAILED";
        btnConfirm.textContent = "Failed";
        card.classList.add("resolved-failed");
        outcomeEl.textContent = msg;
        outcomeEl.classList.remove("hidden");
        exportConfirm.status = "failed";
        exportConfirm.summary = msg;
      }
    } catch (err) {
      const msg = `Confirm error: ${err.message}`;
      badge.textContent = "FAILED";
      btnConfirm.textContent = "Failed";
      card.classList.add("resolved-failed");
      outcomeEl.textContent = msg;
      outcomeEl.classList.remove("hidden");
      exportConfirm.status = "failed";
      exportConfirm.summary = msg;
    }
  });

  btnCancel.addEventListener("click", async () => {
    btnConfirm.disabled = true;
    btnCancel.disabled = true;
    await fetch("/api/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmation_id: data.confirmation_id }),
    }).catch(() => {});
  });

  actionsRow.append(btnConfirm, btnCancel);
  card.append(actionsRow, outcomeEl);
  chatStream.appendChild(card);
  confirmCardMap.set(data.confirmation_id, {
    card,
    badge,
    btnConfirm,
    btnCancel,
    outcomeEl,
  });
  scrollToBottom();
}

function resolveConfirmCard(data) {
  const exportConfirm = exportConfirmById.get(data.confirmation_id);
  if (exportConfirm) {
    exportConfirm.status = data.status || "resolved";
    exportConfirm.summary = data.summary || data.message || "";
  }
  const refs = confirmCardMap.get(data.confirmation_id);
  if (!refs) return;
  refs.btnConfirm.disabled = true;
  refs.btnCancel.disabled = true;
  const statusNorm = String(data.status || "cancelled").toLowerCase();
  refs.badge.textContent =
    statusNorm === "unknown" ? "OUTCOME UNKNOWN" : statusNorm.toUpperCase();
  refs.btnConfirm.textContent =
    statusNorm === "executed"
      ? "Executed"
      : statusNorm === "cancelled"
        ? "Cancelled"
        : statusNorm === "unknown"
          ? "Unknown"
          : "Failed";
  refs.card.classList.add(`resolved-${statusNorm}`);
  refs.outcomeEl.textContent =
    data.summary || data.message || `Status: ${statusNorm}`;
  refs.outcomeEl.classList.remove("hidden");
  scrollToBottom();
}

async function sendMessage(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return;
  scrollCtrl.jumpToBottom();
  btnSend.disabled = true;
  chatInput.value = "";
  try {
    const resp = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: trimmed }),
    });
    if (!resp.ok) {
      const json = await resp.json().catch(() => ({}));
      appendChatMessage({
        role: "assistant",
        isError: true,
        timestamp: new Date().toISOString(),
        text: `Error: ${json.error || resp.statusText}`,
      });
    }
  } catch (err) {
    appendChatMessage({
      role: "assistant",
      isError: true,
      timestamp: new Date().toISOString(),
      text: `Connection error: ${err.message}`,
    });
  } finally {
    btnSend.disabled = false;
    chatInput.focus();
  }
}

chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void sendMessage(chatInput.value);
});

chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    void sendMessage(chatInput.value);
  }
});

document.getElementById("quick-prompts").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-prompt]");
  if (!btn) return;
  void sendMessage(btn.dataset.prompt);
});

btnExport?.addEventListener("click", () => {
  const markdown = formatChatLogMarkdown({
    state: latestState,
    telemetry: latestTelemetry,
    entries: exportEntries,
    exportedAt: new Date(),
  });
  const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = formatExportFilename(new Date());
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

btnReset.addEventListener("click", async () => {
  await fetch("/api/reset", { method: "POST" }).catch(() => {});
  chatStream.replaceChildren();
  toolCardMap.clear();
  confirmCardMap.clear();
  exportEntries.length = 0;
  exportToolById.clear();
  exportConfirmById.clear();
  scrollCtrl.jumpToBottom();
});

btnRefresh.addEventListener("click", async () => {
  btnRefresh.disabled = true;
  try {
    await fetch("/api/telemetry/refresh", { method: "POST" });
  } finally {
    btnRefresh.disabled = false;
  }
});

// Subscribe to localhost SSE stream
const events = new EventSource("/api/events");
events.addEventListener("state", (e) => renderState(JSON.parse(e.data)));
events.addEventListener("telemetry", (e) => renderTelemetry(JSON.parse(e.data)));
events.addEventListener("chat_message", (e) => appendChatMessage(JSON.parse(e.data)));
events.addEventListener("tool_call", (e) => appendToolCall(JSON.parse(e.data)));
events.addEventListener("tool_progress", (e) => {
  const prog = JSON.parse(e.data);
  const refs = toolCardMap.get(prog.progressToken);
  if (refs && prog.message) {
    refs.summaryEl.textContent = prog.message;
  }
});
events.addEventListener("tool_result", (e) => updateToolResult(JSON.parse(e.data)));
events.addEventListener("confirm_required", (e) => appendConfirmCard(JSON.parse(e.data)));
events.addEventListener("confirm_resolved", (e) => resolveConfirmCard(JSON.parse(e.data)));
events.addEventListener("watch_alert", (e) => appendWatchAlert(JSON.parse(e.data)));
events.addEventListener("error", () => {
  setPill(pillConnection, "RECONNECTING...", "amber");
});
