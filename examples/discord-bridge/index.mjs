#!/usr/bin/env node
/**
 * Muad'Dib Standalone Discord Webhook Bridge (`examples/discord-bridge/`)
 *
 * Streams read-only `watch` alerts and periodic `get_briefing` daily summaries
 * from your local Muad'Dib installation to a Discord webhook.
 *
 * Security rules:
 * - Webhook URL comes strictly from `DISCORD_WEBHOOK_URL` env var (never hardcoded/logged).
 * - Runs strictly read-only Muad'Dib commands (never enables MUADDIB_ACTIONS).
 * - Supports `--dry-run` and `--mock` so you can verify payloads offline.
 */

import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_MUADDIB_DIST = path.resolve(__dirname, "..", "..", "dist", "index.js");

const args = process.argv.slice(2);
const useMock = args.includes("--mock");
const dryRun = args.includes("--dry-run");
const briefingOnce = args.includes("--briefing-once");

function readNumberFlag(flag, fallback) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1]) {
    const n = Number(args[idx + 1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  if (prefixed) {
    const n = Number(prefixed.slice(flag.length + 1));
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

const watchIntervalSec = readNumberFlag("--interval", 15);
const briefingHours = readNumberFlag("--briefing-hours", 24);
const muaddibDist = process.env.MUADDIB_DIST_PATH || DEFAULT_MUADDIB_DIST;
const webhookUrl = process.env.DISCORD_WEBHOOK_URL?.trim() || "";

const WEBHOOK_URL_RE =
  /^https:\/\/(?:discord\.com|discordapp\.com|canary\.discord\.com|ptb\.discord\.com)\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+$/;

async function createSender() {
  if (dryRun) {
    return {
      async send(payload) {
        console.log("[dry-run] Would post Discord webhook payload:");
        console.log(JSON.stringify(payload, null, 2));
      },
      destroy() {},
    };
  }

  if (!webhookUrl) {
    console.error(
      "Missing DISCORD_WEBHOOK_URL environment variable. Never commit webhook URLs; set DISCORD_WEBHOOK_URL in your shell or local .env file (or pass --dry-run).",
    );
    process.exit(1);
  }
  if (!WEBHOOK_URL_RE.test(webhookUrl)) {
    console.error(
      "Invalid DISCORD_WEBHOOK_URL format (expected https://discord.com/api/webhooks/<id>/<token>).",
    );
    process.exit(1);
  }

  const { WebhookClient } = await import("discord.js");
  const webhook = new WebhookClient({ url: webhookUrl });
  return {
    async send(payload) {
      await webhook.send({
        username: "Muad'Dib",
        ...payload,
      });
    },
    destroy() {
      webhook.destroy();
    },
  };
}

/**
 * Calls Muad'Dib's read-only `get_briefing` tool once over local stdio MCP
 * JSON-RPC without modifying core dependencies.
 */
function fetchDailyBriefing() {
  return new Promise((resolve, reject) => {
    const childArgs = [muaddibDist, ...(useMock ? ["--mock"] : [])];
    const child = spawn(process.execPath, childArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, MUADDIB_ACTIONS: "0" },
    });

    const rl = readline.createInterface({ input: child.stdout });
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      rl.close();
      try {
        child.kill();
      } catch {
        // Ignore cleanup errors.
      }
      if (err) reject(err);
      else resolve(data);
    };

    const timer = setTimeout(() => {
      finish(new Error("Timed out waiting for get_briefing response from Muad'Dib."));
    }, 20000);

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (msg.id === 1 && msg.result) {
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
        );
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "get_briefing", arguments: {} },
          }) + "\n",
        );
      } else if (msg.id === 2) {
        clearTimeout(timer);
        if (msg.error) {
          finish(new Error(msg.error.message || "MCP error calling get_briefing"));
          return;
        }
        const text = msg.result?.content?.[0]?.text;
        if (!text) {
          finish(new Error("Empty response from get_briefing"));
          return;
        }
        try {
          const parsed = JSON.parse(text);
          if (msg.result?.isError) {
            finish(new Error(parsed?.error?.message || text));
          } else {
            finish(null, parsed);
          }
        } catch (e) {
          finish(e);
        }
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      finish(err);
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "muaddib-discord-bridge", version: "1.0.0" },
        },
      }) + "\n",
    );
  });
}

