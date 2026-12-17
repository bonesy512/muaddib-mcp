/**
 * Pure client-side Markdown chat log exporter for Muad'Dib Console.
 * Runs strictly in the browser (no server storage, no API keys, no env dumps).
 */

const SECRET_PATTERNS = [
  /\b(GEMINI_API_KEY|API_KEY|NPM_TOKEN|DISCORD_WEBHOOK_URL)\s*[:=]\s*[^\s"'`]+/gi,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,})\b/g,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
];

function pad2(n) {
  return String(n).padStart(2, "0");
}

/**
 * Formats filename as `muaddib-chat-YYYYMMDD-HHMM.md` using local wall-clock time.
 */
export function formatExportFilename(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const yyyy = d.getFullYear();
  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const min = pad2(d.getMinutes());
  return `muaddib-chat-${yyyy}${mm}${dd}-${hh}${min}.md`;
}

export function scrubExportSecrets(text) {
  let out = String(text ?? "");
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

function formatClock(timestamp) {
  if (!timestamp) return "--:--:--";
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return String(timestamp);
  return d.toISOString().slice(11, 19) + "Z";
}

function compactArgs(args) {
  if (!args || typeof args !== "object") return "{}";
  const entries = Object.entries(args);
  if (entries.length === 0) return "{}";
  const text = entries
    .map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v)}`)
    .join(", ");
  return text.length > 140 ? `{${text.slice(0, 137)}...}` : `{${text}}`;
}

/**
 * Formats the current client-side Console session into clean Markdown:
 * - Header (mode, dispatch, actions state — zero secrets or env values)
 * - Telemetry snapshot header (risk band, hull, fuel hours [estimate], heat, cargo, alerts)
 * - Timestamped Pilot / Muad'Dib messages, summarized tool cards, confirm outcomes, watch alerts
 */
export function formatChatLogMarkdown({
  state = null,
  telemetry = null,
  entries = [],
  exportedAt = new Date(),
} = {}) {
  const exportedIso =
    exportedAt instanceof Date
      ? exportedAt.toISOString()
      : new Date(exportedAt).toISOString();

  const lines = [
    "# Muad'Dib Console Chat Log",
    "",
    `- **Exported:** \`${exportedIso}\``,
    `- **Mode:** ${state?.mock ? "mock" : "live"}`,
    `- **Dispatch:** ${state?.dispatch_mode ?? "unknown"}`,
    `- **Actions:** ${state?.actions_enabled ? "ON (confirm-gated)" : "OFF (read-only)"}`,
    "",
    "## Telemetry Snapshot",
    "",
  ];

  const snap = telemetry ?? state?.telemetry ?? null;
  if (!snap || (!snap.status && !snap.risk)) {
    lines.push("_No telemetry snapshot captured._", "");
  } else {
    const ship = snap.status?.ship ?? {};
    const risk = snap.risk ?? null;
    const alerts = Array.isArray(snap.status?.alerts) ? snap.status.alerts : [];

    if (snap.updated_at) {
      lines.push(`- **Snapshot Time:** \`${snap.updated_at}\``);
    }
    if (risk) {
      lines.push(
        `- **Risk Band:** ${String(risk.band ?? "unknown").toUpperCase()} (${risk.score ?? "?"}/100, ${risk.confidence ?? "unknown"} confidence)${risk.headline ? ` — ${risk.headline}` : ""}`,
      );
    }
    lines.push(
      `- **Hull:** ${typeof ship.hull_percent === "number" ? `${ship.hull_percent}%` : "N/A"}`,
    );
    lines.push(
      `- **Fuel Runway:** ${typeof ship.fuel_hours_remaining === "number" ? `${ship.fuel_hours_remaining} h [estimate]` : "N/A"}`,
    );
    lines.push(
      `- **Heat:** ${typeof ship.internal_k === "number" ? `${ship.internal_k} K / ${ship.overheat_at_k ?? 500} K${ship.temperature_state ? ` (${ship.temperature_state})` : ""}` : "N/A"}`,
    );
    lines.push(
      `- **Cargo:** ${typeof ship.cargo_fill_percent === "number" ? `${ship.cargo_fill_percent}%` : "N/A"}`,
    );
    lines.push(
      `- **Active Alerts:** ${alerts.length === 0 ? "None" : alerts.map((a) => `[${String(a.severity ?? "warn").toUpperCase()}] ${a.message ?? a.code}`).join("; ")}`,
    );
    lines.push("");
  }

  lines.push("## Conversation", "");

  if (!Array.isArray(entries) || entries.length === 0) {
    lines.push("_No messages recorded in this session._", "");
  } else {
    for (const entry of entries) {
      const ts = formatClock(entry.timestamp);
      if (entry.kind === "chat") {
        const speaker = entry.role === "user" ? "Pilot" : "Muad'Dib";
        lines.push(`### [${ts}] ${speaker}`, "", String(entry.text ?? "").trim(), "");
      } else if (entry.kind === "tool") {
        const status = String(entry.status ?? "OK").toUpperCase();
        const summary = entry.summary ? ` — ${entry.summary}` : "";
        lines.push(
          `- **[${ts}] Tool \`${entry.name}\`** \`${compactArgs(entry.args)}\` · **${status}**${summary}`,
        );
      } else if (entry.kind === "confirm") {
        const outcome = String(entry.status ?? "pending").toUpperCase();
        const detail = entry.summary ? ` — ${entry.summary}` : "";
        lines.push(
          `- **[${ts}] Action Confirm \`${entry.tool}\`** \`${compactArgs(entry.args)}\` · **Outcome: ${outcome}**${detail}`,
        );
      } else if (entry.kind === "watch_alert") {
        const sev = String(entry.severity ?? "alert").toUpperCase();
        lines.push(`- **[${ts}] WATCH ${sev}:** ${entry.message ?? ""}`);
      }
    }
    lines.push("");
  }

  return scrubExportSecrets(`${lines.join("\n").trimEnd()}\n`);
}