function buildBriefingEmbed(briefing) {
  const snap = briefing.ship_snapshot || {};
  const hasCritical = (briefing.urgent_alerts || []).some(
    (a) => a.severity === "critical",
  );
  const color = hasCritical
    ? 0xe05252
    : (briefing.urgent_alerts || []).length > 0
      ? 0xd99b43
      : 0x3fb998;

  const fields = [
    {
      name: "Ship Snapshot",
      value: [
        `Hull: ${snap.hull_percent ?? "n/a"}%`,
        `Fuel: ${snap.fuel_hours_estimate !== null && snap.fuel_hours_estimate !== undefined ? `~${snap.fuel_hours_estimate} h [estimate]` : "unknown"}`,
        `Cargo: ${snap.cargo_fill_percent ?? "n/a"}%`,
        `Log-off: ${snap.logoff_verdict ?? "unknown"}`,
      ].join(" | "),
      inline: false,
    },
  ];

  if (Array.isArray(briefing.talking_points) && briefing.talking_points.length > 0) {
    fields.push({
      name: "30-Second Summary",
      value: briefing.talking_points.map((p) => `• ${p}`).join("\n").slice(0, 1024),
      inline: false,
    });
  }

  if (briefing.anomalies && briefing.anomalies.status === "active") {
    fields.push({
      name: "Journal Anomalies",
      value: briefing.anomalies.anomalies
        .map((a) => `• ${a.summary}`)
        .join("\n")
        .slice(0, 1024),
      inline: false,
    });
  }

  return {
    embeds: [
      {
        title: "Muad'Dib Daily Briefing",
        description: String(briefing.headline || "Daily ship status summary.").slice(0, 4096),
        color,
        fields,
        footer: {
          text: "Muad'Dib (read-only observe bridge — zero coordinates or player IDs)",
        },
        timestamp: new Date().toISOString(),
      },
    ],
  };
}

const ALERT_LINE_RE =
  /^\[([^\]]+)\]\s+\[(WARNING|CRITICAL)\]\s+\[([^\]]+)\]\s+(.+)$/;

function buildWatchAlertEmbed(timestamp, severity, code, message) {
  return {
    embeds: [
      {
        title: `Muad'Dib Watch ${severity}: ${code}`,
        description: message.slice(0, 4096),
        color: severity === "CRITICAL" ? 0xe05252 : 0xd99b43,
        footer: { text: "Muad'Dib Watch (read-only)" },
        timestamp: Number.isFinite(Date.parse(timestamp))
          ? timestamp
          : new Date().toISOString(),
      },
    ],
  };
}

async function main() {
  const sender = await createSender();

  const postBriefing = async () => {
    try {
      const briefing = await fetchDailyBriefing();
      await sender.send(buildBriefingEmbed(briefing));
    } catch (err) {
      console.error(`[discord-bridge] Briefing failed: ${err.message}`);
    }
  };

  if (briefingOnce) {
    await postBriefing();
    sender.destroy();
    return;
  }

  // Post initial briefing on startup, then repeat on schedule
  await postBriefing();
  const briefingTimer = setInterval(
    () => void postBriefing(),
    briefingHours * 60 * 60 * 1000,
  );

  // Stream read-only watch alerts into Discord webhook embeds
  const watchArgs = [
    muaddibDist,
    "watch",
    "--interval",
    String(watchIntervalSec),
    ...(useMock ? ["--mock"] : []),
  ];
  const watchChild = spawn(process.execPath, watchArgs, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, MUADDIB_ACTIONS: "0" },
  });

  const rl = readline.createInterface({ input: watchChild.stdout });
  rl.on("line", (line) => {
    const match = ALERT_LINE_RE.exec(line.trim());
    if (!match) return;
    const [, ts, severity, code, msg] = match;
    void sender
      .send(buildWatchAlertEmbed(ts, severity, code, msg))
      .catch((err) =>
        console.error(`[discord-bridge] Failed posting alert: ${err.message}`),
      );
  });

  watchChild.stderr.on("data", (chunk) => {
    process.stderr.write(chunk);
  });

  const shutdown = () => {
    clearInterval(briefingTimer);
    rl.close();
    try {
      watchChild.kill();
    } catch {
      // Ignore cleanup errors.
    }
    sender.destroy();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  watchChild.on("exit", (code) => {
    clearInterval(briefingTimer);
    sender.destroy();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
